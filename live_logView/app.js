// KumoMTA Live Log Viewer - front end (vanilla JS + Tailwind classes)
(function () {
  'use strict';
  const BOOT = window.LIVE_LOG || { api: 'api.php', ips: [], key: '' };
  const $ = (id) => document.getElementById(id);
  const h = (tag, attrs, ...kids) => {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (v !== null && v !== undefined && v !== false) el.setAttribute(k, v === true ? '' : v);
    }
    kids.flat(9).forEach((c) => { if (c !== null && c !== undefined && c !== false && c !== '') el.append(c instanceof Node ? c : String(c)); });
    return el;
  };
  const pad = (n) => String(n).padStart(2, '0');
  const today = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
  const st = { date: today(), every: 30, prov: '', show: 'all', cat: '', data: null, loading: false, timer: null, status: null, statusErr: '', qShow: 50, qFind: '' };

  const ACTION_CLS = { relayed: 'text-green-700', delayed: 'text-orange-600', failed: 'text-red-600' };
  const CAT_CLS = (c) => c === 'delivered' ? 'bg-green-100 text-green-800'
    : ['rate-limited', 'no-answer-from-host', 'bad-connection', 'quota-issues'].includes(c) ? 'bg-amber-100 text-amber-800'
      : c === 'admin-bounce' ? 'bg-slate-200 text-slate-700' : 'bg-red-100 text-red-800';
  const badge = (c, txt) => c ? h('span', { class: `inline-block rounded-full px-2 py-0.5 text-xs font-semibold ${CAT_CLS(c)}`, title: (txt || {})[c] || '' }, c) : '';
  const rate = (c) => { const n = (c.relayed || 0) + (c.failed || 0); return n ? Math.round((100 * (c.relayed || 0)) / n) + '%' : '—'; };
  const sum = (c) => (c.relayed || 0) + (c.delayed || 0) + (c.failed || 0);
  const bar = (c) => {
    const t = sum(c) || 1;
    return h('div', { class: 'bar' }, h('i', { class: 'bg-green-500', style: `width:${(100 * (c.relayed || 0)) / t}%` }),
      h('i', { class: 'bg-orange-400', style: `width:${(100 * (c.delayed || 0)) / t}%` }), h('i', { class: 'bg-red-500', style: `width:${(100 * (c.failed || 0)) / t}%` }));
  };
  const card = (title, right, ...body) => h('section', { class: 'bg-white rounded-lg shadow mb-5 overflow-hidden' },
    h('div', { class: 'flex flex-wrap items-center gap-2 px-4 py-2.5 border-b bg-slate-50' }, h('h2', { class: 'font-semibold text-slate-700' }, title), h('div', { class: 'ml-auto flex flex-wrap gap-1' }, right)),
    body);
  const th = (labels) => h('thead', { class: 'bg-slate-50 text-slate-500 text-xs uppercase' }, h('tr', {}, labels.map(([l, cls]) => h('th', { class: `px-3 py-2 font-medium ${cls || 'text-left'}` }, l))));
  const pill = (on, label, click) => h('button', { class: `rounded px-2.5 py-1 text-xs font-semibold border ${on ? 'bg-orange-600 border-orange-600 text-white' : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-100'}`, onclick: click }, label);

  function stat(label, value, cls) {
    return h('div', { class: 'bg-white rounded-lg shadow px-4 py-3' }, h('div', { class: 'text-xs uppercase tracking-wide text-slate-500' }, label), h('div', { class: `text-2xl font-bold ${cls || ''}` }, value));
  }

  // ------------------------------------------------------------------ live server status: traffic in/out + queues
  const fmtN = (n) => (n || 0).toLocaleString();
  const fmtB = (b) => { b = b || 0; const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; } return (i ? b.toFixed(b < 10 ? 2 : 1) : b) + ' ' + u[i]; };
  const td = (v, cls) => h('td', { class: `px-3 py-1.5 num ${cls || ''}` }, v);

  function chart(series) {
    const W = 720, H = 90, n = series.length, bw = W / n;
    const max = Math.max(1, ...series.map((x) => Math.max(x.in, x.out)));
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', `0 0 ${W} ${H + 14}`); svg.setAttribute('class', 'w-full h-28');
    const add = (tag, a) => { const e = document.createElementNS('http://www.w3.org/2000/svg', tag); for (const k in a) e.setAttribute(k, a[k]); svg.append(e); return e; };
    add('line', { x1: 0, y1: H, x2: W, y2: H, stroke: '#cbd5e1' });
    series.forEach((x, i) => {
      const hi = (H * x.in) / max, ho = (H * x.out) / max, x0 = i * bw;
      const r1 = add('rect', { x: x0 + 1, y: H - hi, width: bw / 2 - 1, height: hi, fill: '#3b82f6' });
      const r2 = add('rect', { x: x0 + bw / 2, y: H - ho, width: bw / 2 - 1, height: ho, fill: '#22c55e' });
      const ago = n - 1 - i, tip = `${ago ? ago + ' min ago' : 'this minute'}: in ${x.in} (${fmtB(x.in_bytes)}), out ${x.out} (${fmtB(x.out_bytes)})`;
      [r1, r2].forEach((r) => { const t = document.createElementNS('http://www.w3.org/2000/svg', 'title'); t.textContent = tip; r.append(t); });
    });
    [['60 min ago', 0, 'start'], ['30', W / 2, 'middle'], ['now', W, 'end']].forEach(([l, x, a]) => { const t = add('text', { x, y: H + 12, 'font-size': 10, fill: '#64748b', 'text-anchor': a }); t.textContent = l; });
    return svg;
  }

  function statusSection() {
    if (!BOOT.status) return null;
    const s = st.status;
    if (!s) return st.statusErr ? h('div', { class: 'mb-5 rounded-lg bg-amber-50 text-amber-800 px-4 py-2' }, 'Live status: ' + st.statusErr) : null;
    const tr = s.traffic, q = s.queues, w = tr ? tr.windows : null, tot = q ? q.totals : {};
    const inOk = tr && tr.inbound_counted;
    const parts = [];

    parts.push(h('div', { class: 'grid grid-cols-2 md:grid-cols-6 gap-3 mb-5' },
      stat('Inbound · 10 min', inOk ? fmtN(w[10].in) : '—', 'text-blue-700'),
      stat('Outbound · 10 min', w ? fmtN(w[10].delivered) : '—', 'text-green-700'),
      stat('Connections in', q ? fmtN(tot.connections_in) : '—'),
      stat('Connections out', q ? fmtN(tot.connections_out) : '—'),
      stat('Ready queue', q ? fmtN(tot.ready) : '—', 'text-orange-600'),
      stat('Scheduled queue', q ? fmtN(tot.scheduled) : '—', 'text-orange-600')));

    if (tr) {
      const row = (label, key, f, cls) => h('tr', {}, h('td', { class: 'px-3 py-1.5 text-slate-600' }, label),
        [1, 10, 60].map((k) => td(f(w[k][key]), `text-right ${cls || ''}`)), td(key.endsWith('bytes') ? fmtB(w[60][key] / 60) + '/min' : (w[60][key] / 60).toFixed(1) + '/min', 'text-right text-slate-500'));
      parts.push(card('Traffic · inbound / outbound', h('span', { class: 'text-xs text-slate-500 self-center' }, h('b', { class: 'text-blue-600' }, '■'), ' in  ', h('b', { class: 'text-green-600' }, '■'), ' out (delivered) per minute'),
        h('div', { class: 'px-4 pt-3' }, chart(tr.per_minute)),
        h('div', { class: 'overflow-x-auto' }, h('table', { class: 'w-full' },
          th([[''], ['Last 1 min', 'text-right'], ['Last 10 min', 'text-right'], ['Last hour', 'text-right'], ['Avg rate', 'text-right']]),
          h('tbody', { class: 'divide-y' },
            inOk ? [row('In · messages received', 'in', fmtN, 'text-blue-700 font-semibold'), row('In · rejected', 'rejected', fmtN), row('In · data', 'in_bytes', fmtB)] : null,
            row('Out · delivered', 'delivered', fmtN, 'text-green-700 font-semibold'),
            row('Out · deferred (retrying)', 'deferred', fmtN, 'text-orange-600'),
            row('Out · failed', 'failed', fmtN, 'text-red-600'),
            row('Out · data delivered', 'out_bytes', fmtB)))),
        inOk ? null : h('p', { class: 'px-4 py-2 text-xs text-slate-500' }, 'Inbound is not tied to a sending IP, so it is hidden while IPs are selected.')));
    } else if (s.traffic_error) parts.push(h('div', { class: 'mb-5 rounded-lg bg-amber-50 text-amber-800 px-4 py-2' }, 'Traffic: ' + s.traffic_error));

    if (q) {
      const find = st.qFind.toLowerCase();
      const ready = q.ready.filter((r) => !find || (r.site + ' ' + r.source).toLowerCase().includes(find));
      const shown = st.qShow ? ready.slice(0, st.qShow) : ready;
      parts.push(card(`Queues · right now (${ready.length})`,
        [h('input', { class: 'rounded border border-slate-300 px-2 py-0.5 text-xs', placeholder: 'filter site / IP', value: st.qFind,
          oninput: (e) => { st.qFind = e.target.value; const pos = e.target.selectionStart; draw(); const el = document.querySelector('[data-qfind]'); if (el) { el.focus(); el.setSelectionRange(pos, pos); } }, 'data-qfind': '1' }),
        ready.length > 50 ? pill(!st.qShow, st.qShow ? `show all ${ready.length}` : 'show top 50', () => { st.qShow = st.qShow ? 0 : 50; draw(); }) : null],
        shown.length ? h('div', { class: 'overflow-auto max-h-[480px]' }, h('table', { class: 'w-full text-xs' },
          h('thead', { class: 'bg-slate-50 text-slate-500 uppercase sticky top-0' }, h('tr', {},
            [['SITE', 'Destination (receiving mail servers)'], ['SOURCE', 'Sending IP'], ['PROTO', 'Protocol'], ['D', 'Delivered (since KumoMTA started)'],
              ['T', 'Temporary failures (since KumoMTA started)'], ['C', 'Open connections now'], ['Q', 'Messages waiting in this queue now'], ['STATE', 'Queue state (e.g. suspended)']]
              .map(([l, t], i) => h('th', { class: `px-3 py-2 font-semibold ${i > 2 && i < 7 ? 'text-right' : 'text-left'}`, title: t }, l)))),
          h('tbody', { class: 'divide-y' }, shown.map((r) => h('tr', { class: 'hover:bg-slate-50' },
            td(r.site, 'font-mono break-all'), td(r.source, 'font-mono whitespace-nowrap'), td(r.proto),
            td(fmtN(r.d), 'text-right text-green-700 font-semibold'), td(fmtN(r.t), 'text-right text-orange-600'),
            td(fmtN(r.c), 'text-right'), td(fmtN(r.q), `text-right font-semibold ${r.q ? 'text-orange-600' : ''}`),
            td(r.state, 'text-red-600')))))) : h('p', { class: 'px-4 py-4 text-slate-500' }, 'No active outbound queues right now.'),
        h('p', { class: 'px-4 py-2 text-xs text-slate-500 border-t' }, 'D = delivered · T = temporary failures (both counted since KumoMTA last started) · C = open connections · Q = waiting in the queue now. Hover a heading for details.')));

      parts.push(card(`Scheduled queue · per domain (${q.scheduled.length})`, null,
        q.scheduled.length ? h('div', { class: 'overflow-auto max-h-[360px]' }, h('table', { class: 'w-full text-xs' },
          th([['Domain'], ['Queued', 'text-right'], ['Tenants / pools']]),
          h('tbody', { class: 'divide-y' }, q.scheduled.map((x) => h('tr', { class: 'hover:bg-slate-50' },
            td(x.domain, 'font-mono'), td(fmtN(x.count), 'text-right font-semibold text-orange-600'), td(x.tenants.join(', '), 'text-slate-500')))))) :
          h('p', { class: 'px-4 py-4 text-slate-500' }, 'Scheduled queue is empty - nothing waiting for a retry.'),
        q.filtered_by_ip ? h('p', { class: 'px-4 py-2 text-xs text-slate-500 border-t' }, 'The scheduled queue is per domain (not per IP), so it shows all domains.') : null));
    } else if (s.queues_error) parts.push(h('div', { class: 'mb-5 rounded-lg bg-amber-50 text-amber-800 px-4 py-2' }, 'Queues: ' + s.queues_error));

    return h('div', {}, h('h2', { class: 'text-xs uppercase tracking-wide text-slate-500 mb-2' }, 'Live server status (now)'), parts,
      h('h2', { class: 'text-xs uppercase tracking-wide text-slate-500 mb-2 mt-2' }, `Delivery log · ${st.date}`));
  }

  function draw() {
    const d = st.data; if (!d) return;
    const t = d.totals || {}, txt = d.category_text || {};
    const ips = (d.by_ip || []).slice().sort((a, b) => sum(b) - sum(a));
    const cats = Object.entries(d.by_category || {}).map(([c, v]) => ({ c, f: v.failed || 0, dl: v.delayed || 0 })).sort((a, b) => (b.f + b.dl) - (a.f + a.dl));
    const rows = (d.rows || []).filter((r) => (st.show === 'all' || r.action === st.show) && (!st.cat || r.category === st.cat));

    $('app').replaceChildren(
      statusSection(),
      (d.unknown_ips || []).length ? h('div', { class: 'mb-4 rounded-lg bg-amber-50 text-amber-800 px-4 py-2' }, 'Not a sending IP of this server: ' + d.unknown_ips.join(', ')) : null,
      h('div', { class: 'grid grid-cols-2 md:grid-cols-5 gap-3 mb-5' },
        stat('Received', t.received === null ? '—' : (t.received || 0)),
        stat('Relayed (delivered)', t.relayed || 0, 'text-green-700'),
        stat('Delayed (retrying)', t.delayed || 0, 'text-orange-600'),
        stat('Failed (bounced)', t.failed || 0, 'text-red-600'),
        stat('Delivery rate', rate(t))),

      card(d.ips && d.ips.length ? `Per IP (${d.ips.length} selected)` : 'Per IP', null,
        ips.length ? h('div', { class: 'overflow-x-auto' }, h('table', { class: 'w-full' },
          th([['IP'], ['Relayed', 'text-right'], ['Delayed', 'text-right'], ['Failed', 'text-right'], ['Total', 'text-right'], [''], ['Rate', 'text-right']]),
          h('tbody', { class: 'divide-y' }, ips.map((c) => h('tr', { class: 'hover:bg-slate-50' },
            h('td', { class: 'px-3 py-2 font-mono' }, c.ip),
            h('td', { class: 'px-3 py-2 text-right font-semibold text-green-700' }, c.relayed || 0),
            h('td', { class: 'px-3 py-2 text-right font-semibold text-orange-600' }, c.delayed || 0),
            h('td', { class: 'px-3 py-2 text-right font-semibold text-red-600' }, c.failed || 0),
            h('td', { class: 'px-3 py-2 text-right' }, sum(c)),
            h('td', { class: 'px-3 py-2 w-48' }, bar(c)),
            h('td', { class: 'px-3 py-2 text-right' }, rate(c)))))))
          : h('p', { class: 'px-4 py-4 text-slate-500' }, 'No mail sent on this date yet.')),

      card('Errors by category', st.cat ? pill(false, '✕ clear category filter', () => { st.cat = ''; draw(); }) : null,
        cats.length ? h('div', { class: 'overflow-x-auto' }, h('table', { class: 'w-full' },
          th([['Category'], ['What it means / what to do'], ['Failed', 'text-right'], ['Delayed', 'text-right']]),
          h('tbody', { class: 'divide-y' }, cats.map((x) => h('tr', { class: `cursor-pointer hover:bg-slate-50 ${st.cat === x.c ? 'bg-orange-50' : ''}`, title: 'Click to show only these rows', onclick: () => { st.cat = st.cat === x.c ? '' : x.c; draw(); } },
            h('td', { class: 'px-3 py-2' }, badge(x.c, txt)), h('td', { class: 'px-3 py-2 text-slate-600' }, txt[x.c] || ''),
            h('td', { class: 'px-3 py-2 text-right font-semibold text-red-600' }, x.f), h('td', { class: 'px-3 py-2 text-right font-semibold text-orange-600' }, x.dl))))))
          : h('p', { class: 'px-4 py-4 text-slate-500' }, 'No failed or delayed mail on this date.')),

      card(`Latest deliveries (${rows.length})`, [['all', 'All'], ['relayed', 'Relayed'], ['delayed', 'Delayed'], ['failed', 'Failed']].map(([k, l]) => pill(st.show === k, l, () => { st.show = k; draw(); })),
        rows.length ? h('div', { class: 'overflow-auto max-h-[560px]' }, h('table', { class: 'w-full text-xs' },
          th([['Time'], ['IP'], ['From'], ['To'], ['Status', 'text-center'], ['Category', 'text-center'], ['Response']]),
          h('tbody', { class: 'divide-y' }, rows.map((r) => h('tr', { class: 'hover:bg-slate-50 align-top' },
            h('td', { class: 'px-3 py-1.5 whitespace-nowrap' }, r.ts), h('td', { class: 'px-3 py-1.5 font-mono whitespace-nowrap' }, r.ip),
            h('td', { class: 'px-3 py-1.5' }, r.from), h('td', { class: 'px-3 py-1.5' }, r.to),
            h('td', { class: `px-3 py-1.5 text-center font-semibold ${ACTION_CLS[r.action] || ''}` }, r.action),
            h('td', { class: 'px-3 py-1.5 text-center' }, badge(r.category, txt)),
            h('td', { class: 'px-3 py-1.5 text-slate-600' }, r.report,
              r.action !== 'relayed' && txt[r.category] ? h('div', { class: 'text-[11px] text-slate-400' }, '→ ' + txt[r.category]) : null))))))
          : h('p', { class: 'px-4 py-4 text-slate-500' }, 'No deliveries for this date / filter yet.')));
  }

  async function loadStatus() {
    if (!BOOT.status) return;
    try {
      const qs = new URLSearchParams({ view: 'status', ips: (BOOT.ips || []).join(',') });
      if (BOOT.key) qs.set('key', BOOT.key);
      const r = await fetch(`${BOOT.api}?${qs}`, { cache: 'no-store', credentials: 'omit' });
      const j = await r.json().catch(() => ({ error: 'Bad response from api.php (HTTP ' + r.status + ')' }));
      if (!r.ok || j.error) throw new Error(j.error || 'HTTP ' + r.status);
      st.status = j; st.statusErr = '';
    } catch (e) { st.statusErr = e.message; }
  }

  async function load() {
    if (st.loading) return;
    st.loading = true; $('status').textContent = 'Loading…';
    try {
      const qs = new URLSearchParams({ date: st.date, provider: st.prov, ips: (BOOT.ips || []).join(','), tz: String(-new Date().getTimezoneOffset()) });
      if (BOOT.key) qs.set('key', BOOT.key);
      const [r] = await Promise.all([fetch(`${BOOT.api}?${qs}`, { cache: 'no-store', credentials: 'omit' }), loadStatus()]);
      const j = await r.json().catch(() => ({ error: 'Bad response from api.php (HTTP ' + r.status + ')' }));
      if (!r.ok || j.error) throw new Error(j.error || 'HTTP ' + r.status);
      st.data = j;
      $('status').textContent = `Updated ${new Date().toLocaleTimeString()}${st.every && st.date === today() ? ` · every ${st.every}s` : ''}`;
      draw();
    } catch (e) {
      $('status').textContent = '';
      $('app').replaceChildren(h('div', { class: 'rounded-lg bg-red-50 text-red-700 px-4 py-3' }, e.message));
    }
    st.loading = false;
  }
  function arm() {
    clearInterval(st.timer);
    st.timer = st.every && st.date === today() ? setInterval(() => { if (!document.hidden) load(); }, st.every * 1000) : null;
  }

  (BOOT.ips || []).forEach((ip) => $('ipchips').append(h('span', { class: 'rounded bg-slate-700 px-2 py-0.5 font-mono text-xs' }, ip)));
  $('date').value = st.date; $('date').max = st.date;
  $('date').addEventListener('change', (e) => { if (e.target.value) { st.date = e.target.value; arm(); load(); } });
  $('every').addEventListener('change', (e) => { st.every = +e.target.value; arm(); });
  $('prov').addEventListener('change', (e) => { st.prov = e.target.value; load(); });
  $('refresh').addEventListener('click', load);
  load(); arm();
})();
