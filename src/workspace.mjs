import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { isAbsolute } from 'node:path';
import { git, snapshotDiff } from './git.mjs';
import { actorId, decodeInvite, onionHost, Repository } from './model.mjs';
import { peerServer, sync } from './network.mjs';
import { MAIN, addComment, propose, push, replyTo, review, revise, topicRef } from './workflow.mjs';

const assets = new Map([
  ['/', ['text/html; charset=utf-8', 'index.html']],
  ['/brand.png', ['image/png', 'brand.png']],
  ['/style.css', ['text/css; charset=utf-8', 'style.css']],
  ['/app.js', ['text/javascript; charset=utf-8', 'app.js']],
]);
const headers = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};
const activityLabels = new Map([['publish', 'Branch published locally.'], ['proposal', 'Pull request opened.'],
  ['revise', 'Pull request revision saved.'], ['merge', 'Merge published locally.'],
  ['comment', 'Review comment saved.'], ['reply', 'Review reply saved.']]);

function json(res, status, value) {
  res.writeHead(status, { ...headers, 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(value));
}

async function readJson(req) {
  if (req.headers['content-type'] !== 'application/json') throw new Error('Expected JSON');
  const buffer = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 16_384) throw new Error('Request is too large');
    buffer.push(chunk);
  }
  const value = JSON.parse(Buffer.concat(buffer));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a JSON object');
  return value;
}

function value(input, label, size = 4096) {
  if (typeof input !== 'string' || !input.trim() || Buffer.byteLength(input) > size) throw new Error(`Enter ${label}`);
  return input.trim();
}

function localPath(input) {
  const path = value(input, 'an absolute local folder path');
  if (!isAbsolute(path) || /^[\\/]{2}/.test(path) || path.includes('\0')) throw new Error('Use an absolute local folder path');
  return path;
}

function numberPort(input) {
  const port = Number(input);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error('Invalid port');
  return port;
}

function socksOpen(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    function finish(open) { socket.destroy(); resolve(open); }
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.setTimeout(500, () => finish(false));
  });
}

function repositorySummary(id) {
  const repo = new Repository(id);
  const identity = repo.identity(false);
  return { id, name: repo.localName() || `Repository ${id.slice(0, 8)}`,
    role: identity?.actor === repo.config.owner ? 'Maintainer' : 'Contributor' };
}

function repositoryView(repo, served, selected = served) {
  const events = repo.events();
  const identity = repo.identity(false);
  const own = identity ? actorId(identity.actor) : null;
  const refs = [...repo.refs(events)].map(([ref, options]) => ({
    ref, own: options.every(({ body }) => own === actorId(body.actor)),
    tips: options.map(({ id, body }) => ({ id, commit: body.data.oid })),
  }));
  return { ...repositorySummary(repo.id), own, refs, events: events.size, reviews: review(repo, null, events),
    peers: repo.config.peers, served, selected };
}

function revisionDiff(repo, id) {
  const events = repo.events();
  const revision = events.get(id);
  if (revision?.body.type !== 'proposal') throw new Error('Pull request revision not found');
  const main = repo.refTip(events, MAIN);
  if (!main) throw new Error('Publish main before comparing a revision');
  let base = main;
  for (let cursor = main; cursor; cursor = events.get(cursor.body.data.previous)) {
    if (cursor.body.data.merge === id) { base = events.get(cursor.body.data.previous); break; }
  }
  const snapshot = ({ body }) => ({ path: repo.bundlePath(body.data.bundle), commit: body.data.oid });
  return snapshotDiff(snapshot(base), snapshot(events.get(revision.body.data.update)));
}

export function createWorkspace({ port = 8788, seedPort = process.env.BAGIT_PEER_PORT || 8787, desktop, daemon } = {}) {
  const token = randomBytes(32).toString('base64url');
  const allowed = new Set();
  const socksPort = numberPort(process.env.BAGIT_SOCKS_PORT || 9050);
  const preferredPort = numberPort(seedPort);
  let seedStart;
  let seeder;

  async function startSeeder() {
    if (seedStart) return seedStart;
    const server = peerServer(allowed);
    seedStart = once(server, 'listening').then(() => { seeder = server; }).catch((error) => {
      seedStart = null;
      if (error.code === 'EADDRINUSE') throw new Error(`Peer port ${preferredPort} is already in use`);
      throw error;
    });
    server.listen(preferredPort, '127.0.0.1');
    return seedStart;
  }

  async function act(data) {
    const { action } = data;
    if (action === 'desktop-settings' || action === 'desktop-pause') {
      if (!desktop) throw new Error('Open the desktop app to change these settings');
      if (action === 'desktop-settings') {
        if (!data.settings || typeof data.settings !== 'object' || Array.isArray(data.settings)) throw new Error('Expected desktop settings');
        return desktop.settings(data.settings);
      }
      if (typeof data.paused !== 'boolean') throw new Error('Choose a seeding state');
      await desktop.setPaused(data.paused);
      return { paused: desktop.paused };
    }
    if (action === 'create') {
      const name = value(data.name, 'a repository name', 100);
      if (/[\u0000-\u001f\u007f-\u009f]/u.test(name)) throw new Error('Use a single-line repository name');
      const repo = Repository.create();
      repo.setLocalName(name);
      return { id: repo.id };
    }
    if (action === 'join') {
      const { config } = decodeInvite(value(data.code, 'a share code', 1600));
      const repo = Repository.enroll(config);
      repo.rememberPeers(config.peers);
      return { id: repo.id };
    }
    const repo = new Repository(data.repo);
    switch (action) {
      case 'rename':
        repo.setLocalName(value(data.name, 'a repository name', 100));
        return {};
      case 'invite': {
        const peers = data.peers ? value(data.peers, 'onion peer addresses', 600).split(/\s+/).map(onionHost) : repo.config.peers;
        return { code: repo.invite(peers) };
      }
      case 'peer':
        return { peers: repo.rememberPeers([onionHost(value(data.peer, 'a peer onion address', 64))]) };
      case 'sync': {
        const peers = data.peer ? [onionHost(value(data.peer, 'a peer onion address', 64))] : repo.config.peers;
        if (!peers.length) throw new Error('Add an onion peer before syncing');
        if (desktop) return { results: await desktop.sync(repo, peers) };
        const results = [];
        for (const peer of peers) {
          try { results.push({ peer, imported: await sync(repo, peer) }); }
          catch (error) { results.push({ peer, error: error.message }); }
        }
        return { results };
      }
      case 'serve':
        if (desktop) return desktop.setSeed(repo.id, data.enable === true);
        if (data.enable === true) { await startSeeder(); allowed.add(repo.id); }
        else allowed.delete(repo.id);
        return { serving: allowed.has(repo.id), port: seeder?.address().port ?? preferredPort };
      case 'publish': {
        const cwd = localPath(data.folder);
        const source = data.source ? value(data.source, 'a Git revision', 300) : 'HEAD';
        const ref = data.topic ? topicRef(repo.identity().actor, value(data.topic, 'a topic branch name', 64)) : MAIN;
        return { id: push(repo, source, ref, { cwd }) };
      }
      case 'clone': {
        const folder = localPath(data.folder);
        if (!repo.refTip(repo.events(), MAIN)) throw new Error('Sync a copy with a main branch before cloning');
        const options = { bagitRemote: true };
        git(['clone', '--no-checkout', '--', `bagit::${repo.invite([])}`, folder], options);
        git(['remote', 'set-url', 'origin', `bagit::${repo.invite(repo.config.peers)}`], { cwd: folder });
        return { folder };
      }
      case 'proposal':
        return { id: propose(repo, value(data.topic, 'a topic branch name', 64), value(data.title, 'a title', 200)) };
      case 'revise':
        return { id: revise(repo, data.root, value(data.title, 'a title', 200)) };
      case 'comment':
        return { id: addComment(repo, { revision: data.revision, text: value(data.text, 'a comment', 3000),
          path: data.path ? value(data.path, 'a file path', 400) : null, line: data.path ? Number(data.line) : null }) };
      case 'reply':
        return { id: replyTo(repo, data.comment, value(data.text, 'a reply', 3000)) };
      case 'merge':
        return { id: push(repo, data.source ? value(data.source, 'a Git revision', 300) : 'HEAD', MAIN,
          { cwd: localPath(data.folder) }, data.revision) };
      default:
        throw new Error('Unknown workspace action');
    }
  }

  const app = http.createServer({ headersTimeout: 5000, requestTimeout: 15_000 }, async (req, res) => {
    const host = `127.0.0.1:${app.address().port}`;
    const origin = `http://${host}`;
    if (req.headers.host !== host) { json(res, 403, { error: 'Use the local workspace address' }); return; }
    try {
      const url = new URL(req.url, origin);
      if (url.origin !== origin) { json(res, 403, { error: 'Invalid request address' }); return; }
      if (req.method === 'GET') {
        if (assets.has(url.pathname)) {
          const [type, file] = assets.get(url.pathname);
          res.writeHead(200, { ...headers, 'Content-Type': type }).end(readFileSync(new URL(`../ui/${file}`, import.meta.url)));
          return;
        }
        if (url.pathname === '/api/state') {
          const repositories = Repository.list().map(repositorySummary).sort((a, b) => a.name.localeCompare(b.name));
          const currentSocks = desktop?.config.socksPort ?? socksPort;
          json(res, 200, { token, repositories, socksOpen: await socksOpen(currentSocks), socksPort: currentSocks,
            seedPort: desktop?.config.seedPort ?? seeder?.address().port ?? preferredPort, desktop: desktop?.state() });
          return;
        }
        if (daemon && url.pathname === '/api/daemon/status') {
          json(res, 200, { id: daemon.id, token, online: desktop.online.size, paused: desktop.paused,
            userPaused: desktop.config.paused, closeBehavior: desktop.config.closeBehavior,
            minimizeToTray: desktop.config.minimizeToTray, tor: desktop.torState, alert: desktop.latestAlert,
            socksPort: desktop.config.socksPort, seedPort: desktop.config.seedPort });
          return;
        }
        if (url.pathname === '/api/repository') {
          const repo = new Repository(url.searchParams.get('id'));
          const serving = desktop ? desktop.online.has(repo.id) : allowed.has(repo.id);
          json(res, 200, repositoryView(repo, serving, desktop?.config.seeded.includes(repo.id) ?? serving));
          return;
        }
        if (url.pathname === '/api/diff') {
          json(res, 200, revisionDiff(new Repository(url.searchParams.get('repo')), url.searchParams.get('revision')));
          return;
        }
      } else if (req.method === 'POST' && url.pathname === '/api/action') {
        if (req.headers.origin !== origin || req.headers['x-bagit-token'] !== token) {
          json(res, 403, { error: 'This action must come from the open local workspace' });
          return;
        }
        const data = await readJson(req);
        if (daemon && data.action === 'daemon-stop') {
          res.once('finish', daemon.shutdown);
          json(res, 200, { stopping: true });
          return;
        }
        if (daemon && data.action === 'daemon-power') {
          const power = Object.fromEntries(['onBattery', 'suspended'].filter((key) => typeof data[key] === 'boolean')
            .map((key) => [key, data[key]]));
          await desktop.setPower(power);
          json(res, 200, { paused: desktop.paused });
          return;
        }
        const result = await act(data);
        if (desktop && activityLabels.has(data.action)) desktop.log(activityLabels.get(data.action));
        json(res, 200, result);
        return;
      }
      json(res, 404, { error: 'Page not found' });
    } catch (error) {
      if (!res.headersSent) json(res, 400, { error: error.message });
      else res.destroy();
    }
  });
  app.once('close', () => seeder?.close());
  return app.listen(numberPort(port), '127.0.0.1');
}
