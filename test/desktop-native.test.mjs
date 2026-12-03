import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'node:test';

const executable = process.env.BAGIT_TEST_ELECTRON;

test('native tray stays available after the workspace window closes', { skip: !executable, timeout: 40_000 }, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'bagit-desktop-native-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const desktop = fileURLToPath(new URL('../desktop', import.meta.url));
  const run = promisify(execFile);
  const { stdout } = await run(executable, [desktop, '--smoke-test', `--user-data-dir=${join(directory, 'chromium')}`], {
    env: { ...process.env, BAGIT_HOME: directory }, windowsHide: true, timeout: 32_000,
  });
  assert.match(stdout, /BaGIT tray and background workspace verified/);
});
