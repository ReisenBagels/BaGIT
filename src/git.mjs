import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_BUNDLE = 16 * 1024 * 1024;

export function git(args, { cwd, gitDir, bagitRemote = false } = {}) {
  // Keep network transports and global helpers out of Git subprocesses.
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !key.toUpperCase().startsWith('GIT_')));
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_SYSTEM: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_ALLOW_PROTOCOL: bagitRemote ? 'bagit' : '',
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
  });
  if (gitDir) env.GIT_DIR = gitDir;
  if (bagitRemote) {
    const pathName = Object.keys(env).find((key) => key.toUpperCase() === 'PATH') || 'PATH';
    env[pathName] = `${fileURLToPath(new URL('..', import.meta.url))}${delimiter}${env[pathName] || ''}`;
    env.BAGIT_JS_RUNTIME = process.execPath;
  }
  const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, env, encoding: 'utf8', windowsHide: true, timeout: 60_000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr.trim() || `git ${args[0]} failed`);
  return result.stdout.trim();
}

function withTemporaryRepo(format, action) {
  const folder = mkdtempSync(join(tmpdir(), 'bagit-git-'));
  const gitDir = join(folder, 'repo.git');
  try {
    git(['init', '--bare', `--object-format=${format}`, '--template=', gitDir]);
    return action(folder, gitDir);
  } finally {
    const packs = join(gitDir, 'objects', 'pack');
    if (process.platform === 'win32' && existsSync(packs)) {
      // Git marks its pack files read-only. Clear that attribute only in the disposable repository.
      for (const file of readdirSync(packs, { withFileTypes: true })) {
        if (file.isFile() && /^pack-[a-f0-9]{40}\.(pack|idx|rev|keep|bitmap)$/.test(file.name)) {
          chmodSync(join(packs, file.name), 0o600);
        }
      }
    }
    rmSync(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 75 });
  }
}

export function createBundle(source, options) {
  const oid = git(['rev-parse', '--verify', '--end-of-options', `${source}^{commit}`], options);
  if (oid.length !== 40) throw new Error('BaGIT v1 supports SHA-1 Git repositories');
  const objects = git(['rev-parse', '--path-format=absolute', '--git-path', 'objects'], options);
  return withTemporaryRepo('sha1', (folder, gitDir) => {
    writeFileSync(join(gitDir, 'objects', 'info', 'alternates'), `${objects.replaceAll('\\', '/')}\n`);
    git(['update-ref', 'refs/heads/snapshot', oid], { gitDir });
    const file = join(folder, 'snapshot.bundle');
    git(['bundle', 'create', file, 'refs/heads/snapshot'], { gitDir });
    return { oid, bytes: readBundle(file) };
  });
}

function readBundle(file) {
  if (statSync(file).size > MAX_BUNDLE) throw new Error('Snapshot exceeds the 16 MiB prototype limit');
  return readFileSync(file);
}

export function verifyBundle(bytes, oid, ancestors) {
  if (bytes.length > MAX_BUNDLE) throw new Error('Snapshot exceeds the 16 MiB prototype limit');
  withTemporaryRepo('sha1', (folder, gitDir) => {
    const file = join(folder, 'snapshot.bundle');
    writeFileSync(file, bytes);
    const options = { gitDir };
    if (git(['bundle', 'list-heads', file], options) !== `${oid} refs/heads/snapshot`) {
      throw new Error('Snapshot does not match its signed commit');
    }
    git(['-c', 'transfer.fsckObjects=true', 'bundle', 'unbundle', file], options);
    git(['fsck', '--strict', '--no-reflogs', oid], options);
    if (git(['cat-file', '-t', oid], options) !== 'commit') throw new Error('Snapshot must name a commit');
    for (const ancestor of ancestors) {
      try {
        git(['merge-base', '--is-ancestor', ancestor, oid], options);
      } catch {
        throw new Error(`Snapshot must include ancestor ${ancestor}`);
      }
    }
  });
}

export function snapshotDiff(base, topic) {
  return withTemporaryRepo('sha1', (_folder, gitDir) => {
    const options = { gitDir };
    for (const bundle of new Set([base.path, topic.path])) {
      git(['bundle', 'unbundle', bundle], options);
    }
    const ancestor = git(['merge-base', base.commit, topic.commit], options);
    const patch = git(['diff', '--no-ext-diff', '--no-textconv', '--no-color', ancestor, topic.commit, '--'], options);
    return { patch: patch.slice(0, 48_000), truncated: patch.length > 48_000 };
  });
}
