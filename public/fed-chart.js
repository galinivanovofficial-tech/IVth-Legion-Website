/* Fed Rates (LEG-124): BTC candles on top; under them one or more "rate profiles" (like a session volume profile), one bar
   set per candle. A profile covers a window of upcoming Fed meetings chosen by the user:
   - from now to a meeting ahead (next meeting, ~3, ~6 or ~12 months): the chance of each Fed target range at that meeting;
   - from a later point (after the next meeting, ~3 or ~6 months) to a meeting ahead: the chance of 0, 1, 2… hikes or cuts
     at the meetings inside that window only (the earlier meetings are excluded).
   The tree is rebuilt here from the move priced at each meeting (Fed funds futures, CME FedWatch method).
   Red = hikes, grey = no change, green = cuts. Data: window.LEGION_FED from fed-rates.js (built by src/fed-data.js). */
(function () {
  'use strict';

  const C = { cut: '62,207,110', hike: '239,83,80', hold: '150,155,175', up: '#e6e8f0', down: '#6b7185', rate: '#c9a84c', grid: 'rgba(255,255,255,0.06)', label: '#8a8fa8' };
  const RANGES = [['1M', 31], ['3M', 92], ['6M', 183], ['1Y', 366], ['2Y', 731], ['5Y', 1827], ['All', 0]];   // days
  const TFS = [['D', '1D'], ['W', '1W'], ['M', '1M']];
  const FROM = [['now', 'Now'], ['next', 'After the next meeting'], ['3m', 'After ~3 months'], ['6m', 'After ~6 months']];
  const TO = [['next', 'Next meeting'], ['3m', '~3 months'], ['6m', '~6 months'], ['12m', '~12 months']];
  const RANK = { now: 0, next: 1, '3m': 2, '6m': 3, '12m': 4 };
  const HZ_DAYS = { '3m': 100, '6m': 200, '12m': 380 };   // the last meeting within this many days
  const SHORT = { now: 'Now', next: 'next meeting', '3m': '~3m', '6m': '~6m', '12m': '~12m' };
  const UNIT = { D: 'day', W: 'week', M: 'month' };
  const STORE = 'legionFedPanes';
  // each profile has its own colour (chip dot, title, outline when overlaid) and, when overlaid, its own outline dash
  const PAL = ['#4fc3f7', '#b388ff', '#ff8a65', '#f06292', '#aed581', '#4db6ac', '#fff176', '#90a4ae'];
  const DASH = [[], [5, 3], [2, 2], [8, 3, 2, 3]];
  const st = { tf: 'W', range: 183, scale: 'log', panes: [{ f: 'now', t: '6m', c: 0 }] };
  try {
    const p = JSON.parse(localStorage.getItem(STORE));
    if (Array.isArray(p) && p.length && p.every(x => x && RANK[x.f] < RANK[x.t] && x.t !== 'now' && RANK[x.f] != null))
      st.panes = p.map((x, i) => ({ f: x.f, t: x.t, c: Number.isInteger(x.c) ? x.c % PAL.length : i % PAL.length, ov: !!x.ov && i > 0 }));
  } catch (e) {}
  const colOf = pn => PAL[pn.c % PAL.length];
  const newColour = () => { for (let c = 0; c < PAL.length; c++) if (!st.panes.some(p => p.c === c)) return c; return st.panes.length % PAL.length; };
  let root, canvas, wrap, tip, D = null, W = null, zoom = null, drag = null, geo = null, lowerIdx = null;

  const DAYMS = 864e5;
  const fmtUsd = v => v == null ? '—' : v >= 1e3 ? '$' + Math.round(v).toLocaleString('en-US') : '$' + v.toFixed(2);
  const fmtD = d => new Date(d + 'T00:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  const fmtShort = d => new Date(d + 'T00:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: '2-digit', timeZone: 'UTC' });
  const pct = v => v == null ? '—' : (v > 0 ? '+' : '') + v.toFixed(1) + '%';
  const tickLbl = v => v >= 1e6 ? (v / 1e6) + 'M' : v >= 1e3 ? (v / 1e3) + 'K' : String(v);
  const rng = k => `${(k / 100).toFixed(2)}–${((k + 25) / 100).toFixed(2)}`;
  const steps = v => (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v).toFixed(1);
  const sideCol = d => d > 0 ? C.hike : d < 0 ? C.cut : C.hold;
  const moveLbl = d => d === 0 ? 'no change' : d > 0 ? `+${d} hike${d > 1 ? 's' : ''}` : `${-d} cut${d < -1 ? 's' : ''}`;
  const paneName = p => p.f === 'now' ? `Now → ${SHORT[p.t]}` : `${SHORT[p.f] === 'next meeting' ? 'After next meeting' : 'After ' + SHORT[p.f]} → ${SHORT[p.t]}`;
  const paneTitle = p => p.f === 'now'
    ? `Fed range expected ${p.t === 'next' ? 'at the next meeting' : 'at the meeting ~' + p.t.replace('m', ' months') + ' ahead'} (bar length = chance)`
    : `Hikes / cuts expected ${p.f === 'next' ? 'after the next meeting' : 'after the first ~' + p.f.replace('m', ' months')}, up to ${p.t === 'next' ? 'the next meeting' : '~' + p.t.replace('m', ' months') + ' ahead'} — earlier meetings excluded`;

  const periodOf = d => st.tf === 'D' ? d : st.tf === 'M' ? d.slice(0, 7) + '-01'
    : new Date(Date.parse(d + 'T00:00:00Z') - ((new Date(d + 'T00:00:00Z').getUTCDay() + 6) % 7) * DAYMS).toISOString().slice(0, 10);
  function decode(x) {   // [lowerBp, meetingIndex, moveSteps, …]
    const md = [], mv = [];
    for (let i = 1; i < x.length; i += 2) { md.push(D.meetings[x[i]]); mv.push(x[i + 1]); }
    return { lo: x[0], md, mv };
  }
  // the FedWatch tree for meetings 0..b; returns Map(move in steps between meeting a and meeting b → probability).
  // a = -1 means "from now". Each meeting splits between the two nearest 25 bp steps; the range cannot go below 0%.
  function windowDist(tr, a, b) {
    const floor = -tr.lo / 25;
    let m = new Map([['0|0', 1]]);   // key: steps after meeting a | steps now
    for (let i = 0; i <= b; i++) {
      const k = Math.floor(tr.mv[i]), f = tr.mv[i] - k, nm = new Map();
      for (const [key, p] of m) {
        const [sa, s] = key.split('|').map(Number);
        for (const [ds, q] of [[k, 1 - f], [k + 1, f]]) {
          if (q <= 0) continue;
          const s2 = Math.max(s + ds, floor), sa2 = i <= a ? s2 : sa, kk = sa2 + '|' + s2;
          nm.set(kk, (nm.get(kk) || 0) + p * q);
        }
      }
      m = new Map([...nm].filter(([, p]) => p > 1e-6));
    }
    const out = new Map();
    for (const [key, p] of m) { const [sa, s] = key.split('|').map(Number); out.set(s - sa, (out.get(s - sa) || 0) + p); }
    return out;
  }
  const meanOf = dist => { let e = 0; for (const [d, p] of dist) e += d * p; return e; };
  function idxFor(tr, end, key) {   // which meeting a window edge points to (-1 = now)
    if (key === 'now') return -1;
    if (key === 'next') return 0;
    let best = 0;
    tr.md.forEach((m, i) => { if (Date.parse(m) - Date.parse(end) <= HZ_DAYS[key] * DAYMS) best = i; });
    return best;
  }
  function lowerOn(md) {   // Fed lower bound (bp) on the first day after meeting md
    if (!lowerIdx) { lowerIdx = {}; for (const r of D.days) if (r[5] != null) lowerIdx[r[0]] = Math.round(r[5] * 100) - 25; }
    for (let k = 1; k <= 6; k++) { const d = new Date(Date.parse(md + 'T00:00:00Z') + k * DAYMS).toISOString().slice(0, 10); if (lowerIdx[d] != null) return lowerIdx[d]; }
    return null;
  }

  // one object per candle: OHLC, Fed lower bound (bp), the period's last tree, and per profile: chances, hikes expected, change
  function parse() {
    W = [];
    let carry = null;
    for (const r of D.days) {
      // weekends, holidays and meeting days have no tree: the last one is kept for up to 6 days
      if (r[6]) carry = { t: r[0], tree: decode(r[6]) };
      const tree = carry && Date.parse(r[0]) - Date.parse(carry.t) <= 6 * DAYMS ? carry.tree : null;
      const k = periodOf(r[0]); let w = W[W.length - 1];
      if (!w || w.d !== k) { w = { d: k, o: r[1], h: r[2], l: r[3], c: r[4] }; W.push(w); }
      w.h = Math.max(w.h, r[2]); w.l = Math.min(w.l, r[3]); w.c = r[4]; w.end = r[0];
      if (r[5] != null) w.lo = Math.round(r[5] * 100) - 25;
      if (tree) w.tree = tree;
    }
    const lastDay = D.days[D.days.length - 1][0];
    const byP = {};
    for (const dc of D.decisions) byP[periodOf(dc.d)] = dc;
    W.forEach((w, i) => {
      const p = W[i - 1];
      w.chg = p ? (w.c / p.c - 1) * 100 : null;
      w.dec = byP[w.d] || null;
      w.pane = st.panes.map((pn, j) => paneData(w, p, pn, j, lastDay));
    });
  }
  function paneData(w, p, pn, j, lastDay) {
    const tr = w.tree; if (!tr) return null;
    const a = idxFor(tr, w.end, pn.f), b = idxFor(tr, w.end, pn.t);
    if (a >= b) return { empty: true };   // no meeting inside this window
    const dist = windowDist(tr, a, b), exp = meanOf(dist), abs = pn.f === 'now';
    const o = { abs, a, b, mdA: a >= 0 ? tr.md[a] : null, mdB: tr.md[b], exp, bars: [] };
    for (const [d, q] of dist) { const v = Math.round(q * 100); if (v) o.bars.push({ d, v, key: abs ? tr.lo + 25 * d : d }); }
    // change vs the previous candle, for the same meetings when the previous candle saw them
    if (p && p.tree) {
      const pb = p.tree.md.indexOf(o.mdB), pa = abs ? -1 : p.tree.md.indexOf(o.mdA);
      if (pb >= 0 && (abs || pa >= 0) && pa < pb) {
        const pd = windowDist(p.tree, pa, pb);
        o.shift = exp - (abs ? meanOf(pd) + (p.tree.lo - tr.lo) / 25 : meanOf(pd));
      } else if (p.pane && p.pane[j] && p.pane[j].exp != null) o.shift = exp - p.pane[j].exp;
    }
    // what really happened (past meetings only)
    if (o.mdB < lastDay) {
      const after = lowerOn(o.mdB);
      if (after != null) o.actual = abs ? after : (o.mdA ? (lowerOn(o.mdA) != null ? (after - lowerOn(o.mdA)) / 25 : null) : null);
      if (o.actual != null) o.actualD = abs ? Math.round((o.actual - tr.lo) / 25) : o.actual;   // as a number of moves
    }
    return o;
  }

  function build() {
    root = document.getElementById('fed-root');
    if (!root) return false;
    if (root.dataset.ready) return true;
    D = window.LEGION_FED;
    if (!D || !D.days || !D.meetings || D.v < 4) { root.innerHTML = '<p class="ipo-dim" style="padding:20px;">Data not loaded.</p>'; return false; }
    lowerIdx = null;
    parse();
    root.dataset.ready = '1';
    const seg = (k, opts) => `<div class="fed-seg" data-k="${k}">${opts.map(([v, l]) => `<button data-v="${v}" class="${String(st[k]) === String(v) ? 'on' : ''}">${l}</button>`).join('')}</div>`;
    const sel = (id, opts, v) => `<select id="${id}" class="fed-sel">${opts.map(([k, l]) => `<option value="${k}"${k === v ? ' selected' : ''}>${l}</option>`).join('')}</select>`;
    root.innerHTML = `
      <style>
        #fed-root .fed-row{display:flex;flex-wrap:wrap;gap:8px 12px;align-items:center;justify-content:center;margin-bottom:10px}
        #fed-root .fed-seg{display:flex;border:1px solid rgba(255,255,255,.12);border-radius:7px;overflow:hidden}
        #fed-root .fed-seg button{background:transparent;border:0;color:var(--text);padding:6px 11px;font:500 12px Inter,sans-serif;cursor:pointer}
        #fed-root .fed-seg button+button{border-left:1px solid rgba(255,255,255,.12)}
        #fed-root .fed-seg button.on{color:#c9a84c;background:rgba(201,168,76,.1)}
        #fed-root .fed-sel{background:transparent;color:var(--text);border:1px solid rgba(255,255,255,.12);border-radius:7px;padding:5px 8px;font:500 12px Inter,sans-serif}
        #fed-root .fed-sel option{background:#12121f}
        #fed-root .fed-btn{background:rgba(201,168,76,.1);color:#c9a84c;border:1px solid rgba(201,168,76,.4);border-radius:7px;padding:5px 12px;font:600 12px Inter,sans-serif;cursor:pointer}
        #fed-root .fed-pchip{display:inline-flex;align-items:center;gap:4px;font-size:12px;padding:3px 4px 3px 9px;border-radius:14px;border:1px solid rgba(255,255,255,.16);color:var(--text);cursor:grab;user-select:none}
        #fed-root .fed-pchip.ov{border-style:dashed;margin-left:-2px}
        #fed-root .fed-pchip.drop{outline:1px solid #c9a84c}
        #fed-root .fed-pchip i.dot{width:9px;height:9px;border-radius:50%;display:inline-block;margin-right:2px}
        #fed-root .fed-pchip button{background:transparent;border:0;color:var(--text-muted);cursor:pointer;font-size:12.5px;line-height:1;padding:2px 4px;border-radius:5px}
        #fed-root .fed-pchip button:hover{color:var(--text);background:rgba(255,255,255,.08)}
        #fed-root .fed-pchip button.on{color:#c9a84c;background:rgba(201,168,76,.15)}
        #fed-root .fed-pchip button.x:hover{color:#ef5350}
        #fed-root .fed-key{display:inline-flex;align-items:center;gap:5px;font-size:12px;color:#b9bdd6}
        #fed-root .fed-key i{width:10px;height:10px;border-radius:2px;display:inline-block}
        #fed-root #fed-now{display:flex;flex-wrap:wrap;gap:6px 10px;align-items:center;margin:2px 0 10px}
        #fed-root .fed-chip{font-size:11.5px;padding:4px 9px;border-radius:12px;border:1px solid rgba(255,255,255,.1);color:var(--text-muted)}
        #fed-root .fed-chip b{font-weight:600;color:var(--text)}
        #fed-root .ipo-tip{max-width:none}
        #fed-root .ipo-tip table{border-collapse:collapse;margin-top:4px}
        #fed-root .ipo-tip th{font-weight:500;font-size:10.5px;color:var(--text-muted);padding:1px 5px;text-align:right}
        #fed-root .ipo-tip td{padding:1px 5px;font-size:11.5px;text-align:right;color:var(--text-muted)}
        #fed-root .ipo-tip td:first-child,#fed-root .ipo-tip th:first-child{text-align:left;padding-left:0}
      </style>
      <div class="fed-row">
        <div>${seg('tf', TFS)}</div>
        <div>${seg('range', RANGES.map(([l, n]) => [n, l]))}</div>
        <div>${seg('scale', [['lin', 'Linear'], ['log', 'Log']])}</div>
      </div>
      <div class="fed-row"><span class="ipo-lbl">Profiles under the chart</span><div id="fed-panes" style="display:flex;flex-wrap:wrap;gap:6px;"></div></div>
      <div class="fed-row">
        <span class="ipo-lbl">Add a profile: from</span>${sel('fed-from', FROM, 'next')}<span class="ipo-lbl">to</span>${sel('fed-to', TO, '3m')}
        <button class="fed-btn" id="fed-add">+ Add</button><span id="fed-err" style="font-size:12px;color:#ef5350;"></span>
      </div>
      <div class="fed-row" style="gap:6px 14px;">
        <span class="fed-key"><i style="background:rgb(${C.hike})"></i>Hikes</span>
        <span class="fed-key"><i style="background:rgb(${C.hold})"></i>No change</span>
        <span class="fed-key"><i style="background:rgb(${C.cut})"></i>Cuts</span>
        <span class="fed-key"><i style="background:${C.rate};height:2px"></i>Fed range at the time</span>
        <span class="fed-key"><i style="background:transparent;border-top:2px dashed ${C.rate};height:0;width:12px"></i>What really happened</span>
      </div>
      <div id="fed-now"></div>
      <div class="ipo-wrap" style="height:660px;"><canvas></canvas><div class="ipo-tip"></div></div>
      <div id="fed-stats" style="margin-top:12px;"></div>`;
    canvas = root.querySelector('canvas'); tip = root.querySelector('.ipo-tip'); wrap = root.querySelector('.ipo-wrap');

    root.querySelectorAll('.fed-seg').forEach(sg => sg.addEventListener('click', e => {
      const b = e.target.closest('button'); if (!b) return;
      const k = sg.dataset.k; st[k] = k === 'range' ? +b.dataset.v : b.dataset.v;
      if (k === 'range' || k === 'tf') zoom = null;
      if (k === 'tf') { parse(); renderSide(); }
      sg.querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b)); draw();
    }));
    const err = root.querySelector('#fed-err');
    root.querySelector('#fed-from').addEventListener('change', () => { err.textContent = ''; });
    root.querySelector('#fed-to').addEventListener('change', () => { err.textContent = ''; });
    root.querySelector('#fed-add').addEventListener('click', () => {
      const f = root.querySelector('#fed-from').value, t = root.querySelector('#fed-to').value;
      if (RANK[t] <= RANK[f]) { err.textContent = '"To" must be later than "from".'; return; }
      if (st.panes.some(p => p.f === f && p.t === t)) { err.textContent = 'This profile is already shown.'; return; }
      err.textContent = ''; st.panes.push({ f, t, c: newColour(), ov: false }); panesChanged();
    });
    // profile chips: ↑ ↓ move, ⧉ overlay on the profile above (same panel), × remove; chips can also be dragged
    const pb = root.querySelector('#fed-panes');
    const move = (from, to) => { if (to < 0 || to >= st.panes.length || to === from) return; const [x] = st.panes.splice(from, 1); st.panes.splice(to, 0, x); };
    pb.addEventListener('click', e => {
      const b = e.target.closest('button[data-a]'); if (!b) return;
      const i = +b.dataset.i, a = b.dataset.a;
      if (a === 'up') move(i, i - 1);
      else if (a === 'down') move(i, i + 1);
      else if (a === 'ov') st.panes[i].ov = !st.panes[i].ov;
      else if (a === 'x' && st.panes.length > 1) st.panes.splice(i, 1);
      err.textContent = ''; panesChanged();
    });
    let dragFrom = null;
    pb.addEventListener('dragstart', e => { const c = e.target.closest('.fed-pchip'); if (c) { dragFrom = +c.dataset.i; e.dataTransfer.effectAllowed = 'move'; } });
    pb.addEventListener('dragover', e => { const c = e.target.closest('.fed-pchip'); if (c && dragFrom != null) { e.preventDefault(); pb.querySelectorAll('.drop').forEach(x => x.classList.remove('drop')); c.classList.add('drop'); } });
    pb.addEventListener('drop', e => { const c = e.target.closest('.fed-pchip'); if (c && dragFrom != null) { e.preventDefault(); move(dragFrom, +c.dataset.i); dragFrom = null; panesChanged(); } });
    pb.addEventListener('dragend', () => { dragFrom = null; pb.querySelectorAll('.drop').forEach(x => x.classList.remove('drop')); });
    canvas.addEventListener('mousedown', e => { drag = { x0: e.offsetX, x1: e.offsetX }; });
    canvas.addEventListener('mousemove', e => { if (drag) { drag.x1 = e.offsetX; draw(); } hover(e.offsetX, e.offsetY); });
    canvas.addEventListener('mouseleave', () => { tip.style.display = 'none'; drag = null; draw(); });
    canvas.addEventListener('touchmove', e => { const r = canvas.getBoundingClientRect(); hover(e.touches[0].clientX - r.left, e.touches[0].clientY - r.top); }, { passive: true });
    window.addEventListener('mouseup', () => {
      if (!drag) return;
      const a = Math.min(drag.x0, drag.x1), b = Math.max(drag.x0, drag.x1); drag = null;
      if (b - a > 8 && geo) { const i0 = idxAt(a), i1 = idxAt(b); if (i1 - i0 >= 3) zoom = [i0, i1]; }
      draw();
    });
    const reset = e => { e.preventDefault(); zoom = null; draw(); };
    canvas.addEventListener('contextmenu', reset);
    canvas.addEventListener('dblclick', reset);
    window.addEventListener('resize', () => { if (root.offsetParent) draw(); });
    renderPanes(); renderSide();
    return true;
  }
  function panesChanged() {
    if (st.panes.length) st.panes[0].ov = false;   // the first profile always has its own panel
    try { localStorage.setItem(STORE, JSON.stringify(st.panes)); } catch (e) {}
    parse(); renderPanes(); renderSide(); draw();
  }
  function renderPanes() {
    const n = st.panes.length;
    root.querySelector('#fed-panes').innerHTML = st.panes.map((p, i) =>
      `<span class="fed-pchip${p.ov ? ' ov' : ''}" draggable="true" data-i="${i}" title="Drag to reorder"><i class="dot" style="background:${colOf(p)}"></i>${paneName(p)}` +
      (i > 0 ? `<button data-a="up" data-i="${i}" title="Move up" aria-label="Move up">↑</button>` : '') +
      (i < n - 1 ? `<button data-a="down" data-i="${i}" title="Move down" aria-label="Move down">↓</button>` : '') +
      (i > 0 ? `<button data-a="ov" data-i="${i}" class="${p.ov ? 'on' : ''}" title="${p.ov ? 'Show in its own panel' : 'Overlay on the profile above'}" aria-label="Overlay">⧉</button>` : '') +
      (n > 1 ? `<button data-a="x" data-i="${i}" class="x" title="Remove" aria-label="Remove">×</button>` : '') + `</span>`).join('');
  }

  const idxAt = x => { const g = geo; return Math.max(g.i0, Math.min(g.i1, Math.floor(g.i0 + (x - g.L) / g.pw * (g.i1 - g.i0 + 1)))); };

  function draw() {
    if (!build() || !canvas) return;
    const n = W.length - 1;
    let i0 = 0;
    if (st.range) { const from = new Date(Date.parse(W[n].end + 'T00:00:00Z') - st.range * DAYMS).toISOString().slice(0, 10); while (i0 < n - 1 && W[i0].end < from) i0++; }
    const i1 = zoom ? zoom[1] : n; if (zoom) i0 = zoom[0];
    const Wd = canvas.clientWidth; if (!Wd) return;
    const L = 82, R = 14, T = 30, pw = Wd - L - R, cnt = i1 - i0 + 1, slot = pw / cnt, cw = Math.max(1, slot * 0.7);
    const nums = slot >= 30, PH = 280;

    // panels: a profile with "overlay" shares the panel of the profile above. A panel's rows are rate ranges when all its
    // profiles start now, else the number of moves (a "from now" profile is then shown as moves from the rate of that time)
    const groups = [];
    st.panes.forEach((pn, j) => { if (pn.ov && groups.length) groups[groups.length - 1].m.push(j); else groups.push({ m: [j] }); });
    groups.forEach(G => {
      G.abs = G.m.every(j => st.panes[j].f === 'now'); G.stp = G.abs ? 25 : 1;
      G.key = x => G.abs ? x.key : x.d;
      G.act = o => o.actual == null ? null : G.abs ? o.actual : o.actualD;
      let a = Infinity, b = -Infinity;
      for (const j of G.m) for (let i = i0; i <= i1; i++) {
        const o = W[i].pane[j]; if (!o || o.empty) continue;
        if (G.abs && W[i].lo != null) { a = Math.min(a, W[i].lo); b = Math.max(b, W[i].lo); }
        const ac = G.act(o); if (ac != null) { a = Math.min(a, ac); b = Math.max(b, ac); }
        o.bars.forEach(x => { if (x.v >= 2) { a = Math.min(a, G.key(x)); b = Math.max(b, G.key(x)); } });
      }
      if (!isFinite(a)) { a = 0; b = 0; }
      a -= G.stp; b += G.stp; if (G.abs) a = Math.max(0, a);
      G.kMin = a; G.kMax = b; G.nR = Math.round((b - a) / G.stp) + 1;
      G.h = Math.max(70, Math.min(260, G.nR * 16)); G.rh = G.h / G.nR;
    });
    let y = T + PH;
    groups.forEach(G => { G.top = y + 26; y = G.top + G.h + (nums ? 30 * G.m.length + 4 : 4); });
    const H = y + (nums ? 16 : 0) + 24;
    wrap.style.height = H + 'px';
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(Wd * dpr); canvas.height = Math.round(H * dpr);
    const g = canvas.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, Wd, H);
    const X = i => L + (i - i0 + 0.5) * slot;
    g.font = '11px Inter, sans-serif';

    // ── price pane
    let lo = Infinity, hi = -Infinity;
    for (let i = i0; i <= i1; i++) { lo = Math.min(lo, W[i].l); hi = Math.max(hi, W[i].h); }
    let Yp; g.textBaseline = 'middle'; g.textAlign = 'right';
    const php = PH - 10;
    if (st.scale === 'log') {
      const l0 = Math.log10(lo) - 0.02, l1 = Math.max(Math.log10(hi) + 0.02, l0 + 0.15);
      Yp = v => T + (1 - (Math.log10(v) - l0) / (l1 - l0)) * php;
      const span = l1 - l0, mult = span < 0.6 ? [1, 1.5, 2, 3, 4, 5, 6, 7, 8, 9] : span < 3 ? [1, 2, 5] : [1];
      for (let e = Math.floor(l0); e <= Math.ceil(l1); e++) mult.forEach(m => {
        const v = m * 10 ** e, lv = Math.log10(v); if (lv < l0 || lv > l1) return;
        const yy = Yp(v); g.strokeStyle = C.grid; g.beginPath(); g.moveTo(L, yy); g.lineTo(L + pw, yy); g.stroke();
        g.fillStyle = C.label; g.fillText(tickLbl(v), L - 8, yy);
      });
    } else {
      const pad = (hi - lo) * 0.04, a = Math.max(0, lo - pad), b = hi + pad;
      const s0 = 10 ** Math.floor(Math.log10((b - a) / 4)), sp = (b - a) / s0 > 20 ? s0 * 5 : (b - a) / s0 > 8 ? s0 * 2 : s0;
      Yp = v => T + (1 - (v - a) / (b - a)) * php;
      for (let v = Math.ceil(a / sp) * sp; v <= b; v += sp) { const yy = Yp(v); g.strokeStyle = C.grid; g.beginPath(); g.moveTo(L, yy); g.lineTo(L + pw, yy); g.stroke(); g.fillStyle = C.label; g.fillText(tickLbl(+v.toPrecision(6)), L - 8, yy); }
    }
    for (let i = i0; i <= i1; i++) {
      const w = W[i], x = X(i), up = w.c >= w.o, col = up ? C.up : C.down;
      g.strokeStyle = g.fillStyle = col; g.lineWidth = 1;
      g.beginPath(); g.moveTo(x, Yp(w.h)); g.lineTo(x, Yp(w.l)); g.stroke();
      const y1 = Yp(Math.max(w.o, w.c)), y2 = Yp(Math.min(w.o, w.c));
      if (up && cw >= 5) g.strokeRect(x - cw / 2 + 0.5, y1 + 0.5, cw - 1, Math.max(1, y2 - y1)); else g.fillRect(x - cw / 2, y1, cw, Math.max(1, y2 - y1));
      if (w.dec) {   // Fed decision marker
        const dc = w.dec;
        g.fillStyle = `rgb(${sideCol(dc.bp)})`; g.textAlign = 'center'; g.textBaseline = 'top';
        if (dc.bp === 0) { if (slot >= 4) { g.beginPath(); g.arc(x, 10, Math.min(3, slot / 2), 0, 7); g.fill(); } }
        else { g.font = (slot >= 14 ? 12 : 9) + 'px Inter, sans-serif'; g.fillText(dc.bp < 0 ? '▼' : '▲', x, 2); if (slot >= 22) { g.font = '600 10px Inter, sans-serif'; g.fillText((dc.bp > 0 ? '+' : '−') + Math.abs(dc.bp), x, 15); } g.font = '11px Inter, sans-serif'; }
      }
    }
    g.save(); g.translate(12, T + php / 2); g.rotate(-Math.PI / 2); g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillStyle = C.label; g.fillText('BTC ($)', 0, 0); g.restore();

    // ── profiles
    const bars = slot >= 10;
    groups.forEach(G => {
      const { stp, kMin, kMax, rh, top } = G, over = G.m.length > 1;
      const Yk = k => top + (kMax - k) / stp * rh;   // top of the row for key k
      // title: one profile = its description; overlaid = each name with its mark (filled = first, dashed outline = others)
      g.textAlign = 'left'; g.textBaseline = 'bottom'; g.font = '600 11px Inter, sans-serif';
      let tx = L;
      G.m.forEach((j, k) => {
        const pn = st.panes[j], c = colOf(pn);
        g.fillStyle = c;
        if (k === 0) g.fillRect(tx, top - 15, 9, 9);
        else { g.save(); g.strokeStyle = c; g.lineWidth = 1.5; g.setLineDash(DASH[k % DASH.length]); g.strokeRect(tx + 0.5, top - 14.5, 12, 8); g.restore(); }
        tx += k === 0 ? 14 : 17;
        const label = over ? paneName(pn) : paneTitle(pn);
        g.fillStyle = over ? c : '#b9bdd6'; g.fillText(label, tx, top - 5); tx += g.measureText(label).width + 16;
      });
      g.font = '11px Inter, sans-serif';
      const every = Math.ceil(13 / rh);
      g.textAlign = 'right'; g.textBaseline = 'middle';
      for (let k = kMin; k <= kMax; k += stp) {
        g.strokeStyle = C.grid; g.beginPath(); g.moveTo(L, Yk(k) + rh); g.lineTo(L + pw, Yk(k) + rh); g.stroke();
        if (Math.round((kMax - k) / stp) % every === 0) { g.fillStyle = G.abs ? C.label : `rgb(${sideCol(k)})`; g.fillText(G.abs ? rng(k) : moveLbl(k), L - 6, Yk(k) + rh / 2); }
      }
      g.strokeStyle = 'rgba(255,255,255,0.12)'; g.strokeRect(L + 0.5, top + 0.5, pw - 1, G.h - 1);
      G.m.forEach((j, k) => {
        const c = colOf(st.panes[j]);
        if (k > 0 && !bars) {   // zoomed out: overlaid profiles become a line through their most likely row
          g.save(); g.strokeStyle = c; g.lineWidth = 1.6; g.setLineDash(DASH[k % DASH.length]); g.beginPath(); let pen = false;
          for (let i = i0; i <= i1; i++) {
            const o = W[i].pane[j]; if (!o || o.empty || !o.bars.length) { pen = false; continue; }
            const top1 = o.bars.reduce((p, q) => q.v > p.v ? q : p), yy = Yk(G.key(top1)) + rh / 2, xx = X(i);
            if (!pen) { g.moveTo(xx, yy); pen = true; } else g.lineTo(xx, yy);
          }
          g.stroke(); g.restore(); return;
        }
        for (let i = i0; i <= i1; i++) {
          const o = W[i].pane[j]; if (!o || o.empty) continue;
          const xl = L + (i - i0) * slot;
          for (const x of o.bars) {
            const key = G.key(x); if (key < kMin || key > kMax) continue;
            const yy = Yk(key) + 1, hgt = Math.max(1, rh - 2), bw = Math.max(1, (slot - 2) * x.v / 100);
            if (k > 0) {   // overlaid profile: outline in its own colour and dash
              g.save(); g.strokeStyle = c; g.lineWidth = 1.5; g.setLineDash(DASH[k % DASH.length]); g.strokeRect(xl + 1.5, yy + 0.5, Math.max(1, bw - 1), hgt - 1); g.restore();
            } else if (bars) {   // bar from the left edge of the candle's slot, length = chance
              g.fillStyle = `rgba(${sideCol(x.d)},${over ? 0.6 : 0.85})`; g.fillRect(xl + 1, yy, bw, hgt);
              if (!over && slot >= 34 && x.v >= 10 && rh >= 12) { g.fillStyle = '#fff'; g.font = '600 10px Inter, sans-serif'; g.textAlign = 'left'; g.textBaseline = 'middle'; g.fillText(x.v + '%', xl + 3, yy + hgt / 2); g.font = '11px Inter, sans-serif'; }
            } else { g.fillStyle = `rgba(${sideCol(x.d)},${0.12 + 0.88 * x.v / 100})`; g.fillRect(xl, yy, slot + 0.5, hgt); }   // zoomed out: heat strip
          }
        }
      });
      const stepLine = (key, col, dash) => {
        g.save(); g.strokeStyle = col; g.lineWidth = 1.6; g.setLineDash(dash); g.beginPath(); let pen = false, py = null;
        for (let i = i0; i <= i1; i++) {
          const v = key(W[i]); if (v == null || v < kMin || v > kMax) { pen = false; continue; }
          const yy = Yk(v) + rh / 2, xa = L + (i - i0) * slot, xb = xa + slot;
          if (!pen) { g.moveTo(xa, yy); pen = true; } else if (yy !== py) g.lineTo(xa, yy);
          g.lineTo(xb, yy); py = yy;
        }
        g.stroke(); g.restore();
      };
      if (G.abs) stepLine(w => w.lo, C.rate, []);
      G.m.forEach(j => stepLine(w => w.pane[j] && !w.pane[j].empty ? G.act(w.pane[j]) : null, over ? colOf(st.panes[j]) : C.rate, [5, 4]));
      if (nums) G.m.forEach((j, k) => {   // hikes expected and change, per candle and per profile
        const y1 = top + G.h + 5 + k * 30, y2 = y1 + 14;
        g.font = '10px Inter, sans-serif'; g.textBaseline = 'top'; g.textAlign = 'right'; g.fillStyle = over ? colOf(st.panes[j]) : C.label;
        g.fillText('Hikes expected', L - 6, y1); g.fillText('vs last ' + UNIT[st.tf], L - 6, y2);
        g.textAlign = 'center';
        for (let i = i0; i <= i1; i++) {
          const o = W[i].pane[j], x = X(i); if (!o || o.empty) continue;
          g.fillStyle = Math.abs(o.exp) < 0.05 ? C.label : `rgb(${sideCol(o.exp)})`; g.fillText(Math.abs(o.exp) < 0.05 ? '0' : steps(o.exp), x, y1);
          if (o.shift != null) { const s = o.shift; g.fillStyle = Math.abs(s) < 0.05 ? C.label : `rgb(${sideCol(s)})`; g.fillText(Math.abs(s) < 0.05 ? '0' : (s > 0 ? '▲' : '▼') + Math.abs(s).toFixed(1), x, y2); }
        }
        g.font = '11px Inter, sans-serif';
      });
    });
    const bottom = groups.length ? groups[groups.length - 1].top + groups[groups.length - 1].h : T + PH;
    if (nums) {
      const y3 = H - 40;
      g.font = '10px Inter, sans-serif'; g.textBaseline = 'top'; g.textAlign = 'right'; g.fillStyle = C.label; g.fillText('BTC %', L - 6, y3);
      g.textAlign = 'center';
      for (let i = i0; i <= i1; i++) { const w = W[i]; if (w.chg != null) { g.fillStyle = w.chg >= 0 ? '#cfd3e6' : '#8a8fa8'; g.fillText((w.chg >= 0 ? '+' : '') + w.chg.toFixed(slot >= 36 ? 1 : 0), X(i), y3); } }
      g.font = '11px Inter, sans-serif';
    }

    // time axis
    g.textAlign = 'center'; g.textBaseline = 'top';
    const spanDays = (Date.parse(W[i1].end) - Date.parse(W[i0].d)) / DAYMS, yearsOnly = spanDays > 3 * 366;
    let lastX = -1e9;
    for (let i = i0; i <= i1; i++) {
      const d = W[i].d, prev = i > 0 ? W[i - 1].d : '';
      const newMonth = d.slice(0, 7) !== prev.slice(0, 7), newYear = d.slice(0, 4) !== prev.slice(0, 4);
      if (!(yearsOnly ? newYear : newMonth)) continue;
      const x = L + (i - i0) * slot; if (x - lastX < 46) continue;
      const lbl = yearsOnly ? d.slice(0, 4) : new Date(d + 'T00:00:00Z').toLocaleDateString('en-GB', { month: 'short', timeZone: 'UTC' }) + (newYear || spanDays < 200 ? " '" + d.slice(2, 4) : '');
      g.strokeStyle = C.grid; g.beginPath(); g.moveTo(x, T); g.lineTo(x, bottom); g.stroke();
      g.fillStyle = C.label; g.fillText(lbl, x, H - 18); lastX = x;
    }
    if (drag) { g.fillStyle = 'rgba(201,168,76,0.12)'; g.fillRect(Math.min(drag.x0, drag.x1), T, Math.abs(drag.x1 - drag.x0), bottom - T); }
    geo = { L, pw, i0, i1, X, T, bottom, slot };
  }

  // tooltip: the FedWatch-style table for that candle (every meeting in ~12 months × every rate range) + one line per profile
  function hover(x, y) {
    if (!geo || drag) return;
    const { L, pw, X, T, bottom } = geo;
    if (x < L || x > L + pw) { tip.style.display = 'none'; return; }
    const i = idxAt(x), w = W[i];
    draw();
    const g = canvas.getContext('2d'), cx = X(i);
    g.fillStyle = 'rgba(255,255,255,0.06)'; g.fillRect(cx - geo.slot / 2, T, geo.slot, bottom - T);
    const head = st.tf === 'D' ? fmtD(w.d) : st.tf === 'W' ? `Week ${fmtD(w.d)} – ${fmtD(w.end)}` : new Date(w.d + 'T00:00:00Z').toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
    let h = `<b>${head}</b><div>BTC ${fmtUsd(w.c)} <span>(${pct(w.chg)} this ${UNIT[st.tf]})</span> · Fed range <span>${w.lo != null ? rng(w.lo) + '%' : '—'}</span></div>`;
    const tr = w.tree;
    if (tr) {
      const cum = tr.md.map((md, b) => ({ md, dist: windowDist(tr, -1, b) }));
      let a = Infinity, b = -Infinity;
      cum.forEach(c => c.dist.forEach((p, d) => { if (p >= 0.005) { a = Math.min(a, d); b = Math.max(b, d); } }));
      const ds = []; for (let d = a; d <= b; d++) ds.push(d);
      h += `<table><tr><th>Meeting</th>${ds.map(d => `<th style="color:rgb(${sideCol(d)})">${rng(tr.lo + 25 * d)}</th>`).join('')}<th>Hikes</th></tr>`;
      for (const c of cum) {
        const vals = ds.map(d => Math.round((c.dist.get(d) || 0) * 100)), mx = Math.max(...vals), e = meanOf(c.dist);
        h += `<tr><td><b>${fmtShort(c.md)}</b></td>${vals.map((v, k) => `<td style="${v ? `background:rgba(${sideCol(ds[k])},${(0.1 + 0.5 * v / 100).toFixed(2)});` : ''}${v === mx && v ? 'color:var(--text);font-weight:600' : ''}">${v ? v + '%' : '·'}</td>`).join('')}<td style="color:${Math.abs(e) < 0.05 ? 'inherit' : `rgb(${sideCol(e)})`}">${Math.abs(e) < 0.05 ? '0' : steps(e)}</td></tr>`;
      }
      h += `</table>`;
      st.panes.forEach((pn, j) => {
        const o = w.pane[j];
        h += `<div style="margin-top:4px;"><b style="color:${colOf(pn)}">● ${paneName(pn)}</b> `;
        if (!o || o.empty) { h += `<span>no meeting in this window</span></div>`; return; }
        const top = o.bars.slice().sort((p, q) => q.v - p.v).slice(0, 3).map(x => `${o.abs ? rng(x.key) : moveLbl(x.d)} ${x.v}%`).join(' · ');
        h += `<span>${o.mdA ? fmtShort(o.mdA) + ' → ' : ''}${fmtShort(o.mdB)}: ${top} · hikes ${steps(o.exp)}${o.shift != null ? ` (${o.shift >= 0 ? '+' : '−'}${Math.abs(o.shift).toFixed(2)} vs last ${UNIT[st.tf]})` : ''}`;
        if (o.actual != null) { const real = o.abs ? (o.actual - tr.lo) / 25 : o.actual; h += ` · really: ${moveLbl(Math.round(real))}`; }
        h += `</span></div>`;
      });
    } else h += `<div style="margin-top:6px;"><span>No futures prices for this period</span></div>`;
    if (w.dec) {
      const dc = w.dec, lbl = dc.bp < 0 ? `Cut ${dc.bp} bp` : dc.bp > 0 ? `Hike +${dc.bp} bp` : 'Hold';
      h += `<div style="margin-top:6px;"><b style="color:rgb(${sideCol(dc.bp)})">Fed decision ${fmtD(dc.d)}: ${lbl}</b></div>`;
    }
    tip.innerHTML = h;
    tip.style.display = 'block';
    tip.style.left = (cx > canvas.clientWidth / 2 ? Math.max(4, cx - tip.offsetWidth - 14) : Math.min(cx + 14, canvas.clientWidth - tip.offsetWidth - 4)) + 'px';
    tip.style.top = Math.max(4, Math.min(y > canvas.clientHeight / 2 ? y - tip.offsetHeight - 10 : y + 14, canvas.clientHeight - tip.offsetHeight - 4)) + 'px';
  }

  function renderSide() {
    const lt = [...W].reverse().find(w => w.tree);
    let chips = `<span class="fed-chip">Fed funds <b>${D.rate.lo.toFixed(2)}–${D.rate.up.toFixed(2)}%</b></span>`;
    if (lt) {
      const tr = lt.tree, n0 = windowDist(tr, -1, 0);
      let cut = 0, hold = 0, hike = 0;
      n0.forEach((p, d) => { if (d > 0) hike += p; else if (d < 0) cut += p; else hold += p; });
      const r = v => Math.round(v * 100), e12 = meanOf(windowDist(tr, -1, tr.md.length - 1));
      chips += `<span class="fed-chip">Next meeting ${fmtD(tr.md[0])} <b>cut ${r(cut)}% · hold ${r(hold)}% · hike ${r(hike)}%</b></span>` +
        `<span class="fed-chip">Expected by ${fmtD(tr.md[tr.md.length - 1])} <b>${Math.abs(e12) < 0.05 ? 'no change' : steps(e12) + (e12 > 0 ? ' hikes' : ' cuts')}</b></span>`;
    }
    document.getElementById('fed-now').innerHTML = chips + `<span class="fed-chip">Data to <b>${fmtD(D.updated)}</b></span>`;

    // what BTC did in periods when the market added or removed 0.5+ hikes (first profile)
    const u = UNIT[st.tf];
    const stat = sign => {
      const hits = []; W.forEach((w, i) => { const o = w.pane[0]; if (o && o.shift != null && W[i + 1] && sign * o.shift >= 0.5) hits.push([w.chg, W[i + 1].chg]); });
      const avg = a => a.length ? a.reduce((s, v) => s + v, 0) / a.length : null, up = a => a.filter(v => v > 0).length;
      return { n: hits.length, same: avg(hits.map(h => h[0])), next: avg(hits.map(h => h[1])), upSame: up(hits.map(h => h[0])), upNext: up(hits.map(h => h[1])) };
    };
    const all = W.filter((w, i) => i && w.chg != null).map(w => w.chg), base = all.reduce((s, v) => s + v, 0) / all.length;
    const line = (lbl, col, s) => s.n ? `<span class="fed-chip" style="border-color:rgba(${col},.4)">${lbl}: <b>${s.n} ${u}s</b> · BTC same ${u} <b>${pct(s.same)}</b> (up ${s.upSame}/${s.n}) · next ${u} <b>${pct(s.next)}</b> (up ${s.upNext}/${s.n})</span>` : '';
    document.getElementById('fed-stats').innerHTML = `<div style="display:flex;flex-wrap:wrap;gap:6px 10px;"><span class="fed-chip">For “${paneName(st.panes[0])}”</span>` +
      line(`market added 0.5+ hikes in a ${u}`, C.hike, stat(1)) + line(`market removed 0.5+ hikes in a ${u}`, C.cut, stat(-1)) +
      `<span class="fed-chip">Average BTC ${u} since 2011 <b>${pct(base)}</b></span></div>`;
  }

  window.LegionFed = { draw, reset() { const r = document.getElementById('fed-root'); if (r) { r.innerHTML = ''; r.removeAttribute('data-ready'); } } };
})();
