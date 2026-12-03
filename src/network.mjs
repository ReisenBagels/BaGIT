import http from 'node:http';
import net from 'node:net';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { Repository, decodeEvent, MAX_EVENTS, MAX_EVENT_BYTES, onionHost } from './model.mjs';
import { MAX_BUNDLE } from './git.mjs';

const MAX_INDEX = MAX_EVENTS * (MAX_EVENT_BYTES + 1);

function portNumber(value) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid TCP port');
  return port;
}

function readExactly(socket, count) {
  return new Promise((resolve, reject) => {
    function cleanup() {
      socket.off('readable', read);
      socket.off('error', fail);
      socket.off('end', ended);
      socket.off('close', ended);
    }
    function read() {
      const bytes = socket.read(count);
      if (bytes) { cleanup(); resolve(bytes); }
    }
    function fail(error) { cleanup(); reject(error); }
    function ended() { fail(new Error('Tor SOCKS handshake ended early')); }
    socket.on('readable', read);
    socket.once('error', fail);
    socket.once('end', ended);
    socket.once('close', ended);
    read();
  });
}

async function onionSocket(host, socksPort, signal) {
  onionHost(host);
  signal?.throwIfAborted();
  const socket = net.createConnection({ host: '127.0.0.1', port: portNumber(socksPort), signal });
  socket.setTimeout(45_000, () => socket.destroy(new Error('Tor SOCKS connection timed out')));
  try {
    socket.write(Buffer.from([5, 1, 0]));
    if (!(await readExactly(socket, 2)).equals(Buffer.from([5, 0]))) throw new Error('Tor SOCKS negotiation failed');
    const name = Buffer.from(host, 'ascii');
    socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from([0, 80])]));
    const [version, status, reserved, type] = await readExactly(socket, 4);
    if (version !== 5 || status !== 0 || reserved !== 0) throw new Error(`Tor could not reach ${host} (SOCKS status ${status})`);
    const length = { 1: 4, 4: 16 }[type] ?? (type === 3 ? (await readExactly(socket, 1))[0] : 0);
    if (!length) throw new Error('Invalid SOCKS address response');
    await readExactly(socket, length + 2);
    socket.setTimeout(0);
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

function get(host, path, limit, { socksPort, signal }) {
  onionHost(host);
  return new Promise((resolve, reject) => {
    const agent = new http.Agent({ keepAlive: false });
    agent.createConnection = (_options, done) => { onionSocket(host, socksPort, signal).then((socket) => done(null, socket), done); };
    let deadline;
    const request = http.request({ host, port: 80, path, agent, signal, method: 'GET' }, (response) => {
      if (response.statusCode !== 200) {
        response.destroy();
        reject(new Error(`Peer returned HTTP ${response.statusCode}`));
        return;
      }
      clearTimeout(deadline);
      deadline = setTimeout(() => request.destroy(new Error('Peer transfer timed out')), 90 * 60_000);
      response.setTimeout(45_000, () => response.destroy(new Error('Peer transfer stalled')));
      let size = 0;
      const chunks = [];
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > limit) response.destroy(new Error('Peer response exceeds size limit'));
        else chunks.push(chunk);
      });
      response.once('error', reject);
      response.once('end', () => resolve(Buffer.concat(chunks, size)));
    });
    deadline = setTimeout(() => request.destroy(new Error('Peer request timed out')), 120_000);
    request.once('error', reject);
    request.once('close', () => { clearTimeout(deadline); agent.destroy(); });
    request.end();
  });
}

export async function sync(repo, host, { socksPort = process.env.BAGIT_SOCKS_PORT || 9050, signal, onEvent } = {}) {
  const path = `/v1/repos/${repo.id}`;
  const network = { socksPort, signal };
  const index = (await get(host, `${path}/events`, MAX_INDEX, network)).toString('utf8');
  const known = repo.events();
  let imported = 0;
  for (const line of index ? index.split('\n') : []) {
    signal?.throwIfAborted();
    const event = decodeEvent(line, repo.id);
    if (known.has(event.id)) continue;
    repo.validate(event, known);
    const { type, data } = event.body;
    const bundle = type === 'ref' && !existsSync(repo.bundlePath(data.bundle))
      ? await get(host, `${path}/bundles/${data.bundle}`, MAX_BUNDLE, network)
      : undefined;
    repo.import(line, bundle);
    known.set(event.id, event);
    imported += 1;
    onEvent?.(event);
  }
  return imported;
}

export function serve(port, repositories) {
  const allowed = new Set(repositories.map((id) => new Repository(id).id));
  if (!allowed.size) throw new Error('Select at least one repository to serve');
  return peerServer(allowed).listen(portNumber(port), '127.0.0.1');
}

function* bufferChunks(bytes) {
  for (let offset = 0; offset < bytes.length; offset += 16_384) yield bytes.subarray(offset, offset + 16_384);
}

export function peerServer(allowed, { maxConnections = 24, bytesPerSecond = 0, onBytes } = {}) {
  let nextWrite = 0;
  async function send(source, response) {
    const aborter = new AbortController();
    response.once('close', () => aborter.abort());
    async function* paced(chunks) {
      for await (const chunk of chunks) {
        if (bytesPerSecond) {
          const now = Date.now();
          nextWrite = Math.max(now, nextWrite) + 1000 * chunk.length / bytesPerSecond;
          await wait(Math.ceil(nextWrite - now), undefined, { signal: aborter.signal });
        }
        onBytes?.(chunk.length);
        yield chunk;
      }
    }
    try { await pipeline(source, paced, response, { signal: aborter.signal }); }
    catch { response.destroy(); }
  }
  const server = http.createServer({ requestTimeout: 5000, headersTimeout: 4000 }, (request, response) => {
    const route = /^\/v1\/repos\/([a-f0-9]{64})\/(events|bundles\/([a-f0-9]{64}))$/.exec(request.url);
    if (request.method !== 'GET' || !route || !allowed.has(route[1])) {
      response.writeHead(404).end();
      return;
    }
    try {
      const repo = new Repository(route[1]);
      if (route[2] === 'events') {
        const index = Buffer.from(repo.eventLines());
        response.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Content-Length': index.length });
        void send(bufferChunks(index), response);
        return;
      }
      const path = repo.bundlePath(route[3]);
      if (!existsSync(path)) { response.writeHead(404).end(); return; }
      response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': statSync(path).size });
      void send(createReadStream(path, { highWaterMark: 16_384 }), response);
    } catch {
      if (response.headersSent) response.destroy();
      else response.writeHead(500).end();
    }
  });
  server.maxConnections = maxConnections;
  server.setTimeout(30_000, (socket) => socket.destroy());
  return server;
}
