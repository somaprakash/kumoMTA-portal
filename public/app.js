'use strict';
/* KumoPortal single-page UI - no build step, no external dependencies. */

const $app = document.getElementById('app');
const UI_VERSION = '2.0.0';
let ME = null;
const S = { server: null, cfg: null, saved: '', dirty: false, errors: '', ptr: {}, preview: null, showDiff: true, history: [] };

// ---------------------------------------------------------------- helpers
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'value') el.value = v;
    else if (k === 'checked') el.checked = !!v;
    else if (k === 'html') el.innerHTML = v; // only used with static strings
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}
const clone = (o) => JSON.parse(JSON.stringify(o));
const fmt = (ts) => ts ? new Date(ts * 1000).toLocaleString() : '';
const ipName = (ip) => 'ip-' + ip.replace(/[.:]+/g, '-');

// The portal can live in a sub-folder (https://server/kumoportal/): every API call is relative to it.
const BASE = location.pathname.replace(/\/[^/]*$/, '');

async function api(method, path, body) {
  // Always send POST for writes (some proxies/firewalls reject PUT/DELETE with 501).
  const opt = { method: method === 'GET' ? 'GET' : 'POST', headers: { 'X-Requested-With': 'kumoportal', 'X-HTTP-Method-Override': method } };
  if (body !== undefined) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
  const r = await fetch(BASE + path, opt);
  let data = null;
  try { data = await r.json(); } catch (e) { /* empty */ }
  if (r.status === 401 && path !== '/api/login') { ME = null; route(); throw new Error('Login required'); }
  if (!r.ok) throw new Error((data && data.error) || `HTTP ${r.status} ${r.statusText} - the request was rejected before reaching KumoPortal (proxy/firewall?)`);
  return data;
}

function toast(msg, bad) {
  const t = h('div', { class: bad ? 'bad' : '' }, msg);
  document.getElementById('toast').append(t);
  setTimeout(() => t.remove(), bad ? 7000 : 3500);
}
async function act(fn, okMsg) {
  try { const r = await fn(); if (okMsg) toast(okMsg); return r; } catch (e) { toast(e.message, true); throw e; }
}
const isAdmin = () => ME && ME.role === 'admin';

function modal(title, body, foot) {
  const bg = h('div', { class: 'modal-bg', onclick: (e) => { if (e.target === bg) close(); } });
  const close = () => { bg.remove(); if (bg._onclose) bg._onclose(); };
  bg.append(h('div', { class: 'modal' },
    h('div', { class: 'mh' }, h('h2', {}, title), h('button', { onclick: close }, 'Close')),
    body, foot ? h('div', { class: 'row', style: 'margin-top:14px;justify-content:flex-end' }, foot) : null));
  document.body.append(bg);
  bg.close = close;
  return bg;
}

// Bound form controls -----------------------------------------------------
function markDirty() { S.dirty = true; savebar(); }
function inp(obj, key, o = {}) {
  return h('input', {
    type: o.type || 'text', placeholder: o.ph || '', value: obj[key] ?? '', style: o.style, size: o.size,
    disabled: !isAdmin(),
    oninput: (e) => { obj[key] = o.type === 'number' ? (e.target.value === '' ? '' : Number(e.target.value)) : e.target.value; markDirty(); },
    onchange: o.onchange,
  });
}
function chk(obj, key, label) {
  const c = h('input', { type: 'checkbox', checked: obj[key], disabled: !isAdmin(), onchange: (e) => { obj[key] = e.target.checked; markDirty(); } });
  return label ? h('label', { class: 'chk' }, c, label) : c;
}
function sel(obj, key, options, o = {}) {
  return h('select', {
    disabled: !isAdmin(),
    onchange: (e) => { obj[key] = e.target.value; markDirty(); if (o.rerender) renderTab(); },
  }, options.map(([v, label]) => h('option', { value: v, selected: (obj[key] ?? '') === v }, label)));
}
function listInp(obj, key, ph) {
  return h('input', { value: (obj[key] || []).join(', '), placeholder: ph, disabled: !isAdmin(),
    oninput: (e) => { obj[key] = e.target.value.split(/[\s,]+/).filter(Boolean); markDirty(); } });
}
const field = (label, control, help) => h('label', { class: 'f' }, label, control, help ? h('span', { class: 'small' }, help) : null);

// ------------------------------------------------------------------ router
window.addEventListener('hashchange', route);
window.addEventListener('beforeunload', (e) => { if (S.dirty) { e.preventDefault(); e.returnValue = ''; } });

async function route() {
  if (S.liveTimer) { clearInterval(S.liveTimer); S.liveTimer = null; }
  if (!ME) {
    try {
      const me = await api('GET', '/api/me');
      ME = me.user;
      if (me.version !== UI_VERSION && !document.getElementById('stale')) {
        document.body.prepend(h('div', { id: 'stale', class: 'errors', style: 'margin:0;border-radius:0;text-align:center' },
          `The portal service is running version ${me.version} but this page is ${UI_VERSION}. Run "systemctl reload apache2" (Rocky/Alma: "systemctl reload httpd") on the server, then press Ctrl+Shift+R.`));
      }
    } catch (e) { ME = null; }
  }
  if (!ME) return renderLogin();
  const p = (location.hash || '#/servers').slice(2).split('/');
  if (S.server && (p[0] !== 'server' || +p[1] !== S.server.id)) {
    if (S.dirty && !confirm('Discard unsaved changes for ' + S.server.name + '?')) {
      history.back(); return;
    }
    S.server = null; S.cfg = null; S.dirty = false; S.preview = null; S.ptr = {}; S.mon = null; savebar();
  }
  if (p[0] === 'server') return renderServer(+p[1], p[2] || 'overview');
  if (p[0] === 'live') return renderLive(+p[1] || 0);
  if (p[0] === 'domains') {
    const list = await act(() => api('GET', '/api/servers'));
    if (!list || !list.length) { layout('domains', h('div', { class: 'card empty' }, 'Add a server first.')); return; }
    location.replace(`#/server/${(S.server && S.server.id) || list[0].id}/dkim`); return;
  }
  if (p[0] === 'force' || p[0] === 'cfgcheck') return renderOp(p[0], +p[1] || 0);
  if (p[0] === 'jobs') return renderJobsPage();
  if (p[0] === 'settings') return renderSettings();
  return renderServers();
}

function layout(active, ...content) {
  const nav = (href, label, key) => h('a', { href, class: active === key ? 'on' : '' }, label);
  $app.replaceChildren(h('div', { class: 'layout' },
    h('nav', { class: 'side' },
      h('div', { class: 'brand' }, h('span', { class: 'red' }, 'kumo'), h('span', { class: 'wht' }, 'MTA'), h('small', {}, 'KumoPortal control panel')),
      nav('#/servers', 'Servers', 'servers'),
      nav('#/live', 'Live monitor', 'live'),
      nav('#/domains', 'Domains', 'domains'),
      nav('#/force', 'KUMO Force restart', 'force'),
      nav('#/cfgcheck', 'Config check', 'cfgcheck'),
      nav('#/jobs', 'Job history', 'jobs'),
      nav('#/settings', 'Portal settings', 'settings'),
      h('div', { class: 'grow' }),
      h('div', { class: 'who' }, `${ME.username} (${ME.role})`),
      h('a', { href: '#', onclick: async (e) => { e.preventDefault(); await api('POST', '/api/logout', {}); ME = null; location.hash = '#/servers'; route(); } }, 'Log out')),
    h('main', { class: 'main' }, content)));
}

// ------------------------------------------------------------------- login
function renderLogin() {
  const u = h('input', { placeholder: 'Username', value: 'admin', autocomplete: 'username' });
  const p = h('input', { type: 'password', placeholder: 'Password', autocomplete: 'current-password' });
  const submit = async (e) => {
    e.preventDefault();
    try { ME = (await api('POST', '/api/login', { username: u.value, password: p.value })).user; route(); }
    catch (err) { toast(err.message, true); }
  };
  $app.replaceChildren(h('div', { class: 'login' }, h('form', { class: 'card', onsubmit: submit },
    h('h1', {}, 'KumoPortal'), h('p', { class: 'muted' }, 'Sign in to manage your KumoMTA servers'),
    h('div', { style: 'display:grid;gap:10px' }, u, p, h('button', { class: 'primary', type: 'submit' }, 'Sign in')))));
  p.focus();
}

// ----------------------------------------------------------------- servers
async function renderServers() {
  const servers = await act(() => api('GET', '/api/servers'));
  const cards = servers.map((s) => {
    const st = s.last_status ? JSON.parse(s.last_status) : null;
    const info = (st && st.info) || {};
    return h('div', { class: 'card srv', onclick: () => { location.hash = `#/server/${s.id}`; } },
      h('div', { class: 'row', style: 'margin-bottom:8px' }, h('h2', { style: 'margin:0;flex:1' }, s.name), statusBadge(st)),
      h('div', { class: 'kv' },
        h('div', {}, 'Target'), h('div', { class: 'mono' }, s.mode === 'local' ? 'this machine (local)' : `${s.username}@${s.host}:${s.port}`),
        h('div', {}, 'KumoMTA'), h('div', {}, info.kumod || '—'),
        h('div', {}, 'OS'), h('div', {}, info.os || '—'),
        h('div', {}, 'IPs / pools / DKIM'), h('div', {}, `${s.counts.sources} / ${s.counts.pools} / ${s.counts.dkim}`),
        h('div', {}, 'Last check'), h('div', {}, fmt(s.last_check) || 'never')));
  });
  layout('servers',
    h('div', { class: 'top' }, h('h1', {}, 'Servers'), h('div', { class: 'sp' }),
      isAdmin() ? h('button', { class: 'primary', onclick: () => serverForm() }, '+ Add server') : null),
    servers.length ? h('div', { class: 'grid' }, cards)
      : h('div', { class: 'card empty' }, 'No servers yet. Add the KumoMTA host you want to manage.'));
}

function statusBadge(st) {
  if (!st) return h('span', { class: 'badge' }, 'unchecked');
  if (!st.ok) return h('span', { class: 'badge bad' }, 'unreachable');
  const k = st.info.kumomta;
  if (st.info.kumod === 'not-installed') return h('span', { class: 'badge warn' }, 'not installed');
  return h('span', { class: 'badge ' + (k === 'active' ? 'ok' : 'bad') }, 'kumomta ' + k);
}

async function serverForm(existing) {
  const m = existing ? clone(existing) : { name: '', mode: 'ssh', host: '', port: 22, username: 'root', key_path: '', use_sudo: false };
  const key = await api('GET', '/api/portal/sshkey').catch(() => ({}));
  const sshBox = h('div', {});
  const form = h('div', {});
  const draw = () => {
    form.replaceChildren(h('div', { class: 'form' },
      field('Name', h('input', { value: m.name, placeholder: 'mta-01', oninput: (e) => { m.name = e.target.value; } })),
      field('Connection', h('select', { onchange: (e) => { m.mode = e.target.value; draw(); } },
        h('option', { value: 'ssh', selected: m.mode === 'ssh' }, 'Remote server over SSH'),
        h('option', { value: 'local', selected: m.mode === 'local' }, 'This machine (portal runs on the MTA)'))),
      m.mode === 'ssh' ? [
        field('Host / IP', h('input', { value: m.host, placeholder: '203.0.113.5', oninput: (e) => { m.host = e.target.value; } })),
        field('SSH port', h('input', { type: 'number', value: m.port, oninput: (e) => { m.port = +e.target.value; } })),
        field('SSH user', h('input', { value: m.username, oninput: (e) => { m.username = e.target.value; } })),
        field('Private key path (optional)', h('input', { value: m.key_path, placeholder: 'portal key by default', oninput: (e) => { m.key_path = e.target.value; } })),
      ] : null),
    h('p', {}, h('label', { class: 'chk' }, h('input', { type: 'checkbox', checked: m.use_sudo, onchange: (e) => { m.use_sudo = e.target.checked; } }),
      'Use sudo (needs passwordless sudo; leave off when connecting as root)')));
    sshBox.replaceChildren(m.mode === 'ssh' && key.public_key ? h('div', { class: 'card', style: 'background:#f7f9fc' },
      h('h3', {}, 'Authorize the portal on the server'),
      h('p', { class: 'small muted' }, 'Run this once on the KumoMTA server as the SSH user above:'),
      h('pre', { class: 'code', style: 'white-space:pre-wrap' }, `mkdir -p ~/.ssh && echo '${key.public_key}' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys`)) : null);
  };
  draw();
  const dlg = modal(existing ? 'Edit server' : 'Add server', h('div', {}, form, sshBox),
    h('button', { class: 'primary', onclick: async () => {
      const s = await act(() => existing ? api('PUT', `/api/servers/${existing.id}`, m) : api('POST', '/api/servers', m), 'Saved');
      dlg.close();
      if (existing) { S.server = Object.assign(S.server, s); renderServer(s.id, 'overview'); } else location.hash = `#/server/${s.id}`;
    } }, existing ? 'Save' : 'Add server'));
}

// ------------------------------------------------------------ server pages
const TABS = [
  ['overview', 'Overview'], ['monitor', 'Monitor'], ['ips', 'IPs'], ['tunnel', 'IP tunnel'], ['firewall', 'Firewall'], ['pools', 'Pools'], ['smtpusers', 'SMTP Users'], ['dkim', 'Domains'],
  ['domains', 'Bounce domains'], ['shaping', 'Traffic shaping'], ['settings', 'Listeners & settings'],
  ['deploy', 'Deploy'], ['console', 'Console'], ['jobs', 'Jobs'],
];

async function renderServer(id, tab) {
  if (!S.server || S.server.id !== id) {
    const [srv, cfg] = await act(() => Promise.all([api('GET', `/api/servers/${id}`), api('GET', `/api/servers/${id}/config`)]));
    setCfg(cfg); S.server = srv; S.dirty = false; S.errors = '';
  }
  S.tab = tab;
  const s = S.server;
  const st = s.last_status ? JSON.parse(s.last_status) : null;
  layout(tab === 'dkim' ? 'domains' : 'servers',
    h('div', { class: 'top' },
      h('a', { href: '#/servers', class: 'muted' }, 'Servers /'),
      h('h1', {}, s.name), statusBadge(st),
      h('span', { class: 'muted mono small' }, s.mode === 'local' ? 'local' : `${s.username}@${s.host}:${s.port}`),
      h('div', { class: 'sp' }),
      h('button', { onclick: testConn }, 'Test connection'),
      isAdmin() ? h('button', { onclick: () => serverForm(s) }, 'Edit') : null,
      isAdmin() ? h('button', { class: 'danger', onclick: delServer }, 'Delete') : null),
    h('div', { class: 'tabs' }, TABS.map(([k, label]) => h('a', { href: `#/server/${id}/${k}`, class: k === tab ? 'on' : '' }, label))),
    h('div', { id: 'tab' }));
  renderTab();
  savebar();
}

function renderTab() {
  const el = document.getElementById('tab');
  if (!el) return;
  const fn = { overview: tabOverview, monitor: tabMonitor, ips: tabIps, tunnel: tabTunnel, firewall: tabFirewall, pools: tabPools, smtpusers: tabSmtpUsers, dkim: tabDkim, domains: tabDomains,
    shaping: tabShaping, settings: tabSettings, deploy: tabDeploy, console: tabConsole, jobs: tabJobs }[S.tab];
  el.replaceChildren(S.errors ? h('div', { class: 'errors' }, 'Config has problems:\n' + S.errors) : '', fn ? fn() : '');
}

function setCfg(cfg) {
  (cfg.smtp_users || []).forEach((u) => { u.orig_username = u.username; });
  S.cfg = cfg; S.saved = JSON.stringify(cfg);
}

function savebar() {
  let bar = document.getElementById('savebar');
  if (!S.dirty || !S.server) { if (bar) bar.remove(); return; }
  if (bar) return;
  bar = h('div', { class: 'savebar', id: 'savebar' },
    h('strong', {}, 'Unsaved changes'), h('span', { class: 'muted' }, 'Save, then use Deploy to push them to the server.'),
    h('div', { class: 'sp' }),
    h('button', { onclick: () => { S.cfg = JSON.parse(S.saved); S.dirty = false; S.errors = ''; savebar(); renderTab(); } }, 'Discard'),
    h('button', { class: 'primary', onclick: saveConfig }, 'Save config'));
  document.body.append(bar);
}

async function saveConfig() {
  try {
    const cfg = await api('PUT', `/api/servers/${S.server.id}/config`, S.cfg);
    setCfg(cfg); S.dirty = false; S.errors = ''; S.preview = null;
    toast('Config saved. Open Deploy to push it.');
  } catch (e) { S.errors = e.message; toast('Not saved - fix the highlighted problems', true); }
  savebar(); renderTab();
}

async function testConn() {
  toast('Connecting…');
  const r = await act(() => api('POST', `/api/servers/${S.server.id}/test`, {}));
  S.server = await api('GET', `/api/servers/${S.server.id}`);
  if (r.ok) toast(`Connected: ${r.info.host} - ${r.info.os}\nKumoMTA: ${r.info.kumod} (${r.info.kumomta})`);
  else modal('Connection failed', h('pre', { class: 'term' }, r.error || 'unknown error'));
  renderServer(S.server.id, S.tab);
}

async function delServer() {
  if (!confirm(`Remove ${S.server.name} from the portal? (Nothing is changed on the server.)`)) return;
  await act(() => api('DELETE', `/api/servers/${S.server.id}`), 'Removed');
  S.dirty = false; S.server = null; savebar(); location.hash = '#/servers';
}

// Job viewer --------------------------------------------------------------
function openJob(jobId, onDone) {
  const out = h('pre', { class: 'term' }, '');
  const status = h('span', { class: 'badge run' }, 'running');
  const cancel = isAdmin() ? h('button', { class: 'danger', onclick: () => api('POST', `/api/jobs/${jobId}/cancel`, {}) }, 'Cancel') : null;
  const titleEl = h('span', {}, `Job #${jobId}`);
  const dlg = modal(h('span', {}, titleEl, ' ', status), out, cancel);
  let offset = 0, stop = false;
  dlg._onclose = () => { stop = true; };
  const poll = async () => {
    if (stop) return;
    try {
      const j = await api('GET', `/api/jobs/${jobId}?offset=${offset}`);
      titleEl.textContent = `#${j.id} ${j.title}`;
      if (j.output) {
        const atBottom = out.scrollTop + out.clientHeight >= out.scrollHeight - 30;
        out.append(j.output);
        if (atBottom) out.scrollTop = out.scrollHeight;
      }
      offset = j.offset;
      if (j.status === 'running') { setTimeout(poll, 800); return; }
      status.className = 'badge ' + (j.status === 'success' ? 'ok' : 'bad');
      status.textContent = `${j.status} (exit ${j.exit_code ?? '-'})`;
      if (cancel) cancel.remove();
      if (onDone) onDone(j, out.textContent);
    } catch (e) { setTimeout(poll, 2000); }
  };
  poll();
  return dlg;
}
const jobBadge = (st) => h('span', { class: 'badge ' + ({ success: 'ok', failed: 'bad', running: 'run' }[st] || '') }, st);

// ------------------------------------------------------------- Overview tab
function tabOverview() {
  const s = S.server;
  const st = s.last_status ? JSON.parse(s.last_status) : null;
  const info = (st && st.info) || {};
  const ins = { enable_tsa: true, stop_postfix: true };
  const ts = { from: '', to: '', tenant: '', pool: '' };
  const c = S.cfg;
  return h('div', {},
    h('div', { class: 'grid' },
      h('div', { class: 'card' }, h('h2', {}, 'Host'),
        st ? h('div', { class: 'kv' }, Object.entries(info).map(([k, v]) => [h('div', {}, k), h('div', { class: 'mono' }, v)]))
          : h('p', { class: 'muted' }, 'Not checked yet - click “Test connection”.'),
        st && !st.ok ? h('pre', { class: 'term', style: 'margin-top:10px' }, st.error) : null),
      h('div', { class: 'card' }, h('h2', {}, 'Configuration summary'),
        h('div', { class: 'kv' },
          h('div', {}, 'Hostname'), h('div', {}, c.hostname || '—'),
          h('div', {}, 'SMTP listeners'), h('div', { class: 'mono' }, c.smtp_listen.join(', ')),
          h('div', {}, 'Sending IPs'), h('div', {}, `${c.sources.filter((x) => x.enabled).length} enabled / ${c.sources.length}`),
          h('div', {}, 'Pools'), h('div', {}, c.pools.map((p) => p.name).join(', ') || '—'),
          h('div', {}, 'DKIM domains'), h('div', {}, c.dkim.map((d) => d.domain).join(', ') || '—'),
          h('div', {}, 'TSA automation'), h('div', {}, c.tsa_enabled ? 'on' : 'off')))),
    portsCard(),
    h('div', { class: 'card' }, h('h2', {}, 'Service control'),
      h('div', { class: 'row' },
        ['status', 'start', 'restart', 'stop', 'queue_summary', 'logs'].map((a) =>
          h('button', { class: a === 'stop' ? 'danger' : '', onclick: () => runAction(a) }, a.replace('_', ' '))))),
    isAdmin() ? h('div', { class: 'grid' },
      h('div', { class: 'card' }, h('h2', {}, 'Install KumoMTA'),
        h('p', { class: 'help' }, 'Adds the official KumoMTA repository for the detected OS (Ubuntu 20/22/24, Rocky/RHEL/Alma 8-9, Amazon Linux 2/2023), installs the package and enables the service. Safe to re-run to upgrade.'),
        h('div', { style: 'display:grid;gap:6px;margin-bottom:12px' },
          chkLocal(ins, 'enable_tsa', 'Enable kumo-tsa-daemon (traffic shaping automation)'),
          chkLocal(ins, 'stop_postfix', 'Stop & disable postfix if present (frees port 25)')),
        h('button', { class: 'primary', onclick: () => {
          if (!confirm(`Install KumoMTA on ${s.name}?`)) return;
          act(() => api('POST', `/api/servers/${s.id}/install`, ins)).then((r) => openJob(r.job_id, () => testConn()));
        } }, 'Install / upgrade')),
      h('div', { class: 'card' }, h('h2', {}, 'Send a test message'),
        h('p', { class: 'help' }, 'Sends a properly formed test (Message-ID, Date, MIME headers) through the KumoMTA HTTP API. Pick a pool to test one specific IP; the result appears in Monitor.'),
        h('div', { class: 'form' },
          field('From', h('input', { placeholder: 'test@yourdomain.com', oninput: (e) => { ts.from = e.target.value; } })),
          field('To', h('input', { placeholder: 'you@gmail.com', oninput: (e) => { ts.to = e.target.value; } })),
          field('Send from', h('select', { onchange: (e) => { ts.pool = e.target.value.replace(/^p:/, ''); } },
            h('option', { value: '' }, '(default pool)'),
            c.pools.map((p) => h('option', { value: 'p:' + p.name }, `pool ${p.name} - ${poolIps(p.name)}`))))),
        h('button', { style: 'margin-top:12px', onclick: () => act(() => api('POST', `/api/servers/${s.id}/test-send`, ts)).then((r) => openJob(r.job_id)) }, 'Send test'))) : null);
}
// Ports & IPs: which port accepts what, and a live STARTTLS+login+relay test per IP x port
function portsCard() {
  const c = S.cfg, sa = c.smtp_auth, sid = S.server.id;
  const authOn = sa.enabled && c.smtp_users.some((u) => u.enabled) && !(c.custom_init_lua || '').trim();
  const rows = [];
  c.smtp_listen.forEach((a) => rows.push({ addr: a, kind: 'relay' }));
  if (authOn) sa.listen.forEach((a) => { if (!rows.some((r) => r.addr === a)) rows.push({ addr: a, kind: 'auth' }); });
  const portOf = (a) => +a.split(':').pop();
  // 25 and 587 are always listed, even when nothing listens there yet
  [25, 587].forEach((p) => { if (!rows.some((r) => portOf(r.addr) === p)) rows.push({ addr: `0.0.0.0:${p}`, kind: 'off' }); });
  rows.sort((a, b) => portOf(a.addr) - portOf(b.addr));
  const ports = [...new Set(rows.map((r) => portOf(r.addr)))];
  const offPorts = new Set(rows.filter((r) => r.kind === 'off').map((r) => portOf(r.addr)));
  const enablePort = (p) => {
    if (p === 25) c.smtp_listen.push('0.0.0.0:25'); else { sa.listen.push(`0.0.0.0:${p}`); sa.enabled = true; }
    markDirty(); renderTab(); toast(`Port ${p} added - click Save, then Deploy. Also run: ufw allow ${p}/tcp`);
  };
  const R = S.portRes && S.portRes.sid === sid ? S.portRes : null;
  const tls = () => sa.tls_certificate ? h('span', { class: 'badge ok' }, "Let's Encrypt / own cert") : h('span', { class: 'badge warn' }, 'self-signed - clients must untick "verify"');
  const fw = (p) => { const st = R && R.ufw[p]; return !st ? '' : st === 'blocked' ? h('span', { class: 'badge bad', title: `ufw allow ${p}/tcp` }, 'firewall BLOCKED') : h('span', { class: 'badge ok' }, st === 'inactive' ? 'no firewall' : 'firewall open'); };
  const users = c.smtp_users.filter((u) => u.enabled);
  const ipOf = (u) => poolIps(u.pool) || '—';
  const cell = (u, p) => {
    const r = R && R.cells[`${u.username}|${p}`];
    if (offPorts.has(p)) return h('td', {}, h('span', { class: 'badge' }, 'port off'));
    if (!R) return h('td', { class: 'muted' }, '—');
    if (!r) return h('td', { class: 'muted', title: 'not listening on this IP' }, 'n/a');
    return h('td', { title: r.msg }, r.ok ? h('span', { class: 'badge ok' }, '✓ OK') : h('span', { class: 'badge bad' }, `✕ ${r.stage}`));
  };
  const run = async () => {
    const r = await act(() => api('POST', `/api/servers/${sid}/port-check`, {}));
    if (!r) return;
    openJob(r.job_id, (j, txt) => {
      const res = { sid, cells: {}, ufw: {}, noauth: {}, at: new Date() };
      txt.split('\n').forEach((l) => {
        const m = l.match(/^(PM|UFW|NOAUTH) (\{.*\})$/); if (!m) return;
        const o = JSON.parse(m[2]);
        if (m[1] === 'PM') res.cells[`${o.user}|${o.port}`] = o;
        else if (m[1] === 'UFW') res.ufw[o.port] = o.state;
        else res.noauth[`${o.ip}|${o.port}`] = o;
      });
      S.portRes = res; renderTab();
    });
  };
  const openRelay = R ? Object.values(R.noauth).filter((x) => x.stage === 'open-relay') : [];
  return h('div', { class: 'card' },
    h('div', { class: 'row', style: 'justify-content:space-between' }, h('h2', {}, 'Ports & IPs'),
      isAdmin() ? h('button', { class: 'primary', onclick: run }, 'Test all ports') : null),
    h('p', { class: 'help' }, 'Every port below accepts the SMTP users with STARTTLS + AUTH PLAIN (username/password). Clients: host = the user\'s hostname or IP, Security = STARTTLS, auth on. "Test all ports" logs in as every user on every port from the server itself and checks relaying - no email is sent.'),
    h('table', { class: 'tbl' },
      h('thead', {}, h('tr', {}, h('th', {}, 'Port'), h('th', {}, 'Listens on'), h('th', {}, 'Who can send'), h('th', {}, 'TLS'), h('th', {}, 'Firewall'))),
      h('tbody', {}, rows.map((r) => r.kind === 'off' ? h('tr', {},
        h('td', { class: 'mono' }, String(portOf(r.addr))), h('td', { class: 'muted' }, '—'),
        h('td', {}, h('span', { class: 'badge' }, 'not enabled'), ' ',
          isAdmin() ? h('button', { class: 'sm', onclick: () => enablePort(portOf(r.addr)) }, `Enable port ${portOf(r.addr)} for SMTP users`) : null),
        h('td', {}), h('td', {})) : h('tr', {},
        h('td', { class: 'mono' }, String(portOf(r.addr))),
        h('td', { class: 'mono' }, r.addr.replace(/:\d+$/, '').replace(/^0\.0\.0\.0$/, 'all IPs (0.0.0.0)')),
        h('td', {}, authOn ? 'SMTP users (STARTTLS + login)' : h('span', { class: 'badge warn' }, 'SMTP login is OFF - enable it in SMTP Users'),
          r.kind === 'relay' ? h('div', { class: 'help' }, `+ without login only from: ${(c.relay_hosts || []).join(', ') || 'nobody'}`) : null),
        h('td', {}, tls()), h('td', {}, fw(portOf(r.addr))))))),
    users.length ? h('div', { style: 'margin-top:14px;overflow:auto' },
      h('table', { class: 'tbl' },
        h('thead', {}, h('tr', {}, h('th', {}, 'SMTP user'), h('th', {}, 'IP'), h('th', {}, 'Hostname'), ports.map((p) => h('th', {}, `Port ${p}`)))),
        h('tbody', {}, users.map((u) => h('tr', {},
          h('td', { class: 'mono' }, u.username), h('td', { class: 'mono' }, ipOf(u)), h('td', { class: 'mono' }, userHost(u) || c.hostname || '—'),
          ports.map((p) => cell(u, p)))))),
      R ? h('p', { class: 'help' }, `Tested ${R.at.toLocaleTimeString()}. Hover a cell for details.`) : null)
      : h('p', { class: 'muted' }, 'No SMTP users yet - create them in the SMTP Users tab.'),
    openRelay.length ? h('div', { class: 'errors', style: 'margin-top:10px' },
      `Warning: relaying WITHOUT login is allowed on ${openRelay.map((x) => x.ip + ':' + x.port).join(', ')}. Remove that IP from "relay hosts" unless it is intended.`) : null);
}
function chkLocal(o, k, label) {
  return h('label', { class: 'chk' }, h('input', { type: 'checkbox', checked: o[k], onchange: (e) => { o[k] = e.target.checked; } }), label);
}
async function runAction(name) {
  const r = await act(() => api('POST', `/api/servers/${S.server.id}/actions/${name}`, {}));
  openJob(r.job_id);
}


// ------------------------------------------------- Monitor (PowerMTA style)
const tzOffset = () => -new Date().getTimezoneOffset();  // minutes east of UTC (IST = 330)
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
function maskEmail(e) {
  const [u, d] = String(e || '').split('@');
  if (!d) return e || '';
  if (u.length <= 3) return `${u[0] || ''}**@${d}`;
  return `${u.slice(0, 2)}${'*'.repeat(Math.max(2, u.length - 4))}${u.slice(-2)}@${d}`;
}
function monState() {
  if (!S.mon) S.mon = { view: 'dashboard', date: today(), find: '', provider: '', kind: 'domain', target: '', mask: true,
    showReceived: false, data: null, mon: null, loading: false, cmdres: '', sort: { col: 'ts', dir: -1 } };
  return S.mon;
}
async function monLoadLog() {
  const m = monState();
  m.loading = true; renderTab();
  try {
    const qs = new URLSearchParams({ date: m.date, find: m.find, provider: m.provider, limit: 500, tz: tzOffset() });
    m.data = await api('GET', `/api/servers/${S.server.id}/maillog?${qs}`);
  } catch (e) { toast(e.message, true); m.data = m.data || null; }
  m.loading = false; renderTab();
}
async function monLoadStatus() {
  const m = monState();
  m.loading = true; renderTab();
  try { m.mon = await api('GET', `/api/servers/${S.server.id}/monitor`); } catch (e) { toast(e.message, true); }
  m.loading = false; renderTab();
}
async function monAction(action) {
  const m = monState();
  const tgt = m.target.trim();
  const confirms = {
    delete: `HEADS UP...! Delete (bounce) all queued mail for ${m.kind} "${tgt}"?`,
    delete_all: 'HEADS UP...! Delete ALL queued mail on this server? This cannot be undone. For the next 20 seconds new incoming mail is bounced too.',
    restart: 'HEADS UP...! Restart KumoMTA?',
    pause: `Pause sending for ${tgt && tgt !== '*' ? `${m.kind} "${tgt}"` : 'EVERYTHING'} (24h or until Resume)?`,
  };
  if (action === 'delete' && !tgt) { toast('Type a queue (domain) first, e.g. yahoo.com', true); return; }
  if (confirms[action] && !confirm(confirms[action])) return;
  try {
    const r = await api('POST', `/api/servers/${S.server.id}/queue-action`, { action, kind: m.kind, target: tgt });
    m.cmdres = `${action.toUpperCase().replace('_', ' ')} ${tgt || ''}\n${r.output}`;
  } catch (e) { m.cmdres = `${action.toUpperCase()} failed: ${e.message}`; }
  if (m.view === 'monitoring') monLoadStatus(); else renderTab();
}

function tabMonitor() {
  const m = monState();
  if (!m.data && !m.loading && m.view === 'dashboard') setTimeout(monLoadLog);
  if (!m.mon && !m.loading && m.view === 'monitoring') setTimeout(monLoadStatus);
  if (!m.data && !m.loading && m.view === 'stats') setTimeout(monLoadLog);
  const setView = (v) => { m.view = v; renderTab(); };
  const viewTab = (v, label) => h('a', { class: m.view === v ? 'on' : '', onclick: () => setView(v) }, label);
  const admin = isAdmin();
  const provs = [['', 'All'], ['yahoo', 'Yahoo'], ['gmail', 'Gmail'], ['outlook', 'Outlook'], ['aol', 'Aol'], ['comcast', 'Comcast']];

  const ribbon = h('div', { class: 'pmc-ribbon' },
    h('div', { class: 'views' }, viewTab('dashboard', 'Dashboard'), viewTab('monitoring', 'Monitoring'), viewTab('stats', 'IP & Domain stats')),
    admin ? h('div', { class: 'acts' },
      h('button', { class: 'pbtn green', title: 'kcli suspend', onclick: () => monAction('pause') }, '❚❚ PAUSE'),
      h('button', { class: 'pbtn blue', title: 'cancel suspension', onclick: () => monAction('resume') }, '▶ RESUME'),
      h('button', { class: 'pbtn red', title: 'kcli bounce', onclick: () => monAction('delete') }, '🗑 DELETE'),
      h('button', { class: 'pbtn dark', onclick: () => monAction('delete_all') }, 'ALL QUEUE DELETE'),
      h('button', { class: 'pbtn blue', onclick: () => monAction('restart') }, '⟳ RESTART'),
      h('button', { class: 'pbtn orange', onclick: () => { m.view = 'monitoring'; monLoadStatus(); } }, 'SHOW TOP QUEUES')) : null);

  const toolbar = h('div', { class: 'ppanel' },
    h('div', { class: 'ph' }, h('span', {}, 'Target queue & filter settings'),
      h('span', { class: 'badge' }, `Scope: ${m.date}${m.provider ? ` [${m.provider}]` : ''}${m.find ? ` “${m.find}”` : ''}`)),
    h('div', { class: 'pb row', style: 'justify-content:space-between' },
      h('div', { class: 'row' }, h('strong', { class: 'muted' }, 'Queue:'),
        h('select', { onchange: (e) => { m.kind = e.target.value; } }, ['domain', 'campaign'].map((k) => h('option', { value: k, selected: m.kind === k }, k))),
        h('input', { value: m.target, placeholder: 'e.g. yahoo.com  or  *  for all', style: 'width:210px', oninput: (e) => { m.target = e.target.value; } })),
      h('div', { class: 'row' },
        h('strong', { class: 'muted' }, 'Date:'),
        h('input', { type: 'date', value: m.date, max: today(), onchange: (e) => { if (e.target.value) { m.date = e.target.value; monLoadLog(); } } }),
        h('input', { placeholder: 'search email / IP / text', value: m.find, style: 'width:190px',
          oninput: (e) => { m.find = e.target.value; }, onkeydown: (e) => { if (e.key === 'Enter') monLoadLog(); } }),
        h('button', { class: 'prov', onclick: () => (m.view === 'monitoring' ? monLoadStatus() : monLoadLog()) }, m.loading ? 'Loading…' : 'Load'),
        h('strong', { class: 'muted', style: 'margin-left:8px' }, 'Filter:'),
        provs.map(([k, label]) => h('button', { class: 'prov' + (m.provider === k ? ' on' : ''), onclick: () => { m.provider = k; monLoadLog(); } }, label)))));

  let body;
  if (m.view === 'monitoring') body = monMonitoringView(m);
  else if (m.view === 'stats') body = monStatsView(m);
  else body = monDashboardView(m);

  return h('div', {}, ribbon, h('div', { class: 'pmc-body' },
    m.cmdres ? h('div', { class: 'cmdres' }, h('strong', {}, 'Command result: '), h('button', { class: 'sm', style: 'float:right', onclick: () => { m.cmdres = ''; renderTab(); } }, '✕'), '\n' + m.cmdres) : null,
    toolbar, body));
}

function monDashboardView(m) {
  const d = m.data;
  if (!d) return h('div', { class: 'ppanel' }, h('div', { class: 'pb empty' }, m.loading ? 'Reading logs on the server…' : 'No data yet - click Load.'));
  const t = d.totals || {};
  const sent = (t.relayed || 0) + (t.failed || 0);
  let rows = d.rows.filter((r) => m.showReceived || r.action !== 'received');
  const { col, dir } = m.sort;
  rows = rows.slice().sort((a, b) => (String(a[col]) > String(b[col]) ? dir : String(a[col]) < String(b[col]) ? -dir : 0));
  const sortBy = (c) => () => { m.sort = { col: c, dir: m.sort.col === c ? -m.sort.dir : -1 }; renderTab(); };
  const th = (c, label, w) => h('th', { style: w ? `width:${w}` : '', onclick: sortBy(c) }, label + (m.sort.col === c ? (m.sort.dir < 0 ? ' ▾' : ' ▴') : ''));
  return h('div', {},
    h('div', { class: 'stats' },
      h('div', { class: 'stat' }, h('span', {}, 'Received'), h('b', {}, t.received || 0)),
      h('div', { class: 'stat' }, h('span', {}, 'Delivered'), h('b', { class: 'st-relayed' }, t.relayed || 0)),
      h('div', { class: 'stat' }, h('span', {}, 'Deferred (retrying)'), h('b', { class: 'st-delayed' }, t.delayed || 0)),
      h('div', { class: 'stat' }, h('span', {}, 'Failed / bounced'), h('b', { class: 'st-failed' }, t.failed || 0)),
      h('div', { class: 'stat' }, h('span', {}, 'Delivery rate'), h('b', {}, sent ? Math.round((100 * (t.relayed || 0)) / sent) + '%' : '—'))),
    h('div', { class: 'ppanel' },
      h('div', { class: 'ph' }, h('span', {}, `Accounting log - ${rows.length} newest records`),
        h('span', { class: 'row', style: 'gap:12px;font-weight:400' },
          h('span', { class: 'badge' }, 'recipients masked'),
          h('label', { class: 'chk' }, h('input', { type: 'checkbox', checked: m.showReceived, onchange: (e) => { m.showReceived = e.target.checked; renderTab(); } }), 'show received'),
          h('span', { class: 'muted small' }, `${d.files} log files, ${d.scanned} records scanned`))),
      rows.length ? h('div', { class: 'acct-wrap' }, h('table', { class: 'acct' },
        h('thead', {}, h('tr', {}, th('ts', 'DATE / TIME', '13%'), th('ip', 'IP', '11%'), th('from', 'FROM EMAIL', '19%'), th('to', 'TO EMAIL', '19%'), th('action', 'ACTION', '8%'), th('report', 'REPORT'))),
        h('tbody', {}, rows.map((r) => h('tr', { title: `id ${r.id}  pool ${r.pool}  site ${r.site}` },
          h('td', { style: 'text-align:center;white-space:nowrap' }, h('strong', {}, r.ts.slice(0, 10)), ' ', r.ts.slice(11)),
          h('td', { class: 'mono', style: 'text-align:center' }, r.ip || '—'),
          h('td', {}, r.from), h('td', {}, r.to),
          h('td', { style: 'text-align:center' }, h('span', { class: 'st-' + r.action }, r.action)),
          h('td', { class: 'small' }, r.report))))))
        : h('div', { class: 'pb empty' }, 'No records for this date / filter.')));
}

function monMonitoringView(m) {
  const mon = m.mon;
  const susp = (mon && mon.suspended) || [];
  const bounces = (mon && mon.bounces) || [];
  return h('div', {},
    bounces.length ? h('div', { class: 'ppanel', style: 'border-color:#c82333' },
      h('div', { class: 'ph', style: 'background:#fee2e2;color:#7f1d1d' }, h('span', {}, `⚠ Active delete / bounce rules (${bounces.length}) - matching mail, including NEW mail, is being bounced`)),
      h('table', { class: 'acct' }, h('thead', {}, h('tr', {}, ['Domain', 'Campaign', 'Reason', 'Expires', ''].map((x) => h('th', {}, x)))),
        h('tbody', {}, bounces.map((x) => h('tr', {},
          h('td', {}, x.domain || '*'), h('td', {}, x.campaign || '*'), h('td', {}, x.reason || ''),
          h('td', { class: 'small' }, x.expires || x.duration || ''),
          h('td', {}, isAdmin() ? h('button', { class: 'pbtn blue', onclick: async () => {
            try { const r = await api('POST', `/api/servers/${S.server.id}/queue-action`, { action: 'cancel_bounce', target: x.id }); m.cmdres = r.output; }
            catch (e) { m.cmdres = 'Cancel failed: ' + e.message; }
            monLoadStatus();
          } }, 'CANCEL') : null)))))) : null,
    h('div', { class: 'grid', style: 'grid-template-columns:1fr 1fr' },
      h('div', {}, h('div', { class: 'small', style: 'font-weight:700;margin-bottom:4px' }, 'Server status (pmta show status):'),
        h('pre', { class: 'pconsole' }, mon ? mon.status : (m.loading ? 'Loading…' : ''))),
      h('div', {}, h('div', { class: 'small', style: 'font-weight:700;margin-bottom:4px' }, 'Legend (pmta show topq):'),
        h('table', { class: 'acct' }, h('tbody', {}, [['D', 'Delivered', 'messages delivered on this connection path'], ['T', 'Temp failed (deferred)', 'temporary failures, will retry'],
          ['C', 'Connections', 'open SMTP connections right now'], ['Q', 'Queued (ready)', 'messages waiting to go out now']].map(([k, n, d]) =>
          h('tr', {}, h('td', { class: 'mono', style: 'text-align:center;font-weight:700' }, k), h('td', {}, h('strong', {}, n)), h('td', { class: 'small muted' }, d))))))),
    topqView(mon ? mon.topq : '', m),
    h('div', { class: 'ppanel', style: 'margin-top:14px' },
      h('div', { class: 'ph' }, h('span', {}, `Paused queues (${susp.length})`), h('button', { class: 'prov', onclick: monLoadStatus }, 'Refresh')),
      susp.length ? h('table', { class: 'acct' }, h('thead', {}, h('tr', {}, ['Domain', 'Campaign', 'Reason', 'Expires', ''].map((x) => h('th', {}, x)))),
        h('tbody', {}, susp.map((x) => h('tr', {},
          h('td', {}, x.domain || '*'), h('td', {}, x.campaign || '*'), h('td', {}, x.reason || ''),
          h('td', { class: 'small' }, x.expires || x.duration || ''),
          h('td', {}, isAdmin() ? h('button', { class: 'pbtn blue', onclick: () => {
            m.kind = x.domain ? 'domain' : 'campaign';
            m.target = x.domain || x.campaign || '*';
            monAction('resume');
          } }, 'RESUME') : null)))))
        : h('div', { class: 'pb muted' }, 'Nothing is paused.')));
}

// kcli queue-summary -> two PMTA-like tables
function parseTopq(text) {
  const ready = [], sched = [];
  let mode = '';
  const num = (x) => +String(x || '0').replace(/[,_]/g, '') || 0;
  String(text || '').split('\n').forEach((line) => {
    const l = line.trim();
    if (!l) return;
    if (/^SITE\s+SOURCE/i.test(l)) { mode = 'ready'; return; }
    if (/^SCHEDULED\s+QUEUE/i.test(l)) { mode = 'sched'; return; }
    const f = l.split(/\s+/);
    if (mode === 'ready' && f.length >= 7) ready.push({ site: f[0], source: f[1], proto: f[2], d: num(f[3]), t: num(f[4]), c: num(f[5]), q: num(f[6]) });
    else if (mode === 'sched' && f.length >= 2) {
      const name = f.slice(0, -1).join(' '); let rest = name, campaign = '', pool = '', domain = name;
      const ci = rest.indexOf(':'); if (ci > 0 && ci < rest.indexOf('@')) { campaign = rest.slice(0, ci); rest = rest.slice(ci + 1); }
      const ai = rest.lastIndexOf('@'); if (ai >= 0) { pool = rest.slice(0, ai); domain = rest.slice(ai + 1); } else domain = rest;
      sched.push({ name, campaign, pool: pool.replace(/^__pool__/, ''), domain: domain.split('!')[0], count: num(f[f.length - 1]) });
    }
  });
  return { ready, sched };
}
function topqView(text, m) {
  const { ready, sched } = parseTopq(text);
  const ipOf = Object.fromEntries(S.cfg.sources.map((x) => [x.name, x.source_address]));
  const tot = (arr, k) => arr.reduce((a, x) => a + x[k], 0);
  const num = (v, cls) => h('td', { class: cls || '', style: 'text-align:right' }, v);
  m.showRaw = m.showRaw || false;
  return h('div', {},
    h('div', { class: 'ppanel', style: 'margin-top:14px' },
      h('div', { class: 'ph' }, h('span', {}, `Ready queues / connections (${ready.length})`),
        h('button', { class: 'prov', onclick: () => { m.showRaw = !m.showRaw; renderTab(); } }, m.showRaw ? 'Hide raw' : 'Raw output')),
      ready.length ? h('div', { class: 'tw' }, h('table', { class: 'acct' },
        h('thead', {}, h('tr', {}, ['Destination (MX site)', 'Source IP', 'Protocol', 'Delivered (D)', 'Temp failed (T)', 'Connections (C)', 'Queued (Q)'].map((x) => h('th', {}, x)))),
        h('tbody', {}, ready.map((r) => h('tr', {},
          h('td', { class: 'small', style: 'word-break:break-all' }, r.site), h('td', { class: 'mono' }, ipOf[r.source] || r.source), h('td', { class: 'small' }, r.proto),
          num(r.d, 'st-relayed'), num(r.t, 'st-delayed'), num(r.c), num(r.q))),
          h('tr', { style: 'font-weight:700' }, h('td', {}, 'Total'), h('td', {}), h('td', {}), num(tot(ready, 'd')), num(tot(ready, 't')), num(tot(ready, 'c')), num(tot(ready, 'q'))))))
        : h('div', { class: 'pb muted' }, text ? 'No active connections.' : (m.loading ? 'Loading…' : 'Click Refresh.'))),
    h('div', { class: 'ppanel', style: 'margin-top:14px' },
      h('div', { class: 'ph' }, h('span', {}, `Scheduled queues - waiting for retry (${sched.length}, ${tot(sched, 'count')} messages)`)),
      sched.length ? h('table', { class: 'acct' },
        h('thead', {}, h('tr', {}, ['Recipient domain', 'Pool', 'Campaign', 'Messages'].map((x) => h('th', {}, x)))),
        h('tbody', {}, sched.map((r) => h('tr', { title: r.name }, h('td', {}, r.domain), h('td', {}, r.pool || '(default)'), h('td', {}, r.campaign || '—'), num(r.count)))))
        : h('div', { class: 'pb muted' }, 'Nothing waiting for retry.')),
    m.showRaw ? h('pre', { class: 'pconsole', style: 'margin-top:10px' }, text || '(empty)') : null);
}

function monStatsView(m) {
  const d = m.data;
  if (!d) return h('div', { class: 'ppanel' }, h('div', { class: 'pb empty' }, m.loading ? 'Reading logs on the server…' : 'Click Load.'));
  const srcByName = Object.fromEntries(S.cfg.sources.map((x) => [x.name, x]));
  const bar = (c) => {
    const tot = (c.relayed || 0) + (c.delayed || 0) + (c.failed || 0) || 1;
    return h('div', { class: 'bar', title: `${c.relayed || 0} delivered / ${c.delayed || 0} deferred / ${c.failed || 0} failed` },
      h('i', { class: 'g', style: `width:${(100 * (c.relayed || 0)) / tot}%` }), h('i', { class: 'o', style: `width:${(100 * (c.delayed || 0)) / tot}%` }),
      h('i', { class: 'r', style: `width:${(100 * (c.failed || 0)) / tot}%` }));
  };
  const rate = (c) => { const s = (c.relayed || 0) + (c.failed || 0); return s ? Math.round((100 * (c.relayed || 0)) / s) + '%' : '—'; };
  const ipRows = [...new Set([...S.cfg.sources.map((x) => x.name), ...Object.keys(d.by_source)])].map((name) => {
    const c = d.by_source[name] || {};
    const src = srcByName[name];
    return h('tr', {},
      h('td', { class: 'mono' }, src ? src.source_address : name), h('td', {}, src ? src.name : '(not in portal)'),
      h('td', { class: 'st-relayed', style: 'text-align:right' }, c.relayed || 0), h('td', { class: 'st-delayed', style: 'text-align:right' }, c.delayed || 0),
      h('td', { class: 'st-failed', style: 'text-align:right' }, c.failed || 0),
      h('td', { style: 'text-align:right' }, (c.relayed || 0) + (c.delayed || 0) + (c.failed || 0)),
      h('td', {}, bar(c)), h('td', { style: 'text-align:right' }, rate(c)));
  });
  const domTable = (obj, label, withRecv) => {
    const ents = Object.entries(obj).sort((a, b) => Object.values(b[1]).reduce((x, y) => x + y, 0) - Object.values(a[1]).reduce((x, y) => x + y, 0));
    return h('div', { class: 'ppanel' }, h('div', { class: 'ph' }, h('span', {}, label)),
      ents.length ? h('table', { class: 'acct' }, h('thead', {}, h('tr', {}, ['Domain', withRecv ? 'Received' : null, 'Delivered', 'Deferred', 'Failed', '', 'Rate'].filter((x) => x !== null).map((x) => h('th', {}, x)))),
        h('tbody', {}, ents.map(([dom, c]) => h('tr', {}, h('td', {}, dom || '(none)'), withRecv ? h('td', { style: 'text-align:right' }, c.received || 0) : null,
          h('td', { class: 'st-relayed', style: 'text-align:right' }, c.relayed || 0), h('td', { class: 'st-delayed', style: 'text-align:right' }, c.delayed || 0),
          h('td', { class: 'st-failed', style: 'text-align:right' }, c.failed || 0), h('td', {}, bar(c)), h('td', { style: 'text-align:right' }, rate(c))))))
        : h('div', { class: 'pb muted' }, 'No mail for this date.'));
  };
  return h('div', {},
    h('div', { class: 'ppanel' }, h('div', { class: 'ph' }, h('span', {}, `Mails per IP - ${d.date}`), h('span', { class: 'muted small', style: 'font-weight:400' }, 'counts for the whole day (filters do not apply)')),
      h('div', { class: 'tw' }, h('table', { class: 'acct' }, h('thead', {}, h('tr', {}, ['IP', 'Name', 'Delivered', 'Deferred', 'Failed', 'Total', '', 'Rate'].map((x) => h('th', {}, x)))),
        h('tbody', {}, ipRows)))),
    h('div', { class: 'grid', style: 'grid-template-columns:1fr 1fr' },
      domTable(d.by_sender_domain || {}, 'Your sending domains (From)', true),
      domTable(d.by_rcpt_domain || {}, 'Top recipient domains', false)));
}

// ------------------------------------------------------------------ IPs tab
function poolsUsing(name) { return S.cfg.pools.filter((p) => p.members.some((m) => m.source === name)).map((p) => p.name); }

function renameSource(oldName, newName) {
  if (!oldName || oldName === newName) return;
  S.cfg.pools.forEach((p) => p.members.forEach((m) => { if (m.source === oldName) m.source = newName; }));
  S.cfg.shaping.forEach((r) => { if (r.source === oldName) r.source = newName; });
}

function tabIps() {
  const c = S.cfg;
  const rows = c.sources.map((src, i) => {
    const nameIn = inp(src, 'name', { onchange: (e) => { renameSource(e.target.dataset.old, e.target.value); e.target.dataset.old = e.target.value; } });
    nameIn.dataset.old = src.name;
    const modeSel = h('select', { disabled: !isAdmin(), title: 'Auto = EHLO follows the IP’s rDNS (PTR) record',
      onchange: (e) => { src.ehlo_mode = e.target.value; if (src.ehlo_mode === 'auto' && src.ptr && src.fcrdns) { src.ehlo_domain = src.ptr; ehloIn.value = src.ptr; } markDirty(); } },
      h('option', { value: 'auto', selected: src.ehlo_mode !== 'manual' }, 'Auto (rDNS)'), h('option', { value: 'manual', selected: src.ehlo_mode === 'manual' }, 'Manual'));
    const ehloIn = h('input', { value: src.ehlo_domain || '', placeholder: 'mta1.example.com', disabled: !isAdmin(),
      oninput: (e) => { src.ehlo_domain = e.target.value; if (src.ehlo_mode !== 'manual') { src.ehlo_mode = 'manual'; modeSel.value = 'manual'; } markDirty(); } });
    const rd = src.rdns_checked ? [
      h('div', { class: 'mono' }, src.ptr || 'no PTR record'),
      h('span', { class: 'badge ' + (src.fcrdns ? 'ok' : 'bad') }, src.fcrdns ? 'FCrDNS ok' : 'FCrDNS fail'), ' ',
      src.ehlo_domain && src.ptr && src.ehlo_domain !== src.ptr ? h('span', { class: 'badge warn', title: 'EHLO differs from PTR' }, 'EHLO≠PTR') : null,
      src.ehlo_domain && S.cfg.sources.filter((x) => x.ehlo_domain === src.ehlo_domain).length > 1 ? h('span', { class: 'badge bad', title: 'Several IPs use the same hostname' }, 'same hostname as another IP') : null,
      h('div', { class: 'small muted' }, 'checked ' + fmt(src.rdns_checked)),
    ] : h('span', { class: 'muted' }, 'not checked');
    return h('tr', {},
      h('td', {}, chk(src, 'enabled')),
      h('td', {}, nameIn),
      h('td', {}, inp(src, 'source_address', { ph: '203.0.113.10' })),
      h('td', { style: 'min-width:140px' }, modeSel),
      h('td', {}, ehloIn),
      h('td', { class: 'small' }, rd),
      h('td', {}, inp(src, 'note', { ph: 'warming, client…' })),
      h('td', { class: 'small' }, poolsUsing(src.name).join(', ') || h('span', { class: 'muted' }, 'none')),
      h('td', {}, isAdmin() ? h('button', { class: 'sm danger', onclick: () => {
        const used = poolsUsing(src.name);
        if (used.length && !confirm(`${src.name} is used by pools: ${used.join(', ')}. Remove it everywhere?`)) return;
        c.sources.splice(i, 1);
        c.pools.forEach((p) => { p.members = p.members.filter((m) => m.source !== src.name); });
        c.shaping = c.shaping.filter((r) => r.source !== src.name);
        markDirty(); renderTab();
      } }, '✕') : null));
  });
  const okCount = c.sources.filter((x) => x.fcrdns).length;
  return h('div', { class: 'card' },
    h('div', { class: 'row', style: 'margin-bottom:10px' }, h('h2', { style: 'margin:0;flex:1' }, `Sending IPs (${c.sources.length})`),
      c.sources.length ? h('span', { class: 'badge ' + (okCount === c.sources.length ? 'ok' : 'warn') }, `rDNS ok ${okCount}/${c.sources.length}`) : null,
      isAdmin() ? [
        h('button', { onclick: () => { c.sources.push({ name: '', source_address: '', ehlo_domain: '', ehlo_mode: 'auto', enabled: true, note: '' }); markDirty(); renderTab(); } }, '+ Add IP'),
        h('button', { onclick: discoverIps }, 'Discover IPs on server'),
        h('button', { onclick: bulkAdd }, 'Bulk add'),
        h('button', { onclick: () => uniqueHostnamesDialog() }, 'Assign unique hostnames…'),
        h('button', { class: 'primary', onclick: () => detectRdns() }, 'Detect rDNS & save'),
      ] : null),
    h('p', { class: 'help' }, 'Each IP is a KumoMTA egress source (PowerMTA virtual-mta). EHLO “Auto” takes the hostname from the IP’s PTR (rDNS) record when forward-confirmed (FCrDNS); typing in the EHLO box switches that IP to “Manual”. New IPs from Discover / Bulk add are checked and saved automatically.'),
    c.sources.length ? h('div', { class: 'tw' }, h('table', {},
      h('thead', {}, h('tr', {}, ['On', 'Name', 'IP address', 'EHLO mode', 'EHLO / HELO domain', 'rDNS (PTR)', 'Note', 'Pools', ''].map((x) => h('th', {}, x)))),
      h('tbody', {}, rows))) : h('div', { class: 'empty' }, 'No sending IPs yet. Use “Discover IPs on server” to import every address bound to the host.'));
}

async function detectRdns(onlyIps) {
  const list = S.cfg.sources.filter((x) => x.source_address && (!onlyIps || onlyIps.includes(x.source_address)));
  if (!list.length) return;
  toast(`Checking rDNS for ${list.length} IP${list.length === 1 ? '' : 's'}…`);
  let res;
  try { res = await api('POST', `/api/servers/${S.server.id}/rdns`, { items: list.map((x) => ({ ip: x.source_address, ehlo: x.ehlo_domain })) }); }
  catch (e) { toast(e.message, true); return; }
  let ok = 0, changed = 0;
  for (const src of list) {
    const r = res[src.source_address];
    if (!r) continue;
    src.ptr = r.ptr; src.fcrdns = r.fcrdns; src.rdns_checked = r.checked;
    if (r.fcrdns) ok++;
    if (src.ehlo_mode !== 'manual' && r.ptr && r.fcrdns && src.ehlo_domain !== r.ptr) { src.ehlo_domain = r.ptr; changed++; }
  }
  markDirty();
  toast(`rDNS: ${ok}/${list.length} forward-confirmed, ${changed} EHLO updated. Saving…`);
  if (isAdmin()) await saveConfig(); else renderTab();
}

function addSources(list) {
  const have = new Set(S.cfg.sources.map((s) => s.source_address));
  const names = new Set(S.cfg.sources.map((s) => s.name));
  const added = [];
  for (const x of list) {
    if (!x.ip || have.has(x.ip)) continue;
    let name = x.name || ipName(x.ip);
    while (names.has(name)) name += '-1';
    S.cfg.sources.push({ name, source_address: x.ip, ehlo_domain: x.ehlo || '', ehlo_mode: x.ehlo ? 'manual' : 'auto', enabled: true, note: '' });
    have.add(x.ip); names.add(name); added.push(x.ip);
  }
  toast(`Added ${added.length} IP${added.length === 1 ? '' : 's'}`);
  if (added.length) { markDirty(); renderTab(); detectRdns(added); }
}

async function discoverIps() {
  toast('Reading interfaces…');
  const r = await act(() => api('GET', `/api/servers/${S.server.id}/ips`));
  const have = new Set(S.cfg.sources.map((s) => s.source_address));
  const picks = new Set(r.ips.filter((x) => !have.has(x.address)).map((x) => x.address));
  const ehlo = { v: '' };
  const dlg = modal('IPs bound on ' + S.server.name, h('div', {},
    h('p', { class: 'help' }, 'Select addresses to add as sending IPs.'),
    field('EHLO domain for the new IPs', h('input', { value: ehlo.v, placeholder: 'leave empty = Auto from each IP’s rDNS (recommended)', oninput: (e) => { ehlo.v = e.target.value; } })),
    h('table', { style: 'margin-top:10px' }, h('thead', {}, h('tr', {}, ['', 'Interface', 'Address', 'Status'].map((x) => h('th', {}, x)))),
      h('tbody', {}, r.ips.map((x) => h('tr', {},
        h('td', {}, h('input', { type: 'checkbox', checked: picks.has(x.address), disabled: have.has(x.address),
          onchange: (e) => { if (e.target.checked) picks.add(x.address); else picks.delete(x.address); } })),
        h('td', { class: 'mono' }, x.iface), h('td', { class: 'mono' }, `${x.address}/${x.prefix}`),
        h('td', {}, have.has(x.address) ? h('span', { class: 'badge ok' }, 'configured') : h('span', { class: 'badge' }, 'new'))))))),
    h('button', { class: 'primary', onclick: () => { addSources([...picks].map((ip) => ({ ip, ehlo: ehlo.v }))); dlg.close(); } }, 'Add selected'));
}

function bulkAdd() {
  const ta = h('textarea', { rows: 10, placeholder: '203.0.113.10 mta1.example.com\n203.0.113.11 mta2.example.com  ip-warm-2\n203.0.113.12' });
  const dlg = modal('Bulk add IPs', h('div', {},
    h('p', { class: 'help' }, 'One IP per line: IP [ehlo-domain] [name]. Without an EHLO domain the IP is set to Auto and takes its rDNS (PTR) name. Missing name is generated from the IP.'), ta),
    h('button', { class: 'primary', onclick: () => {
      addSources(ta.value.split('\n').map((l) => l.trim().split(/[\s,;]+/)).filter((p) => p[0]).map((p) => ({ ip: p[0], ehlo: p[1], name: p[2] })));
      dlg.close();
    } }, 'Add'));
}


// ---------------------------------------------------------------- Pools tab
function renamePool(oldName, newName) {
  if (!oldName || oldName === newName) return;
  S.cfg.smtp_users.forEach((u) => { if (u.pool === oldName) u.pool = newName; });
  if (S.cfg.default_pool === oldName) S.cfg.default_pool = newName;
}

function tabPools() {
  const c = S.cfg;
  const srcOpts = c.sources.map((s) => [s.name, `${s.name} (${s.source_address})${s.enabled ? '' : ' - disabled'}`]);
  const poolOpts = c.pools.map((p) => [p.name, p.name]);
  const pools = c.pools.map((p, i) => {
    const total = p.members.reduce((a, m) => a + (Number(m.weight) || 1), 0) || 1;
    const nameIn = inp(p, 'name', { style: 'flex:1;width:0', onchange: (e) => { renamePool(e.target.dataset.old, e.target.value); e.target.dataset.old = e.target.value; } });
    nameIn.dataset.old = p.name;
    const unused = c.sources.filter((s) => !p.members.some((m) => m.source === s.name));
    return h('div', { class: 'pool' },
      h('div', { class: 'row', style: 'margin-bottom:8px;flex-wrap:nowrap' }, h('strong', {}, 'Pool'), nameIn,
        isAdmin() ? h('button', { class: 'sm danger', onclick: () => {
          if (!confirm(`Delete pool ${p.name}?`)) return;
          if (c.smtp_users.some((u) => u.pool === p.name)) { toast(`SMTP users still send through ${p.name} - move them first.`, true); return; }
          c.pools.splice(i, 1);
          if (c.default_pool === p.name) c.default_pool = '';
          markDirty(); renderTab();
        } }, 'Delete pool') : null),
      h('table', {}, h('thead', {}, h('tr', {}, ['Source IP', 'Weight', 'Share', ''].map((x) => h('th', {}, x)))),
        h('tbody', {}, p.members.map((m, j) => h('tr', {},
          h('td', { class: 'mono' }, srcOpts.find((o) => o[0] === m.source)?.[1] || m.source),
          h('td', { style: 'width:90px' }, inp(m, 'weight', { type: 'number', onchange: () => renderTab() })),
          h('td', { class: 'small muted', style: 'width:70px' }, Math.round(100 * (Number(m.weight) || 1) / total) + '%'),
          h('td', { style: 'width:40px' }, isAdmin() ? h('button', { class: 'sm danger', onclick: () => { p.members.splice(j, 1); markDirty(); renderTab(); } }, '✕') : null))))),
      isAdmin() && unused.length ? h('div', { class: 'row', style: 'margin-top:8px' },
        h('select', { onchange: (e) => {
          if (e.target.value === '*') unused.forEach((s) => p.members.push({ source: s.name, weight: 1 }));
          else if (e.target.value) p.members.push({ source: e.target.value, weight: 1 });
          markDirty(); renderTab();
        } }, h('option', { value: '' }, '+ add IP to pool…'), h('option', { value: '*' }, `all ${unused.length} remaining IPs`),
        unused.map((s) => h('option', { value: s.name }, `${s.name} (${s.source_address})`)))) : null);
  });
  return h('div', {},
    h('div', { class: 'card' },
      h('div', { class: 'row', style: 'margin-bottom:10px' }, h('h2', { style: 'margin:0;flex:1' }, 'IP pools'),
        isAdmin() ? h('button', { onclick: () => { c.pools.push({ name: `pool-${c.pools.length + 1}`, members: [] }); markDirty(); renderTab(); } }, '+ New pool') : null),
      h('p', { class: 'help' }, 'A pool is a weighted group of sending IPs (PowerMTA virtual-mta-pool). Higher weight = larger share of traffic; give warming IPs a low weight.'),
      c.pools.length ? h('div', { class: 'grid' }, pools) : h('div', { class: 'empty' }, 'No pools yet.'),
      h('div', { class: 'row', style: 'margin-top:14px' }, h('strong', {}, 'Default pool'),
        sel(c, 'default_pool', [['', '(none - send from the server’s default IP)'], ...poolOpts]),
        h('span', { class: 'small muted' }, 'used when no SMTP user or pool header picks a pool'))),
    h('div', { class: 'card' }, h('h2', {}, 'How a message picks its pool'),
      h('table', {}, h('tbody', {},
        h('tr', {}, h('td', { style: 'width:34%' }, h('strong', {}, '1. SMTP user login')), h('td', {}, 'The user’s own pool (per-IP users: their IP). Set in SMTP Users.')),
        h('tr', {}, h('td', {}, h('strong', {}, '2. Pool header')), h('td', {}, ['Header ', h('code', {}, `${c.tenant_header || 'X-Tenant'}: <pool name>`), ' (works with or without login; for logins only if “Header override” is ticked).'])),
        h('tr', {}, h('td', {}, h('strong', {}, '3. Default pool')), h('td', {}, 'Everything else.'))))));
}


// ----------------------------------------------------------- SMTP Users tab
function genPassword() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  const a = new Uint32Array(18); crypto.getRandomValues(a);
  return Array.from(a, (x) => chars[x % chars.length]).join('');
}
function tabSmtpUsers() {
  const c = S.cfg;
  const sa = c.smtp_auth;
  const sid = S.server.id;
  const poolOpts = c.pools.map((p) => [p.name, p.name]);
  const port = (sa.listen[0] || '0.0.0.0:587').split(':').pop();
  const host = c.hostname || S.server.host || 'your-server';
  const firstUser = c.smtp_users[0] ? c.smtp_users[0].username : 'client-a';
  const test = { username: firstUser, password: '', from: '', to: '', tenant: '' };
  const le = { email: '' };
  const php = `$mail = new PHPMailer\\PHPMailer\\PHPMailer(true);
$mail->isSMTP();
$mail->Host       = '${host}';
$mail->Port       = ${port};
$mail->SMTPSecure = PHPMailer\\PHPMailer\\PHPMailer::ENCRYPTION_STARTTLS;
$mail->SMTPAuth   = true;
$mail->AuthType   = 'PLAIN';          // KumoMTA supports AUTH PLAIN only
$mail->Username   = '${firstUser}';
$mail->Password   = 'the-password';${sa.tls_certificate ? '' : `
// Self-signed certificate on the server: allow it (remove once you install a real certificate)
$mail->SMTPOptions = ['ssl' => ['verify_peer' => false, 'verify_peer_name' => false, 'allow_self_signed' => true]];`}
$mail->setFrom('news@yourdomain.com', 'Your Brand');
$mail->addAddress('someone@example.com');
// Optional: send this message through another pool (needs "Header override" on this user)
// $mail->addCustomHeader('${c.tenant_header || 'X-Tenant'}', 'bulk');
$mail->Subject = 'Hello';
$mail->Body    = 'Sent through KumoMTA';
$mail->send();`;

  const saved = (u) => u.orig_username && u.orig_username === u.username && !u.password;
  const rows = c.smtp_users.map((u, i) => {
    let pwCell;
    if (u.password || !u.has_password) {
      // new / changed password (not saved yet): visible and editable
      const pwIn = h('input', { type: 'text', value: u.password || '', disabled: !isAdmin(), placeholder: 'required',
        oninput: (e) => { u.password = e.target.value; markDirty(); } });
      pwCell = h('div', { class: 'row', style: 'flex-wrap:nowrap;gap:4px' }, pwIn,
        isAdmin() ? h('button', { class: 'sm', title: 'Generate a strong password', onclick: () => { u.password = genPassword(); markDirty(); renderTab(); } }, 'Generate') : null);
    } else if (u.pw_stored) {
      const shown = (S.pwCache || {})[u.username];
      pwCell = h('div', { class: 'row', style: 'flex-wrap:nowrap;gap:4px' },
        h('span', { class: 'mono', style: 'min-width:150px' }, shown || '••••••••••••'),
        isAdmin() ? h('button', { class: 'sm', title: shown ? 'Hide' : 'Show password', onclick: async () => {
          if (shown) { delete S.pwCache[u.username]; renderTab(); return; }
          await revealPassword(u.username); renderTab();
        } }, shown ? 'Hide' : '👁 Show') : null,
        isAdmin() ? h('button', { class: 'sm', title: 'Copy password', onclick: async () => {
          const pw = await revealPassword(u.username); if (pw) navigator.clipboard.writeText(pw).then(() => toast('Password copied'));
        } }, 'Copy') : null);
    } else {
      pwCell = h('div', { class: 'row', style: 'flex-wrap:nowrap;gap:4px' },
        h('span', { class: 'muted small', title: 'Created before passwords were stored - only a hash exists' }, 'not viewable'),
        isAdmin() ? h('button', { class: 'sm', onclick: () => resetUser(u.username) }, 'Reset to view') : null);
    }
    const needSave = (fn) => () => { if (!saved(u) || S.dirty) { toast('Save config first (and Deploy), then test.', true); return; } fn(); };
    return h('tr', {},
      h('td', {}, chk(u, 'enabled')),
      h('td', {}, inp(u, 'username', { ph: 'client-a' })),
      h('td', {}, pwCell),
      h('td', {}, sel(u, 'pool', poolOpts), h('div', { class: 'small muted mono' }, poolIps(u.pool))),
      h('td', { style: 'text-align:center' }, chk(u, 'allow_override')),
      h('td', {}, inp(u, 'note', { ph: 'customer / app' })),
      h('td', { style: 'white-space:nowrap' }, isAdmin() ? [
        h('button', { class: 'sm', style: 'background:#6e9f54;color:#fff;border-color:#5c8745', onclick: needSave(() => testUserDialog(u)) }, 'Test'), ' ',
        h('button', { class: 'sm', onclick: needSave(() => credentialsDialog(u)) }, 'Credentials'), ' ',
        saved(u) ? h('button', { class: 'sm', onclick: () => resetUser(u.username) }, 'Reset') : null, ' ',
        h('button', { class: 'sm danger', onclick: () => { c.smtp_users.splice(i, 1); markDirty(); renderTab(); } }, '✕'),
      ] : null));
  });
  const notViewable = c.smtp_users.filter((u) => u.has_password && !u.pw_stored && !u.password).length;

  return h('div', {},
    S.deployNeeded ? h('div', { class: 'cmdres', style: 'display:flex;align-items:center;gap:10px' },
      h('span', { style: 'flex:1' }, h('strong', {}, 'Deploy needed: '), 'passwords were changed in the portal. KumoMTA keeps using the old ones until you deploy.'),
      h('button', { class: 'pbtn orange', onclick: deployNow }, 'Deploy now')) : null,
    h('div', { class: 'card' },
      h('div', { class: 'row', style: 'margin-bottom:6px' }, h('h2', { style: 'margin:0;flex:1' }, 'SMTP authentication'),
        sa.enabled ? h('span', { class: 'badge ok' }, 'enabled') : h('span', { class: 'badge' }, 'disabled')),
      h('p', { class: 'help' }, 'Like PowerMTA <smtp-user>: apps such as PHPMailer log in with a username and password, and each user sends through its own IP pool. KumoMTA supports AUTH PLAIN over STARTTLS only. Users connect on the port below; that port has no IP-based relay, so every client must log in.'),
      h('p', {}, chk(sa, 'enabled', 'Enable SMTP AUTH listener')),
      h('div', { class: 'form' },
        field('Listen addresses', listInp(sa, 'listen', '0.0.0.0:587'), 'remember: ufw allow 587/tcp'),
        field('TLS certificate (server path)', inp(sa, 'tls_certificate', { ph: 'empty = automatic self-signed' })),
        field('TLS private key (server path)', inp(sa, 'tls_private_key', { ph: 'empty = automatic self-signed' }))),
      isAdmin() ? h('div', { class: 'row', style: 'margin-top:12px' },
        h('strong', { class: 'small' }, 'Free trusted certificate:'),
        h('input', { placeholder: 'your email for Let’s Encrypt', style: 'min-width:240px', oninput: (e) => { le.email = e.target.value; } }),
        h('button', { onclick: () => {
          if (S.dirty) { toast('Save your changes first.', true); return; }
          if (!confirm(`Request a Let's Encrypt certificate for ${c.hostname || '(no hostname set!)'}?\nNeeds: DNS A record for the hostname pointing to this server, and port 80 open.`)) return;
          act(() => api('POST', `/api/servers/${sid}/tls/letsencrypt`, { email: le.email })).then((r) => openJob(r.job_id, async () => {
            setCfg(await api('GET', `/api/servers/${sid}/config`)); renderTab();
          }));
        } }, `Get certificate for ${c.hostname || 'hostname'}`)) : null),
    h('div', { class: 'card' },
      h('div', { class: 'row', style: 'margin-bottom:10px' }, h('h2', { style: 'margin:0;flex:1' }, `SMTP users (${c.smtp_users.length})`),
        isAdmin() ? h('button', { class: 'primary', disabled: !c.sources.length, title: 'Creates a pool and a locked login for each sending IP', onclick: perIpWizard }, '⚡ One user per IP') : null,
        isAdmin() && c.smtp_users.some((u) => u.password) ? h('button', { onclick: () => exportCreds(c.smtp_users.filter((u) => u.password)) }, 'Export new passwords (CSV / MySQL)') : null,
        isAdmin() && notViewable ? h('button', { onclick: resetAllMissing }, `Reset ${notViewable} hidden password${notViewable === 1 ? '' : 's'}`) : null,
        isAdmin() ? h('button', { disabled: !c.pools.length, onclick: () => {
          c.smtp_users.push({ username: '', password: genPassword(), pool: c.default_pool || c.pools[0].name, allow_override: true, enabled: true, note: '' });
          markDirty(); renderTab();
        } }, '+ Add user') : null),
      !c.pools.length ? h('p', { class: 'errors' }, 'Create an IP pool first (Pools & Tenants tab).') : null,
      h('p', { class: 'help' }, ['Like an ESP dashboard: use 👁 Show / Copy or Credentials to see a user’s login at any time, and Test to log in, send a test mail and see whether Gmail / Yahoo accepted it. KumoMTA itself only receives salted hashes; the portal keeps an encrypted copy so you can view it. ',
        'With “Header override” ticked, a user can send a single message through another pool by adding ', h('code', {}, `${c.tenant_header || 'X-Tenant'}: <pool name>`), '; otherwise the user is locked to its pool.']),
      c.smtp_users.length ? h('div', { class: 'tw' }, h('table', {},
        h('thead', {}, h('tr', {}, ['On', 'Username', 'Password', 'Sends through pool / IP', 'Header override', 'Note', 'Actions'].map((x) => h('th', {}, x)))),
        h('tbody', {}, rows))) : h('div', { class: 'empty' }, 'No SMTP users yet.')),
    isAdmin() ? h('div', { class: 'card' }, h('h2', {}, 'Test a login'),
      h('p', { class: 'help' }, 'Tip: the green Test button on each user does this with the stored password and also shows the delivery result. Here you can test any username/password by hand. The password is not stored in the job history.'),
      h('div', { class: 'form' },
        field('Username', h('input', { value: test.username, oninput: (e) => { test.username = e.target.value; } })),
        field('Password', h('input', { type: 'password', oninput: (e) => { test.password = e.target.value; } })),
        field('From (optional)', h('input', { placeholder: 'test@yourdomain.com', oninput: (e) => { test.from = e.target.value; } })),
        field('To (optional)', h('input', { placeholder: 'empty = test login only', oninput: (e) => { test.to = e.target.value; } })),
        field('Override pool (optional)', h('select', { onchange: (e) => { test.tenant = e.target.value; } },
          h('option', { value: '' }, '(user’s own pool)'),
          c.pools.map((p) => h('option', { value: p.name }, `pool ${p.name}`))))),
      h('button', { style: 'margin-top:12px', onclick: () => act(() => api('POST', `/api/servers/${sid}/smtp-test`, test)).then((r) => openJob(r.job_id)) }, 'Run test')) : null,
    h('div', { class: 'card' },
      h('div', { class: 'row' }, h('h2', { style: 'margin:0;flex:1' }, 'Connection details for your app'),
        h('button', { class: 'sm', onclick: () => navigator.clipboard.writeText(php).then(() => toast('Copied')) }, 'Copy PHPMailer code')),
      h('div', { class: 'kv', style: 'margin:12px 0' },
        h('div', {}, 'Host'), h('div', { class: 'mono' }, host),
        h('div', {}, 'Port'), h('div', { class: 'mono' }, port),
        h('div', {}, 'Encryption'), h('div', {}, 'STARTTLS (not SSL/TLS on connect)'),
        h('div', {}, 'Auth'), h('div', {}, 'PLAIN with the username/password above'),
        h('div', {}, 'Certificate'), h('div', {}, sa.tls_certificate ? sa.tls_certificate : 'self-signed (apps must allow it, see snippet)')),
      h('pre', { class: 'code' }, php)));
}



// ESP-style credentials: reveal, reset, deploy, test with delivery status ----
async function revealPassword(username) {
  S.pwCache = S.pwCache || {};
  if (S.pwCache[username]) return S.pwCache[username];
  try {
    const r = await api('GET', `/api/servers/${S.server.id}/smtp-users/${encodeURIComponent(username)}/password`);
    S.pwCache[username] = r.password;
    return r.password;
  } catch (e) { toast(e.message, true); return null; }
}
async function afterPasswordChange(list) {
  setCfg(await api('GET', `/api/servers/${S.server.id}/config`));
  S.pwCache = S.pwCache || {};
  list.forEach((x) => { S.pwCache[x.username] = x.password; });
  S.deployNeeded = true;
  renderTab();
}
async function resetUser(username) {
  if (S.dirty) { toast('Save your other changes first.', true); return; }
  if (!confirm(`Create a new password for ${username}? The old one stops working after you deploy.`)) return;
  try {
    const r = await api('POST', `/api/servers/${S.server.id}/smtp-users/${encodeURIComponent(username)}/reset`, {});
    await afterPasswordChange([r]);
    toast(`New password for ${username} is shown in the table. Click Deploy now.`);
  } catch (e) { toast(e.message, true); }
}
async function resetAllMissing() {
  if (S.dirty) { toast('Save your other changes first.', true); return; }
  if (!confirm('Create new passwords for every user whose password is not viewable? Their old passwords stop working after you deploy.')) return;
  try {
    const r = await api('POST', `/api/servers/${S.server.id}/smtp-users/reset-all`, { only_missing: true });
    await afterPasswordChange(r.users);
    toast(`${r.users.length} new password(s) created - they are shown in the table. Click Deploy now.`);
  } catch (e) { toast(e.message, true); }
}
async function deployNow() {
  if (S.dirty) { toast('Save config first.', true); return; }
  try {
    const r = await api('POST', `/api/servers/${S.server.id}/deploy`, { validate: true, restart: 'auto', note: 'SMTP passwords changed' });
    openJob(r.job_id, (j) => { if (j.status === 'success') { S.deployNeeded = false; S.preview = null; toast('Deployed. Now use Test on a user.'); renderTab(); } });
  } catch (e) { toast(e.message, true); }
}
function smtpConn(u) {
  const c = S.cfg;
  const listen = c.smtp_auth.listen[0] || '0.0.0.0:587';
  const port = listen.split(':').pop();
  return { host: (u && userHost(u)) || c.hostname || S.server.host || 'your-server', port };
}
// Hostname of the IP a user sends from (single-IP pools), so every per-IP login has its own host name
function userHost(u) {
  const p = S.cfg.pools.find((x) => x.name === u.pool);
  if (!p || p.members.length !== 1) return '';
  const src = S.cfg.sources.find((x) => x.name === p.members[0].source);
  return (src && src.ehlo_domain) || '';
}
function baseDomain() {
  const hn = S.cfg.hostname || (S.cfg.dkim[0] && S.cfg.dkim[0].domain) || 'example.com';
  const parts = hn.split('.');
  return parts.length > 2 ? parts.slice(1).join('.') : hn;
}
function hostFromPattern(pattern, src, n) {
  const ip = src.source_address;
  return pattern.replace(/\{n\}/g, String(n)).replace(/\{ip\}/g, ip.replace(/[.:]+/g, '-')).replace(/\{last\}/g, ip.split(/[.:]/).pop()).toLowerCase();
}
// Give every enabled IP its own hostname (EHLO) and show the DNS records to create
function uniqueHostnamesDialog(after) {
  const c = S.cfg;
  const ips = c.sources.filter((x) => x.enabled && x.source_address);
  const o = { pattern: `mta{n}.${baseDomain()}`, onlyDup: true };
  const preview = h('div', {});
  const plan = () => {
    const seen = {};
    c.sources.forEach((x) => { if (x.ehlo_domain) seen[x.ehlo_domain] = (seen[x.ehlo_domain] || 0) + 1; });
    return ips.map((src, i) => {
      const keep = o.onlyDup && src.ehlo_domain && seen[src.ehlo_domain] === 1 && src.ehlo_domain !== c.hostname;
      return { src, host: keep ? src.ehlo_domain : hostFromPattern(o.pattern, src, i + 1), keep };
    });
  };
  const draw = () => preview.replaceChildren(h('table', {}, h('thead', {}, h('tr', {}, ['IP', 'Current', 'New hostname'].map((x) => h('th', {}, x)))),
    h('tbody', {}, plan().map((r) => h('tr', {}, h('td', { class: 'mono' }, r.src.source_address), h('td', { class: 'small' }, r.src.ehlo_domain || '—'),
      h('td', { class: 'mono' }, r.keep ? h('span', { class: 'muted' }, `${r.host} (kept)`) : r.host))))));
  draw();
  const dlg = modal('Give each IP its own hostname', h('div', {},
    h('p', { class: 'help' }, 'Each sending IP gets a unique hostname, used as its EHLO name and as the SMTP host of its per-IP login. Tokens: {n} = 1, 2, 3…  {last} = last number of the IP  {ip} = 203-0-113-11.'),
    h('div', { class: 'form' }, field('Pattern', h('input', { value: o.pattern, oninput: (e) => { o.pattern = e.target.value.trim(); draw(); } }))),
    h('p', {}, h('label', { class: 'chk' }, h('input', { type: 'checkbox', checked: o.onlyDup, onchange: (e) => { o.onlyDup = e.target.checked; draw(); } }), 'Keep hostnames that are already unique')),
    preview),
  h('button', { class: 'primary', onclick: () => {
    if (!/^[a-z0-9{}.-]+$/i.test(o.pattern) || !o.pattern.includes('.')) { toast('Pattern must look like mta{n}.yourdomain.com', true); return; }
    const p = plan();
    if (new Set(p.map((r) => r.host)).size !== p.length) { toast('The pattern gives duplicate names - use {n}, {last} or {ip}', true); return; }
    p.forEach((r) => { r.src.ehlo_domain = r.host; r.src.ehlo_mode = 'manual'; });
    markDirty(); dlg.close(); renderTab();
    dnsRecordsDialog(p);
    if (after) after();
  } }, 'Apply'));
}
function dnsRecordsDialog(plan) {
  const a = plan.map((r) => `${r.host}.  A  ${r.src.source_address}`).join('\n');
  const ptr = plan.map((r) => `${r.src.source_address}  ->  ${r.host}`).join('\n');
  modal('DNS records to create for the new hostnames', h('div', {},
    h('p', { class: 'help' }, '1) Add these A records at your domain’s DNS. 2) Ask your hosting/IP provider to set the PTR (rDNS) records. 3) Save + Deploy here. 4) When DNS is live: IPs → Detect rDNS, and SMTP Users → Get certificate (it includes every hostname that already resolves).'),
    h('div', { class: 'row', style: 'margin:6px 0' }, h('strong', {}, 'A records'), h('button', { class: 'sm', onclick: () => navigator.clipboard.writeText(a).then(() => toast('Copied')) }, 'Copy')),
    h('pre', { class: 'code' }, a),
    h('div', { class: 'row', style: 'margin:10px 0 6px' }, h('strong', {}, 'PTR (rDNS) - at your hosting provider'), h('button', { class: 'sm', onclick: () => navigator.clipboard.writeText(ptr).then(() => toast('Copied')) }, 'Copy')),
    h('pre', { class: 'code' }, ptr)));
}
async function credentialsDialog(u) {
  const pw = u.pw_stored ? await revealPassword(u.username) : null;
  const { host, port } = smtpConn(u);
  const selfSigned = !S.cfg.smtp_auth.tls_certificate;
  const rows = [['SMTP host', host], ['Port', port], ['Encryption', 'STARTTLS'], ['Auth type', 'PLAIN'],
    ['Username', u.username], ['Password', pw || '(not viewable - click Reset)'], ['Sends from IP', poolIps(u.pool) || u.pool]];
  const all = rows.map(([k, v]) => `${k}: ${v}`).join('\n');
  const php = `$mail->isSMTP();
$mail->Host       = '${host}';
$mail->Port       = ${port};
$mail->SMTPSecure = PHPMailer\\PHPMailer\\PHPMailer::ENCRYPTION_STARTTLS;
$mail->SMTPAuth   = true;
$mail->AuthType   = 'PLAIN';
$mail->Username   = '${u.username}';
$mail->Password   = '${pw || 'PASSWORD'}';${selfSigned ? `
$mail->SMTPOptions = ['ssl' => ['verify_peer' => false, 'verify_peer_name' => false, 'allow_self_signed' => true]];` : ''}`;
  const env = `SMTP_HOST=${host}\nSMTP_PORT=${port}\nSMTP_ENCRYPTION=tls\nSMTP_AUTH=PLAIN\nSMTP_USERNAME=${u.username}\nSMTP_PASSWORD=${pw || 'PASSWORD'}`;
  const copyBtn = (text, label) => h('button', { class: 'sm', onclick: () => navigator.clipboard.writeText(text).then(() => toast(`${label} copied`)) }, 'Copy');
  modal(`SMTP credentials - ${u.username}`, h('div', {},
    h('table', {}, h('tbody', {}, rows.map(([k, v]) => h('tr', {}, h('td', { style: 'width:150px;font-weight:600' }, k), h('td', { class: 'mono' }, v), h('td', { style: 'width:60px' }, copyBtn(String(v), k)))))),
    h('div', { class: 'row', style: 'margin:12px 0 6px' }, h('strong', {}, 'PHPMailer'), copyBtn(php, 'PHPMailer code')), h('pre', { class: 'code' }, php),
    h('div', { class: 'row', style: 'margin:12px 0 6px' }, h('strong', {}, '.env'), copyBtn(env, '.env')), h('pre', { class: 'code' }, env),
    selfSigned ? h('p', { class: 'help', style: 'margin-top:8px' }, 'The server uses a self-signed certificate, so apps must allow it (see SMTPOptions) - or get a free certificate above.') : null),
  [h('button', { onclick: () => navigator.clipboard.writeText(all).then(() => toast('All details copied')) }, 'Copy all')]);
}
function testUserDialog(u) {
  let lastTo = '';
  try { lastTo = localStorage.getItem('kp_test_to') || ''; } catch (e) { /* storage blocked */ }
  const dom = (S.cfg.dkim[0] && S.cfg.dkim[0].domain) || S.cfg.hostname || 'example.com';
  const t = { to: lastTo, from: `test@${dom}`, send: true };
  const dlg = modal(`Test ${u.username} (sends from ${poolIps(u.pool) || u.pool})`, h('div', {},
    h('p', { class: 'help' }, 'Logs in with this user exactly like your app would (STARTTLS + AUTH PLAIN on the SMTP AUTH port), sends a test message with a Message-ID, then watches the delivery log and shows what Gmail / Yahoo answered.'),
    h('div', { class: 'form' },
      field('Send to (your inbox)', h('input', { value: t.to, placeholder: 'you@gmail.com', oninput: (e) => { t.to = e.target.value.trim(); } })),
      field('From', h('input', { value: t.from, oninput: (e) => { t.from = e.target.value.trim(); } })))),
  [h('button', { onclick: () => { t.send = false; go(); } }, 'Test login only'),
    h('button', { class: 'primary', onclick: () => { t.send = true; go(); } }, 'Login + send test mail')]);
  async function go() {
    if (t.send && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(t.to)) { toast('Enter the address to send to', true); return; }
    try { localStorage.setItem('kp_test_to', t.to); } catch (e) { /* storage blocked */ }
    dlg.close();
    let baseline = '';
    if (t.send) {
      try {
        const qs = new URLSearchParams({ date: today(), find: t.to, limit: 5, tz: tzOffset() });
        const d0 = await api('GET', `/api/servers/${S.server.id}/maillog?${qs}`);
        baseline = d0.rows.length ? d0.rows[0].ts : '';
      } catch (e) { /* log not readable yet - fine */ }
    }
    let r;
    try {
      r = await api('POST', `/api/servers/${S.server.id}/smtp-test`, { username: u.username, from: t.send ? t.from : '', to: t.send ? t.to : '' });
    } catch (e) { toast(e.message, true); return; }
    const jd = openJob(r.job_id, (j) => {
      if (j.status !== 'success' || !t.send) return;
      const box = h('div', { class: 'cmdres', style: 'margin-top:12px' }, '⏳ Message accepted by KumoMTA - waiting for the delivery result from the recipient server…');
      jd.querySelector('.modal').append(box);
      watchDelivery(t.to, baseline, box, 0);
    });
  }
}
async function watchDelivery(to, baseline, box, n) {
  if (!document.body.contains(box)) return;
  try {
    const qs = new URLSearchParams({ date: today(), find: to, limit: 20, tz: tzOffset() });
    const d = await api('GET', `/api/servers/${S.server.id}/maillog?${qs}`);
    const fresh = d.rows.filter((x) => x.ts > baseline && x.action !== 'received');
    const final = fresh.find((x) => x.action === 'relayed' || x.action === 'failed');
    const last = final || fresh[0];
    if (last) {
      const ok = last.action === 'relayed', fail = last.action === 'failed';
      box.style.background = ok ? '#dcfce7' : fail ? '#fee2e2' : '#fff3cd';
      box.replaceChildren(h('strong', {}, ok ? '✔ DELIVERED' : fail ? '✖ NOT DELIVERED' : '⏳ DEFERRED (KumoMTA will retry)'),
        ` from ${last.ip || last.source} at ${last.ts}\n`, h('span', { class: 'mono small' }, last.report),
        ok ? h('div', { class: 'small', style: 'margin-top:4px' }, 'The recipient server accepted it. If it is not in the inbox, check Spam / Promotions.') : null);
      if (final) return;
    }
  } catch (e) { /* keep waiting */ }
  if (n >= 30) {
    box.replaceChildren('No delivery result yet after 2 minutes. Check Monitor > Dashboard for this recipient (it may still be queued).');
    return;
  }
  setTimeout(() => watchDelivery(to, baseline, box, n + 1), 4000);
}

// Per-IP users: one single-IP pool + one locked SMTP login per sending IP
function poolIps(poolName) {
  const p = S.cfg.pools.find((x) => x.name === poolName);
  if (!p) return '';
  const addr = Object.fromEntries(S.cfg.sources.map((x) => [x.name, x.source_address]));
  return p.members.map((m) => addr[m.source] || m.source).join(' ');
}
function perIpWizard() {
  const c = S.cfg;
  const o = { prefix: 'ip', lock: true, hostnames: true };
  const ips = c.sources.filter((x) => x.enabled && x.source_address);
  const dlg = modal('Create one SMTP user per IP', h('div', {},
    h('p', { class: 'help' }, `For each of the ${ips.length} enabled IPs this creates a pool containing only that IP and an SMTP login that sends through it. Your app (e.g. PHPMailer with credentials from MySQL) then picks the IP simply by logging in with that IP's user. IPs that already have such a user are skipped.`),
    h('div', { class: 'form' },
      field('Username prefix', h('input', { value: o.prefix, oninput: (e) => { o.prefix = e.target.value.trim(); } }), 'user = prefix-203-0-113-10')),
    h('p', {}, chkLocal(o, 'lock', 'Lock each user to its IP (ignore the pool header) - recommended')),
    h('p', {}, chkLocal(o, 'hostnames', 'Give each IP its own hostname (mta1, mta2, …) - recommended'))),
  h('button', { class: 'primary', onclick: () => {
    if (!/^[A-Za-z0-9._-]{0,40}$/.test(o.prefix)) { toast('Prefix: letters, digits, . _ -', true); return; }
    const created = [];
    let skipped = 0;
    const poolNames = new Set(c.pools.map((p) => p.name));
    const userNames = new Set(c.smtp_users.map((u) => u.username));
    for (const src of ips) {
      let pool = c.pools.find((p) => p.members.length === 1 && p.members[0].source === src.name);
      if (!pool) {
        let name = `pool-${src.name}`;
        while (poolNames.has(name)) name += '-1';
        pool = { name, members: [{ source: src.name, weight: 1 }] };
        c.pools.push(pool); poolNames.add(name);
      }
      if (c.smtp_users.some((u) => u.pool === pool.name)) { skipped++; continue; }
      let uname = `${o.prefix ? o.prefix + '-' : ''}${src.source_address.replace(/[.:]+/g, '-')}`;
      while (userNames.has(uname)) uname += '-1';
      userNames.add(uname);
      const u = { username: uname, password: genPassword(), pool: pool.name, allow_override: !o.lock, enabled: true, note: `IP ${src.source_address}` };
      c.smtp_users.push(u); created.push(u);
    }
    if (!c.smtp_auth.enabled) c.smtp_auth.enabled = true;
    dlg.close();
    markDirty(); renderTab();
    toast(`Created ${created.length} user(s)${skipped ? `, skipped ${skipped} IP(s) that already have one` : ''}.`);
    if (created.length) {
      const dupes = c.sources.filter((x) => x.enabled && (!x.ehlo_domain || x.ehlo_domain === c.hostname || c.sources.filter((y) => y.ehlo_domain === x.ehlo_domain).length > 1));
      if (o.hostnames && dupes.length) uniqueHostnamesDialog(() => exportCreds(created)); else exportCreds(created);
    }
  } }, 'Create users'));
}

function sqlStr(v) { return "'" + String(v).replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'"; }
function exportCreds(users) {
  const c = S.cfg;
  const port = (c.smtp_auth.listen[0] || '0.0.0.0:587').split(':').pop();
  const o = { host: c.hostname || S.server.host || '', table: 'smtp_servers', perIp: true };
  const rows = () => users.map((u) => ({ host: (o.perIp && userHost(u)) || o.host, port, user: u.username, pass: u.password, ip: poolIps(u.pool), pool: u.pool }));
  const csv = () => ['smtp_host,smtp_port,smtp_user,smtp_pass,smtp_secure,auth_type,source_ip,pool',
    ...rows().map((r) => [r.host, r.port, r.user, r.pass, 'tls', 'PLAIN', r.ip, r.pool].join(','))].join('\n');
  const sql = () => {
    const t = '`' + o.table.replace(/[^A-Za-z0-9_]/g, '') + '`';
    return `CREATE TABLE IF NOT EXISTS ${t} (
  id INT AUTO_INCREMENT PRIMARY KEY,
  smtp_host VARCHAR(255) NOT NULL,
  smtp_port INT NOT NULL DEFAULT 587,
  smtp_user VARCHAR(128) NOT NULL UNIQUE,
  smtp_pass VARCHAR(255) NOT NULL,
  smtp_secure VARCHAR(10) NOT NULL DEFAULT 'tls',
  auth_type VARCHAR(10) NOT NULL DEFAULT 'PLAIN',
  source_ip VARCHAR(45) NOT NULL,
  pool VARCHAR(64) NOT NULL,
  active TINYINT(1) NOT NULL DEFAULT 1
);

INSERT INTO ${t} (smtp_host, smtp_port, smtp_user, smtp_pass, smtp_secure, auth_type, source_ip, pool) VALUES
${rows().map((r) => `  (${sqlStr(r.host)}, ${r.port}, ${sqlStr(r.user)}, ${sqlStr(r.pass)}, 'tls', 'PLAIN', ${sqlStr(r.ip)}, ${sqlStr(r.pool)})`).join(',\n')}
ON DUPLICATE KEY UPDATE smtp_pass = VALUES(smtp_pass), smtp_host = VALUES(smtp_host), source_ip = VALUES(source_ip), pool = VALUES(pool);`;
  };
  const php = `// Pick one active IP account from MySQL and send through it
$row = $pdo->query("SELECT * FROM ${o.table} WHERE active = 1 ORDER BY RAND() LIMIT 1")->fetch();
$mail = new PHPMailer\\PHPMailer\\PHPMailer(true);
$mail->isSMTP();
$mail->Host       = $row['smtp_host'];
$mail->Port       = (int)$row['smtp_port'];
$mail->SMTPSecure = PHPMailer\\PHPMailer\\PHPMailer::ENCRYPTION_STARTTLS;
$mail->SMTPAuth   = true;
$mail->AuthType   = 'PLAIN';
$mail->Username   = $row['smtp_user'];     // this login = mail leaves from $row['source_ip']
$mail->Password   = $row['smtp_pass'];${c.smtp_auth.tls_certificate ? '' : `
$mail->SMTPOptions = ['ssl' => ['verify_peer' => false, 'verify_peer_name' => false, 'allow_self_signed' => true]];`}`;
  const sqlBox = h('textarea', { rows: 12, readonly: true }, '');
  const csvBox = h('textarea', { rows: 6, readonly: true }, '');
  const table = h('div', {});
  const redraw = () => {
    sqlBox.value = sql(); csvBox.value = csv();
    table.replaceChildren(h('table', {}, h('thead', {}, h('tr', {}, ['SMTP user', 'Password', 'Sends from IP', 'Host', 'Port'].map((x) => h('th', {}, x)))),
      h('tbody', {}, rows().map((r) => h('tr', {}, h('td', { class: 'mono' }, r.user), h('td', { class: 'mono' }, r.pass), h('td', { class: 'mono' }, r.ip), h('td', {}, r.host), h('td', {}, r.port))))));
  };
  const download = () => {
    const a = h('a', { href: URL.createObjectURL(new Blob([csv()], { type: 'text/csv' })), download: `smtp-users-${S.server.name}.csv` });
    document.body.append(a); a.click(); a.remove();
  };
  redraw();
  const dlg = modal(`SMTP credentials (${users.length})`, h('div', {},
    h('div', { class: 'cmdres' }, 'Save, then Deploy so KumoMTA accepts these logins. You can view them again any time with 👁 Show or Credentials in the SMTP Users table.'),
    h('div', { class: 'form', style: 'margin-bottom:10px' },
      field('SMTP host (fallback)', h('input', { value: o.host, oninput: (e) => { o.host = e.target.value.trim(); redraw(); } })),
      h('label', { class: 'chk', style: 'align-self:end' }, h('input', { type: 'checkbox', checked: o.perIp, onchange: (e) => { o.perIp = e.target.checked; redraw(); } }), 'Use each IP’s own hostname'),
      field('MySQL table name', h('input', { value: o.table, oninput: (e) => { o.table = e.target.value.trim() || 'smtp_servers'; redraw(); } }))),
    table,
    h('div', { class: 'row', style: 'margin:12px 0 6px' }, h('strong', {}, 'MySQL'), h('button', { class: 'sm', onclick: () => navigator.clipboard.writeText(sql()).then(() => toast('SQL copied')) }, 'Copy SQL')), sqlBox,
    h('div', { class: 'row', style: 'margin:12px 0 6px' }, h('strong', {}, 'CSV'), h('button', { class: 'sm', onclick: download }, 'Download CSV')), csvBox,
    h('div', { class: 'row', style: 'margin:12px 0 6px' }, h('strong', {}, 'PHP (PHPMailer) using the table'), h('button', { class: 'sm', onclick: () => navigator.clipboard.writeText(php).then(() => toast('Copied')) }, 'Copy')),
    h('pre', { class: 'code' }, php),
    h('p', { class: 'help', style: 'margin-top:10px' }, 'After saving: open Deploy and push the config, then use “Test a login” for one of the users.')),
  [h('button', { onclick: download }, 'Download CSV'),
    S.dirty ? h('button', { class: 'primary', onclick: async () => { await saveConfig(); dlg.close(); } }, 'Save config') : null]);
}

// ----------------------------------------------------------------- DKIM tab
function dnsRecord(d) {
  if (!d.public_key) return null;
  const val = `v=DKIM1; k=${d.key_type || (d.algo === 'ed25519' ? 'ed25519' : 'rsa')}; p=${d.public_key}`;
  const parts = val.match(/.{1,250}/g); // TXT strings are limited to 255 chars each
  return `${d.selector}._domainkey.${d.domain}. IN TXT ( ${parts.map((x) => `"${x}"`).join(' ')} )`;
}
// Domains overview: how many domains are added, and how much mail each one sent (from the delivery log)
function domainSummary(g) {
  const c = S.cfg, sid = S.server.id;
  const D = S.domStats && S.domStats.sid === sid ? S.domStats : (S.domStats = { sid, date: today(), data: null, loading: false, err: '' });
  const load = async () => {
    D.loading = true; renderTab();
    try { D.data = await api('GET', `/api/servers/${sid}/maillog?${new URLSearchParams({ date: D.date, limit: 1, tz: tzOffset() })}`); D.err = ''; }
    catch (e) { D.err = e.message; }
    D.loading = false; renderTab();
  };
  if (!D.data && !D.loading && !D.err) setTimeout(load, 0);
  const stats = (D.data && D.data.by_sender_domain) || {};
  const added = new Set(c.dkim.map((d) => d.domain.toLowerCase()));
  const extra = Object.keys(stats).filter((d) => d && !added.has(d.toLowerCase()));
  const sum = (x) => (x.relayed || 0) + (x.delayed || 0) + (x.failed || 0);
  const rate = (x) => { const t = (x.relayed || 0) + (x.failed || 0); return t ? Math.round((100 * (x.relayed || 0)) / t) + '%' : '—'; };
  const dns = (d) => { const r = (S.dns || {})[d]; if (!r || r.error) return h('span', { class: 'muted small' }, 'not checked');
    const b = (ok, t) => h('span', { class: 'badge ' + (ok ? 'ok' : 'bad'), style: 'margin-right:3px' }, t);
    return [b(r.spf && r.spf.ok, 'SPF'), b(r.dkim && r.dkim.published && r.dkim.matches, 'DKIM'), b(r.dmarc && r.dmarc.ok, 'DMARC')]; };
  const row = (d, isAdded, sel) => { const x = stats[d] || stats[d.toLowerCase()] || {};
    return h('tr', {},
      h('td', {}, h('strong', {}, d)), h('td', {}, isAdded ? h('span', { class: 'badge ok' }, `DKIM ${sel}`) : h('span', { class: 'badge warn' }, 'not added - not signed')),
      h('td', {}, isAdded ? dns(d) : ''),
      h('td', { style: 'text-align:right' }, x.received || 0), h('td', { class: 'st-relayed', style: 'text-align:right' }, x.relayed || 0),
      h('td', { class: 'st-delayed', style: 'text-align:right' }, x.delayed || 0), h('td', { class: 'st-failed', style: 'text-align:right' }, x.failed || 0),
      h('td', { style: 'text-align:right' }, rate(x)),
      h('td', {}, isAdded ? h('button', { class: 'sm', onclick: () => checkDns(d) }, 'Check DNS')
        : isAdmin() ? h('button', { class: 'sm', onclick: () => { g.domain = d; const el = document.getElementById('newdom'); if (el) { el.value = d; el.scrollIntoView({ block: 'center' }); el.focus(); } } }, 'Add') : null)); };
  const totalAll = Object.values(stats).reduce((a, x) => a + sum(x), 0);
  return h('div', { class: 'card' },
    h('div', { class: 'row', style: 'margin-bottom:10px' },
      h('h2', { style: 'margin:0;flex:1' }, `Domains - ${c.dkim.length} added`),
      h('input', { type: 'date', value: D.date, max: today(), onchange: (e) => { D.date = e.target.value || today(); D.data = null; load(); } }),
      h('button', { onclick: load }, D.loading ? 'Loading…' : 'Refresh'),
      c.dkim.length ? h('button', { onclick: async () => { for (const d of c.dkim) await checkDns(d.domain, true); renderTab(); } }, 'Check DNS for all') : null),
    D.err ? h('div', { class: 'errors' }, D.err) : null,
    h('div', { class: 'tw' }, h('table', { class: 'acct' },
      h('thead', {}, h('tr', {}, ['Domain', 'Status', 'DNS', 'Received', 'Delivered', 'Deferred', 'Failed', 'Rate', ''].map((x) => h('th', {}, x)))),
      h('tbody', {}, c.dkim.map((d) => row(d.domain, true, d.selector)), extra.map((d) => row(d, false)),
        !c.dkim.length && !extra.length ? h('tr', {}, h('td', { colspan: 9, class: 'muted' }, 'No domains yet - add one below.')) : null))),
    h('p', { class: 'help' }, `Mail counts are for ${D.date} by the From domain (${totalAll} messages in total). "not added" = mail was sent from that domain without a DKIM key - add it below.`));
}

function tabDkim() {
  const c = S.cfg;
  const now = new Date();
  const g = { domain: '', selector: `s${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}`, algo: 'sha256', bits: 2048, overwrite: false };
  return h('div', {},
    domainSummary(g),
    isAdmin() ? h('div', { class: 'card' }, h('h2', {}, 'Add a new domain'),
      h('p', { class: 'help' }, 'Type the domain and click Add domain: a DKIM key is created on the server at /opt/kumomta/etc/dkim/<domain>/<selector>.key (owned by kumod) and records the public key here so you can publish the DNS TXT record. Then publish DNS (SPF / DKIM / DMARC) and Deploy to start signing.'),
      h('div', { class: 'form' },
        field('Domain', h('input', { id: 'newdom', placeholder: 'example.com', value: g.domain, oninput: (e) => { g.domain = e.target.value.trim(); } })),
        field('Selector', h('input', { value: g.selector, oninput: (e) => { g.selector = e.target.value.trim(); } })),
        field('Algorithm', h('select', { onchange: (e) => { g.algo = e.target.value; } }, h('option', { value: 'sha256' }, 'RSA-SHA256'), h('option', { value: 'ed25519' }, 'Ed25519'))),
        field('RSA key size', h('select', { onchange: (e) => { g.bits = +e.target.value; } }, [2048, 1024, 4096].map((b) => h('option', { value: b }, b))))),
      h('div', { class: 'row', style: 'margin-top:12px' }, chkLocal(g, 'overwrite', 'Overwrite existing key (rotation)'),
        h('button', { class: 'primary', onclick: () => {
          g.domain = (document.getElementById('newdom') || {}).value?.trim() || g.domain;
          if (!g.domain) { toast('Type the domain first.', true); return; }
          if (S.dirty) { toast('Save your config changes first.', true); return; }
          act(() => api('POST', `/api/servers/${S.server.id}/dkim/generate`, g)).then((r) => openJob(r.job_id, async () => {
            setCfg(await api('GET', `/api/servers/${S.server.id}/config`)); renderTab();
          }));
        } }, 'Add domain'),
        h('button', { onclick: () => importDkimDialog((document.getElementById('newdom') || {}).value?.trim() || '') }, 'Import existing key…')),
      h('p', { class: 'help', style: 'margin-top:8px' }, 'Already sending from this domain somewhere else (PowerMTA, another server, an ESP)? Use "Import existing key…" and paste that DKIM private key: the DNS record you already published keeps working, nothing to change in DNS.')) : null,
    h('div', { class: 'card' },
      h('div', { class: 'row', style: 'margin-bottom:10px' }, h('h2', { style: 'margin:0;flex:1' }, `DNS records & keys (${c.dkim.length})`),
        c.dkim.length ? h('button', { onclick: async () => { for (const d of c.dkim) await checkDns(d.domain, true); renderTab(); } }, 'Check DNS for all') : null,
        isAdmin() ? h('button', { onclick: () => { c.dkim.push({ domain: '', selector: 'default', algo: 'sha256', public_key: '' }); markDirty(); renderTab(); } }, '+ Add existing key') : null),
      c.dkim.length ? c.dkim.map((d, i) => h('div', { class: 'pool', style: 'margin-bottom:10px' },
        h('div', { class: 'form' },
          field('Domain', inp(d, 'domain')), field('Selector', inp(d, 'selector')),
          field('Algorithm', sel(d, 'algo', [['sha256', 'RSA-SHA256'], ['ed25519', 'Ed25519']])),
          field('Key file on server', h('input', { disabled: true, value: `/opt/kumomta/etc/dkim/${d.domain}/${d.selector}.key` }))),
        dnsRecord(d) ? h('div', { style: 'margin-top:10px' }, h('div', { class: 'row' }, h('strong', { class: 'small' }, 'DNS record to publish'),
          h('button', { class: 'sm', onclick: () => navigator.clipboard.writeText(dnsRecord(d)).then(() => toast('Copied')) }, 'Copy')),
        h('pre', { class: 'code', style: 'white-space:pre-wrap;word-break:break-all;margin-top:6px' }, dnsRecord(d)))
          : h('p', { class: 'small muted' }, 'No public key recorded - key must already exist on the server at the path above.'),
        dnsResult(d.domain),
        h('div', { class: 'row', style: 'margin-top:8px' },
          h('button', { class: 'sm', onclick: () => checkDns(d.domain) }, 'Check DNS (SPF / DKIM / DMARC)'),
          isAdmin() ? h('button', { class: 'sm danger', onclick: () => { c.dkim.splice(i, 1); markDirty(); renderTab(); } }, 'Stop signing this domain') : null)))
        : h('div', { class: 'empty' }, 'No DKIM domains configured.')),
    h('div', { class: 'card' }, h('h2', {}, 'Signed headers'), field('Headers included in the DKIM signature', listInp(c, 'dkim_headers', 'From, To, Subject…'))));
}


// Install an existing DKIM private key on the server (domain moved from another MTA / provider)
function importDkimDialog(domain) {
  const f = { domain: domain || '', selector: '', private_key: '', overwrite: false };
  const err = h('div', {});
  const dlg = modal('Import an existing DKIM key', h('div', {},
    h('p', { class: 'help' }, 'Paste the PRIVATE key of a domain that already has a DKIM record in DNS. Find the selector in your DNS: the TXT record is named <selector>._domainkey.<domain> (e.g. s1._domainkey.example.com → selector "s1"). The key is written to /opt/kumomta/etc/dkim/<domain>/<selector>.key (owner kumod, mode 600); it is never stored in the portal database or job history.'),
    h('div', { class: 'form' },
      field('Domain', h('input', { value: f.domain, placeholder: 'example.com', oninput: (e) => { f.domain = e.target.value.trim(); } })),
      field('Selector', h('input', { placeholder: 's1 / default / k1', oninput: (e) => { f.selector = e.target.value.trim(); } }))),
    field('Private key (PEM)', h('textarea', { rows: 10, spellcheck: false, autocomplete: 'off', placeholder: '-----BEGIN PRIVATE KEY-----\n…\n-----END PRIVATE KEY-----',
      style: 'font-family:monospace;font-size:12px', oninput: (e) => { f.private_key = e.target.value; } })),
    h('div', { style: 'margin-top:8px' }, chkLocal(f, 'overwrite', 'Replace the key if this selector already has a different one (old key is backed up)')),
    err),
    h('button', { class: 'primary', onclick: async () => {
      if (S.dirty) { toast('Save your config changes first.', true); return; }
      try {
        const r = await api('POST', `/api/servers/${S.server.id}/dkim/import`, f);
        dlg.close();
        openJob(r.job_id, async () => { setCfg(await api('GET', `/api/servers/${S.server.id}/config`)); renderTab(); });
      } catch (e) { err.replaceChildren(h('div', { class: 'errors', style: 'margin-top:10px' }, e.message)); }
    } }, 'Import key'));
}

async function checkDns(domain, quiet) {
  S.dns = S.dns || {};
  try { S.dns[domain] = await api('POST', `/api/servers/${S.server.id}/dns-check`, { domain }); }
  catch (e) { S.dns[domain] = { error: e.message }; }
  if (!quiet) renderTab();
}
function dnsResult(domain) {
  const r = (S.dns || {})[domain];
  if (!r) return null;
  if (r.error) return h('div', { class: 'errors', style: 'margin-top:8px' }, r.error);
  const ipEntries = Object.entries(r.spf.ips || {});
  const covered = ipEntries.filter(([, v]) => v).length;
  const b = (ok, text, warn) => h('span', { class: 'badge ' + (ok ? 'ok' : warn ? 'warn' : 'bad') }, text);
  return h('div', { class: 'kv', style: 'margin-top:10px' },
    h('div', {}, 'SPF'), h('div', {}, r.spf.record ? b(r.spf.ok, r.spf.ok ? 'found' : r.spf.note) : b(false, 'missing'), ' ',
      ipEntries.length ? b(covered === ipEntries.length, `${covered}/${ipEntries.length} IPs listed`, true) : null,
      ipEntries.length && covered < ipEntries.length ? h('div', { class: 'small muted' }, 'Not listed by ip4:/ip6: ' + ipEntries.filter(([, v]) => !v).map(([k]) => k).join(', ') + ' (includes are not expanded)') : null,
      r.spf.record ? h('div', { class: 'mono small', style: 'word-break:break-all' }, r.spf.record) : null),
    h('div', {}, 'DKIM'), h('div', {}, r.dkim && r.dkim.name ? [b(r.dkim.published, r.dkim.published ? 'published' : 'not published'), ' ',
      r.dkim.published ? b(r.dkim.matches, r.dkim.matches ? 'matches key' : 'different key') : null, h('div', { class: 'mono small' }, r.dkim.name)] : h('span', { class: 'muted' }, 'no key in portal')),
    h('div', {}, 'DMARC'), h('div', {}, b(r.dmarc.ok, r.dmarc.ok ? 'found' : 'missing'), r.dmarc.record ? h('div', { class: 'mono small' }, r.dmarc.record) : null));
}

// -------------------------------------------------------------- Domains tab
function tabDomains() {
  const c = S.cfg;
  return h('div', { class: 'card' },
    h('div', { class: 'row', style: 'margin-bottom:10px' }, h('h2', { style: 'margin:0;flex:1' }, 'Listener domains'),
      isAdmin() ? h('button', { onclick: () => { c.listener_domains.push({ domain: '', relay_to: false, log_oob: true, log_arf: true }); markDirty(); renderTab(); } }, '+ Add domain') : null),
    h('p', { class: 'help' }, 'Domains this server accepts inbound mail for: “relay” lets anyone relay to it (e.g. inbound forwarding), “OOB” and “ARF” process out-of-band bounces and feedback-loop complaints sent to the domain (point its MX at this server). Relaying from your own apps is controlled by “Relay hosts” in Listeners & settings.'),
    c.listener_domains.length ? h('table', {}, h('thead', {}, h('tr', {}, ['Domain', 'Relay to', 'Log OOB bounces', 'Log ARF/FBL', ''].map((x) => h('th', {}, x)))),
      h('tbody', {}, c.listener_domains.map((d, i) => h('tr', {},
        h('td', {}, inp(d, 'domain', { ph: 'bounce.example.com' })), h('td', {}, chk(d, 'relay_to')), h('td', {}, chk(d, 'log_oob')), h('td', {}, chk(d, 'log_arf')),
        h('td', { style: 'width:40px' }, isAdmin() ? h('button', { class: 'sm danger', onclick: () => { c.listener_domains.splice(i, 1); markDirty(); renderTab(); } }, '✕') : null)))))
      : h('div', { class: 'empty' }, 'No listener domains.'));
}

// -------------------------------------------------------------- Shaping tab
const SHAPE_FIELDS = [
  ['connection_limit', 'Max connections', 'number', '10'],
  ['max_connection_rate', 'Connection rate', 'text', '100/min'],
  ['max_deliveries_per_connection', 'Msgs per connection', 'number', '100'],
  ['max_message_rate', 'Message rate', 'text', '500/h'],
  ['idle_timeout', 'Idle timeout', 'text', '60s'],
  ['connect_timeout', 'Connect timeout', 'text', '60s'],
  ['max_ready', 'Max ready queue', 'number', '1024'],
  ['consecutive_connection_failures_before_delay', 'Conn failures before delay', 'number', '100'],
];
function tabShaping() {
  const c = S.cfg;
  const srcOpts = [['', 'all IPs'], ...c.sources.map((s) => [s.name, s.name])];

  return h('div', {},
    h('div', { class: 'card' },
      h('div', { class: 'row' }, h('h2', { style: 'margin:0;flex:1' }, 'Traffic shaping rules'),
        isAdmin() ? [
          h('button', { onclick: () => { c.shaping.push({ domain: '', source: '', settings: {} }); markDirty(); renderTab(); } }, '+ Add rule'),
        ] : null),
      h('p', { class: 'help', style: 'margin-top:8px' }, 'Like PowerMTA <domain> blocks. “default” applies to every destination; a domain rule overrides it; choose a source IP to set per-IP limits for that domain (great for warm-up: e.g. 500/h on a new IP for gmail.com). These are written to shaping.toml on top of KumoMTA’s built-in community rules, which already handle Gmail, Yahoo, Outlook and other big providers - only add a rule for those if you need a stricter limit (validation will show a harmless “also matched by provider” warning). Rates: 100/s, 2000/h, 50000/d.')),
    c.shaping.map((r, i) => h('div', { class: 'card' },
      h('div', { class: 'row', style: 'margin-bottom:10px' },
        h('strong', {}, 'Destination'), inp(r, 'domain', { ph: 'gmail.com or default' }),
        h('strong', {}, 'Source IP'), sel(r, 'source', srcOpts),
        h('div', { style: 'flex:1' }),
        isAdmin() ? h('button', { class: 'sm danger', onclick: () => { c.shaping.splice(i, 1); markDirty(); renderTab(); } }, 'Remove') : null),
      h('div', { class: 'form' },
        SHAPE_FIELDS.map(([k, label, type, ph]) => field(label, inp(r.settings, k, { type, ph }))),
        field('TLS', sel(r.settings, 'enable_tls', [['', '(inherit)'], ['Opportunistic', 'Opportunistic'], ['OpportunisticInsecure', 'Opportunistic, no verify'], ['Required', 'Required'], ['RequiredInsecure', 'Required, no verify'], ['Disabled', 'Disabled']]))))));
}

// ------------------------------------------------------------- Settings tab
function tabSettings() {
  const c = S.cfg;
  return h('div', {},
    h('div', { class: 'card' }, h('h2', {}, 'SMTP & HTTP listeners'),
      h('div', { class: 'form' },
        field('Server hostname (SMTP banner)', inp(c, 'hostname', { ph: 'mta.example.com' })),
        field('SMTP listen addresses', listInp(c, 'smtp_listen', '0.0.0.0:25, 0.0.0.0:587'), 'comma separated host:port'),
        field('Relay hosts (allowed to inject)', listInp(c, 'relay_hosts', '127.0.0.1, 10.0.0.0/24'), 'IPs/CIDRs of your apps'),
        field('HTTP API listen', inp(c, 'http_listen', { ph: '127.0.0.1:8000' })),
        field('HTTP trusted hosts', listInp(c, 'http_trusted_hosts', '127.0.0.1, ::1'))),
      h('p', {}, chk(c, 'tsa_enabled', 'Enable TSA automation (auto-throttles based on remote responses; requires kumo-tsa-daemon)'))),
    h('div', { class: 'card' }, h('h2', {}, 'Routing headers & queue defaults'),
      h('div', { class: 'form' },
        field('Pool header (pick a pool by name)', inp(c, 'tenant_header', { ph: 'X-Tenant' })),
        field('Campaign header', inp(c, 'campaign_header', { ph: 'X-Campaign' })),
        field('Max message age', inp(c.queue_defaults, 'max_age', { ph: '3 days' })),
        field('Retry interval', inp(c.queue_defaults, 'retry_interval', { ph: '20 minutes' })),
        field('Max retry interval', inp(c.queue_defaults, 'max_retry_interval', { ph: '8 hours' }))),
      h('p', {}, chk(c, 'remove_tenant_header', 'Strip the pool header before delivery'))),
    h('div', { class: 'card' }, h('h2', {}, 'Log cleanup'),
      h('p', { class: 'help' }, 'Delivery logs in /var/log/kumomta grow every day. This installs a nightly cron job on the server (03:17) that deletes logs older than the number of days below, and policy backups older than 30 days. 0 = turn off.'),
      (() => {
        const lr = { days: c.log_retention_days ?? 3 };
        return h('div', { class: 'row' },
          h('label', { class: 'chk' }, 'Keep logs for', h('input', { type: 'number', min: 0, max: 365, value: lr.days, style: 'width:80px', oninput: (e) => { lr.days = +e.target.value; } }), 'day(s)'),
          isAdmin() ? h('button', { class: 'primary', onclick: () => act(() => api('POST', `/api/servers/${S.server.id}/log-retention`, { days: lr.days }))
            .then((r) => openJob(r.job_id, async () => { if (!S.dirty) { setCfg(await api('GET', `/api/servers/${S.server.id}/config`)); renderTab(); } })) }, 'Apply on server') : null);
      })()),
    h('div', { class: 'card' }, h('h2', {}, 'Custom init.lua (advanced)'),
      h('p', { class: 'help' }, 'Leave empty to let the portal generate init.lua. If you paste a policy here it is deployed as-is (the TOML helper files are still generated, so your policy can keep using them).'),
      h('textarea', { rows: 14, value: c.custom_init_lua || '', disabled: !isAdmin(), placeholder: '-- empty = generated policy', oninput: (e) => { c.custom_init_lua = e.target.value; markDirty(); } })));
}

// --------------------------------------------------------------- Deploy tab
function renderDiff(text) {
  if (!text) return h('div', { class: 'muted small' }, 'No changes.');
  return h('pre', { class: 'code diff' }, text.split('\n').map((l) =>
    h('span', { class: l.startsWith('@@') ? 'hunk' : l.startsWith('+') && !l.startsWith('+++') ? 'add' : l.startsWith('-') && !l.startsWith('---') ? 'del' : '' }, l + '\n')));
}
function tabDeploy() {
  const sid = S.server.id;
  const opts = { validate: true, restart: 'auto', note: '' };
  const prevBox = h('div', {});
  const verBox = h('div', {}, h('div', { class: 'muted' }, 'Loading…'));
  const drawPreview = () => {
    if (!S.preview) { prevBox.replaceChildren(h('div', { class: 'muted' }, 'Click “Preview” to render the files.')); return; }
    const changed = S.preview.files.filter((f) => f.changed).length;
    prevBox.replaceChildren(
      h('div', { class: 'row', style: 'margin-bottom:10px' },
        h('span', {}, S.preview.has_deployed ? `${changed} of ${S.preview.files.length} files differ from the last successful deploy` : 'First deploy from the portal - all files are new'),
        h('div', { style: 'flex:1' }),
        h('label', { class: 'chk' }, h('input', { type: 'checkbox', checked: S.showDiff, onchange: (e) => { S.showDiff = e.target.checked; drawPreview(); } }), 'show diff only')),
      ...S.preview.files.map((f) => h('details', { open: f.changed && S.preview.has_deployed, style: 'margin-bottom:8px' },
        h('summary', { style: 'cursor:pointer' }, h('span', { class: 'mono' }, f.path), ' ', f.changed ? h('span', { class: 'badge warn' }, 'changed') : h('span', { class: 'badge' }, 'unchanged')),
        h('div', { style: 'margin-top:6px' }, S.showDiff && S.preview.has_deployed ? renderDiff(f.diff) : h('pre', { class: 'code' }, f.content)))));
  };
  const loadPreview = async () => {
    S.preview = await act(() => api('POST', `/api/servers/${sid}/preview`, {}));
    drawPreview();
  };
  const loadVersions = async () => {
    const vs = await api('GET', `/api/servers/${sid}/versions`);
    verBox.replaceChildren(vs.length ? h('table', {}, h('thead', {}, h('tr', {}, ['Version', 'When', 'By', 'Note', 'Status', ''].map((x) => h('th', {}, x)))),
      h('tbody', {}, vs.map((v) => h('tr', {},
        h('td', {}, `v${v.id}`), h('td', { class: 'small' }, fmt(v.created)), h('td', {}, v.created_by), h('td', {}, v.note),
        h('td', {}, jobBadge(v.status === 'applied' ? 'success' : v.status === 'failed' ? 'failed' : v.status)),
        h('td', { class: 'row' },
          h('button', { class: 'sm', onclick: () => viewVersion(v.id) }, 'Files'),
          v.job_id ? h('button', { class: 'sm', onclick: () => openJob(v.job_id) }, 'Log') : null,
          isAdmin() && v.status === 'applied' ? h('button', { class: 'sm', onclick: () => {
            if (!confirm(`Re-deploy v${v.id} to ${S.server.name}?`)) return;
            act(() => api('POST', `/api/servers/${sid}/versions/${v.id}/rollback`, {})).then((r) => openJob(r.job_id, () => { S.preview = null; renderTab(); }));
          } }, 'Rollback') : null)))))
      : h('div', { class: 'empty' }, 'Nothing deployed yet.'));
  };
  setTimeout(() => { drawPreview(); loadVersions(); if (!S.preview && !S.dirty) loadPreview(); });
  return h('div', {},
    h('div', { class: 'card' },
      h('div', { class: 'row', style: 'margin-bottom:12px' }, h('h2', { style: 'margin:0;flex:1' }, 'Deploy configuration'),
        h('button', { onclick: loadPreview }, 'Preview')),
      S.dirty ? h('div', { class: 'errors' }, 'You have unsaved changes. Save them first - deploy always uses the saved config.') : null,
      isAdmin() ? [
        h('div', { class: 'row', style: 'margin-bottom:12px' },
          chkLocal(opts, 'validate', 'Validate first (live config untouched if invalid)'),
          h('label', { class: 'chk' }, 'Restart:', h('select', { onchange: (e) => { opts.restart = e.target.value; } },
            h('option', { value: 'auto' }, 'Auto - only when listeners/ports change (recommended)'),
            h('option', { value: 'always' }, 'Always restart KumoMTA'),
            h('option', { value: 'never' }, 'Never (hot reload only)'))),
          h('input', { placeholder: 'Change note (optional)', style: 'flex:1;min-width:200px', oninput: (e) => { opts.note = e.target.value; } }),
          h('button', { class: 'primary', disabled: S.dirty, onclick: () => {
            if (!confirm(`Deploy the saved config to ${S.server.name}?`)) return;
            act(() => api('POST', `/api/servers/${sid}/deploy`, opts)).then((r) => openJob(r.job_id, () => { S.preview = null; loadVersions(); loadPreview(); }));
          } }, 'Deploy to server')),
        h('p', { class: 'help' }, 'Safe deploy: the new config is validated in a staging folder first, so an invalid config never reaches KumoMTA. Then the live policy is backed up (/opt/kumomta/etc/policy-backups, last 20 kept) and replaced. KumoMTA restarts only when listeners change; if it does not come back up, the previous config is restored and KumoMTA is started again. Only one deploy runs at a time.'),
      ] : null,
      prevBox),
    h('div', { class: 'card' }, h('h2', {}, 'Deploy history'), verBox));
}
async function viewVersion(vid) {
  const v = await act(() => api('GET', `/api/servers/${S.server.id}/versions/${vid}`));
  modal(`Version v${vid} - ${fmt(v.created)}`, h('div', {}, Object.entries(v.files).map(([p, c]) =>
    h('details', { style: 'margin-bottom:8px' }, h('summary', { class: 'mono' }, p), h('pre', { class: 'code' }, c)))));
}

// -------------------------------------------------------------- Console tab
function tabConsole() {
  const sid = S.server.id;
  const actBox = h('div', { class: 'actions' });
  api('GET', `/api/servers/${sid}/actions`).then((acts) => actBox.replaceChildren(...acts.map((a) =>
    h('button', { title: a.command, onclick: () => runAction(a.id) }, a.title))));
  const ta = h('textarea', { rows: 5, placeholder: 'e.g.  /opt/kumomta/sbin/kcli --endpoint http://127.0.0.1:8000 suspend --domain yahoo.com --reason "paused" --duration 1h',
    onkeydown: (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) run(); } });
  const hist = h('div', { class: 'row', style: 'margin-top:8px' });
  const drawHist = () => hist.replaceChildren(...S.history.slice(0, 8).map((c) => h('button', { class: 'sm', title: c, onclick: () => { ta.value = c; ta.focus(); } }, c.length > 40 ? c.slice(0, 40) + '…' : c)));
  const run = async () => {
    const cmd = ta.value.trim();
    if (!cmd) return;
    S.history = [cmd, ...S.history.filter((x) => x !== cmd)];
    drawHist();
    const r = await act(() => api('POST', `/api/servers/${sid}/exec`, { command: cmd }));
    openJob(r.job_id);
  };
  drawHist();
  const snippets = [
    ['Queue summary', '/opt/kumomta/sbin/kcli --endpoint http://127.0.0.1:8000 queue-summary'],
    ['Suspend a domain', '/opt/kumomta/sbin/kcli --endpoint http://127.0.0.1:8000 suspend --domain yahoo.com --reason "maintenance" --duration 1h'],
    ['Bounce a campaign', '/opt/kumomta/sbin/kcli --endpoint http://127.0.0.1:8000 bounce --campaign CAMPAIGN --reason "purged by admin"'],
    ['Add IP to interface (non-persistent)', 'ip addr add 203.0.113.20/32 dev eth0 && ip -o addr show dev eth0'],
    ['Tail service log', 'journalctl -u kumomta -n 100 --no-pager'],
    ['Port 25 egress test', 'timeout 8 bash -c "</dev/tcp/gmail-smtp-in.l.google.com/25" && echo "port 25 outbound OPEN" || echo "port 25 outbound BLOCKED"'],
  ];
  return h('div', {},
    h('div', { class: 'card' }, h('h2', {}, 'Quick commands'), actBox),
    isAdmin() ? h('div', { class: 'card' }, h('h2', {}, 'Run a command'),
      h('p', { class: 'help' }, `Runs as ${S.server.use_sudo ? 'root via sudo' : S.server.mode === 'local' ? 'the portal user' : S.server.username} on ${S.server.name}. Every command is recorded in the audit log. Ctrl+Enter to run.`),
      ta,
      h('div', { class: 'row', style: 'margin-top:8px' }, h('button', { class: 'primary', onclick: run }, 'Run'),
        h('select', { onchange: (e) => { if (e.target.value) { ta.value = e.target.value; ta.focus(); } e.target.value = ''; } },
          h('option', { value: '' }, 'Insert snippet…'), snippets.map(([l, c]) => h('option', { value: c }, l)))),
      hist) : null);
}


// ------------------------------------------------- Force restart / Config check
const OPS = {
  force: {
    title: 'KUMO Force restart', button: 'Force restart now', admin: true, endpoint: 'force-restart', cls: 'danger',
    confirm: 'Force restart KumoMTA on this server? kumod is killed immediately (queued mail is safe in the spool) and started again.',
    help: 'Use this when KumoMTA is stuck: "systemctl restart" hangs, the service shows failed / "start request repeated too quickly", or a deploy never finishes.',
    steps: ['Stops a hung portal deploy and cancels stuck systemd jobs',
      'Kills kumod hard (SIGKILL) - mail already accepted stays in the spool and is sent after the start',
      'Clears the systemd failure counter (reset-failed)',
      'Validates the live policy - if it is broken, restores the newest backup that validates',
      'Starts kumomta and waits until it is listening on all SMTP ports'],
  },
  cfgcheck: {
    title: 'Config check', button: 'Check config on server', admin: false, endpoint: 'config-check', cls: 'primary',
    help: 'Read-only check - nothing is changed. Shows whether the KumoMTA config is present on the server and matches what is saved in the portal.',
    steps: ['Policy files present (init.lua, sources, queues, DKIM, listener domains, shaping) and identical to the portal\'s saved config',
      'DKIM keys and TLS certificate files exist',
      'Every enabled sending IP is on the server\'s interface',
      'kumod is listening on every SMTP port',
      'Live policy passes kumod --validate'],
  },
};
async function renderOp(kind, sid) {
  const O = OPS[kind];
  const servers = await act(() => api('GET', '/api/servers'));
  if (!servers.length) { layout(kind, h('div', { class: 'card empty' }, 'Add a server first.')); return; }
  if (!sid || !servers.some((x) => x.id === sid)) { location.hash = `#/${kind}/${servers[0].id}`; return; }
  const out = h('div', {});
  const run = async () => {
    if (O.confirm && !confirm(O.confirm)) return;
    const r = await act(() => api('POST', `/api/servers/${sid}/${O.endpoint}`, {}));
    if (!r) return;
    openJob(r.job_id, (j, txt) => {
      const ok = kind === 'force' ? txt.includes('FORCE_RESTART_OK') : txt.includes('CONFIG_OK');
      const warn = kind === 'cfgcheck' && j.status === 'success' && !ok;
      out.replaceChildren(h('div', { class: ok ? 'notice' : (warn ? 'notice warn' : 'errors'), style: 'margin-top:12px' },
        ok ? (kind === 'force' ? 'KumoMTA is running again.' : 'Config is present, valid and matches the portal.')
          : warn ? 'Config is valid, but some files differ from the portal - open the server and Deploy to apply your latest changes.'
            : (kind === 'force' ? 'Force restart did not bring KumoMTA up - see the job output.' : 'Problems found - see the job output.')));
    });
  };
  layout(kind, h('div', { class: 'head' }, h('h1', {}, O.title)),
    h('div', { class: 'card' },
      h('div', { class: 'row' },
        h('label', {}, 'Server ', h('select', { onchange: (e) => { location.hash = `#/${kind}/${e.target.value}`; } },
          servers.map((x) => h('option', { value: x.id, selected: x.id === sid }, x.name)))),
        (!O.admin || isAdmin()) ? h('button', { class: O.cls, onclick: run }, O.button) : h('span', { class: 'help' }, 'Admins only')),
      h('p', { class: 'help' }, O.help),
      h('ol', {}, O.steps.map((x) => h('li', {}, x))),
      out));
}

// ------------------------------------------------------------ Live monitor
// A separate, simple page: per-IP relayed / delayed / failed with auto refresh.
async function renderLive(sid) {
  const servers = await act(() => api('GET', '/api/servers'));
  if (!servers.length) { layout('live', h('div', { class: 'card empty' }, 'Add a server first.')); return; }
  if (!sid || !servers.some((x) => x.id === sid)) { location.hash = `#/live/${servers[0].id}`; return; }
  const L = S.live && S.live.sid === sid ? S.live : (S.live = { sid, date: today(), every: 30, show: 'all', provider: '', data: null, cfg: null, loading: false, updated: null, err: '' });
  if (!L.cfg) { try { L.cfg = await api('GET', `/api/servers/${sid}/config`); } catch (e) { L.cfg = { sources: [] }; } }
  const box = h('div', {});
  const draw = () => box.replaceChildren(liveBody(L));
  const load = async () => {
    if (L.loading) return;
    L.loading = true; draw();
    try {
      const qs = new URLSearchParams({ date: L.date, provider: L.provider, limit: 300, tz: tzOffset() });
      L.data = await api('GET', `/api/servers/${sid}/maillog?${qs}`);
      L.updated = new Date(); L.err = '';
    } catch (e) { L.err = e.message; }
    L.loading = false; draw();
  };
  const arm = () => {
    if (S.liveTimer) clearInterval(S.liveTimer);
    S.liveTimer = L.every && L.date === today() ? setInterval(() => { if (!document.hidden) load(); }, L.every * 1000) : null;
  };
  L.reload = load;
  L.draw = draw;
  layout('live',
    h('div', { class: 'pmc-ribbon' },
      h('div', { class: 'views' }, h('a', { class: 'on' }, 'Live monitor'), h('a', { onclick: () => { location.hash = `#/server/${sid}/monitor`; } }, 'Full log & queue actions')),
      h('div', { class: 'acts', style: 'align-items:center;color:#fff' },
        h('select', { onchange: (e) => { location.hash = `#/live/${e.target.value}`; } }, servers.map((x) => h('option', { value: x.id, selected: x.id === sid }, x.name))),
        h('input', { type: 'date', value: L.date, max: today(), onchange: (e) => { if (e.target.value) { L.date = e.target.value; arm(); load(); } } }),
        h('select', { title: 'Auto refresh (only for today)', onchange: (e) => { L.every = +e.target.value; arm(); } },
          [[0, 'Auto refresh: off'], [15, 'every 15 s'], [30, 'every 30 s'], [60, 'every 60 s']].map(([v, l]) => h('option', { value: v, selected: L.every === v }, l))),
        h('button', { class: 'pbtn orange', onclick: load }, '⟳ Refresh'),
        isAdmin() ? h('button', { class: 'pbtn', onclick: () => publicLinkDialog(sid) }, '🔗 Public link') : null)),
    h('div', { class: 'pmc-body' }, box));
  arm();
  draw();
  load();
}

// Public read-only log link: anyone with the link sees this server's live log (no login), nothing else
async function publicLinkDialog(sid) {
  const body = h('div', {});
  const dlg = modal('Public log link (no login)', body);
  const urlOf = (t) => `${location.origin}${BASE}/live_logView?key=${t}`;
  const set = async (action) => {
    if (action === 'regenerate' && !confirm('Make a new link? The old link stops working immediately.')) return;
    if (action === 'disable' && !confirm('Switch the public link off? Anyone using it loses access immediately.')) return;
    draw(await act(() => api('POST', `/api/servers/${sid}/public-link`, { action })));
  };
  const draw = (r) => {
    if (!r) return;
    body.replaceChildren(
      h('p', { class: 'help' }, 'A read-only page with this server\'s live delivery log: totals, per-IP relayed / delayed / failed and the latest deliveries (recipients masked). It shows nothing else - no settings, passwords, hostnames or queue actions - and needs no login. Anyone who has the link can see it, so share it only with people you trust. Regenerate or switch it off at any time.'),
      r.token
        ? h('div', {},
          h('div', { class: 'row', style: 'gap:6px;margin:10px 0' },
            h('input', { value: urlOf(r.token), readonly: true, style: 'flex:1;font-family:monospace;font-size:12px', onclick: (e) => e.target.select() }),
            h('button', { onclick: async () => { await navigator.clipboard.writeText(urlOf(r.token)).catch(() => {}); toast('Link copied'); } }, 'Copy'),
            h('a', { class: 'btn', href: urlOf(r.token), target: '_blank', rel: 'noopener noreferrer' }, 'Open')),
          h('p', { class: 'small muted' }, `Created ${fmt(r.created)} by ${r.created_by}. Behind Apache/nginx on 443 the link has no port, e.g. https://panel.example.com/live_logView?key=…`),
          h('div', { class: 'row', style: 'gap:6px' },
            h('button', { onclick: () => set('regenerate') }, 'Regenerate link'),
            h('button', { class: 'danger', onclick: () => set('disable') }, 'Switch off')))
        : h('div', { class: 'row', style: 'gap:6px;margin-top:10px' }, h('span', { class: 'badge' }, 'off'),
          h('button', { class: 'primary', onclick: () => set('enable') }, 'Create public link')));
  };
  draw(await act(() => api('GET', `/api/servers/${sid}/public-link`)));
  return dlg;
}

function liveBody(L) {
  const d = L.data;
  const head = h('div', { class: 'row', style: 'margin-bottom:10px' },
    h('strong', {}, `Date: ${L.date}`),
    h('span', { class: 'muted small' }, L.loading ? 'Loading…' : L.updated ? `Updated ${L.updated.toLocaleTimeString()}${L.every && L.date === today() ? ` · auto refresh every ${L.every}s` : ''}` : ''),
    h('span', { class: 'badge' }, 'recipients masked'),
    L.err ? h('span', { class: 'badge bad' }, L.err) : null);
  if (!d) return h('div', {}, head, h('div', { class: 'ppanel' }, h('div', { class: 'pb empty' }, L.loading ? 'Reading logs on the server…' : 'No data.')));
  const t = d.totals || {};
  const rate = (c) => { const n = (c.relayed || 0) + (c.failed || 0); return n ? Math.round((100 * (c.relayed || 0)) / n) + '%' : '—'; };
  const srcBy = Object.fromEntries((L.cfg.sources || []).map((x) => [x.name, x]));
  const names = [...new Set([...(L.cfg.sources || []).filter((x) => x.enabled !== false).map((x) => x.name), ...Object.keys(d.by_source || {})])];
  const ipRows = names.map((n) => ({ n, c: (d.by_source || {})[n] || {}, src: srcBy[n] }))
    .sort((a, b) => ((b.c.relayed || 0) + (b.c.delayed || 0) + (b.c.failed || 0)) - ((a.c.relayed || 0) + (a.c.delayed || 0) + (a.c.failed || 0)));
  const bar = (c) => {
    const tot = (c.relayed || 0) + (c.delayed || 0) + (c.failed || 0) || 1;
    return h('div', { class: 'bar' }, h('i', { class: 'g', style: `width:${(100 * (c.relayed || 0)) / tot}%` }),
      h('i', { class: 'o', style: `width:${(100 * (c.delayed || 0)) / tot}%` }), h('i', { class: 'r', style: `width:${(100 * (c.failed || 0)) / tot}%` }));
  };
  const filters = [['all', 'All'], ['relayed', 'Relayed'], ['delayed', 'Delayed'], ['failed', 'Failed']];
  const provs = [['', 'All providers'], ['gmail', 'Gmail'], ['yahoo', 'Yahoo'], ['outlook', 'Outlook'], ['aol', 'Aol'], ['comcast', 'Comcast']];
  const rows = (d.rows || []).filter((r) => r.action !== 'received' && (L.show === 'all' || r.action === L.show)).slice(0, 150);
  return h('div', {}, head,
    h('div', { class: 'stats' },
      h('div', { class: 'stat' }, h('span', {}, 'Received'), h('b', {}, t.received || 0)),
      h('div', { class: 'stat' }, h('span', {}, 'Relayed (delivered)'), h('b', { class: 'st-relayed' }, t.relayed || 0)),
      h('div', { class: 'stat' }, h('span', {}, 'Delayed (retrying)'), h('b', { class: 'st-delayed' }, t.delayed || 0)),
      h('div', { class: 'stat' }, h('span', {}, 'Failed (bounced)'), h('b', { class: 'st-failed' }, t.failed || 0)),
      h('div', { class: 'stat' }, h('span', {}, 'Delivery rate'), h('b', {}, rate(t)))),
    h('div', { class: 'ppanel' }, h('div', { class: 'ph' }, h('span', {}, 'Per IP')),
      h('div', { class: 'tw' }, h('table', { class: 'acct' },
        h('thead', {}, h('tr', {}, ['IP', 'Name', 'Relayed', 'Delayed', 'Failed', 'Total', '', 'Rate'].map((x) => h('th', {}, x)))),
        h('tbody', {}, ipRows.map(({ n, c, src }) => h('tr', {},
          h('td', { class: 'mono' }, src ? src.source_address : n), h('td', { class: 'small' }, src ? src.name : '(not in portal)'),
          h('td', { class: 'st-relayed', style: 'text-align:right' }, c.relayed || 0), h('td', { class: 'st-delayed', style: 'text-align:right' }, c.delayed || 0),
          h('td', { class: 'st-failed', style: 'text-align:right' }, c.failed || 0),
          h('td', { style: 'text-align:right' }, (c.relayed || 0) + (c.delayed || 0) + (c.failed || 0)),
          h('td', { style: 'width:140px' }, bar(c)), h('td', { style: 'text-align:right' }, rate(c)))))))),
    h('div', { class: 'ppanel' },
      h('div', { class: 'ph' }, h('span', {}, `Latest deliveries (${rows.length})`),
        h('span', { class: 'row', style: 'gap:4px;font-weight:400' },
          filters.map(([k, l]) => h('button', { class: 'prov' + (L.show === k ? ' on' : ''), onclick: () => { L.show = k; L.draw && L.draw(); } }, l)),
          h('select', { onchange: (e) => { L.provider = e.target.value; L.reload && L.reload(); } }, provs.map(([k, l]) => h('option', { value: k, selected: L.provider === k }, l))))),
      rows.length ? h('div', { class: 'acct-wrap', style: 'max-height:460px' }, h('table', { class: 'acct' },
        h('thead', {}, h('tr', {}, ['Time', 'IP', 'From', 'To', 'Status', 'Response'].map((x) => h('th', {}, x)))),
        h('tbody', {}, rows.map((r) => h('tr', {},
          h('td', { style: 'white-space:nowrap' }, r.ts.slice(11)), h('td', { class: 'mono' }, r.ip || '—'), h('td', {}, r.from), h('td', {}, r.to),
          h('td', { style: 'text-align:center' }, h('span', { class: 'st-' + r.action }, r.action)), h('td', { class: 'small' }, r.report))))))
        : h('div', { class: 'pb muted' }, 'No deliveries for this date / filter yet.')));
}

// ----------------------------------------------------------------- Jobs tab
function jobsTable(jobs, showServer) {
  if (!jobs.length) return h('div', { class: 'empty' }, 'No jobs yet.');
  return h('table', {}, h('thead', {}, h('tr', {}, ['#', showServer ? 'Server' : null, 'Job', 'Status', 'By', 'Started', ''].filter((x) => x !== null).map((x) => h('th', {}, x)))),
    h('tbody', {}, jobs.map((j) => h('tr', {},
      h('td', {}, j.id), showServer ? h('td', {}, j.server || '—') : null, h('td', { class: 'mono small' }, `[${j.kind}] ${j.title}`),
      h('td', {}, jobBadge(j.status)), h('td', {}, j.created_by), h('td', { class: 'small' }, fmt(j.created)),
      h('td', {}, h('button', { class: 'sm', onclick: () => openJob(j.id) }, 'Output'))))));
}
function tabJobs() {
  const box = h('div', {}, 'Loading…');
  api('GET', `/api/jobs?server=${S.server.id}`).then((j) => box.replaceChildren(jobsTable(j, false)));
  return h('div', { class: 'card' }, box);
}
async function renderJobsPage() {
  const jobs = await act(() => api('GET', '/api/jobs'));
  layout('jobs', h('div', { class: 'top' }, h('h1', {}, 'Job history')), h('div', { class: 'card' }, jobsTable(jobs, true)));
}

// ------------------------------------------------------- Portal settings
async function renderSettings() {
  const key = await api('GET', '/api/portal/sshkey').catch(() => ({}));
  const pw = { current: '', new: '' };
  const users = isAdmin() ? await api('GET', '/api/users') : [];
  const audit = isAdmin() ? await api('GET', '/api/audit') : [];
  const nu = { username: '', password: '', role: 'viewer' };
  layout('settings',
    h('div', { class: 'top' }, h('h1', {}, 'Portal settings')),
    h('div', { class: 'card' }, h('h2', {}, 'Portal SSH key'),
      h('p', { class: 'help' }, 'The portal connects to servers with this key unless a server sets its own key path. Add it to ~/.ssh/authorized_keys of the SSH user on each KumoMTA host.'),
      key.public_key ? h('pre', { class: 'code', style: 'white-space:pre-wrap;word-break:break-all' }, key.public_key) : h('p', { class: 'muted' }, 'ssh-keygen not available on the portal host.'),
      key.public_key ? h('button', { class: 'sm', style: 'margin-top:8px', onclick: () => navigator.clipboard.writeText(key.public_key).then(() => toast('Copied')) }, 'Copy') : null),
    h('div', { class: 'card' }, h('h2', {}, 'Change your password'),
      h('div', { class: 'form' },
        field('Current password', h('input', { type: 'password', oninput: (e) => { pw.current = e.target.value; } })),
        field('New password (10+ chars)', h('input', { type: 'password', oninput: (e) => { pw.new = e.target.value; } }))),
      h('button', { style: 'margin-top:12px', onclick: () => act(() => api('POST', '/api/password', pw), 'Password changed') }, 'Change password')),
    isAdmin() ? h('div', { class: 'card' }, h('h2', {}, 'Users'),
      h('table', {}, h('thead', {}, h('tr', {}, ['User', 'Role', 'Created', ''].map((x) => h('th', {}, x)))),
        h('tbody', {}, users.map((u) => h('tr', {}, h('td', {}, u.username), h('td', {}, u.role), h('td', { class: 'small' }, fmt(u.created)),
          h('td', {}, u.id !== ME.id ? h('button', { class: 'sm danger', onclick: () => { if (confirm(`Delete ${u.username}?`)) act(() => api('DELETE', `/api/users/${u.id}`), 'Deleted').then(renderSettings); } }, 'Delete') : null))))),
      h('div', { class: 'row', style: 'margin-top:12px' },
        h('input', { placeholder: 'username', oninput: (e) => { nu.username = e.target.value; } }),
        h('input', { type: 'password', placeholder: 'password', oninput: (e) => { nu.password = e.target.value; } }),
        h('select', { onchange: (e) => { nu.role = e.target.value; } }, h('option', { value: 'viewer' }, 'viewer (read-only)'), h('option', { value: 'admin' }, 'admin')),
        h('button', { onclick: () => act(() => api('POST', '/api/users', nu), 'User added').then(renderSettings) }, 'Add user'))) : null,
    isAdmin() ? h('div', { class: 'card' }, h('h2', {}, 'Audit log'),
      h('div', { class: 'tw', style: 'max-height:420px;overflow:auto' }, h('table', {}, h('thead', {}, h('tr', {}, ['When', 'User', 'Action', 'Detail'].map((x) => h('th', {}, x)))),
        h('tbody', {}, audit.map((a) => h('tr', {}, h('td', { class: 'small' }, fmt(a.ts)), h('td', {}, a.username), h('td', {}, a.action), h('td', { class: 'mono small', style: 'word-break:break-all' }, a.detail))))))) : null);
}

route();

// ------------------------------------------------------------------ IP tunnel / detunnel
// Put IPs on a network device (tunnel) or take them off (detunnel). Kept after reboot by the
// kumoportal-ips boot service on the server.
function tabTunnel() {
  const sid = S.server.id;
  const T = S.tunnel && S.tunnel.sid === sid ? S.tunnel : (S.tunnel = { sid, net: null, loading: false, err: '', ips: '', dev: '', prefix: '' });
  const load = async () => {
    T.loading = true; renderTab();
    try { T.net = await api('GET', `/api/servers/${sid}/net`); T.err = ''; } catch (e) { T.err = e.message; }
    T.loading = false;
    if (T.net && !T.dev) {
      const main = T.net.devices.find((d) => d.addrs.some((a) => a.split('/')[0] === T.net.main_ip));
      T.dev = (main || T.net.devices[0] || {}).name || '';
    }
    renderTab();
  };
  if (!T.net && !T.loading && !T.err) setTimeout(load, 0);
  const net = T.net || { devices: [], kept: [], sending_ips: {} };
  const kept = new Set(net.kept.map((k) => k.cidr.split('/')[0]));
  const addIp = (ip) => { const ta = document.getElementById('tun-ips'); T.ips = ((ta ? ta.value : T.ips).trim() + '\n' + ip).trim(); if (ta) ta.value = T.ips; };
  const chip = (cidr) => {
    const ip = cidr.split('/')[0];
    const tags = [];
    if (ip === net.main_ip) tags.push('main');
    if (ip === net.ssh_ip && ip !== net.main_ip) tags.push('ssh');
    if (net.sending_ips[ip]) tags.push('sending');
    if (kept.has(ip)) tags.push('kept');
    return h('span', { class: 'badge' + (tags.includes('main') ? ' warn' : tags.includes('sending') ? ' ok' : ''), style: 'margin:2px;cursor:pointer',
      title: 'Click to put this IP in the box' + (tags.length ? ' - ' + tags.join(', ') : ''), onclick: () => addIp(ip) },
    cidr, tags.length ? ` · ${tags.join(' · ')}` : '');
  };
  const run = async (action) => {
    const ta = document.getElementById('tun-ips'); T.ips = ta ? ta.value : T.ips;
    if (!T.ips.trim()) { toast('Put at least one IP in the box', true); return; }
    if (!T.dev) { toast('Choose the network device', true); return; }
    if (action === 'detunnel' && !confirm(`Remove these IPs from ${T.dev}?\n\n${T.ips.trim()}\n\nMail sent from a removed IP will fail. The server's main / SSH IP is always refused.`)) return;
    const r = await act(() => api('POST', `/api/servers/${sid}/tunnel`, { action, dev: T.dev, ips: T.ips, prefix: +T.prefix || 0 }));
    if (r) openJob(r.job_id, () => load());
  };
  return h('div', {},
    h('div', { class: 'card' },
      h('div', { class: 'row', style: 'justify-content:space-between' }, h('h2', {}, 'IP tunnel / detunnel'),
        h('button', { onclick: load }, T.loading ? 'Loading…' : 'Refresh')),
      h('p', { class: 'help' }, 'Tunnel = put IPs on a network device of the server (ip addr add). Detunnel = take them off. Every tunnelled IP is kept after a reboot by the kumoportal-ips boot service (it never edits netplan, so SSH cannot break). Your hosting provider must route the IPs to this server; then add them as sending IPs in the IPs tab (Discover IPs) and Deploy.'),
      isAdmin() ? h('div', {},
        h('div', { class: 'form' },
          field('IPs (one per line, or comma / space separated; ranges like 203.0.113.10-20; /prefix optional)',
            h('textarea', { id: 'tun-ips', rows: 6, spellcheck: false, placeholder: '203.0.113.10\n203.0.113.11\n203.0.113.20-25', style: 'font-family:monospace',
              oninput: (e) => { T.ips = e.target.value; } }, T.ips)),
          h('div', {},
            field('Network device', h('select', { onchange: (e) => { T.dev = e.target.value; } },
              net.devices.length ? net.devices.map((d) => h('option', { value: d.name, selected: d.name === T.dev }, `${d.name}${d.state ? ' (' + d.state + ')' : ''}`))
                : h('option', { value: '' }, T.loading ? 'loading…' : 'no devices'))),
            field('Prefix (empty = /32 for IPv4, /128 for IPv6)', h('input', { type: 'number', min: 1, max: 128, value: T.prefix, placeholder: '32', oninput: (e) => { T.prefix = e.target.value; } })),
            h('div', { class: 'row', style: 'gap:8px;margin-top:12px' },
              h('button', { class: 'primary', onclick: () => run('tunnel') }, 'Tunnel (add IPs)'),
              h('button', { class: 'danger', onclick: () => run('detunnel') }, 'Detunnel (remove IPs)')))))
        : h('p', { class: 'muted' }, 'Admins only.'),
      T.err ? h('div', { class: 'errors', style: 'margin-top:10px' }, T.err) : null),
    h('div', { class: 'card' }, h('h2', {}, 'Network devices and their IPs'),
      h('p', { class: 'help' }, 'Click an IP to put it in the box. Tags: main = the server\'s own address (cannot be detunnelled), ssh = your SSH connection, sending = used by KumoMTA, kept = put back after reboot.'),
      net.devices.length ? h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, 'Device'), h('th', {}, 'State'), h('th', {}, 'IPs'))),
        h('tbody', {}, net.devices.map((d) => h('tr', {}, h('td', { class: 'mono' }, d.name), h('td', {}, d.state || '—'),
          h('td', {}, d.addrs.length ? d.addrs.map(chip) : h('span', { class: 'muted' }, 'no IPs'))))))
        : h('p', { class: 'muted' }, T.loading ? 'Loading…' : 'No data yet.'),
      net.kept.length ? h('p', { class: 'small muted', style: 'margin-top:8px' },
        `Kept after reboot (/etc/kumoportal/tunnel-ips.conf): ${net.kept.map((k) => k.dev + ' ' + k.cidr).join(', ')}`) : null));
}

// ------------------------------------------------------------------ Firewall: everything the server needs, in one click
function tabFirewall() {
  const sid = S.server.id;
  const F = S.fw && S.fw.sid === sid ? S.fw : (S.fw = { sid, data: null, loading: false, err: '', off: {}, extra: '' });
  const load = async () => {
    F.loading = true; renderTab();
    try { F.data = await api('GET', `/api/servers/${sid}/firewall`); F.err = ''; } catch (e) { F.err = e.message; }
    F.loading = false; renderTab();
  };
  if (!F.data && !F.loading && !F.err) setTimeout(load, 0);
  const d = F.data || { firewall: { name: '', active: false }, ssh_ports: '', rules: '', listening: [], needed: [] };
  const apply = async () => {
    const ports = d.needed.filter((p) => !F.off[p.port]).map((p) => p.port);
    const extra = (document.getElementById('fw-extra') || {}).value || '';
    if (!confirm(`Set up the firewall on ${S.server.name}?\n\nOpen: SSH (${d.ssh_ports || '22'}), ${[...ports, extra].filter(Boolean).join(', ')}\nEverything else coming in will be blocked.`)) return;
    const r = await act(() => api('POST', `/api/servers/${sid}/firewall`, { ports, extra }));
    if (r) openJob(r.job_id, () => load());
  };
  const fwBadge = !F.data ? '' : d.firewall.active ? h('span', { class: 'badge ok' }, `${d.firewall.name} active`)
    : h('span', { class: 'badge warn' }, d.firewall.name === 'none' ? 'no firewall' : `${d.firewall.name} inactive`);
  return h('div', {},
    h('div', { class: 'card' },
      h('div', { class: 'row', style: 'justify-content:space-between' }, h('h2', {}, 'Firewall setup ', fwBadge),
        h('button', { onclick: load }, F.loading ? 'Loading…' : 'Refresh')),
      h('p', { class: 'help' }, 'One click opens every port this server needs and blocks the rest coming in (ufw, or firewalld if it is already running). The SSH port is detected on the server and always opened first, so you cannot lock yourself out. KumoMTA API 8000 and TSA 8008 stay closed to the outside.'),
      h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, 'Open'), h('th', {}, 'Port'), h('th', {}, 'Why'))),
        h('tbody', {},
          h('tr', {}, h('td', {}, h('input', { type: 'checkbox', checked: true, disabled: true })), h('td', { class: 'mono' }, `${d.ssh_ports || '22'} /tcp`), h('td', {}, 'SSH (detected on the server - always open)')),
          d.needed.map((p) => h('tr', {},
            h('td', {}, h('input', { type: 'checkbox', checked: !F.off[p.port], onchange: (e) => { F.off[p.port] = !e.target.checked; } })),
            h('td', { class: 'mono' }, p.port), h('td', {}, p.why))))),
      isAdmin() ? h('div', { class: 'row', style: 'gap:8px;margin-top:12px;align-items:flex-end' },
        field('Extra ports (optional: 2525, 53/udp …)', h('input', { id: 'fw-extra', value: F.extra, placeholder: 'e.g. 2525', oninput: (e) => { F.extra = e.target.value; } })),
        h('button', { class: 'primary', onclick: apply, disabled: !F.data }, 'Set up firewall'))
        : h('p', { class: 'muted' }, 'Admins only.'),
      F.err ? h('div', { class: 'errors', style: 'margin-top:10px' }, F.err) : null),
    h('div', { class: 'card' }, h('h2', {}, 'Current rules'),
      h('pre', { class: 'mono small', style: 'white-space:pre-wrap' }, F.loading ? 'Loading…' : (d.rules || '—')),
      d.listening.length ? h('p', { class: 'small muted' }, 'Listening on this server: ' + d.listening.join('  ')) : null));
}
