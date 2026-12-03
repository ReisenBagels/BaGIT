import { spawn } from 'node:child_process';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as wait } from 'node:timers/promises';
import { onionHost } from './model.mjs';

const quote = (path) => JSON.stringify(path.replaceAll('\\', '/'));

async function requestShutdown(addressFile, cookieFile) {
  const address = /^PORT=127\.0\.0\.1:(\d+)$/m.exec(readFileSync(addressFile, 'utf8'));
  const cookie = readFileSync(cookieFile);
  if (!address || cookie.length !== 32) return;
  const socket = net.connect({ host: '127.0.0.1', port: Number(address[1]) });
  const lines = createInterface({ input: socket, crlfDelay: Infinity });
  const output = lines[Symbol.asyncIterator]();
  socket.on('error', () => {});
  const deadline = setTimeout(() => socket.destroy(), 1200);
  const receive = async () => (await output.next()).value || '';
  const nonce = randomBytes(32);
  try {
    socket.write(`AUTHCHALLENGE SAFECOOKIE ${nonce.toString('hex')}\r\n`);
    const challenge = /^250 AUTHCHALLENGE SERVERHASH=([0-9a-f]{64}) SERVERNONCE=([0-9a-f]{64})$/i.exec(await receive());
    if (!challenge) return;
    const proof = Buffer.concat([cookie, nonce, Buffer.from(challenge[2], 'hex')]);
    const hmac = (direction) => createHmac('sha256', `Tor safe cookie authentication ${direction} hash`).update(proof).digest();
    if (!timingSafeEqual(hmac('server-to-controller'), Buffer.from(challenge[1], 'hex'))) return;
    socket.write(`AUTHENTICATE ${hmac('controller-to-server').toString('hex')}\r\n`);
    if ((await receive()) !== '250 OK') return;
    socket.write('SIGNAL SHUTDOWN\r\n');
    await receive();
  } finally {
    clearTimeout(deadline);
    lines.close();
    socket.destroy();
  }
}

export class ManagedTor {
  constructor(directory, onStatus) {
    this.directory = directory;
    this.onStatus = onStatus;
    this.onionDirectory = join(directory, 'onion');
    this.child = null;
  }

  status(phase, progress = 0) {
    let onion = '';
    if (phase === 'running') {
      try { onion = onionHost(readFileSync(join(this.onionDirectory, 'hostname'), 'utf8').trim()); }
      catch { /* Tor may still be writing its onion-service files. */ }
    }
    this.onStatus({ phase, progress, onion });
  }

  start({ torExecutable, socksPort, seedPort }) {
    if (this.child) throw new Error('Managed Tor is already running');
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const nonce = randomBytes(8).toString('hex');
    const data = join(this.directory, 'data');
    const address = join(this.directory, `control-${nonce}.port`);
    const cookie = join(this.directory, `control-${nonce}.cookie`);
    const config = join(this.directory, 'torrc');
    writeFileSync(config, [
      `DataDirectory ${quote(data)}`,
      `SocksPort 127.0.0.1:${socksPort}`,
      `HiddenServiceDir ${quote(this.onionDirectory)}`,
      `HiddenServicePort 80 127.0.0.1:${seedPort}`,
      'ControlPort 127.0.0.1:auto',
      `ControlPortWriteToFile ${quote(address)}`,
      'CookieAuthentication 1',
      `CookieAuthFile ${quote(cookie)}`,
      `__OwningControllerProcess ${process.pid}`,
      'Log notice stdout',
      '',
    ].join('\n'), { mode: 0o600 });
    this.status('starting');
    const child = spawn(torExecutable, ['-f', config], {
      cwd: dirname(torExecutable), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    const run = { child, address, cookie, stopping: false };
    this.child = run;
    let reported = 0;
    const lines = createInterface({ input: child.stdout });
    lines.on('line', (line) => {
      const match = /Bootstrapped (\d{1,3})%/.exec(line);
      if (!match || run.stopping || Number(match[1]) === reported) return;
      reported = Number(match[1]);
      this.status(reported === 100 ? 'running' : 'starting', reported);
    });
    child.stderr.resume();
    child.on('error', () => { run.failed = true; });
    run.ended = new Promise((resolve) => child.once('close', () => {
      lines.close();
      for (const file of [address, cookie]) { try { unlinkSync(file); } catch { /* It may never have been created. */ } }
      if (this.child === run) this.child = null;
      this.status(run.stopping ? 'stopped' : run.failed ? 'failed' : 'exited');
      resolve();
    }));
  }

  async stop() {
    const run = this.child;
    if (!run) return;
    run.stopping = true;
    try { await requestShutdown(run.address, run.cookie); }
    catch { /* Tor may have exited or still be starting. */ }
    const ended = await Promise.race([run.ended.then(() => true), wait(700, false, { ref: false })]);
    if (ended) return;
    run.child.kill();
    if (await Promise.race([run.ended.then(() => true), wait(1000, false, { ref: false })])) return;
    run.child.kill('SIGKILL');
    await Promise.race([run.ended, wait(1000, undefined, { ref: false })]);
  }
}
