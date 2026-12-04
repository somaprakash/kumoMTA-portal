'use strict';
/* KumoPortal single-page UI - no build step, no external dependencies. */

const $app = document.getElementById('app');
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

async function api(method, path, body) {
  // Always send POST for writes (some proxies/firewalls reject PUT/DELETE with 501).
  const opt = { method: method === 'GET' ? 'GET' : 'POST', headers: { 'X-Requested-With': 'kumoportal', 'X-HTTP-Method-Override': method } };
  if (body !== undefined) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
  const r = await fetch(path, opt);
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
  if (!ME) { try { ME = (await api('GET', '/api/me')).user; } catch (e) { ME = null; } }
  if (!ME) return renderLogin();
  const p = (location.hash || '#/servers').slice(2).split('/');
  if (S.server && (p[0] !== 'server' || +p[1] !== S.server.id)) {
    if (S.dirty && !confirm('Discard unsaved changes for ' + S.server.name + '?')) {
      history.back(); return;
    }
    S.server = null; S.cfg = null; S.dirty = false; S.preview = null; S.ptr = {}; savebar();
  }
  if (p[0] === 'server') return renderServer(+p[1], p[2] || 'overview');
  if (p[0] === 'jobs') return renderJobsPage();
  if (p[0] === 'settings') return renderSettings();
  return renderServers();
}

function layout(active, ...content) {
  const nav = (href, label, key) => h('a', { href, class: active === key ? 'on' : '' }, label);
  $app.replaceChildren(h('div', { class: 'layout' },
    h('nav', { class: 'side' },
      h('div', { class: 'brand' }, 'KumoPortal', h('small', {}, 'KumoMTA control panel')),
      nav('#/servers', 'Servers', 'servers'),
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
  ['overview', 'Overview'], ['ips', 'IPs'], ['pools', 'Pools & Tenants'], ['smtpusers', 'SMTP Users'], ['dkim', 'DKIM'],
  ['domains', 'Domains'], ['shaping', 'Traffic shaping'], ['settings', 'Listeners & settings'],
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
  layout('servers',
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
  const fn = { overview: tabOverview, ips: tabIps, pools: tabPools, smtpusers: tabSmtpUsers, dkim: tabDkim, domains: tabDomains,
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
      if (onDone) onDone(j);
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
  const ts = { from: '', to: '', tenant: '' };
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
          h('div', {}, 'Tenants'), h('div', {}, c.tenants.map((t) => `${t.name}→${t.pool}`).join(', ') || '—'),
          h('div', {}, 'DKIM domains'), h('div', {}, c.dkim.map((d) => d.domain).join(', ') || '—'),
          h('div', {}, 'TSA automation'), h('div', {}, c.tsa_enabled ? 'on' : 'off')))),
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
        h('p', { class: 'help' }, 'Injects a message through the KumoMTA HTTP API on the server. Pick a tenant to send through its pool.'),
        h('div', { class: 'form' },
          field('From', h('input', { placeholder: 'test@yourdomain.com', oninput: (e) => { ts.from = e.target.value; } })),
          field('To', h('input', { placeholder: 'you@gmail.com', oninput: (e) => { ts.to = e.target.value; } })),
          field('Tenant (pool)', h('select', { onchange: (e) => { ts.tenant = e.target.value; } },
            h('option', { value: '' }, '(default pool)'), c.tenants.map((t) => h('option', { value: t.name }, `${t.name} → ${t.pool}`))))),
        h('button', { style: 'margin-top:12px', onclick: () => act(() => api('POST', `/api/servers/${s.id}/test-send`, ts)).then((r) => openJob(r.job_id)) }, 'Send test'))) : null);
}
function chkLocal(o, k, label) {
  return h('label', { class: 'chk' }, h('input', { type: 'checkbox', checked: o[k], onchange: (e) => { o[k] = e.target.checked; } }), label);
}
async function runAction(name) {
  const r = await act(() => api('POST', `/api/servers/${S.server.id}/actions/${name}`, {}));
  openJob(r.job_id);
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
    const pr = S.ptr[src.name];
    const nameIn = inp(src, 'name', { onchange: (e) => { renameSource(e.target.dataset.old, e.target.value); e.target.dataset.old = e.target.value; } });
    nameIn.dataset.old = src.name;
    return h('tr', {},
      h('td', {}, chk(src, 'enabled')),
      h('td', {}, nameIn),
      h('td', {}, inp(src, 'source_address', { ph: '203.0.113.10' })),
      h('td', {}, inp(src, 'ehlo_domain', { ph: 'mta1.example.com' })),
      h('td', {}, inp(src, 'note', { ph: 'warming, client…' })),
      h('td', { class: 'small' }, poolsUsing(src.name).join(', ') || h('span', { class: 'muted' }, 'none')),
      h('td', { class: 'small' }, pr ? [
        h('div', { class: 'mono' }, pr.ptr || 'no PTR'),
        h('span', { class: 'badge ' + (pr.fcrdns ? 'ok' : 'bad') }, pr.fcrdns ? 'FCrDNS ok' : 'FCrDNS fail'), ' ',
        src.ehlo_domain ? h('span', { class: 'badge ' + (pr.ehlo_resolves ? 'ok' : 'warn') }, pr.ehlo_resolves ? 'EHLO→IP' : 'EHLO≠IP') : null,
      ] : h('span', { class: 'muted' }, '—')),
      h('td', {}, isAdmin() ? h('button', { class: 'sm danger', onclick: () => {
        const used = poolsUsing(src.name);
        if (used.length && !confirm(`${src.name} is used by pools: ${used.join(', ')}. Remove it everywhere?`)) return;
        c.sources.splice(i, 1);
        c.pools.forEach((p) => { p.members = p.members.filter((m) => m.source !== src.name); });
        c.shaping = c.shaping.filter((r) => r.source !== src.name);
        markDirty(); renderTab();
      } }, '✕') : null));
  });
  return h('div', { class: 'card' },
    h('div', { class: 'row', style: 'margin-bottom:10px' }, h('h2', { style: 'margin:0;flex:1' }, `Sending IPs (${c.sources.length})`),
      isAdmin() ? [
        h('button', { onclick: () => { c.sources.push({ name: '', source_address: '', ehlo_domain: c.hostname || '', enabled: true, note: '' }); markDirty(); renderTab(); } }, '+ Add IP'),
        h('button', { onclick: discoverIps }, 'Discover IPs on server'),
        h('button', { onclick: bulkAdd }, 'Bulk add'),
      ] : null,
      h('button', { onclick: checkPtr }, 'Check rDNS')),
    h('p', { class: 'help' }, 'Each IP becomes a KumoMTA egress source (like a PowerMTA virtual-mta with smtp-source-host). The EHLO domain should match the IP’s PTR record. Disabled IPs are kept here but left out of the deployed config. Run “Check rDNS” after saving.'),
    c.sources.length ? h('div', { class: 'tw' }, h('table', {},
      h('thead', {}, h('tr', {}, ['On', 'Name', 'IP address', 'EHLO / HELO domain', 'Note', 'Pools', 'rDNS', ''].map((x) => h('th', {}, x)))),
      h('tbody', {}, rows))) : h('div', { class: 'empty' }, 'No sending IPs yet. Use “Discover IPs on server” to import the addresses bound to the host.'));
}

function addSources(list) {
  const have = new Set(S.cfg.sources.map((s) => s.source_address));
  const names = new Set(S.cfg.sources.map((s) => s.name));
  let n = 0;
  for (const x of list) {
    if (!x.ip || have.has(x.ip)) continue;
    let name = x.name || ipName(x.ip);
    while (names.has(name)) name += '-1';
    S.cfg.sources.push({ name, source_address: x.ip, ehlo_domain: x.ehlo || S.cfg.hostname || '', enabled: true, note: '' });
    have.add(x.ip); names.add(name); n++;
  }
  if (n) { markDirty(); renderTab(); }
  toast(`Added ${n} IP${n === 1 ? '' : 's'}`);
}

async function discoverIps() {
  toast('Reading interfaces…');
  const r = await act(() => api('GET', `/api/servers/${S.server.id}/ips`));
  const have = new Set(S.cfg.sources.map((s) => s.source_address));
  const picks = new Set(r.ips.filter((x) => !have.has(x.address)).map((x) => x.address));
  const ehlo = { v: S.cfg.hostname || '' };
  const dlg = modal('IPs bound on ' + S.server.name, h('div', {},
    h('p', { class: 'help' }, 'Select addresses to add as sending IPs.'),
    field('EHLO domain for the new IPs (edit per-IP afterwards)', h('input', { value: ehlo.v, oninput: (e) => { ehlo.v = e.target.value; } })),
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
    h('p', { class: 'help' }, 'One IP per line: IP [ehlo-domain] [name]. Missing EHLO uses the server hostname; missing name is generated from the IP.'), ta),
    h('button', { class: 'primary', onclick: () => {
      addSources(ta.value.split('\n').map((l) => l.trim().split(/[\s,;]+/)).filter((p) => p[0]).map((p) => ({ ip: p[0], ehlo: p[1], name: p[2] })));
      dlg.close();
    } }, 'Add'));
}

async function checkPtr() {
  if (S.dirty) toast('Checking saved IPs - save first to include new ones.');
  S.ptr = await act(() => api('POST', `/api/servers/${S.server.id}/ptr`, {}));
  renderTab();
}

// ---------------------------------------------------------------- Pools tab
function renamePool(oldName, newName) {
  if (!oldName || oldName === newName) return;
  S.cfg.tenants.forEach((t) => { if (t.pool === oldName) t.pool = newName; });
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
          c.pools.splice(i, 1); c.tenants = c.tenants.filter((t) => t.pool !== p.name);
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
        h('span', { class: 'small muted' }, 'used when a message has no tenant header'))),
    h('div', { class: 'card' },
      h('div', { class: 'row', style: 'margin-bottom:10px' }, h('h2', { style: 'margin:0;flex:1' }, 'Tenants'),
        isAdmin() ? h('button', { disabled: !c.pools.length, onclick: () => { c.tenants.push({ name: '', pool: c.pools[0].name }); markDirty(); renderTab(); } }, '+ Add tenant') : null),
      h('p', { class: 'help' }, ['Route mail to a pool with a header, like PowerMTA’s x-virtual-mta. A message carrying ',
        h('code', {}, `${c.tenant_header || 'X-Tenant'}: <tenant>`), ' is sent through that tenant’s pool.']),
      c.tenants.length ? h('table', {}, h('thead', {}, h('tr', {}, ['Tenant name', 'Pool', ''].map((x) => h('th', {}, x)))),
        h('tbody', {}, c.tenants.map((t, i) => h('tr', {},
          h('td', {}, inp(t, 'name', { ph: 'customer-a' })), h('td', {}, sel(t, 'pool', poolOpts)),
          h('td', { style: 'width:40px' }, isAdmin() ? h('button', { class: 'sm danger', onclick: () => { c.tenants.splice(i, 1); markDirty(); renderTab(); } }, '✕') : null)))))
        : h('div', { class: 'empty' }, 'No tenants.')));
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
// Optional: send this message through another pool or tenant
// $mail->addCustomHeader('${c.tenant_header || 'X-Tenant'}', 'bulk');
$mail->Subject = 'Hello';
$mail->Body    = 'Sent through KumoMTA';
$mail->send();`;

  const rows = c.smtp_users.map((u, i) => {
    const pwIn = h('input', { type: 'text', value: u.password || '', disabled: !isAdmin(),
      placeholder: u.has_password ? '(unchanged)' : 'required', oninput: (e) => { u.password = e.target.value; markDirty(); } });
    return h('tr', {},
      h('td', {}, chk(u, 'enabled')),
      h('td', {}, inp(u, 'username', { ph: 'client-a' })),
      h('td', {}, h('div', { class: 'row', style: 'flex-wrap:nowrap;gap:4px' }, pwIn,
        isAdmin() ? h('button', { class: 'sm', title: 'Generate a strong password', onclick: () => { u.password = genPassword(); pwIn.value = u.password; markDirty(); } }, 'Generate') : null)),
      h('td', {}, sel(u, 'pool', poolOpts)),
      h('td', { style: 'text-align:center' }, chk(u, 'allow_override')),
      h('td', {}, inp(u, 'note', { ph: 'customer / app' })),
      h('td', { style: 'width:40px' }, isAdmin() ? h('button', { class: 'sm danger', onclick: () => { c.smtp_users.splice(i, 1); markDirty(); renderTab(); } }, '✕') : null));
  });

  return h('div', {},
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
        isAdmin() ? h('button', { disabled: !c.pools.length, onclick: () => {
          c.smtp_users.push({ username: '', password: genPassword(), pool: c.default_pool || c.pools[0].name, allow_override: true, enabled: true, note: '' });
          markDirty(); renderTab();
        } }, '+ Add user') : null),
      !c.pools.length ? h('p', { class: 'errors' }, 'Create an IP pool first (Pools & Tenants tab).') : null,
      h('p', { class: 'help' }, ['Passwords are stored as salted SHA-256 hashes and cannot be shown again: copy a new password before you save. ',
        'With “Header override” ticked, a user can send a single message through another pool by adding ', h('code', {}, `${c.tenant_header || 'X-Tenant'}: <tenant or pool name>`), '; otherwise the user is locked to its pool.']),
      c.smtp_users.length ? h('div', { class: 'tw' }, h('table', {},
        h('thead', {}, h('tr', {}, ['On', 'Username', 'Password', 'Sends through pool', 'Header override', 'Note', ''].map((x) => h('th', {}, x)))),
        h('tbody', {}, rows))) : h('div', { class: 'empty' }, 'No SMTP users yet.')),
    isAdmin() ? h('div', { class: 'card' }, h('h2', {}, 'Test a login'),
      h('p', { class: 'help' }, 'Runs on the server: connects to the AUTH port, does STARTTLS + AUTH PLAIN, and optionally sends a message. Deploy first so the server knows the user. The password is not stored in the job history.'),
      h('div', { class: 'form' },
        field('Username', h('input', { value: test.username, oninput: (e) => { test.username = e.target.value; } })),
        field('Password', h('input', { type: 'password', oninput: (e) => { test.password = e.target.value; } })),
        field('From (optional)', h('input', { placeholder: 'test@yourdomain.com', oninput: (e) => { test.from = e.target.value; } })),
        field('To (optional)', h('input', { placeholder: 'empty = test login only', oninput: (e) => { test.to = e.target.value; } })),
        field('Override pool/tenant (optional)', h('select', { onchange: (e) => { test.tenant = e.target.value; } },
          h('option', { value: '' }, '(user’s own pool)'),
          c.tenants.map((t) => h('option', { value: t.name }, `tenant ${t.name}`)),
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

// ----------------------------------------------------------------- DKIM tab
function dnsRecord(d) {
  if (!d.public_key) return null;
  const val = `v=DKIM1; k=${d.key_type || (d.algo === 'ed25519' ? 'ed25519' : 'rsa')}; p=${d.public_key}`;
  const parts = val.match(/.{1,250}/g); // TXT strings are limited to 255 chars each
  return `${d.selector}._domainkey.${d.domain}. IN TXT ( ${parts.map((x) => `"${x}"`).join(' ')} )`;
}
function tabDkim() {
  const c = S.cfg;
  const now = new Date();
  const g = { domain: '', selector: `s${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}`, algo: 'sha256', bits: 2048, overwrite: false };
  return h('div', {},
    isAdmin() ? h('div', { class: 'card' }, h('h2', {}, 'Generate a DKIM key on the server'),
      h('p', { class: 'help' }, 'Creates the private key at /opt/kumomta/etc/dkim/<domain>/<selector>.key (owned by kumod) and records the public key here so you can publish the DNS TXT record. Then deploy to start signing.'),
      h('div', { class: 'form' },
        field('Domain', h('input', { placeholder: 'example.com', oninput: (e) => { g.domain = e.target.value.trim(); } })),
        field('Selector', h('input', { value: g.selector, oninput: (e) => { g.selector = e.target.value.trim(); } })),
        field('Algorithm', h('select', { onchange: (e) => { g.algo = e.target.value; } }, h('option', { value: 'sha256' }, 'RSA-SHA256'), h('option', { value: 'ed25519' }, 'Ed25519'))),
        field('RSA key size', h('select', { onchange: (e) => { g.bits = +e.target.value; } }, [2048, 1024, 4096].map((b) => h('option', { value: b }, b))))),
      h('div', { class: 'row', style: 'margin-top:12px' }, chkLocal(g, 'overwrite', 'Overwrite existing key (rotation)'),
        h('button', { class: 'primary', onclick: () => {
          if (S.dirty) { toast('Save your config changes first.', true); return; }
          act(() => api('POST', `/api/servers/${S.server.id}/dkim/generate`, g)).then((r) => openJob(r.job_id, async () => {
            setCfg(await api('GET', `/api/servers/${S.server.id}/config`)); renderTab();
          }));
        } }, 'Generate key'))) : null,
    h('div', { class: 'card' },
      h('div', { class: 'row', style: 'margin-bottom:10px' }, h('h2', { style: 'margin:0;flex:1' }, 'Signing domains'),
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
        isAdmin() ? h('div', { style: 'margin-top:8px' }, h('button', { class: 'sm danger', onclick: () => { c.dkim.splice(i, 1); markDirty(); renderTab(); } }, 'Stop signing this domain')) : null))
        : h('div', { class: 'empty' }, 'No DKIM domains configured.')),
    h('div', { class: 'card' }, h('h2', {}, 'Signed headers'), field('Headers included in the DKIM signature', listInp(c, 'dkim_headers', 'From, To, Subject…'))));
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
  const presets = { 'gmail.com': { connection_limit: 5, max_deliveries_per_connection: 50 }, 'yahoo.com': { connection_limit: 5, max_deliveries_per_connection: 20 }, 'outlook.com': { connection_limit: 5, max_deliveries_per_connection: 100 } };
  return h('div', {},
    h('div', { class: 'card' },
      h('div', { class: 'row' }, h('h2', { style: 'margin:0;flex:1' }, 'Traffic shaping rules'),
        isAdmin() ? [
          h('button', { onclick: () => { c.shaping.push({ domain: '', source: '', settings: {} }); markDirty(); renderTab(); } }, '+ Add rule'),
          h('select', { onchange: (e) => { const d = e.target.value; if (!d) return; c.shaping.push({ domain: d, source: '', settings: { ...presets[d] } }); markDirty(); renderTab(); } },
            h('option', { value: '' }, '+ add preset…'), Object.keys(presets).map((d) => h('option', { value: d }, d))),
        ] : null),
      h('p', { class: 'help', style: 'margin-top:8px' }, 'Like PowerMTA <domain> blocks. “default” applies to every destination; a domain rule overrides it; choose a source IP to set per-IP limits for that domain (great for warm-up: e.g. 500/h on a new IP for gmail.com). These are written to shaping.toml on top of KumoMTA’s built-in community shaping rules. Rates: 100/s, 2000/h, 50000/d.')),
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
        field('Tenant header', inp(c, 'tenant_header', { ph: 'X-Tenant' })),
        field('Campaign header', inp(c, 'campaign_header', { ph: 'X-Campaign' })),
        field('Max message age', inp(c.queue_defaults, 'max_age', { ph: '3 days' })),
        field('Retry interval', inp(c.queue_defaults, 'retry_interval', { ph: '20 minutes' })),
        field('Max retry interval', inp(c.queue_defaults, 'max_retry_interval', { ph: '8 hours' }))),
      h('p', {}, chk(c, 'remove_tenant_header', 'Strip the tenant header before delivery'))),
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
  const opts = { validate: true, restart: true, note: '' };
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
          chkLocal(opts, 'validate', 'Validate with kumod --validate (auto-rollback on error)'),
          chkLocal(opts, 'restart', 'Restart kumomta after applying'),
          h('input', { placeholder: 'Change note (optional)', style: 'flex:1;min-width:200px', oninput: (e) => { opts.note = e.target.value; } }),
          h('button', { class: 'primary', disabled: S.dirty, onclick: () => {
            if (!confirm(`Deploy the saved config to ${S.server.name}?`)) return;
            act(() => api('POST', `/api/servers/${sid}/deploy`, opts)).then((r) => openJob(r.job_id, () => { S.preview = null; loadVersions(); loadPreview(); }));
          } }, 'Deploy to server')),
        h('p', { class: 'help' }, 'The current policy directory is backed up to /opt/kumomta/etc/policy-backups/<timestamp> (last 20 kept). If validation or the restart fails, the previous files are restored automatically.'),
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
