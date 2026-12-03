import {
  createHash, createPublicKey, generateKeyPairSync, randomBytes, sign, verify,
} from 'node:crypto';
import { sha3_256 } from '@noble/hashes/sha3';
import {
  existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, statSync,
  unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { MAX_BUNDLE, verifyBundle } from './git.mjs';

export const MAX_EVENTS = 512;
export const MAX_EVENT_BYTES = 8192;
export const MAX_STORE_BYTES = 256 * 1024 * 1024;
const hex = /^[a-f0-9]{64}$/;
const oid = /^[a-f0-9]{40}$/;
const encoded = /^[A-Za-z0-9_-]+$/;
const main = 'refs/heads/main';

export function hash(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}

function fields(value, names) {
  requireValue(value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).sort().join(',') === names.split(' ').sort().join(','), 'Unexpected fields');
}

function digest(value) {
  return typeof value === 'string' && hex.test(value);
}

function decode(value, length) {
  requireValue(typeof value === 'string' && encoded.test(value), 'Invalid base64url value');
  const bytes = Buffer.from(value, 'base64url');
  requireValue(bytes.toString('base64url') === value && (length === undefined || bytes.length === length),
    'Invalid base64url length or encoding');
  return bytes;
}

function publicKey(value) {
  const der = decode(value, 44);
  const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
  requireValue(key.asymmetricKeyType === 'ed25519', 'Expected an Ed25519 public key');
  return key;
}

export function actorId(actor) {
  return hash(decode(actor, 44));
}

export function onionHost(host) {
  requireValue(typeof host === 'string' && /^[a-z2-7]{56}\.onion$/.test(host), 'Expected a v3 .onion hostname');
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  const bytes = [];
  let pending = 0;
  let bits = 0;
  for (const char of host.slice(0, 56)) {
    pending = (pending << 5) | alphabet.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((pending >> bits) & 255);
    }
  }
  const address = Buffer.from(bytes);
  // Electron's bundled Node runtime can lack OpenSSL's SHA3-256 digest.
  const checksum = sha3_256.create().update(Buffer.from('.onion checksum'))
    .update(address.subarray(0, 32)).update(Buffer.from([3])).digest().subarray(0, 2);
  requireValue(address[34] === 3 && address.subarray(32, 34).equals(checksum), 'Invalid onion checksum');
  return host;
}

function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}

function signedBytes(body) {
  return Buffer.from(`BaGIT event v1\n${canonical(body)}`);
}

function repoId({ owner, nonce }) {
  publicKey(owner);
  return hash(Buffer.concat([Buffer.from('BaGIT repository v1\0'), decode(owner, 44), decode(nonce, 16)]));
}

function validateConfig(config) {
  fields(config, 'owner nonce peers');
  requireValue(Array.isArray(config.peers) && config.peers.length <= 8, 'Expected up to eight onion peers');
  config.peers.forEach(onionHost);
  return { ...config, peers: [...new Set(config.peers)] };
}

export function decodeInvite(invite) {
  requireValue(typeof invite === 'string' && invite.startsWith('bagit1.') && invite.length <= 1600,
    'Expected a BaGIT v1 share code');
  const config = validateConfig(JSON.parse(decode(invite.slice(7)).toString('utf8')));
  return { config, id: repoId(config) };
}

function save(path, bytes, mode = 0o600) {
  const temporary = `${path}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    writeFileSync(temporary, bytes, { flag: 'wx', mode });
    renameSync(temporary, path);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

function newIdentity(path) {
  const keys = generateKeyPairSync('ed25519');
  const actor = keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  save(path, JSON.stringify({ actor, privateKey: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }) }));
  return actor;
}

function textValue(value, maximum, label) {
  requireValue(typeof value === 'string' && value.trim() && Buffer.byteLength(value) <= maximum
    && !/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/u.test(value), `Invalid ${label}`);
}

export function decodeEvent(line, repo) {
  requireValue(Buffer.byteLength(line) <= MAX_EVENT_BYTES, 'Event too large');
  const event = JSON.parse(line);
  fields(event, 'body signature');
  const { body } = event;
  fields(body, 'actor data repo type');
  requireValue(body.repo === repo, 'Event belongs to a different repository');
  const signature = decode(event.signature, 64);
  requireValue(verify(null, signedBytes(body), publicKey(body.actor), signature), 'Invalid event signature');
  return { ...event, id: hash(canonical(event)) };
}

function serialize({ body, signature }) {
  return canonical({ body, signature });
}

function indexEvents(events) {
  const ordered = new Map();
  const visiting = new Set();
  function add(event) {
    if (ordered.has(event.id)) return;
    requireValue(!visiting.has(event.id), 'Event dependency cycle');
    visiting.add(event.id);
    const { previous, merge, update, revision, reply } = event.body.data;
    for (const id of [previous, merge, update, revision, reply].filter(Boolean)) {
      const dependency = events.get(id);
      requireValue(dependency, `Missing event ${id}`);
      add(dependency);
    }
    visiting.delete(event.id);
    ordered.set(event.id, event);
  }
  for (const event of events.values()) add(event);
  return ordered;
}

function tips(events, type, predicate) {
  const matching = [...events.values()].filter((event) => event.body.type === type && predicate(event));
  const superseded = new Set(matching.map((event) => event.body.data.previous));
  return matching.filter((event) => !superseded.has(event.id));
}

export class Repository {
  static create() {
    const nonce = randomBytes(16).toString('base64url');
    const keys = generateKeyPairSync('ed25519');
    const owner = keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
    return Repository.enroll({ owner, nonce, peers: [] }, keys.privateKey);
  }

  static enroll(config, privateKey) {
    config = validateConfig(config);
    const id = repoId(config);
    const folder = Repository.folder(id);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    if (privateKey) {
      save(join(folder, 'identity.json'), JSON.stringify({ actor: config.owner,
        privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }) }));
    }
    const configFile = join(folder, 'repo.json');
    if (!existsSync(configFile)) save(configFile, JSON.stringify(config));
    return new Repository(id);
  }

  static folder(id) {
    requireValue(digest(id), 'Expected a repository ID');
    return join(Repository.root(), id);
  }

  static root() {
    return resolve(process.env.BAGIT_HOME || join(homedir(), '.bagit'), 'repos');
  }

  static list() {
    const root = Repository.root();
    if (!existsSync(root)) return [];
    return readdirSync(root).filter((id) => digest(id) && existsSync(join(root, id, 'repo.json')));
  }

  constructor(id) {
    this.id = id;
    this.folder = Repository.folder(id);
    const configFile = join(this.folder, 'repo.json');
    requireValue(existsSync(configFile), `Repository ${id} is not enrolled here`);
    this.config = validateConfig(JSON.parse(readFileSync(configFile, 'utf8')));
    requireValue(repoId(this.config) === id, 'Repository configuration does not match its ID');
    this.eventsDir = join(this.folder, 'events');
    this.bundlesDir = join(this.folder, 'bundles');
    mkdirSync(this.eventsDir, { recursive: true, mode: 0o700 });
    mkdirSync(this.bundlesDir, { recursive: true, mode: 0o700 });
  }

  invite(peers) {
    const config = validateConfig({ ...this.config, peers });
    return `bagit1.${Buffer.from(canonical(config)).toString('base64url')}`;
  }

  identity(create = true) {
    const file = join(this.folder, 'identity.json');
    if (!create && !existsSync(file)) return null;
    if (!existsSync(file)) this.withLock(() => {
      if (!existsSync(file)) newIdentity(file);
    });
    return JSON.parse(readFileSync(file, 'utf8'));
  }

  localName() {
    const file = join(this.folder, 'display-name');
    return existsSync(file) ? readFileSync(file, 'utf8') : '';
  }

  setLocalName(name) {
    textValue(name, 100, 'repository name');
    save(join(this.folder, 'display-name'), name);
  }

  rememberPeers(peers) {
    return this.withLock(() => {
      const file = join(this.folder, 'repo.json');
      const current = validateConfig(JSON.parse(readFileSync(file, 'utf8')));
      this.config = validateConfig({ ...current, peers: [...new Set([...peers, ...current.peers])] });
      save(file, JSON.stringify(this.config));
      return this.config.peers;
    });
  }

  withLock(action) {
    const lock = join(this.folder, 'write.lock');
    try {
      mkdirSync(lock);
    } catch (error) {
      if (error.code === 'EEXIST') throw new Error('Repository is busy (write.lock exists)');
      throw error;
    }
    try { return action(); } finally { rmdirSync(lock); }
  }

  events() {
    const events = new Map();
    for (const name of readdirSync(this.eventsDir).sort()) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      const event = decodeEvent(readFileSync(join(this.eventsDir, name), 'utf8'), this.id);
      requireValue(name === `${event.id}.json`, 'Stored event ID does not match its contents');
      events.set(event.id, event);
    }
    return indexEvents(events);
  }

  eventLines() {
    return [...this.events().values()].map(serialize).join('\n');
  }

  bundlePath(id) {
    requireValue(digest(id), 'Invalid bundle ID');
    return join(this.bundlesDir, `${id}.bundle`);
  }

  refs(events) {
    const names = new Set([...events.values()].filter(({ body }) => body.type === 'ref').map(({ body }) => body.data.ref));
    return new Map([...names].sort().map((ref) => [ref, this.refTips(events, ref)]));
  }

  refTips(events, ref) {
    return tips(events, 'ref', (event) => event.body.data.ref === ref);
  }

  refTip(events, ref) {
    const options = this.refTips(events, ref);
    requireValue(options.length <= 1, `Conflicting signed updates for ${ref}: ${options.map(({ id }) => id).join(', ')}`);
    return options[0];
  }

  proposalTips(events, root) {
    return tips(events, 'proposal', (event) => (event.body.data.root || event.id) === root);
  }

  publish(type, prepare, bundle) {
    const { actor, privateKey } = this.identity();
    return this.withLock(() => {
      const events = this.events();
      const body = { actor, type, repo: this.id, data: prepare(events, actor) };
      const signature = sign(null, signedBytes(body), privateKey).toString('base64url');
      const event = decodeEvent(serialize({ body, signature }), this.id);
      return this.accept(event, events, bundle);
    });
  }

  import(line, bundle) {
    const event = decodeEvent(line, this.id);
    return this.withLock(() => this.accept(event, this.events(), bundle));
  }

  accept(event, events, bundle) {
    if (events.has(event.id)) return event.id;
    requireValue(events.size < MAX_EVENTS, 'Repository event quota reached');
    const ancestors = this.validate(event, events);
    if (event.body.type === 'ref') {
      const { data } = event.body;
      const path = this.bundlePath(data.bundle);
      const alreadyStored = existsSync(path);
      const bytes = alreadyStored ? readFileSync(path) : bundle;
      requireValue(bytes && bytes.length <= MAX_BUNDLE && hash(bytes) === data.bundle, 'Snapshot hash mismatch');
      verifyBundle(bytes, data.oid, ancestors);
      if (!alreadyStored) {
        const used = readdirSync(this.bundlesDir).reduce((total, name) => total + statSync(join(this.bundlesDir, name)).size, 0);
        requireValue(used + bytes.length <= MAX_STORE_BYTES, 'Repository snapshot quota reached');
        save(path, bytes);
      }
    }
    save(join(this.eventsDir, `${event.id}.json`), serialize(event));
    return event.id;
  }

  validate(event, events) {
    const { actor, type, data } = event.body;
    const dependency = (id, expected) => {
      const previous = events.get(id);
      requireValue(digest(id) && previous?.body.type === expected, `Missing ${expected} dependency`);
      return previous;
    };
    if (type === 'ref') {
      fields(data, 'bundle merge oid previous ref');
      const topic = new RegExp(`^refs/heads/people/${actorId(actor)}/[a-z0-9][a-z0-9_-]{0,63}$`);
      requireValue(typeof data.ref === 'string' && (data.ref === main ? actor === this.config.owner : topic.test(data.ref)),
        'Signer cannot write this branch');
      requireValue(typeof data.oid === 'string' && oid.test(data.oid) && digest(data.bundle), 'Invalid snapshot identity');
      const ancestors = [];
      if (data.previous !== null) {
        const previous = dependency(data.previous, 'ref');
        requireValue(previous.body.data.ref === data.ref, 'Previous update belongs to another branch');
        requireValue(previous.body.data.oid !== data.oid, 'Branch already points to this commit');
        ancestors.push(previous.body.data.oid);
      }
      if (data.merge !== null) {
        requireValue(data.ref === main && data.previous !== null, 'Merges must update an existing main branch');
        const proposal = dependency(data.merge, 'proposal');
        ancestors.push(dependency(proposal.body.data.update, 'ref').body.data.oid);
      }
      return ancestors;
    }
    if (type === 'proposal') {
      fields(data, 'previous root title update');
      textValue(data.title, 200, 'proposal title');
      const update = dependency(data.update, 'ref');
      requireValue(update.body.actor === actor && update.body.data.ref !== main, 'Proposal must reference your topic branch');
      if (data.previous === null) {
        requireValue(data.root === null, 'A new proposal cannot name a root');
      } else {
        const previous = dependency(data.previous, 'proposal');
        const oldUpdate = dependency(previous.body.data.update, 'ref');
        requireValue(previous.body.actor === actor && data.root === (previous.body.data.root || previous.id)
          && oldUpdate.body.data.ref === update.body.data.ref, 'Revision must update your original proposal');
      }
      return [];
    }
    if (type === 'comment') {
      fields(data, 'line path reply revision text');
      dependency(data.revision, 'proposal');
      textValue(data.text, 3000, 'comment');
      if (data.path === null) requireValue(data.line === null, 'Line requires a file path');
      else {
        textValue(data.path, 400, 'file path');
        requireValue(Number.isSafeInteger(data.line) && data.line > 0, 'Invalid comment line');
      }
      if (data.reply !== null) {
        const reply = dependency(data.reply, 'comment');
        requireValue(reply.body.data.revision === data.revision, 'Reply belongs to another revision');
      }
      return [];
    }
    throw new Error('Unknown event type');
  }
}
