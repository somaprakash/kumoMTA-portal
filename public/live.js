// Public, read-only live delivery log (KumoPortal). Data needs the secret ?key= from the admin.
(function () {
  'use strict';
  const key = new URLSearchParams(location.search).get('key') || '';
  const $ = (id) => document.getElementById(id);
  const h = (tag, attrs, ...kids) => {
    const el = document.createElement(tag);
    Object.entries(attrs || {}).forEach(([k, v]) => {
      if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (v !== null && v !== undefined && v !== false) el.setAttribute(k, v === true ? '' : v);
    });
    kids.flat(9).forEach((c) => { if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : String(c)); });
    return el;
  };
  const pad = (n) => String(n).padStart(2, '0');
  const today = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
  const st = { date: today(), every: 30, prov: '', show: 'all', data: null, loading: false, timer: null };
  const num = (v) => h('td', { style: 'text-align:right' }, v || 0);
  const rate = (c) => { const n = (c.relayed || 0) + (c.failed || 0); return n ? Math.round((100 * (c.relayed || 0)) / n) + '%' : '—'; };
  const bar = (c) => {
    const t = (c.relayed || 0) + (c.delayed || 0) + (c.failed || 0) || 1;
    return h('div', { class: 'bar' }, h('i', { class: 'g', style: `width:${(100 * (c.relayed || 0)) / t}%` }),
      h('i', { class: 'o', style: `width:${(100 * (c.delayed || 0)) / t}%` }), h('i', { class: 'r', style: `width:${(100 * (c.failed || 0)) / t}%` }));
  };

  function draw() {
    const d = st.data, app = $('app');
    if (!d) return;
    const t = d.totals || {};
    const ips = (d.by_ip || []).slice().sort((a, b) =>
      ((b.relayed || 0) + (b.delayed || 0) + (b.failed || 0)) - ((a.relayed || 0) + (a.delayed || 0) + (a.failed || 0)));
    const rows = (d.rows || []).filter((r) => st.show === 'all' || r.action === st.show).slice(0, 150);
    const filters = [['all', 'All'], ['relayed', 'Relayed'], ['delayed', 'Delayed'], ['failed', 'Failed']];
    app.replaceChildren(
      h('div', { class: 'stats' },
        h('div', { class: 'stat' }, h('span', {}, 'Received'), h('b', {}, t.received || 0)),
        h('div', { class: 'stat' }, h('span', {}, 'Relayed (delivered)'), h('b', { class: 'st-relayed' }, t.relayed || 0)),
        h('div', { class: 'stat' }, h('span', {}, 'Delayed (retrying)'), h('b', { class: 'st-delayed' }, t.delayed || 0)),
        h('div', { class: 'stat' }, h('span', {}, 'Failed (bounced)'), h('b', { class: 'st-failed' }, t.failed || 0)),
        h('div', { class: 'stat' }, h('span', {}, 'Delivery rate'), h('b', {}, rate(t)))),
      h('div', { class: 'ppanel' }, h('div', { class: 'ph' }, h('span', {}, 'Per IP')),
        ips.length ? h('div', { class: 'tw' }, h('table', { class: 'acct' },
          h('thead', {}, h('tr', {}, ['IP', 'Relayed', 'Delayed', 'Failed', 'Total', '', 'Rate'].map((x) => h('th', {}, x)))),
          h('tbody', {}, ips.map((c) => h('tr', {},
            h('td', { class: 'mono' }, c.ip),
            h('td', { class: 'st-relayed', style: 'text-align:right' }, c.relayed || 0),
            h('td', { class: 'st-delayed', style: 'text-align:right' }, c.delayed || 0),
            h('td', { class: 'st-failed', style: 'text-align:right' }, c.failed || 0),
            num((c.relayed || 0) + (c.delayed || 0) + (c.failed || 0)),
            h('td', { style: 'width:160px' }, bar(c)), h('td', { style: 'text-align:right' }, rate(c)))))))
          : h('div', { class: 'pb muted' }, 'No mail sent on this date yet.')),
      h('div', { class: 'ppanel' },
        h('div', { class: 'ph' }, h('span', {}, `Latest deliveries (${rows.length})`),
          h('span', { class: 'row', style: 'gap:4px;font-weight:400' },
            filters.map(([k, l]) => h('button', { class: 'prov' + (st.show === k ? ' on' : ''), onclick: () => { st.show = k; draw(); } }, l)))),
        rows.length ? h('div', { class: 'acct-wrap', style: 'max-height:520px' }, h('table', { class: 'acct' },
          h('thead', {}, h('tr', {}, ['Time', 'IP', 'From', 'To', 'Status', 'Response'].map((x) => h('th', {}, x)))),
          h('tbody', {}, rows.map((r) => h('tr', {},
            h('td', { style: 'white-space:nowrap' }, (r.ts || '').slice(11)), h('td', { class: 'mono' }, r.ip || '—'),
            h('td', {}, r.from), h('td', {}, r.to),
            h('td', { style: 'text-align:center' }, h('span', { class: 'st-' + r.action }, r.action)),
            h('td', { class: 'small' }, r.report))))))
          : h('div', { class: 'pb muted' }, 'No deliveries for this date / filter yet.')));
  }

  async function load() {
    if (st.loading) return;
    if (!key) { $('app').replaceChildren(h('div', { class: 'lv-err' }, 'This link is incomplete - ask the administrator for the full link.')); return; }
    st.loading = true; $('status').textContent = 'Loading…';
    try {
      const qs = new URLSearchParams({ key, date: st.date, provider: st.prov, tz: String(-new Date().getTimezoneOffset()) });
      const base = location.pathname.replace(/\/live_logView.*$/, '');
      const r = await fetch(base + '/api/public/live?' + qs, { cache: 'no-store', credentials: 'omit' });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
      st.data = j; $('srv').textContent = j.server ? '· ' + j.server : '';
      $('status').textContent = 'Updated ' + new Date().toLocaleTimeString() + (st.every && st.date === today() ? ` · every ${st.every}s` : '');
      draw();
    } catch (e) {
      $('status').textContent = '';
      $('app').replaceChildren(h('div', { class: 'lv-err' }, e.message));
      if (/not valid|switched off/.test(e.message)) { clearInterval(st.timer); st.timer = null; }
    }
    st.loading = false;
  }
  function arm() {
    clearInterval(st.timer);
    st.timer = st.every && st.date === today() ? setInterval(() => { if (!document.hidden) load(); }, st.every * 1000) : null;
  }
  $('date').value = st.date; $('date').max = st.date;
  $('date').addEventListener('change', (e) => { if (e.target.value) { st.date = e.target.value; arm(); load(); } });
  $('every').addEventListener('change', (e) => { st.every = +e.target.value; arm(); });
  $('prov').addEventListener('change', (e) => { st.prov = e.target.value; load(); });
  $('refresh').addEventListener('click', load);
  load(); arm();
})();
