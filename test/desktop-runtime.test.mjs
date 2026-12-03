import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DesktopRuntime } from '../src/desktop-runtime.mjs';
import { ManagedTor } from '../src/managed-tor.mjs';
import { Repository } from '../src/model.mjs';
import { createWorkspace } from '../src/workspace.mjs';

async function listener() {
  const socket = net.createServer((connection) => connection.end());
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  return socket;
}

async function allocate() {
  const server = await listener();
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test('desktop retains seed selection, caps uploads, and stops only its own services', { timeout: 20_000 }, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'bagit-desktop-'));
  const oldHome = process.env.BAGIT_HOME;
  process.env.BAGIT_HOME = join(directory, 'repositories');
  const external = await listener();
  const seedPort = await allocate();
  const status = [];
  const desktop = new DesktopRuntime({ onChange: (state) => status.push(state) });
  const workspace = createWorkspace({ port: 0, desktop });
  await once(workspace, 'listening');
  let reopened;
  context.after(async () => {
    await Promise.all([desktop.stop(), reopened?.stop(), new Promise((resolve) => external.close(resolve)),
      new Promise((resolve) => { workspace.close(resolve); workspace.closeAllConnections(); })]);
    if (oldHome === undefined) delete process.env.BAGIT_HOME;
    else process.env.BAGIT_HOME = oldHome;
    await rm(directory, { recursive: true, force: true });
  });
  await desktop.start();
  const origin = `http://127.0.0.1:${workspace.address().port}`;
  const initial = await fetch(`${origin}/api/state`).then((response) => response.json());
  assert.equal(initial.desktop.config.closeBehavior, 'tray');
  const prefs = { closeBehavior: 'quit', minimizeToTray: true, pauseOnBattery: true,
    uploadKiB: 64, maxConnections: 2, seedPort, socksPort: external.address().port };
  const saved = await fetch(`${origin}/api/action`, { method: 'POST', headers: {
    'Content-Type': 'application/json', 'X-Bagit-Token': initial.token, Origin: origin,
  }, body: JSON.stringify({ action: 'desktop-settings', settings: prefs }) });
  assert.equal(saved.status, 200);
  assert.equal(status.at(-1).closeBehavior, 'quit');

  const repo = Repository.create();
  await desktop.setSeed(repo.id, true);
  const url = `http://127.0.0.1:${seedPort}/v1/repos/${repo.id}`;
  const testFile = '9'.repeat(64);
  const bytes = 128 * 1024;
  await writeFile(repo.bundlePath(testFile), Buffer.alloc(bytes));
  const now = Date.now();
  const response = await fetch(`${url}/bundles/${testFile}`);
  assert.equal((await response.arrayBuffer()).byteLength, bytes);
  assert.ok(Date.now() - now >= 1700, 'a 128 KiB response at 64 KiB/s is paced');
  assert.equal(desktop.state().bytes, bytes);
  await desktop.setPower({ onBattery: true });
  assert.equal(desktop.state().paused, true);
  await assert.rejects(fetch(`${url}/events`));
  await desktop.setPower({ onBattery: false });
  assert.equal((await fetch(`${url}/events`)).status, 200);
  await desktop.setPaused(true);
  assert.equal(desktop.state().config.seeded[0], repo.id);
  await desktop.stop();
  assert.ok(external.listening, 'an external service must remain running');

  reopened = new DesktopRuntime();
  await reopened.start();
  assert.equal(reopened.state().paused, true);
  assert.equal(reopened.state().config.closeBehavior, 'quit');
  await reopened.setPaused(false);
  assert.equal((await fetch(`${url}/events`)).status, 200);
  assert.match(reopened.state().activity[0].text, /Seed service listening/);
});

const torExecutable = process.env.BAGIT_TEST_TOR;
test('managed Tor creates its own onion service and shuts down cleanly', { skip: !torExecutable, timeout: 100_000 }, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'bagit-managed-tor-'));
  let ready;
  let failed;
  const bootstrapped = new Promise((resolve, reject) => { ready = resolve; failed = reject; });
  const tor = new ManagedTor(directory, ({ phase, onion }) => {
    if (phase === 'running') ready(onion);
    if (phase === 'exited' || phase === 'failed') failed(new Error('Tor exited before bootstrap'));
  });
  context.after(async () => { await tor.stop(); await rm(directory, { recursive: true, force: true }); });
  const socksPort = await allocate();
  tor.start({ torExecutable, socksPort, seedPort: await allocate() });
  const child = tor.child.child;
  assert.match(await bootstrapped, /^[a-z2-7]{56}\.onion$/);
  await tor.stop();
  assert.equal(tor.child, null);
  assert.equal(child.exitCode, 0);
});
