import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createWorkspace } from '../src/workspace.mjs';

test('local workspace publishes, reviews, clones, and serves a repository', { timeout: 60_000 }, async (context) => {
  const folder = await mkdtemp(join(tmpdir(), 'bagit-workspace-'));
  const working = join(folder, 'source');
  await mkdir(working);
  const previousHome = process.env.BAGIT_HOME;
  process.env.BAGIT_HOME = join(folder, 'state');
  const app = createWorkspace({ port: 0, seedPort: 0 });
  context.after(async () => {
    await new Promise((resolve) => { app.close(resolve); app.closeAllConnections(); });
    if (previousHome === undefined) delete process.env.BAGIT_HOME;
    else process.env.BAGIT_HOME = previousHome;
    await rm(folder, { recursive: true, force: true });
  });
  await once(app, 'listening');
  const origin = `http://127.0.0.1:${app.address().port}`;
  const load = (path) => fetch(`${origin}${path}`).then((response) => response.json());
  const page = await fetch(origin);
  const html = await page.text();
  assert.match(html, /BaGIT Workspace/);
  assert.match(html, /<img src="\/brand\.png"/);
  assert.match(page.headers.get('content-security-policy'), /connect-src 'self'/);
  const brand = await fetch(`${origin}/brand.png`);
  assert.equal(brand.headers.get('content-type'), 'image/png');
  assert.equal(Buffer.from(await brand.arrayBuffer()).subarray(1, 4).toString(), 'PNG');
  const { repositories, token } = await load('/api/state');
  assert.deepEqual(repositories, []);

  function send(data, overrides = {}) {
    return fetch(`${origin}/api/action`, { method: 'POST', headers: {
      Origin: origin, 'Content-Type': 'application/json', 'X-Bagit-Token': token, ...overrides,
    }, body: JSON.stringify(data) });
  }
  async function perform(action, fields = {}) {
    const response = await send({ action, ...fields });
    const body = await response.json();
    assert.equal(response.status, 200, body.error);
    return body;
  }
  assert.equal((await send({ action: 'create', name: 'Blocked cross-origin' }, { Origin: 'https://example.invalid' })).status, 403);
  assert.equal((await send({ action: 'create', name: 'Blocked no token' }, { 'X-Bagit-Token': '' })).status, 403);
  assert.deepEqual((await load('/api/state')).repositories, []);

  const { id: repo } = await perform('create', { name: 'Workshop Notes' });
  const work = (...args) => execFileSync('git', ['-c', 'user.name=BaGIT test', '-c', 'user.email=test@example.invalid', ...args], {
    cwd: working, encoding: 'utf8', windowsHide: true,
  }).trim();
  work('init', '-b', 'main', '--template=');
  await writeFile(join(working, 'note.txt'), 'Hello\n');
  work('add', 'note.txt');
  work('commit', '-m', 'Add a note');
  await perform('publish', { repo, folder: working, source: 'HEAD' });
  work('switch', '-c', 'update');
  await writeFile(join(working, 'note.txt'), 'Hello\nLearn in public\n');
  work('add', 'note.txt');
  work('commit', '-m', 'Update the note');
  await perform('publish', { repo, folder: working, topic: 'update' });
  const { id: revision } = await perform('proposal', { repo, topic: 'update', title: 'Update notes' });
  const diff = await load(`/api/diff?repo=${repo}&revision=${revision}`);
  assert.match(diff.patch, /\+Learn in public/);
  const { id: comment } = await perform('comment', { repo, revision, text: 'Looks good', path: 'note.txt', line: 2 });
  await perform('reply', { repo, comment, text: 'Thanks!' });
  work('switch', 'main');
  work('merge', '--no-ff', 'update', '-m', 'Merge the update');
  await perform('merge', { repo, revision, folder: working });

  const view = await load(`/api/repository?id=${repo}`);
  assert.equal(view.name, 'Workshop Notes');
  assert.equal(view.role, 'Maintainer');
  assert.equal(view.refs.length, 2);
  assert.equal(view.reviews[0].comments[1].reply, comment);
  assert.deepEqual(view.reviews[0].mergedBy, [work('rev-parse', 'HEAD')]);
  const afterMergeDiff = await load(`/api/diff?repo=${repo}&revision=${revision}`);
  assert.equal(afterMergeDiff.patch, diff.patch);
  const { code } = await perform('invite', { repo });
  assert.match(code, /^bagit1\./);
  assert.equal((await perform('join', { code })).id, repo);
  assert.equal((await send({ action: 'peer', repo, peer: 'example.com' })).status, 400);

  const clone = join(folder, 'clone');
  await perform('clone', { repo, folder: clone });
  const content = execFileSync('git', ['show', 'HEAD:note.txt'], { cwd: clone, encoding: 'utf8', windowsHide: true });
  assert.equal(content, 'Hello\nLearn in public\n');
  const peer = await perform('serve', { repo, enable: true });
  assert.equal(peer.serving, true);
  const peerPort = `http://127.0.0.1:${peer.port}`;
  const published = await fetch(`${peerPort}/v1/repos/${repo}/events`);
  assert.equal((await published.text()).split('\n').length, 6);
  assert.equal((await fetch(`${peerPort}/api/state`)).status, 404);
  await perform('serve', { repo, enable: false });
  assert.equal((await fetch(`${peerPort}/v1/repos/${repo}/events`)).status, 404);
});
