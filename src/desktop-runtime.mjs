import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { Repository } from './model.mjs';
import { peerServer, sync } from './network.mjs';
import { ManagedTor } from './managed-tor.mjs';

const maxLogEntries = 150;
const defaults = {
  closeBehavior: 'tray', minimizeToTray: false, paused: false, pauseOnBattery: false,
  notifications: true, syncMinutes: 0, uploadKiB: 1024, maxConnections: 6,
  seedPort: 8787, socksPort: 9050, torMode: 'external', torExecutable: '', seeded: [],
};

function load(file, fallback) {
  try { return JSON.parse(readFileSync(file, 'utf8')); }
  catch { return fallback; }
}

function save(file, value) {
  const temp = `${file}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    renameSync(temp, file);
  } finally {
    if (existsSync(temp)) unlinkSync(temp);
  }
}

function validate(config) {
  const { closeBehavior, torMode, torExecutable, seedPort, socksPort, seeded } = config;
  if (!['tray', 'quit'].includes(closeBehavior) || !['external', 'managed'].includes(torMode)) throw new Error('Choose a close behavior and Tor mode');
  for (const name of ['minimizeToTray', 'paused', 'pauseOnBattery', 'notifications']) {
    if (typeof config[name] !== 'boolean') throw new Error('Invalid desktop preference');
  }
  for (const [name, minimum, maximum] of [
    ['seedPort', 1024, 65535], ['socksPort', 1024, 65535], ['syncMinutes', 0, 1440],
    ['uploadKiB', 64, 65_536], ['maxConnections', 1, 24],
  ]) {
    if (!Number.isInteger(config[name]) || config[name] < minimum || config[name] > maximum) {
      throw new Error(`Invalid ${name} setting`);
    }
  }
  if (seedPort === socksPort) throw new Error('Use different seed and SOCKS ports');
  if (typeof torExecutable !== 'string' || /[\r\n\0]/.test(torExecutable) || torExecutable.length > 2048
    || (torMode === 'managed' && (!isAbsolute(torExecutable) || /^[\\/]{2}/.test(torExecutable)
      || !/^tor(?:\.exe)?$/i.test(basename(torExecutable))))) {
    throw new Error('Enter an absolute local path to the Tor executable');
  }
  if (!Array.isArray(seeded) || seeded.length > 512 || seeded.some((id) => typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id))) {
    throw new Error('Invalid saved seed list');
  }
  return config;
}

export class DesktopRuntime {
  constructor({ directory = join(Repository.root(), '..', 'desktop'), onChange = () => {}, onAlert = () => {} } = {}) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.settingsFile = join(directory, 'settings.json');
    this.logFile = join(directory, 'activity.json');
    this.onChange = onChange;
    this.onAlert = onAlert;
    const stored = load(this.settingsFile, {});
    const allowed = Object.fromEntries(Object.entries(stored || {}).filter(([key]) => Object.hasOwn(defaults, key)));
    try { this.config = validate({ ...defaults, ...allowed }); }
    catch { this.config = { ...defaults }; }
    const activity = load(this.logFile, []);
    this.activity = Array.isArray(activity) ? activity.slice(-maxLogEntries) : [];
    this.torState = { phase: this.config.torMode === 'external' ? 'external' : 'stopped', progress: 0, onion: '' };
    this.tor = new ManagedTor(join(directory, 'tor'), (status) => this.torUpdated(status));
    this.online = new Set();
    this.bytes = 0;
    this.onBattery = false;
    this.suspended = false;
    this.stage = Promise.resolve();
    this.seedError = '';
    this.restartDelay = 10_000;
  }

  get paused() { return this.config.paused || this.suspended || (this.onBattery && this.config.pauseOnBattery); }

  state() {
    return { config: this.config, online: [...this.online], paused: this.paused, onBattery: this.onBattery,
      bytes: this.bytes, tor: this.torState, syncing: Boolean(this.activeSync), seedError: this.seedError, activity: [...this.activity].reverse() };
  }

  emit() { this.onChange({ closeBehavior: this.config.closeBehavior, minimizeToTray: this.config.minimizeToTray,
    paused: this.paused, userPaused: this.config.paused, online: this.online.size }); }

  log(text, level = 'info') {
    this.activity = [...this.activity.slice(-(maxLogEntries - 1)), { timestamp: new Date().toISOString(), text, level }];
    try { save(this.logFile, this.activity); }
    catch { /* Failure to save the activity history does not stop seeding. */ }
  }

  alert(title, detail) {
    if (!this.config.notifications) return;
    this.latestAlert = { id: (this.latestAlert?.id ?? 0) + 1, title, detail };
    this.onAlert({ title, detail });
  }

  serialize(run) {
    const next = this.stage.then(run);
    this.stage = next.catch(() => {});
    return next;
  }

  updateConfig(config) {
    const validated = validate(config);
    save(this.settingsFile, validated);
    this.config = validated;
  }

  start() {
    return this.serialize(async () => {
      if (this.closing) return;
      this.log('BaGIT desktop started.');
      this.startTor();
      await this.reconcile();
    });
  }

  settings(edit) {
    return this.serialize(async () => {
      const previous = this.config;
      const accepted = Object.fromEntries(Object.entries(edit).filter(([key]) => Object.hasOwn(defaults, key)
        && !['seeded', 'paused'].includes(key)));
      const next = validate({ ...previous, ...accepted });
      if (next.torMode === 'managed' && !statSync(next.torExecutable, { throwIfNoEntry: false })?.isFile()) {
        throw new Error('The selected Tor executable could not be found');
      }
      this.updateConfig(next);
      const seedChanged = ['maxConnections', 'uploadKiB', 'seedPort'].some((key) => previous[key] !== this.config[key]);
      const torChanged = ['torMode', 'torExecutable', 'socksPort', 'seedPort'].some((key) => previous[key] !== this.config[key]);
      if (torChanged) {
        this.activeSync?.abort();
        clearTimeout(this.restartTimer);
        this.restartTimer = null;
        this.restartDelay = 10_000;
        await this.tor.stop();
        this.startTor();
      }
      this.log('Desktop preferences saved.');
      await this.reconcile(seedChanged);
      return this.state();
    });
  }

  startTor() {
    if (this.closing) return;
    if (this.config.torMode === 'external') {
      this.torState = { phase: 'external', progress: 0, onion: '' };
      this.emit();
      return;
    }
    try { this.tor.start(this.config); }
    catch { this.torUpdated({ phase: 'failed', progress: 0, onion: '' }); }
  }

  torUpdated(status) {
    const previous = this.torState.phase;
    this.torState = status;
    if (status.phase === 'running') {
      this.restartDelay = 10_000;
      if (previous !== 'running') this.log('Managed Tor bootstrapped.');
    }
    if (!this.closing && ['exited', 'failed'].includes(status.phase)) {
      this.log('Managed Tor stopped unexpectedly. Check the executable and SOCKS port in Desktop settings.', 'warning');
      if (!this.restartTimer && this.restartDelay === 10_000) this.alert('Managed Tor stopped', status.phase === 'failed'
        ? 'Check the Tor executable in Desktop settings.' : 'BaGIT will retry. Check Desktop settings if it stays offline.');
      if (status.phase === 'exited' && this.config.torMode === 'managed') {
        clearTimeout(this.restartTimer);
        this.restartTimer = setTimeout(() => {
          this.restartTimer = null;
          void this.serialize(() => this.startTor());
        }, this.restartDelay);
        this.restartDelay = Math.min(this.restartDelay * 2, 300_000);
      }
    }
    this.emit();
  }

  setPower({ onBattery = this.onBattery, suspended = this.suspended }) {
    return this.serialize(async () => {
      if (onBattery === this.onBattery && suspended === this.suspended) return;
      this.onBattery = onBattery;
      this.suspended = suspended;
      await this.reconcile();
    });
  }

  setPaused(paused) {
    return this.serialize(async () => {
      if (this.config.paused !== paused) {
        this.updateConfig({ ...this.config, paused });
        this.log(paused ? 'Background seeding and sync paused.' : 'Background seeding and sync resumed.');
      }
      await this.reconcile();
    });
  }

  setSeed(id, enabled) {
    return this.serialize(async () => {
      const repo = new Repository(id);
      const seeded = new Set(this.config.seeded);
      if (enabled) seeded.add(id); else seeded.delete(id);
      this.updateConfig({ ...this.config, seeded: [...seeded] });
      this.log(`Repository ${repo.id.slice(0, 10)} ${enabled ? 'selected for' : 'removed from'} seeding.`);
      await this.reconcile(!enabled);
      return { serving: this.online.has(id), selected: enabled, port: this.config.seedPort };
    });
  }

  async stopSeed() {
    this.online.clear();
    const server = this.seeder;
    this.seeder = null;
    if (!server) return;
    await new Promise((done) => { server.close(done); server.closeAllConnections(); });
  }

  async reconcile(restart = false) {
    clearTimeout(this.syncTimer);
    this.seedError = '';
    const wanted = this.closing || this.paused ? [] : Repository.list().filter((id) => this.config.seeded.includes(id));
    if (this.closing || this.paused) this.activeSync?.abort();
    if (restart || !wanted.length) await this.stopSeed();
    if (wanted.length && !this.seeder) {
      const seeder = peerServer(this.online, { maxConnections: this.config.maxConnections,
        bytesPerSecond: this.config.uploadKiB * 1024, onBytes: (bytes) => { this.bytes += bytes; } });
      try {
        const listening = once(seeder, 'listening');
        seeder.listen(this.config.seedPort, '127.0.0.1');
        await listening;
        this.seeder = seeder;
        this.log(`Seed service listening on port ${this.config.seedPort}.`);
      } catch {
        this.seedError = `Could not open local seed port ${this.config.seedPort}.`;
        this.log(this.seedError, 'warning');
      }
    }
    if (this.seeder) {
      this.online.clear();
      for (const id of wanted) this.online.add(id);
    }
    this.schedule();
    this.emit();
  }

  schedule() {
    clearTimeout(this.syncTimer);
    if (this.paused || this.closing || !this.config.syncMinutes || !this.config.seeded.length || this.activeSync) return;
    this.syncTimer = setTimeout(async () => {
      for (const id of this.config.seeded) {
        if (this.activeSync || this.paused || this.closing) break;
        try {
          const repo = new Repository(id);
          if (repo.config.peers.length) await this.sync(repo, repo.config.peers);
        } catch { /* Repositories can be removed while BaGIT is running. */ }
      }
      this.schedule();
    }, this.config.syncMinutes * 60_000);
  }

  async sync(repo, peers) {
    if (this.closing) throw new Error('BaGIT is shutting down');
    if (this.activeSync) throw new Error('Another peer sync is running');
    const run = new AbortController();
    this.activeSync = run;
    this.emit();
    clearTimeout(this.syncTimer);
    const results = [];
    let requests = 0;
    let comments = 0;
    try {
      for (const peer of peers) {
        if (run.signal.aborted) break;
        try {
          const imported = await sync(repo, peer, {
            socksPort: this.config.socksPort, signal: run.signal, onEvent({ body }) {
              if (body.type === 'proposal') requests += 1;
              if (body.type === 'comment') comments += 1;
            },
          });
          results.push({ peer, imported });
          if (imported) this.log(`Imported ${imported} signed events for repository ${repo.id.slice(0, 10)}.`);
        } catch (error) {
          results.push({ peer, error: error.message });
          if (!run.signal.aborted) this.log(`Peer sync failed for repository ${repo.id.slice(0, 10)}.`, 'warning');
        }
      }
      if (!this.closing && (requests || comments)) {
        const detail = `${requests} pull request updates and ${comments} comments in ${repo.localName() || repo.id.slice(0, 10)}.`;
        this.log(detail);
        this.alert('BaGIT review activity', detail);
      }
      return results;
    } finally {
      this.activeSync = null;
      this.schedule();
      this.emit();
    }
  }

  stop() {
    this.closing = true;
    clearTimeout(this.syncTimer);
    clearTimeout(this.restartTimer);
    this.activeSync?.abort();
    return this.serialize(async () => {
      await Promise.all([this.stopSeed(), this.tor.stop()]);
      this.log('BaGIT desktop stopped.');
    });
  }
}
