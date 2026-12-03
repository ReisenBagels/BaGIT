import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, Menu, Notification, Tray, dialog, nativeImage, powerMonitor, session } from 'electron/main';
import { daemonAction, ensureDaemon, readDaemon, stopDaemon } from '../src/daemon.mjs';
app.setName('BaGIT');
app.commandLine.appendSwitch('disable-background-networking');
if (process.platform === 'win32') app.setAppUserModelId('com.reisenbagels.bagit');

let tray;
let workspace;
let localSession;
let origin;
let service;
let attaching;
let refreshTimer;
let lastAlert;
let missedChecks = 0;
let quitting = false;
let exitCode = 0;
let status = { closeBehavior: 'tray', minimizeToTray: false, online: 0, paused: false, userPaused: false };
const notices = new Set();
const smokeTest = process.argv.includes('--smoke-test');

function trayImage() {
  const artwork = nativeImage.createFromPath(fileURLToPath(new URL('../packaging/tray.png', import.meta.url)));
  if (artwork.isEmpty()) throw new Error('BaGIT tray icon could not be loaded');
  const image = nativeImage.createEmpty();
  for (const scaleFactor of [1, 2, 3]) {
    const size = 16 * scaleFactor;
    image.addRepresentation({ scaleFactor, buffer: artwork.resize({ width: size, height: size, quality: 'best' }).toPNG() });
  }
  return image;
}

function sameOrigin(url) {
  try { return Boolean(origin) && new URL(url).origin === origin; }
  catch { return false; }
}

function hideWorkspace() {
  if (workspace && !workspace.isDestroyed()) workspace.destroy();
  app.dock?.hide();
}

function openWorkspace(section = '') {
  if (!origin || quitting) return;
  if (workspace && !workspace.isDestroyed()) {
    if (section) void workspace.loadURL(`${origin}/#${section}`).catch(() => {});
    workspace.restore();
    workspace.show();
    workspace.focus();
    return;
  }
  void app.dock?.show();
  const win = new BrowserWindow({ title: 'BaGIT', width: 1150, height: 790, minWidth: 390, minHeight: 480,
    icon: fileURLToPath(new URL('../packaging/icon.png', import.meta.url)),
    show: false, backgroundColor: '#f5f7f5', webPreferences: {
      session: localSession, sandbox: true, contextIsolation: true, nodeIntegration: false, devTools: false,
    } });
  workspace = win;
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, url) => { if (!sameOrigin(url)) event.preventDefault(); });
  win.webContents.on('will-redirect', (event, url) => { if (!sameOrigin(url)) event.preventDefault(); });
  win.on('close', (event) => {
    if (!quitting && status.closeBehavior === 'tray') {
      event.preventDefault();
      setImmediate(hideWorkspace);
    } else if (!quitting) {
      event.preventDefault();
      app.quit();
    }
  });
  win.on('minimize', () => { if (status.minimizeToTray) setImmediate(hideWorkspace); });
  win.on('closed', () => { if (workspace === win) workspace = null; updateTray(); });
  win.once('ready-to-show', () => { if (!smokeTest && !quitting && !win.isDestroyed()) win.show(); });
  void win.loadURL(`${origin}/${section ? `#${section}` : ''}`).catch(() => {});
  updateTray();
  return win;
}

async function showWorkspace(section = '') {
  if (quitting || !tray) return;
  try {
    if (!service) await attachDaemon();
    return openWorkspace(section);
  } catch (error) { dialog.showErrorBox('Unable to open BaGIT', error.message); }
}

function updateTray() {
  if (!tray || tray.isDestroyed()) return;
  const summary = !service ? 'Daemon stopped' : status.paused ? 'Seeding paused'
    : `Seeding ${status.online} ${status.online === 1 ? 'repository' : 'repositories'}`;
  tray.setToolTip(`BaGIT · ${summary}`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: summary, enabled: false },
    { type: 'separator' },
    { label: 'Open BaGIT', click: () => { void showWorkspace(); } },
    { label: 'Hide to tray', enabled: Boolean(workspace), click: hideWorkspace },
    { label: status.userPaused ? 'Resume background activity' : 'Pause background activity',
      enabled: Boolean(service), click: () => { void command('desktop-pause', { paused: !status.userPaused }); } },
    { label: 'Desktop settings', click: () => { void showWorkspace('desktop'); } },
    { label: 'Activity log', click: () => { void showWorkspace('activity'); } },
    { type: 'separator' },
    { label: 'Quit BaGIT', click: () => app.quit() },
  ]));
}

function notification({ title, detail }) {
  if (quitting || !Notification.isSupported()) return;
  const note = new Notification({ title, body: detail, silent: true });
  notices.add(note);
  note.once('click', () => openWorkspace('activity'));
  note.once('close', () => notices.delete(note));
  note.once('failed', () => notices.delete(note));
  setTimeout(() => notices.delete(note), 60_000).unref();
  note.show();
}

async function command(action, data) {
  if (!service) return;
  try {
    await daemonAction(service, action, data);
    await refreshStatus();
  } catch (error) { notification({ title: 'BaGIT daemon', detail: error.message }); }
}

async function refreshStatus() {
  if (quitting || !service) return;
  const previous = service;
  const current = await readDaemon();
  if (quitting || service?.id !== previous.id) return;
  if (!current || current.id !== previous.id) {
    missedChecks += 1;
    if (missedChecks >= 3) {
      service = null;
      origin = null;
      hideWorkspace();
    }
    return;
  }
  missedChecks = 0;
  service = current;
  status = current;
  if (current.alert && lastAlert !== current.alert.id) {
    lastAlert = current.alert.id;
    notification(current.alert);
  }
  updateTray();
}

function setPower(change) { void command('daemon-power', change); }

function attachDaemon() {
  if (attaching) return attaching;
  attaching = ensureDaemon(0, { executable: process.execPath, electron: true }).then((current) => {
    service = current;
    status = current;
    origin = current.origin;
    lastAlert = current.alert?.id;
    missedChecks = 0;
    setPower({ onBattery: powerMonitor.isOnBatteryPower() });
  }).finally(() => { attaching = null; });
  return attaching;
}

function stopApp() {
  if (quitting) return;
  quitting = true;
  clearInterval(refreshTimer);
  tray?.destroy();
  if (!service) { app.exit(exitCode); return; }
  void readDaemon().then(async (current) => {
    if (current?.id === service.id) await stopDaemon(current);
  }).then(() => app.exit(exitCode)).catch((error) => {
    if (smokeTest) console.error(error.message);
    else dialog.showErrorBox('BaGIT daemon', error.message);
    app.exit(1);
  });
}

async function verifyDesktop(win) {
  try {
    if (!win || !tray || tray.isDestroyed()) throw new Error('Desktop controls did not start');
    await once(win.webContents, 'did-finish-load');
    const closed = once(win, 'closed');
    win.close();
    await closed;
    const response = await fetch(`${origin}/api/state`);
    if (!response.ok || !(await response.json()).desktop || workspace) throw new Error('Workspace service did not survive window close');
    console.log('BaGIT tray and background workspace verified');
  } catch (error) {
    console.error(error.message);
    exitCode = 1;
  } finally { app.quit(); }
}

async function startApp() {
  localSession = session.fromPartition('bagit-workspace');
  localSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  localSession.setPermissionCheckHandler(() => false);
  localSession.on('will-download', (event) => event.preventDefault());
  localSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, ({ url }, callback) => callback({ cancel: !sameOrigin(url) }));
  await localSession.setProxy({ mode: 'direct' });

  Menu.setApplicationMenu(process.platform === 'darwin' ? Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }]) : null);

  tray = new Tray(trayImage());
  tray.on('double-click', () => { void showWorkspace(); });
  if (process.platform === 'win32') tray.on('click', () => { void showWorkspace(); });
  updateTray();
  await attachDaemon();
  refreshTimer = setInterval(() => { void refreshStatus(); }, 4000);
  const win = openWorkspace();
  if (smokeTest) void verifyDesktop(win);
  powerMonitor.on('on-ac', () => setPower({ onBattery: false }));
  powerMonitor.on('on-battery', () => setPower({ onBattery: true }));
  powerMonitor.on('suspend', () => setPower({ suspended: true }));
  powerMonitor.on('resume', () => setPower({ suspended: false, onBattery: powerMonitor.isOnBatteryPower() }));
  powerMonitor.on('shutdown', () => app.quit());
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { void showWorkspace(); });
  app.on('activate', () => { void showWorkspace(); });
  app.on('window-all-closed', () => {});
  app.on('before-quit', (event) => { event.preventDefault(); stopApp(); });
  void app.whenReady().then(startApp).catch((error) => {
    exitCode = 1;
    if (smokeTest) console.error(error.message);
    else dialog.showErrorBox('Unable to start BaGIT', error.message);
    app.quit();
  });
}
