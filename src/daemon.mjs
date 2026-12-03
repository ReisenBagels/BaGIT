import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, openSync, closeSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { DesktopRuntime } from './desktop-runtime.mjs';
import { Repository } from './model.mjs';
import { createWorkspace } from './workspace.mjs';

function paths() {
  const directory = join(Repository.root(), '..', 'desktop');
  return { directory, lock: join(directory, 'daemon.lock'), endpoint: join(directory, 'daemon.json'), log: join(directory, 'daemon.log') };
}

function read(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); }
  catch { return null; }
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

function unlink(file) {
  try { unlinkSync(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function acquire({ directory, lock, endpoint }, id) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const record = { id, pid: process.pid };
  try { writeFileSync(lock, JSON.stringify(record), { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const recovery = `${lock}.recovery`;
    const exclusive = openSync(recovery, 'wx', 0o600);
    try {
      const owner = read(lock);
      const modified = statSync(lock, { throwIfNoEntry: false })?.mtimeMs;
      const stale = owner ? !alive(owner.pid) : modified === undefined || Date.now() - modified > 30_000;
      if (!stale) throw new Error('A BaGIT daemon already owns this profile');
      unlink(lock);
      writeFileSync(lock, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
    } finally { closeSync(exclusive); unlink(recovery); }
  }
  return () => {
    if (read(lock)?.id === id) { unlink(endpoint); unlink(lock); }
  };
}

export async function readDaemon() {
  const { endpoint } = paths();
  const record = read(endpoint);
  if (!record || !/^[a-f0-9]{32}$/.test(record.id) || !alive(record.pid) || !Number.isInteger(record.port)
    || record.port < 1 || record.port > 65_535) return null;
  const origin = `http://127.0.0.1:${record.port}`;
  try {
    const response = await fetch(`${origin}/api/daemon/status`, { redirect: 'error', signal: AbortSignal.timeout(1800) });
    if (!response.ok) return null;
    const status = await response.json();
    return status.id === record.id ? { ...status, origin, pid: record.pid } : null;
  } catch { return null; }
}

export async function daemonAction(service, action, data = {}) {
  const response = await fetch(`${service.origin}/api/action`, {
    method: 'POST', headers: { Origin: service.origin, 'Content-Type': 'application/json', 'X-Bagit-Token': service.token },
    body: JSON.stringify({ action, ...data }), redirect: 'error', signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error((await response.json()).error || 'Daemon action failed');
  return response.json();
}

export async function ensureDaemon(port = 0, { executable = process.execPath, electron = Boolean(process.versions.electron) } = {}) {
  const current = await readDaemon();
  if (current) return current;
  const { directory, log, lock } = paths();
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!alive(read(lock)?.pid)) {
    const output = openSync(log, 'w', 0o600);
    try {
      const entry = fileURLToPath(new URL('../bagit.mjs', import.meta.url));
      const env = { ...process.env };
      if (electron) env.ELECTRON_RUN_AS_NODE = '1';
      const processHandle = spawn(executable, [entry, 'daemon', 'run', String(port)], {
        env, detached: true, windowsHide: true, stdio: ['ignore', output, output],
      });
      processHandle.on('error', () => {});
      processHandle.unref();
    } finally { closeSync(output); }
  }
  for (let i = 0; i < 70; i++) {
    const service = await readDaemon();
    if (service) return service;
    await wait(100);
  }
  throw new Error(`BaGIT daemon did not start. See ${log}`);
}

export async function stopDaemon(service) {
  await daemonAction(service, 'daemon-stop');
  for (let i = 0; i < 80; i++) {
    if (!alive(service.pid)) return;
    await wait(100);
  }
  throw new Error('BaGIT daemon is still shutting down');
}

export async function runDaemon(port) {
  const files = paths();
  const id = randomBytes(16).toString('hex');
  const release = acquire(files, id);
  let server;
  let runtime;
  let closing;
  function shutdown() {
    if (closing) return closing;
    closing = (async () => {
      await Promise.all([
        runtime?.stop(),
        new Promise((resolve) => {
          if (!server?.listening) { resolve(); return; }
          server.close(resolve);
          server.closeAllConnections();
        }),
      ]);
      release();
    })();
    return closing;
  }
  process.once('SIGINT', () => { void shutdown(); });
  process.once('SIGTERM', () => { void shutdown(); });
  try {
    runtime = new DesktopRuntime({ directory: files.directory });
    server = createWorkspace({ port, desktop: runtime, daemon: { id, shutdown: () => { void shutdown(); } } });
    await once(server, 'listening');
    await runtime.start();
    writeFileSync(files.endpoint, JSON.stringify({ id, pid: process.pid, port: server.address().port }), { mode: 0o600 });
    console.log(`BaGIT daemon http://127.0.0.1:${server.address().port}`);
  } catch (error) {
    await shutdown();
    throw error;
  }
}
