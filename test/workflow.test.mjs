import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { decodeEvent } from '../src/model.mjs';

const runFile = promisify(execFile);
const root = fileURLToPath(new URL('..', import.meta.url));
const packagedCLI = process.env.BAGIT_TEST_PACKAGED_CLI;
const cli = process.env.BAGIT_TEST_PACKAGED_ENTRY || join(root, 'bagit.mjs');
const cliRuntime = packagedCLI || process.execPath;
const daemon = process.env.BAGIT_TEST_TOR;

function onionName() {
  const key = randomBytes(32);
  const version = Buffer.from([3]);
  const check = createHash('sha3-256').update('.onion checksum').update(key).update(version).digest();
  const address = Buffer.concat([key, check.subarray(0, 2), version]);
  const bits = [...address].map((byte) => byte.toString(2).padStart(8, '0')).join('');
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  return `${bits.match(/.{5}/g).map((group) => alphabet[parseInt(group, 2)]).join('')}.onion`;
}

async function bind(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function freePort() {
  const listener = net.createServer();
  const port = await bind(listener);
  await new Promise((resolve) => listener.close(resolve));
  return port;
}

async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, 'exit');
  child.kill();
  await closed;
}

function start(file, args, options, ready, timeout = 10_000) {
  const child = spawn(file, args, { ...options, windowsHide: true });
  const started = new Promise((resolve, reject) => {
    let log = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Process did not start: ${log}`));
    }, timeout);
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Process exited (${code}): ${log}`)); });
    function output(data) {
      log += data.toString();
      if (ready.test(log)) { clearTimeout(timer); resolve(); }
    }
    child.stdout.on('data', output);
    child.stderr.on('data', output);
  });
  return { child, started };
}

async function router(folder, ports, context) {
  if (daemon) {
    const socks = await freePort();
    const state = join(folder, 'tor');
    const torrc = join(folder, 'torrc');
    const directories = ports.map((_port, i) => join(folder, `onion-${i}`));
    const quote = (path) => `"${path.replaceAll('\\', '/')}"`;
    await writeFile(torrc, [
      `DataDirectory ${quote(state)}`, `SocksPort 127.0.0.1:${socks}`, 'Log notice stdout',
      ...directories.flatMap((dir, i) => [`HiddenServiceDir ${quote(dir)}`, `HiddenServicePort 80 127.0.0.1:${ports[i]}`]),
    ].join('\n'));
    const service = start(daemon, ['-f', torrc], {}, /Bootstrapped 100%/, 70_000);
    context.after(() => stop(service.child));
    await service.started;
    const hosts = await Promise.all(directories.map(async (dir) => (await readFile(join(dir, 'hostname'), 'utf8')).trim()));
    return { socks, hosts, stop: () => stop(service.child) };
  }

  const hosts = ports.map(onionName);
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    let state = 'hello';
    let buffer = Buffer.alloc(0);
    function handshake(chunk) {
      buffer = Buffer.concat([buffer, chunk]);
      if (state === 'hello' && buffer.length >= 3) {
        if (!buffer.subarray(0, 3).equals(Buffer.from([5, 1, 0]))) { socket.destroy(); return; }
        socket.write(Buffer.from([5, 0]));
        buffer = buffer.subarray(3);
        state = 'connect';
      }
      if (state !== 'connect' || buffer.length < 5 || buffer.length < buffer[4] + 7) return;
      const length = buffer[4];
      const host = buffer.subarray(5, 5 + length).toString('ascii');
      const target = buffer.readUInt16BE(5 + length) === 80 && ports[hosts.indexOf(host)];
      if (buffer[0] !== 5 || buffer[1] !== 1 || buffer[3] !== 3 || !target) {
        socket.end(Buffer.from([5, 4, 0, 1, 0, 0, 0, 0, 0, 0]));
        return;
      }
      socket.off('data', handshake);
      const upstream = net.connect(target, '127.0.0.1');
      socket.on('close', () => upstream.destroy());
      upstream.once('error', () => socket.end(Buffer.from([5, 4, 0, 1, 0, 0, 0, 0, 0, 0])));
      upstream.once('connect', () => {
        socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 80]));
        upstream.write(buffer.subarray(length + 7));
        upstream.pipe(socket).pipe(upstream);
      });
    }
    socket.on('data', handshake);
  });
  const socks = await bind(server);
  const shutdown = async () => {
    if (!server.listening) return;
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  };
  context.after(shutdown);
  return { socks, hosts, stop: shutdown };
}

test(`publishes, reviews and clones from an independent seed (${daemon ? 'Tor' : 'SOCKS fixture'}${packagedCLI ? ', packaged' : ''})`,
  { timeout: daemon ? 240_000 : packagedCLI ? 150_000 : 75_000 }, async (context) => {
    const folder = await mkdtemp(join(tmpdir(), 'bagit-test-'));
    const children = [];
    context.after(async () => {
      await Promise.all(children.map(stop));
      await rm(folder, { recursive: true, force: true });
    });
    const ports = await Promise.all([freePort(), freePort(), freePort()]);
    const route = await router(folder, ports, context);
    const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PATH'));
    Object.assign(baseEnv, {
      PATH: `${root}${delimiter}${process.env.PATH}`,
      BAGIT_SOCKS_PORT: String(route.socks),
      GIT_AUTHOR_NAME: 'BaGIT test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'BaGIT test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
    });
    if (packagedCLI) {
      baseEnv.ELECTRON_RUN_AS_NODE = '1';
      baseEnv.BAGIT_JS_RUNTIME = packagedCLI;
    }
    const ownerGit = join(folder, 'owner-work');
    const authorGit = join(folder, 'author-work');
    const finalGit = join(folder, 'reader-work');
    await mkdir(ownerGit);
    const env = (name) => ({ ...baseEnv, BAGIT_HOME: join(folder, name) });
    const call = async (file, args, name, cwd = folder) => (await runFile(file, args, {
      env: env(name), cwd, windowsHide: true, timeout: daemon ? 120_000 : packagedCLI ? 75_000 : 35_000,
    })).stdout.trim();
    const bagit = (name, ...args) => call(cliRuntime, [cli, ...args], name);
    const git = (name, cwd, ...args) => call('git', args, name, cwd);
    const repo = await bagit('owner', 'init');
    const startPeer = async (name, port) => {
      const processInfo = start(cliRuntime, [cli, 'serve', String(port), repo], { env: env(name) }, /Serving on/);
      children.push(processInfo.child);
      await processInfo.started;
      return processInfo.child;
    };

    await git('owner', ownerGit, 'init', '-b', 'main');
    await writeFile(join(ownerGit, 'hello.txt'), 'hello\n');
    await git('owner', ownerGit, 'add', 'hello.txt');
    await git('owner', ownerGit, 'commit', '-m', 'Initial commit');
    const ownerInvite = await bagit('owner', 'share', repo, route.hosts[0]);
    await git('owner', ownerGit, 'remote', 'add', 'bagit', `bagit::${ownerInvite}`);
    await git('owner', ownerGit, 'push', '--dry-run', 'bagit', 'main');
    assert.equal(await git('owner', ownerGit, 'ls-remote', `bagit::${await bagit('owner', 'share', repo)}`), '');
    await git('owner', ownerGit, 'push', 'bagit', 'main');
    const ownerServer = await startPeer('owner', ports[0]);

    await git('author', folder, 'clone', '--no-checkout', `bagit::${ownerInvite}`, authorGit);
    await git('author', authorGit, 'checkout', '-b', 'work');
    await writeFile(join(authorGit, 'change.txt'), 'peer change\n');
    await git('author', authorGit, 'add', 'change.txt');
    await git('author', authorGit, 'commit', '-m', 'Proposed change');
    await assert.rejects(git('author', authorGit, 'push', 'origin', 'HEAD:refs/heads/main'), /Only the maintainer/);
    const topic = await bagit('author', 'topic-ref', repo, 'change');
    await git('author', authorGit, 'push', 'origin', `HEAD:${topic}`);
    const proposal = await bagit('author', 'propose', repo, 'change', 'Add a peer change');
    const authorServer = await startPeer('author', ports[1]);
    await bagit('owner', 'sync', repo, route.hosts[1]);
    await git('owner', ownerGit, 'fetch', 'bagit');
    const comment = await bagit('owner', 'comment', repo, proposal, 'Looks good', 'change.txt', '1');
    const commentFile = join(folder, 'owner', 'repos', repo, 'events', `${comment}.json`);
    const altered = JSON.parse(await readFile(commentFile, 'utf8'));
    altered.body.data.text = 'Edited without the signing key';
    assert.throws(() => decodeEvent(JSON.stringify(altered), repo), /Invalid event signature/);
    await bagit('author', 'sync', repo, route.hosts[0]);
    await bagit('author', 'reply', repo, comment, 'Thanks');
    await bagit('owner', 'sync', repo, route.hosts[1]);
    await git('owner', ownerGit, 'merge', '--no-ff', `refs/remotes/bagit/${topic.slice('refs/heads/'.length)}`, '-m', 'Merge proposal');
    await call(cliRuntime, [cli, 'merge', repo, proposal], 'owner', ownerGit);

    await bagit('seed', 'join', ownerInvite);
    assert.match(await bagit('seed', 'sync', repo), /6 new events/);
    assert.match(await bagit('seed', 'sync', repo), /0 new events/);
    const seedInvite = await bagit('seed', 'share', repo, route.hosts[2]);
    await startPeer('seed', ports[2]);
    await stop(ownerServer);
    await stop(authorServer);
    await bagit('reader', 'clone', seedInvite, finalGit);
    assert.equal(await git('reader', finalGit, 'show', 'HEAD:change.txt'), 'peer change');
    const [pr] = JSON.parse(await bagit('reader', 'review', repo));
    assert.equal(pr.id, proposal);
    assert.equal(pr.comments.length, 2);
    assert.equal(pr.comments[1].reply, comment);
    assert.deepEqual(pr.mergedBy, [await git('reader', finalGit, 'rev-parse', 'HEAD')]);

    const seedBundles = join(folder, 'seed', 'repos', repo, 'bundles');
    const [bundle] = await readdir(seedBundles);
    const snapshot = await readFile(join(seedBundles, bundle));
    snapshot[snapshot.length - 1] ^= 1;
    await writeFile(join(seedBundles, bundle), snapshot);
    await bagit('new-reader', 'join', seedInvite);
    await assert.rejects(bagit('new-reader', 'sync', repo), /Snapshot hash mismatch/);

    await assert.rejects(bagit('reader', 'sync', repo, 'example.com'), /Expected a v3 .onion hostname/);
    await route.stop();
    await assert.rejects(bagit('reader', 'sync', repo, route.hosts[2]), /No onion peers could synchronize/);
    assert.match(await bagit('reader', 'comment', repo, proposal, 'Saved offline'), /^[a-f0-9]{64}$/);
  });
