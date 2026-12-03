const main = document.querySelector('#content');
const dialog = document.querySelector('#dialog');
const notices = document.querySelector('#notices');
const state = { token: '', repos: [], repo: null, screen: 'home', tab: 'overview', revision: '', diff: null, sync: [] };
const short = (id) => id.slice(0, 10);
const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char]);

function button(label, action, style = 'secondary', id = '', glyph = '') {
  return `<button type="button" class="button ${style}" data-action="${action}" data-id="${escape(id)}">${glyph ? `<span class="glyph" aria-hidden="true">${glyph}</span>` : ''}${label}</button>`;
}

function status(label, kind = '') { return `<span class="pill ${kind}">${label}</span>`; }

function empty(symbol, title, text, actions = '') {
  return `<div class="panel empty"><span class="empty-symbol" aria-hidden="true">${symbol}</span><h3>${title}</h3><p class="muted">${text}</p>${actions ? `<div class="actions">${actions}</div>` : ''}</div>`;
}

async function request(path, action) {
  const response = await fetch(path, action ? { method: 'POST', headers: {
    'Content-Type': 'application/json', 'X-Bagit-Token': state.token,
  }, body: JSON.stringify(action) } : undefined);
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'Workspace request failed');
  return result;
}

function act(action, data = {}) { return request('/api/action', { repo: state.repo?.id, action, ...data }); }

function notify(message, error = false) {
  const item = document.createElement('div');
  item.className = `notice${error ? ' error' : ''}`;
  item.textContent = message;
  notices.replaceChildren(item);
  window.setTimeout(() => item.remove(), error ? 8000 : 4500);
}

const repoPath = (id) => `/api/repository?id=${encodeURIComponent(id)}`;

async function refresh(selected = state.screen === 'repo' ? state.repo?.id : null) {
  const data = await request('/api/state');
  Object.assign(state, { token: data.token, repos: data.repositories, socks: data.socksOpen,
    socksPort: data.socksPort, seedPort: data.seedPort, desktop: data.desktop });
  if (selected && state.screen === 'repo') state.repo = await request(repoPath(selected));
  render();
}

function navButton(label, action, active, symbol, id = '') {
  return `<button type="button" class="nav-link${active ? ' active' : ''}" ${active ? 'aria-current="page"' : ''} data-action="${action}" data-id="${escape(id)}"><span class="glyph" aria-hidden="true">${symbol}</span><span>${escape(label)}</span></button>`;
}

function render() {
  const { screen, repo } = state;
  const headings = { network: 'Network', desktop: 'Desktop settings', activity: 'Activity log', repo: repo?.name };
  document.querySelector('#navigation').innerHTML = `
    <p class="nav-label">Workspace</p>
    ${navButton('Overview', 'home', screen === 'home', '▦')}
    ${navButton('Network', 'network', screen === 'network', '◎')}
    ${state.desktop ? `${navButton('Desktop settings', 'desktop', screen === 'desktop', '⚙')}
    ${navButton('Activity log', 'activity', screen === 'activity', '≡')}` : ''}
    <p class="nav-label">Repositories</p>
    ${state.repos.map(({ id, name }) => navButton(name, 'open', screen === 'repo' && repo?.id === id, '▱', id)).join('') || '<p class="nav-empty">No repositories yet</p>'}`;
  document.querySelector('#connection').innerHTML = `<span class="signal${state.socks ? ' ready' : ''}"></span><span><strong>${state.socks ? 'Tor port listening' : 'Tor port unavailable'}</strong><small>SOCKS · 127.0.0.1:${state.socksPort}</small></span>`;
  document.querySelector('#breadcrumb').innerHTML = `Workspace${headings[screen] ? ` <span aria-hidden="true">/</span> <strong>${escape(headings[screen])}</strong>` : ''}`;
  const screens = { home, network, desktop: desktopSettings, activity, repo: repository };
  main.innerHTML = screens[screen]();
  drawHero();
}

function home() {
  const list = state.repos.map(({ id, name, role }) => `<button type="button" class="repo-row" data-action="open" data-id="${escape(id)}">
    <span class="row-symbol" aria-hidden="true">▱</span><span class="row-main"><strong>${escape(name)}</strong><small>${short(id)}</small></span>${status(role, role === 'Maintainer' ? '' : 'neutral')}</button>`).join('');
  return `<section class="hero" aria-labelledby="home-title"><canvas aria-hidden="true"></canvas><div class="hero-content">
    <div class="hero-tag">BaGIT workspace</div><h1 id="home-title">Your repositories</h1>
    <p>Publish and review Git projects with peers over Tor.</p>
    <div class="actions">${button('Create repository', 'create', 'primary', '', '+')}${button('Join with a code', 'join', 'secondary')}</div></div></section>
    <div class="section-top"><h2>Local repositories</h2><span class="count">${state.repos.length} ${state.repos.length === 1 ? 'REPOSITORY' : 'REPOSITORIES'}</span></div>
    ${list ? `<div class="panel">${list}</div>` : empty('▱', 'No repositories yet', 'Create an identity for a Git project or join a repository with a BaGIT share code.')}
    <div class="section-top"><h2>Get started</h2></div><div class="guide-grid">
      <section class="panel guide"><h3>Publish a Git branch</h3><p>Choose a local Git folder and the branch or commit you want to share.</p></section>
      <section class="panel guide"><h3>Sync with an onion peer</h3><p>Pull verified snapshots and review activity from a peer that serves the repository.</p>${button('Open network settings', 'network', 'secondary small')}</section>
    </div>`;
}

function network() {
  return `<div class="page-heading"><div><h1>Network</h1><p class="muted">Configure the Tor daemon for this workspace.</p></div>${button('Check connection', 'reload')}</div>
    <div class="guide-grid"><section class="panel guide"><h2>Tor SOCKS port</h2><p>${state.socks ? 'The loopback port is accepting connections.' : 'Start your Tor daemon and confirm its SOCKS port.'}</p><pre><code>SocksPort 127.0.0.1:${state.socksPort}</code></pre><p>Set <code>BAGIT_SOCKS_PORT</code> before starting BaGIT if your daemon uses a different port.</p></section>
    <section class="panel guide"><h2>Serve an onion peer</h2><p>Point a Tor onion service at the local peer port. Use the onion hostname from Tor when you generate a share code.</p><pre><code>HiddenServiceDir &lt;private absolute directory&gt;\nHiddenServicePort 80 127.0.0.1:${state.seedPort}</code></pre><p>Start serving from the repository’s Peers tab.</p></section></div>`;
}

function toggle(label, name, checked, help) {
  return `<label class="switch-row"><span><strong>${label}</strong><small>${help}</small></span><input type="checkbox" name="${name}" ${checked ? 'checked' : ''}></label>`;
}

function settingSelect(label, name, options, current) {
  return `<label class="field">${label}<select name="${name}">${options.map(([value, name]) => `<option value="${value}" ${current === value ? 'selected' : ''}>${name}</option>`).join('')}</select></label>`;
}

function quantity(label, name, current, min, max, help) {
  return `<label class="field">${label}<input type="number" name="${name}" value="${current}" min="${min}" max="${max}" required><span>${help}</span></label>`;
}

function formatBytes(count) {
  if (count < 1024) return `${count} B`;
  if (count < 1024 * 1024) return `${Math.round(count / 1024)} KiB`;
  return `${(count / (1024 * 1024)).toFixed(1)} MiB`;
}

function desktopSettings() {
  const { config, online, paused, onBattery, bytes, tor, seedError } = state.desktop;
  const torLabel = { external: 'External Tor', starting: `Starting Tor · ${tor.progress}%`, running: 'Managed Tor ready',
    stopped: 'Managed Tor stopped', exited: 'Managed Tor disconnected', failed: 'Managed Tor failed' };
  const seedLabel = paused ? 'Background activity paused' : `${online.length} ${online.length === 1 ? 'repository' : 'repositories'} serving`;
  return `<div class="page-heading"><div><h1>Desktop settings</h1><p class="muted">Control BaGIT’s tray, Tor daemon, and resource usage.</p></div>
    <div class="actions">${button('Refresh status', 'reload')}${button(config.paused ? 'Resume background activity' : 'Pause background activity', 'desktop-pause', 'secondary')}</div></div>
    <div class="panel guide desktop-summary"><div class="actions">${status(seedLabel, paused ? 'warning' : '')}${status(torLabel[tor.phase] || 'Tor status unavailable', tor.phase === 'running' ? '' : 'neutral')}${onBattery ? status('On battery', 'neutral') : ''}</div>
    <p>${formatBytes(bytes)} uploaded this session</p>${tor.onion ? `<p><code>${escape(tor.onion)}</code></p>` : ''}${seedError ? `<p class="form-error">${escape(seedError)}</p>` : ''}</div>
    <form id="desktop-settings" class="desktop-form"><div class="guide-grid">
      <section class="panel guide"><h2>Window and alerts</h2>
        ${settingSelect('When the window closes', 'closeBehavior', [['tray', 'Keep running in the tray'], ['quit', 'Quit BaGIT and stop its services']], config.closeBehavior)}
        ${toggle('Minimize to tray', 'minimizeToTray', config.minimizeToTray, 'Release the workspace window while BaGIT runs in the background.')}
        ${toggle('Desktop notifications', 'notifications', config.notifications, 'Show alerts for incoming pull request activity, comments, and managed Tor outages.')}
      </section>
      <section class="panel guide"><h2>Background performance</h2>
        ${quantity('Upload limit (KiB/s)', 'uploadKiB', config.uploadKiB, 64, 65536, 'Shared by all active uploads.')}
        ${quantity('Concurrent peer connections', 'maxConnections', config.maxConnections, 1, 24, 'Caps the number of active peer connections.')}
        ${quantity('Check for updates every (minutes)', 'syncMinutes', config.syncMinutes, 0, 1440, 'Syncs selected seed repositories. Use 0 for manual sync.')}
        ${toggle('Pause on battery', 'pauseOnBattery', config.pauseOnBattery, 'Pause serving and scheduled sync while the computer is on battery.')}
      </section>
      <section class="panel guide"><h2>Tor and peer ports</h2>
        ${settingSelect('Tor mode', 'torMode', [['external', 'Use an existing Tor daemon'], ['managed', 'Run Tor with BaGIT']], config.torMode)}
        ${field('Tor executable path', 'torExecutable', { optional: true, initial: config.torExecutable, maxlength: 2048,
          help: 'For managed mode, use an installed tor or tor.exe. BaGIT keeps its own onion identity and Tor data.' })}
        ${quantity('Tor SOCKS port', 'socksPort', config.socksPort, 1024, 65535, 'Local port used for outgoing onion connections.')}
        ${quantity('Seed port', 'seedPort', config.seedPort, 1024, 65535, 'Point an external Tor onion service at this port.')}
      </section>
    </div><p class="form-error" role="alert" hidden></p><div class="actions settings-actions"><button type="submit" class="button primary">Save desktop settings</button></div></form>`;
}

function activity() {
  const rows = state.desktop.activity.map(({ timestamp, text, level }) => {
    const time = new Date(timestamp);
    const display = Number.isNaN(time.getTime()) ? '' : time.toLocaleString();
    return `<div class="record"><span class="row-symbol" aria-hidden="true">${level === 'warning' ? '!' : '·'}</span><div class="row-main"><strong>${escape(text)}</strong><small>${escape(display)}</small></div>${level === 'warning' ? status('Warning', 'warning') : ''}</div>`;
  }).join('');
  return `<div class="page-heading"><div><h1>Activity log</h1><p class="muted">Recent activity recorded by this BaGIT installation.</p></div>${button('Refresh log', 'reload')}</div>
    ${rows ? `<div class="panel">${rows}</div>` : empty('≡', 'No activity yet', 'Desktop events will appear here as you work.')}`;
}

function branchName(ref) { return ref.startsWith('refs/heads/people/') ? ref.split('/').at(-1) : ref.slice('refs/heads/'.length); }

function reviewHeads() {
  const superseded = new Set(state.repo.reviews.map(({ previous }) => previous));
  return state.repo.reviews.filter(({ id }) => !superseded.has(id)).reverse();
}

function repository() {
  const { repo, tab, revision } = state;
  const tabs = [['overview', 'Overview'], ['branches', 'Branches'], ['reviews', 'Pull requests'], ['peers', 'Peers']];
  const sections = { overview, branches, reviews: revision ? revisionPage : reviews, peers };
  return `<div class="page-heading"><div><h1>${escape(repo.name)}</h1><p class="muted">${status(repo.role)} <code title="${repo.id}">${short(repo.id)}</code></p></div>
    <div class="actions">${button('Share code', 'invite')}${button('Publish branch', 'publish', 'primary', '', '+')}</div></div>
    <nav class="tabs" aria-label="Repository sections">${tabs.map(([id, label]) => `<button type="button" class="tab${tab === id ? ' active' : ''}" ${tab === id ? 'aria-current="page"' : ''} data-action="tab" data-id="${id}">${label}</button>`).join('')}</nav>
    ${sections[tab]()}`;
}

function overview() {
  const { repo } = state;
  const mainBranch = repo.refs.find(({ ref }) => ref === 'refs/heads/main');
  const stats = [['Branches', repo.refs.length, 'branches'], ['Open pull requests', reviewHeads().filter(({ mergedBy }) => !mergedBy.length).length, 'reviews'], ['Saved peers', repo.peers.length, 'peers']];
  return `<div class="stats">${stats.map(([label, count, tab]) => `<button type="button" class="stat" data-action="tab" data-id="${tab}"><strong>${count}</strong><span>${label}</span></button>`).join('')}</div>
    <div class="section-top"><h2>Repository activity</h2>${button('Rename locally', 'rename', 'ghost small')}</div>
    ${repo.refs.length ? `<div class="panel"><div class="record"><span class="row-symbol" aria-hidden="true">⑂</span><div class="row-main"><strong>${mainBranch ? 'Default branch' : 'No main branch yet'}</strong><small>${mainBranch ? mainBranch.tips.map(({ commit }) => short(commit)).join(' · ') : `${repo.refs.length} topic branches`}</small></div>${mainBranch?.tips.length > 1 ? status('Conflict', 'warning') : mainBranch ? status('main') : ''}</div>
      <div class="record"><span class="row-symbol" aria-hidden="true">◉</span><div class="row-main"><strong>Verified local events</strong><small>${repo.events} signed updates and reviews</small></div>${mainBranch?.tips.length === 1 ? button('Clone local copy', 'clone', 'secondary small') : ''}</div></div>` :
    empty('⑂', 'No published branches', repo.role === 'Maintainer' ? 'Publish the first branch from a local Git repository.' : 'Sync from an onion peer to download a verified snapshot.', repo.role === 'Maintainer' ? button('Publish a branch', 'publish', 'primary') : button('Open peers', 'tab', 'secondary', 'peers'))}`;
}

function branches() {
  const rows = state.repo.refs.map(({ ref, tips, own }) => `<div class="record"><span class="row-symbol" aria-hidden="true">⑂</span><div class="row-main"><strong>${escape(branchName(ref))}</strong><small>${escape(tips.map(({ commit }) => short(commit)).join(' · '))}${ref.startsWith('refs/heads/people/') ? ` · ${escape(short(ref.split('/')[3]))}` : ''}</small></div>
    ${tips.length > 1 ? status('Conflict', 'warning') : own && ref !== 'refs/heads/main' ? button('Open pull request', 'proposal', 'secondary small', branchName(ref)) : ref === 'refs/heads/main' ? status('Default') : ''}</div>`).join('');
  return `<div class="section-top"><h2>Branches</h2><span class="count">${state.repo.refs.length} LOCAL</span></div>${rows ? `<div class="panel">${rows}</div>` : empty('⑂', 'No branches here yet', 'Publish a branch or sync one from a peer.', button('Publish branch', 'publish', 'primary'))}`;
}

function reviews() {
  const heads = reviewHeads();
  const ownTopic = state.repo.refs.some(({ own, ref, tips }) => own && ref !== 'refs/heads/main' && tips.length === 1);
  const rows = heads.map((revision) => `<button class="record" type="button" data-action="revision" data-id="${revision.id}">
    <span class="row-symbol" aria-hidden="true">◫</span><span class="row-main"><strong>${escape(revision.title)}</strong><small>${escape(branchName(revision.branch))} · ${short(revision.commit)} · ${revision.comments.length} ${revision.comments.length === 1 ? 'comment' : 'comments'}</small></span>${status(revision.mergedBy.length ? 'Merged' : 'Open', revision.mergedBy.length ? 'neutral' : '')}</button>`).join('');
  return `<div class="section-top"><h2>Pull requests</h2>${ownTopic ? button('New pull request', 'proposal', 'secondary', '', '+') : ''}</div>
    ${rows ? `<div class="panel">${rows}</div>` : empty('◫', 'No pull requests yet', 'Publish a topic branch to propose a change. Peer reviews appear here after syncing.', ownTopic ? button('Open pull request', 'proposal', 'primary') : button('View branches', 'tab', 'secondary', 'branches'))}`;
}

function peers() {
  const results = new Map(state.sync.map(({ peer, ...result }) => [peer, result]));
  const rows = state.repo.peers.map((peer) => {
    const result = results.get(peer);
    return `<div class="record peer"><span class="row-symbol" aria-hidden="true">◎</span><div class="row-main"><strong>Onion peer</strong><code>${escape(peer)}</code>${result ? `<p class="result">${result.error ? escape(result.error) : `${result.imported} new ${result.imported === 1 ? 'event' : 'events'}`}</p>` : ''}</div>${button('Sync', 'sync', 'secondary small', peer)}</div>`;
  }).join('');
  return `<div class="section-top"><h2>Saved onion peers</h2><div class="actions">${button('Add peer', 'peer')}${state.repo.peers.length ? button('Sync all', 'sync', 'primary', '', '⟳') : ''}</div></div>
    ${rows ? `<div class="panel">${rows}</div>` : empty('◎', 'No onion peers saved', 'Add an onion address or join with a share code that includes a peer.')}
    <div class="section-top"><h2>Serve this repository</h2>${status(state.repo.served ? 'Serving locally' : state.repo.selected ? 'Seeding paused' : 'Inactive', state.repo.served ? '' : 'neutral')}</div>
    <section class="panel guide"><h3>Local peer port ${state.seedPort}</h3><p>${state.desktop ? 'Selected repositories stay available while BaGIT runs in the tray.' : 'Peers can pull the repository when your Tor onion service points at this port.'}</p>${button(state.repo.selected ? 'Stop serving' : 'Start serving', 'serve', state.repo.selected ? 'secondary' : 'primary')}</section>`;
}

function revisionPage() {
  const revision = state.repo.reviews.find(({ id }) => id === state.revision);
  if (!revision) return reviews();
  const related = state.repo.reviews.filter(({ pullRequest }) => pullRequest === revision.pullRequest);
  const current = reviewHeads().some(({ id }) => id === revision.id);
  const own = state.repo.refs.some(({ own, ref }) => own && ref === revision.branch);
  const comments = revision.comments.map((comment) => `<article class="comment${comment.reply ? ' reply' : ''}"><div class="comment-meta"><strong>${comment.author === state.repo.own ? 'You' : `Peer ${short(comment.author)}`}</strong>${comment.path ? `<code>${escape(comment.path)}:${comment.line}</code>` : ''}${comment.reply ? '<span class="muted">Reply</span>' : ''}</div><p>${escape(comment.text)}</p>${button('Reply', 'reply', 'ghost small', comment.id)}</article>`).join('');
  const diff = state.diff?.id === revision.id ? state.diff : null;
  return `<div class="review-heading">${button('All pull requests', 'tab', 'ghost small', 'reviews')}<h2>${escape(revision.title)}</h2>
    <p class="muted">${status(revision.mergedBy.length ? 'Merged' : 'Open')} <code>${escape(branchName(revision.branch))} · ${short(revision.commit)}</code></p></div>
    <div class="panel"><section class="review-content"><div class="actions">${button('Show changes', 'diff', 'secondary', revision.id)}${current && own ? button('Publish revision', 'revise', 'secondary', revision.pullRequest) : ''}${current && !revision.mergedBy.length && state.repo.role === 'Maintainer' ? button('Record merge', 'merge', 'secondary', revision.id) : ''}</div>
    ${related.length > 1 ? `<div class="result actions"><span>Revisions</span>${related.map(({ id, commit }) => id === revision.id ? status(short(commit)) : button(short(commit), 'revision', 'ghost small', id)).join('')}</div>` : ''}
    ${diff ? `<div class="diff-header">${diff.error ? `<p class="form-error">${escape(diff.error)}</p>` : diff.patch ? `<pre tabindex="0" aria-label="Git diff">${diff.patch.split('\n').map((line) => `<span class="${line.startsWith('+') ? 'add' : line.startsWith('-') ? 'remove' : line.startsWith('@@') ? 'context' : ''}">${escape(line)}</span>`).join('\n')}</pre>${diff.truncated ? '<p class="result">Preview truncated.</p>' : ''}` : '<p class="muted">No changes from the common ancestor.</p>'}</div>` : ''}</section>
    <section class="review-content"><div class="actions"><h3>Discussion</h3>${button('Add comment', 'comment', 'secondary small', revision.id)}</div>${comments || '<p class="result">No comments on this revision.</p>'}</section></div>`;
}

function drawHero() {
  const canvas = main.querySelector('canvas');
  if (!canvas) return;
  const bounds = canvas.getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = bounds.width * dpr;
  canvas.height = bounds.height * dpr;
  const ctx = canvas.getContext('2d');
  if (!ctx || !bounds.width || !bounds.height) return;
  ctx.scale(canvas.width / 430, canvas.height / 246);
  for (let x = 4; x < 430; x += 18) {
    for (let y = 5; y < 246; y += 18) { ctx.fillStyle = '#a7e0ba29'; ctx.fillRect(x, y, 1.3, 1.3); }
  }
  const points = [[123, 72], [180, 129], [248, 70], [306, 126], [260, 183], [372, 71], [374, 173], [141, 191]];
  const edges = [[0, 1], [1, 2], [2, 3], [1, 4], [3, 4], [3, 5], [3, 6], [6, 4], [1, 7], [4, 7]];
  for (const radius of [45, 70, 107, 140]) {
    ctx.strokeStyle = '#91d9a334'; ctx.setLineDash([3, 6]);
    ctx.beginPath(); ctx.arc(274, 124, radius, 0, 2 * Math.PI); ctx.stroke();
  }
  ctx.setLineDash([]);
  for (const [from, to] of edges) {
    ctx.strokeStyle = '#a3dcb58c'; ctx.lineWidth = 1.1;
    ctx.beginPath(); ctx.moveTo(...points[from]); ctx.lineTo(...points[to]); ctx.stroke();
  }
  points.forEach(([x, y], index) => {
    ctx.fillStyle = index === 3 ? '#bcf3c5' : '#6aa184';
    ctx.beginPath(); ctx.arc(x, y, index === 3 ? 6 : 3.5, 0, 2 * Math.PI); ctx.fill();
    ctx.strokeStyle = index === 3 ? '#bcf3c5ab' : '#93d7aa72';
    ctx.beginPath(); ctx.arc(x, y, index === 3 ? 13 : 7.5, 0, 2 * Math.PI); ctx.stroke();
  });
}

function field(label, name, options = {}) {
  const { optional, help, initial, type = 'text', placeholder, maxlength = 1024 } = options;
  const attrs = `name="${name}" ${optional ? '' : 'required'} maxlength="${maxlength}" placeholder="${escape(placeholder)}"`;
  const control = type === 'textarea' ? `<textarea ${attrs}>${escape(initial)}</textarea>` : `<input type="${type}" ${attrs} value="${escape(initial)}" ${type === 'number' ? 'min="1" step="1"' : ''}>`;
  return `<label class="field">${label}${control}${help ? `<span>${help}</span>` : ''}</label>`;
}

function openForm({ title, description, fields, submit, done }) {
  document.querySelector('#dialog-content').innerHTML = `<header class="dialog-header"><div><h2 id="dialog-title">${title}</h2>${description ? `<p>${description}</p>` : ''}</div><button class="close" type="button" data-action="dismiss" aria-label="Close dialog">×</button></header>
    <form class="dialog-body">${fields}<p class="form-error" role="alert" hidden></p><div class="button-row">${button('Cancel', 'dismiss', 'ghost')}<button class="button primary" type="submit">${submit}</button></div></form>`;
  const form = dialog.querySelector('form');
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const submitButton = form.querySelector('[type="submit"]');
    const errorBox = form.querySelector('.form-error');
    if (submitButton.disabled) return;
    submitButton.disabled = true;
    errorBox.hidden = true;
    try { await done(Object.fromEntries(new FormData(form))); }
    catch (error) { errorBox.textContent = error.message; errorBox.hidden = false; }
    finally { submitButton.disabled = false; }
  });
  if (!dialog.open) dialog.showModal();
  form.querySelector('input, textarea, select')?.focus();
}

async function openRepository(id) {
  const repo = await request(repoPath(id));
  Object.assign(state, { repo, screen: 'repo', tab: 'overview', revision: '', diff: null, sync: [] });
  render();
  main.focus();
}

async function saved(message, update = {}) {
  dialog.close();
  Object.assign(state, update);
  await refresh();
  notify(message);
}

const folderInput = (label = 'Local Git folder') => field(label, 'folder', { placeholder: 'C:\\Projects\\my-project or /home/me/my-project' });
const revisionInput = field('Git branch or commit', 'source', { initial: 'HEAD', optional: true });

function forms(action, id) {
  const repo = state.repo;
  const enter = async (result, text) => { dialog.close(); await openRepository(result.id); await refresh(); notify(text); };
  switch (action) {
    case 'create':
      return {
        title: 'New repository', description: 'Create a signing identity for a Git project.', submit: 'Create repository',
        fields: field('Repository name', 'name', { maxlength: 100, placeholder: 'my-project', help: 'This name is saved on this machine.' }),
        done: async (data) => enter(await act('create', data), 'Repository created locally.'),
      };
    case 'join':
      return {
        title: 'Join a repository', description: 'Paste a BaGIT share code from a peer.', submit: 'Join repository',
        fields: field('Share code', 'code', { type: 'textarea', maxlength: 1600, placeholder: 'bagit1.…' }),
        done: async (data) => { await enter(await act('join', data), 'Repository added. Use Peers to sync a copy.'); state.tab = 'peers'; render(); },
      };
    case 'rename':
      return { title: 'Rename locally', submit: 'Save name', fields: field('Repository name', 'name', { initial: repo.name, maxlength: 100 }),
        done: async (data) => { await act(action, data); await saved('Local name saved.'); } };
    case 'publish':
      return { title: 'Publish a branch', description: 'Publish Git history from a working copy on this machine.', submit: 'Save branch',
        fields: folderInput() + revisionInput + field('Topic branch', 'topic', { optional: repo.role === 'Maintainer', maxlength: 64,
          placeholder: 'fix-docs', help: repo.role === 'Maintainer' ? 'Leave blank to publish main.' : 'Use lowercase letters, numbers, hyphens, or underscores.' }),
        done: async (data) => { await act(action, data); await saved('Branch saved locally. Peers can sync it when you serve it.', { tab: 'branches' }); } };
    case 'clone':
      return { title: 'Clone the local copy', description: 'The clone includes Git history. Files stay unpopulated until you check them out.', submit: 'Clone repository',
        fields: folderInput('Destination folder'), done: async (data) => { await act(action, data); await saved('Repository cloned. Inspect it before checking out files.'); } };
    case 'peer':
      return { title: 'Add an onion peer', submit: 'Save peer', fields: field('Onion hostname', 'peer', { maxlength: 62, placeholder: '… .onion'.replace(' ', '') }),
        done: async (data) => { await act(action, data); await saved('Onion peer saved.'); } };
    case 'invite':
      return { title: 'Share repository', description: 'Include your own onion hostname or addresses of peers that serve this repository.', submit: 'Generate share code',
        fields: field('Onion addresses', 'peers', { type: 'textarea', optional: true,
          initial: [...new Set([...(repo.served && state.desktop?.tor.onion ? [state.desktop.tor.onion] : []), ...repo.peers])].slice(0, 8).join('\n'), maxlength: 600,
          help: 'Separate addresses with spaces or new lines.' }),
        done: async (data) => { const { code } = await act(action, data); showShareCode(code); } };
    case 'proposal': {
      const topics = repo.refs.filter(({ own, ref, tips }) => own && ref !== 'refs/heads/main' && tips.length === 1);
      const select = `<label class="field">Topic branch<select name="topic" required>${topics.map(({ ref }) => { const topic = branchName(ref); return `<option ${id === topic ? 'selected' : ''}>${escape(topic)}</option>`; }).join('')}</select></label>`;
      return { title: 'Open a pull request', submit: 'Open pull request', fields: select + field('Title', 'title', { maxlength: 200 }),
        done: async (data) => { const result = await act(action, data); await saved('Pull request saved locally.', { tab: 'reviews', revision: result.id }); } };
    }
    case 'revise':
      return { title: 'Publish a new revision', description: 'Uses the latest published commit on this pull request’s topic branch.', submit: 'Save revision',
        fields: field('Title', 'title', { initial: repo.reviews.find(({ id }) => id === state.revision)?.title, maxlength: 200 }),
        done: async (data) => { const result = await act(action, { ...data, root: id }); await saved('Revision saved locally.', { revision: result.id, diff: null }); } };
    case 'comment':
    case 'reply': {
      const reply = action === 'reply';
      return { title: reply ? 'Reply to comment' : 'Add a comment', submit: reply ? 'Save reply' : 'Save comment',
        fields: field('Comment', 'text', { type: 'textarea', maxlength: 3000 }) + (reply ? '' :
          field('File path', 'path', { optional: true, maxlength: 400, help: 'Optional. Add a line number for inline feedback.' }) + field('Line', 'line', { optional: true, type: 'number' })),
        done: async (data) => { await act(action, { ...data, [reply ? 'comment' : 'revision']: id }); await saved(reply ? 'Reply saved locally.' : 'Comment saved locally.'); } };
    }
    case 'merge':
      return { title: 'Record a merge', submit: 'Publish merge', description: 'Select a commit that already merges this revision in your local Git working copy.',
        fields: folderInput() + revisionInput,
        done: async (data) => { await act(action, { ...data, revision: id }); await saved('Merge signed and saved locally.'); } };
    default: return null;
  }
}

function showShareCode(code) {
  document.querySelector('#dialog-content').innerHTML = `<header class="dialog-header"><div><h2 id="dialog-title">Repository share code</h2><p>Anyone with the code can try to fetch from the listed peers.</p></div><button class="close" type="button" data-action="dismiss" aria-label="Close dialog">×</button></header>
    <div class="dialog-body"><label class="field">Share code<textarea class="code-box" readonly>${escape(code)}</textarea></label><div class="button-row">${button('Copy code', 'copy', 'primary')}${button('Done', 'dismiss', 'ghost')}</div></div>`;
  dialog.querySelector('textarea').select();
}

dialog.addEventListener('cancel', (event) => { if (dialog.querySelector('[type="submit"]:disabled')) event.preventDefault(); });

document.addEventListener('submit', async (event) => {
  if (event.target.id !== 'desktop-settings') return;
  event.preventDefault();
  const form = event.target;
  const button = form.querySelector('[type="submit"]');
  const errorBox = form.querySelector('.form-error');
  if (button.disabled) return;
  button.disabled = true;
  errorBox.hidden = true;
  const data = new FormData(form);
  const settings = Object.fromEntries(data);
  for (const key of ['minimizeToTray', 'notifications', 'pauseOnBattery']) settings[key] = data.has(key);
  for (const key of ['uploadKiB', 'maxConnections', 'syncMinutes', 'socksPort', 'seedPort']) settings[key] = Number(data.get(key));
  try {
    await act('desktop-settings', { settings });
    await refresh();
    notify('Desktop settings saved.');
  } catch (error) { errorBox.hidden = false; errorBox.textContent = error.message; }
  finally { button.disabled = false; }
});

document.addEventListener('click', async (event) => {
  const target = event.target.closest('button[data-action]');
  if (!target || target.disabled) return;
  const { action, id } = target.dataset;
  try {
    if (action === 'dismiss') { if (!dialog.querySelector('[type="submit"]:disabled')) dialog.close(); return; }
    if (action === 'copy') {
      const box = dialog.querySelector('textarea'); box.select();
      try { await navigator.clipboard.writeText(box.value); notify('Share code copied.'); }
      catch { notify('Share code selected. Press Ctrl+C or Command+C to copy.'); }
      return;
    }
    if (['home', 'network', 'desktop', 'activity', 'tab', 'revision'].includes(action)) {
      if (action === 'tab') Object.assign(state, { tab: id, revision: '', diff: null });
      else if (action === 'revision') Object.assign(state, { revision: id, diff: null });
      else {
        state.screen = action;
        if (location.hash) history.replaceState(null, '', location.pathname);
        if (action === 'activity' || action === 'desktop') await refresh();
      }
      render(); main.focus(); return;
    }
    if (action === 'open') { await openRepository(id); return; }
    target.disabled = true;
    if (action === 'reload') { await refresh(); return; }
    if (action === 'desktop-pause') {
      await act(action, { paused: !state.desktop.config.paused });
      await refresh();
      return;
    }
    if (action === 'diff') {
      try { state.diff = { id, ...await request(`/api/diff?repo=${state.repo.id}&revision=${id}`) }; }
      catch (error) { state.diff = { id, error: error.message }; }
      render(); return;
    }
    if (action === 'sync') {
      const repo = state.repo.id;
      target.textContent = 'Syncing…';
      const { results } = await act(action, { peer: id });
      if (state.repo.id === repo) state.sync = [...state.sync.filter(({ peer }) => !results.some((item) => item.peer === peer)), ...results];
      const good = results.filter(({ error }) => !error);
      await refresh();
      notify(good.length ? `Synced ${good.length} ${good.length === 1 ? 'peer' : 'peers'}.` : 'Sync failed. See the peer status for details.', !good.length);
      return;
    }
    if (action === 'serve') {
      const result = await act(action, { enable: !state.repo.selected });
      await refresh(); notify(result.serving ? 'Repository serving on the local peer port.'
        : result.selected ? 'Repository selected. Check the desktop seeding status.' : 'Repository serving stopped.');
      return;
    }
    const form = forms(action, id);
    if (form) openForm(form);
  } catch (error) { notify(error.message, true); }
  finally { target.disabled = false; }
});

window.addEventListener('resize', drawHero);
function applyDesktopHash() {
  const tab = location.hash.slice(1);
  if (state.desktop && ['desktop', 'activity'].includes(tab)) { state.screen = tab; render(); }
}
window.addEventListener('hashchange', applyDesktopHash);
window.setInterval(() => {
  if (state.screen === 'activity' && !document.hidden) void refresh().catch(() => {});
}, 15_000);
refresh().then(applyDesktopHash).catch((error) => {
  main.innerHTML = empty('!', 'Could not open the workspace', escape(error.message), button('Try again', 'reload'));
});
