import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

test('CLI restarts and controls the same loopback daemon across processes', { timeout: 30_000 }, async (context) => {
  const home = await mkdtemp(join(tmpdir(), 'bagit-daemon-'));
  const entry = fileURLToPath(new URL('../bagit.mjs', import.meta.url));
  const run = promisify(execFile);
  async function cli(...args) {
    const result = await run(process.execPath, [entry, 'daemon', ...args], {
      env: { ...process.env, BAGIT_HOME: home }, windowsHide: true, timeout: 12_000,
    });
    return result.stdout.trim();
  }
  context.after(async () => {
    try { await cli('stop'); } catch { /* The test stops the service itself. */ }
    await rm(home, { recursive: true, force: true });
  });

  const origin = await cli('start');
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(await cli('start'), origin);
  assert.equal(await cli('url'), origin);
  const running = JSON.parse(await cli('status'));
  assert.equal(running.token, undefined);
  assert.ok(running.pid > 0);
  await cli('pause');
  assert.equal(JSON.parse(await cli('status')).paused, true);
  await cli('resume');
  assert.equal(JSON.parse(await cli('status')).paused, false);
  const page = await fetch(origin);
  assert.match(await page.text(), /BaGIT Workspace/);
  await cli('stop');
  await assert.rejects(fetch(origin));
});
