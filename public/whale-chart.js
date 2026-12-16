/* Big Orders (whale activity score): an anomaly score (0..1) of how unusual Bitcoin whale activity is, with BTC price for context.
   Data: window.LEGION_WHALE from whale-activity.js (built by src/whale-data.js). Each input carries a daily anomaly
   (robust z vs. the trailing 365 days); the score is combined here so the weights, moving average and highlights stay live. */
(function () {
  'use strict';

  const DAY = 864e5;
  const C = { price: '#4a9eff', score: '#ef5350', grid: 'rgba(255,255,255,0.06)', label: '#8a8fa8', gray: 'rgba(255,255,255,0.09)', zone: 'rgba(62,207,110,0.16)', low: '#3ecf6e', high: '#ef5350' };
  const st = { w: {}, renorm: false, ma: 0, type: 'raw', scale: 'log', hHi: false, hCut: 0.7, cHi: false, cCut: 0.7, cSel: {}, cShow: {}, bz: true, ev: true };
  let root, canvas, tip, zoom = null, drag = null, D = null, t0 = 0, geo = null, S = null;

  // weighted mean anomaly -> 0..1 through the calibration knots (quantile-to-quantile onto the reference score distribution)
  const toScore = (r, K) => {
    if (r == null) return null;
    const Q = D.cal.q, n = K.length - 1;
    if (r <= K[0]) return Q[0];
    if (r >= K[n]) return Q[n];
    let i = 0; while (i < n - 1 && r >= K[i + 1]) i++;
    return K[i + 1] > K[i] ? Q[i] + (Q[i + 1] - Q[i]) * (r - K[i]) / (K[i + 1] - K[i]) : Q[i + 1];
  };
  const fmtUsd = v => v == null ? '—' : v >= 1e3 ? '$' + Math.round(v).toLocaleString('en-US') : '$' + v.toFixed(2);
  const fmtS = v => (v == null ? '—' : v.toFixed(3));
  const tickLbl = v => v >= 1e6 ? (v / 1e6) + 'M' : v >= 1e3 ? (v / 1e3) + 'K' : String(v);
  const dateOf = i => new Date(t0 + i * DAY);
  const fmtDate = i => dateOf(i).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  const val = (inp, t) => (t < inp.from ? null : inp.a[t - inp.from] ?? null);
  const heat = s => { // blue -> yellow -> red for the colour-coded price
    const k = Math.max(0, Math.min(1, s)), a = k < 0.5 ? [74, 158, 255] : [241, 196, 15], b = k < 0.5 ? [241, 196, 15] : [239, 83, 80], f = k < 0.5 ? k * 2 : (k - 0.5) * 2;
    return `rgb(${a.map((x, j) => Math.round(x + (b[j] - x) * f)).join(',')})`;
  };

  function compute() {
    const n = D.price.length, head = new Array(n).fill(null), comp = {};
    D.groups.forEach(g => { comp[g.id] = new Array(n).fill(null); });
    for (let t = 0; t < n; t++) {
      let s = 0, w = 0; const gs = {}, gn = {};
      for (const inp of D.inputs) {
        const v = val(inp, t); if (v == null) continue;
        const k0 = inp.w0 || 0.0001;                                      // published components: default weights
        gs[inp.g] = (gs[inp.g] || 0) + k0 * v; gn[inp.g] = (gn[inp.g] || 0) + k0;
        const wi = st.w[inp.id]; if (wi > 0) { s += wi * v; w += wi; }
      }
      if (w > 0) head[t] = toScore(s / w, D.cal.head);
      for (const g in gs) comp[g][t] = toScore(gs[g] / gn[g], D.cal.comp[g]);
    }
    let h = head;
    if (st.ma > 1) h = head.map((_, t) => { let s = 0, c = 0; for (let j = Math.max(0, t - st.ma + 1); j <= t; j++) if (head[j] != null) { s += head[j]; c++; } return head[t] == null || t < st.ma - 1 || !c ? null : s / c; }); // blank until a full window exists
    if (st.renorm) {
      let lo = Infinity, hi = -Infinity; for (const v of h) if (v != null) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
      if (hi > lo) h = h.map(v => (v == null ? null : (v - lo) / (hi - lo)));
    }
    // bottom level: inside a US midterm window (midterm year + the January after), the headline is at or above D.bz.score
    const win = head.map((_, t) => { const d = dateOf(t), y = d.getUTCFullYear(); return !D.bz || !D.bz.midterm || y % 4 === 2 || (y % 4 === 3 && d.getUTCMonth() === 0); });
    const bz = head.map((v, t) => !!(D.bz && win[t] && v != null && v >= D.bz.score));
    S = { head: h, comp, bz, win };
  }

  // every stretch where the shown headline reached the bottom level (gaps up to 30 days joined), with what price did next
  function episodes() {
    const out = [], H = S.head, P = D.price, n = P.length;
    for (let t = 0; t < n; t++) {
      if (!S.bz[t]) continue;
      const e = out[out.length - 1];
      if (e && t - e.b <= 30) { e.b = t; e.peak = Math.max(e.peak, H[t]); } else out.push({ a: t, b: t, peak: H[t] });
    }
    const near = (t, list, k) => (list || []).some(d => Math.abs((Date.parse(d) - t0) / DAY - t) <= k);
    const drop = a => { let lo = P[a]; for (let j = a; j <= Math.min(n - 1, a + 365); j++) if (P[j] > 0 && P[j] < lo) lo = P[j]; return lo / P[a] - 1; };
    for (const e of out) {
      e.p = P[e.a]; e.drop = drop(e.a); e.full = e.a + 365 <= n - 1; e.ret = e.full ? P[e.a + 365] / e.p - 1 : null;
      e.low = near(e.a, D.ev && D.ev.lows, 90);
      e.ctx = e.low ? '<b style="color:#3ecf6e">Cycle low</b>' : e.drop < -0.25 ? '<b style="color:#ef5350">False signal</b> (fell ' + Math.round(-e.drop * 100) + '% more)' : near(e.a, D.ev && D.ev.highs, 120) ? 'Near a cycle high' : 'Bull market';
    }
    return out;
  }

  function renderSide() {
    const box = document.getElementById('wh-val'), tb = document.getElementById('wh-eps');
    if (box && D.bz) {
      const t = S.head.length - 1, v = S.head[t], on = S.bz[t];
      let wmax = null; for (let j = t; j >= 0 && S.win[j]; j--) if (S.head[j] != null && (wmax == null || S.head[j] > wmax)) wmax = S.head[j];
      box.innerHTML = `<span class="wh-zone ${on ? 'on' : ''}">Bottom level: ${on ? 'REACHED' : S.win[t] ? 'not reached' : 'outside a midterm window'}</span>` +
        `<span class="ipo-dim">${S.win[t] ? `Midterm window ${dateOf(t).getUTCFullYear()} is open · Big Orders today ${fmtS(v)}, highest in this window ${fmtS(wmax)}, bottom level ${D.bz.score}` : `Big Orders ${fmtS(v)} · the bottom level is only read in US midterm years (and the January after)`}</span>`;
    }
    if (tb) {
      const eps = episodes(), lows = eps.filter(e => e.low).length, bad = eps.filter(e => !e.low && e.drop < -0.25).length;
      const pc = v => (v == null ? 'open' : (v > 0 ? '+' : '') + Math.round(v * 100) + '%');
      const col = v => (v == null ? '' : v >= 0 ? 'color:#3ecf6e' : 'color:#ef5350');
      tb.innerHTML = `<div class="ipo-lbl" style="margin:14px 0 4px;">Every time Big Orders reached the bottom level (${D.bz.score}) in a midterm window</div>` +
        `<p class="ipo-dim" style="margin:0 0 8px;font-size:12px;">${eps.length} times: ${lows} at the cycle low, ${bad} false signal${bad === 1 ? '' : 's'} that fell more than 25% further. Big Orders measures how intense the flows are, not their direction, so a crash shortly before the final low can look the same as the low itself.</p>` +
        `<table class="wh-tbl"><thead><tr><th>Period</th><th>Peak</th><th>BTC at start</th><th>Biggest drop in the next 12 months</th><th>12-month return</th><th>Context</th></tr></thead><tbody>` +
        eps.map(e => `<tr><td>${fmtDate(e.a)}${e.b > e.a ? ' – ' + fmtDate(e.b) : ''}</td><td>${e.peak.toFixed(2)}</td><td>${fmtUsd(e.p)}</td><td style="${col(e.drop < -0.25 ? -1 : 1)}">${pc(e.drop)}</td><td style="${col(e.ret)}">${pc(e.ret)}</td><td>${e.ctx}</td></tr>`).join('') +
        `</tbody></table>`;
    }
  }

  function seg(key, opts) {
    return `<div class="wh-seg" data-k="${key}">` + opts.map(([v, l]) => `<button type="button" data-v="${v}" class="${String(st[key]) === String(v) ? 'on' : ''}">${l}</button>`).join('') + '</div>';
  }

  function build() {
    root = document.getElementById('wh-root');
    if (!root || root.dataset.ready) return !!root;
    D = window.LEGION_WHALE;
    if (!D || !D.inputs || !D.cal) { root.innerHTML = '<p class="ipo-note">Data not loaded.</p>'; return false; }
    t0 = Date.parse(D.start);
    D.inputs.forEach(i => { if (!(i.id in st.w)) st.w[i.id] = i.w0 ?? 1; });
    D.groups.forEach(g => { if (!(g.id in st.cSel)) { st.cSel[g.id] = true; st.cShow[g.id] = false; } });
    root.dataset.ready = '1';
    const cards = D.groups.map(g => `<div class="wh-card"><div class="wh-card-t"><i style="background:${g.color}"></i>${g.label}</div><div class="wh-sl">` +
      D.inputs.filter(i => i.g === g.id).map(i => `<label title="${i.label}"><span>${i.label}</span><input type="range" min="0" max="1" step="0.05" value="${st.w[i.id]}" data-id="${i.id}"><b>${st.w[i.id].toFixed(2)}</b></label>`).join('') + '</div></div>').join('');
    root.innerHTML = `
      <style>
        #wh-root .wh-grid{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:12px}
        #wh-root .wh-card{border:1px solid rgba(255,255,255,.1);border-radius:10px;padding:10px 12px;background:rgba(255,255,255,.02)}
        #wh-root .wh-card-t{font:600 13px Inter,sans-serif;color:var(--text);display:flex;align-items:center;gap:7px;margin-bottom:6px}
        #wh-root .wh-card-t i{width:9px;height:9px;border-radius:50%}
        #wh-root .wh-sl{display:flex;justify-content:space-around;gap:4px}
        #wh-root .wh-sl label{display:flex;flex-direction:column;align-items:center;gap:4px;flex:1;min-width:0}
        #wh-root .wh-sl span{font-size:10.5px;color:var(--text-muted);text-align:center;line-height:1.2;height:26px;overflow:hidden}
        #wh-root .wh-sl input{writing-mode:vertical-lr;direction:rtl;height:64px;width:18px;accent-color:#4a9eff;cursor:pointer}
        #wh-root .wh-sl b{font:500 10px Inter,sans-serif;color:var(--text-muted)}
        #wh-root .wh-row{display:flex;flex-wrap:wrap;gap:10px 16px;align-items:flex-end;justify-content:center;margin-bottom:10px}
        #wh-root .wh-f{display:flex;flex-direction:column;gap:4px}
        #wh-root .wh-f>small{font-size:10.5px;text-transform:uppercase;letter-spacing:.05em;color:var(--text-muted)}
        #wh-root .wh-seg{display:flex;border:1px solid rgba(255,255,255,.12);border-radius:7px;overflow:hidden}
        #wh-root .wh-seg button{background:transparent;border:0;color:var(--text);padding:6px 11px;font:500 12px Inter,sans-serif;cursor:pointer}
        #wh-root .wh-seg button+button{border-left:1px solid rgba(255,255,255,.12)}
        #wh-root .wh-seg button.on{color:#4a9eff;background:rgba(74,158,255,.1)}
        #wh-root .wh-cut{width:62px}
        #wh-root .wh-head{display:flex;flex-wrap:wrap;gap:4px 18px;align-items:baseline;margin:6px 0 8px}
        #wh-root .wh-zone{font:600 13px Inter,sans-serif;padding:3px 10px;border-radius:6px;background:rgba(255,255,255,.06);color:var(--text-muted)}
        #wh-root .wh-zone.on{background:rgba(62,207,110,.16);color:#3ecf6e}
        #wh-root #wh-val{display:flex;flex-wrap:wrap;gap:6px 12px;align-items:center;margin:0 0 8px}
                #wh-root .wh-chip{font-size:11px;padding:3px 8px;border-radius:12px;border:1px solid rgba(255,255,255,.1);color:var(--text-muted)}
        #wh-root .wh-chip.ok{border-color:rgba(62,207,110,.5);color:#3ecf6e}
        #wh-root .wh-chip b{font-weight:500;color:var(--text)}
        #wh-root .wh-tbl{width:100%;border-collapse:collapse;font-size:12px}
        #wh-root .wh-tbl th{text-align:left;font-weight:500;color:var(--text-muted);border-bottom:1px solid rgba(255,255,255,.1);padding:5px 8px}
        #wh-root .wh-tbl td{padding:5px 8px;border-bottom:1px solid rgba(255,255,255,.05);color:var(--text)}
        @media (max-width:700px){#wh-root .wh-grid{grid-template-columns:1fr}#wh-root .wh-tbl{font-size:11px}}
      </style>
      <div class="ipo-lbl" style="margin:0 0 6px;">Input weights</div>
      <div class="wh-grid">${cards}</div>
      <div class="wh-row">
        <div class="wh-f"><small>Re-normalize</small>${seg('renorm', [[false, 'False'], [true, 'True']])}</div>
        <div class="wh-f"><small>Moving average</small><select class="ipo-input" data-k="ma">${[[0, 'None'], [7, '7 days'], [14, '14 days'], [30, '30 days'], [90, '90 days']].map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select></div>
        <div class="wh-f"><small>Chart type</small>${seg('type', [['raw', 'Raw Values'], ['color', 'Color-Coded']])}</div>
        <div class="wh-f"><small>Price scale</small>${seg('scale', [['lin', 'Linear'], ['log', 'Logarithmic']])}</div>
      </div>
      <div class="wh-row">
        <label class="ipo-check"><input type="checkbox" data-k="hHi"> Headline highlights ≥ <input class="ipo-input wh-cut" type="number" min="0" max="1" step="0.05" value="0.7" data-k="hCut"></label>
        <label class="ipo-check"><input type="checkbox" data-k="cHi"> Component highlights ≥ <input class="ipo-input wh-cut" type="number" min="0" max="1" step="0.05" value="0.7" data-k="cCut"></label>
        <label class="ipo-check"><input type="checkbox" data-k="bz" checked> Bottom level (midterm years)</label>
        <label class="ipo-check"><input type="checkbox" data-k="ev" checked> Past cycle lows / highs</label>
      </div>
      <div class="ipo-legend" style="justify-content:center;margin-bottom:6px;">
        <span class="ipo-dim" style="align-self:center;">Highlight:</span>
        ${D.groups.map(g => `<span class="ipo-key" data-sel="${g.id}"><i style="background:${g.color}"></i>${g.label}</span>`).join('')}
      </div>
      <div class="ipo-legend" style="justify-content:center;">
        <span class="ipo-dim" style="align-self:center;">Show trend:</span>
        ${D.groups.map(g => `<span class="ipo-key off" data-show="${g.id}"><i style="background:${g.color}"></i>${g.label}</span>`).join('')}
      </div>
      <div class="wh-head"><b style="color:var(--text);font-size:15px;">Big Orders</b><span class="ipo-dim" id="wh-latest"></span></div>
      <div id="wh-val"></div>
      <div class="ipo-wrap" style="height:520px;"><canvas></canvas><div class="ipo-tip"></div></div>
      <div id="wh-eps"></div>`;
    canvas = root.querySelector('canvas'); tip = root.querySelector('.ipo-tip');

    const redraw = () => { compute(); draw(); renderSide(); };
    root.querySelectorAll('.wh-sl input').forEach(el => el.addEventListener('input', () => {
      st.w[el.dataset.id] = +el.value; el.nextElementSibling.textContent = (+el.value).toFixed(2); redraw();
    }));
    root.querySelectorAll('.wh-seg').forEach(sg => sg.addEventListener('click', e => {
      const b = e.target.closest('button'); if (!b) return;
      const k = sg.dataset.k, v = b.dataset.v; st[k] = v === 'true' ? true : v === 'false' ? false : v;
      sg.querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b)); redraw();
    }));
    root.querySelector('select[data-k="ma"]').addEventListener('change', e => { st.ma = +e.target.value; redraw(); });
    root.querySelectorAll('input[type="checkbox"][data-k]').forEach(el => el.addEventListener('change', () => { st[el.dataset.k] = el.checked; draw(); }));
    root.querySelectorAll('.wh-cut').forEach(el => el.addEventListener('input', () => { const v = parseFloat(el.value); if (v >= 0 && v <= 1) { st[el.dataset.k] = v; draw(); } }));
    root.querySelectorAll('[data-sel]').forEach(el => el.addEventListener('click', () => { const g = el.dataset.sel; st.cSel[g] = !st.cSel[g]; el.classList.toggle('off', !st.cSel[g]); draw(); }));
    root.querySelectorAll('[data-show]').forEach(el => el.addEventListener('click', () => { const g = el.dataset.show; st.cShow[g] = !st.cShow[g]; el.classList.toggle('off', !st.cShow[g]); draw(); }));

    canvas.addEventListener('mousedown', e => { drag = { x0: e.offsetX, x1: e.offsetX }; });
    canvas.addEventListener('mousemove', e => { if (drag) { drag.x1 = e.offsetX; draw(); } hover(e.offsetX); });
    canvas.addEventListener('mouseleave', () => { tip.style.display = 'none'; drag = null; draw(); });
    canvas.addEventListener('touchmove', e => { const r = canvas.getBoundingClientRect(); hover(e.touches[0].clientX - r.left); }, { passive: true });
    window.addEventListener('mouseup', () => {
      if (!drag) return;
      const a = Math.min(drag.x0, drag.x1), b = Math.max(drag.x0, drag.x1); drag = null;
      if (b - a > 8) { const i0 = idxAt(a), i1 = idxAt(b); if (i1 - i0 > 5) zoom = [i0, i1]; }
      draw();
    });
    const reset = e => { e.preventDefault(); zoom = null; draw(); };
    canvas.addEventListener('contextmenu', reset);
    canvas.addEventListener('dblclick', reset);
    window.addEventListener('resize', () => { if (root.offsetParent) draw(); });
    compute();
    renderSide();
    return true;
  }

  const idxAt = x => { const g = geo; return Math.max(g.i0, Math.min(g.i1, Math.round(g.i0 + (x - g.L) / g.pw * (g.i1 - g.i0)))); };

  // several days per pixel: draw each bucket's low and high so spikes are never skipped
  function line(g, arr, i0, i1, X, Y, step, ok) {
    g.beginPath(); let pen = false;
    for (let i = i0; i <= i1; i += step) {
      let lo = null, hi = null;
      for (let j = i; j < i + step && j <= i1; j++) { const v = arr[j]; if (v == null || !ok(v)) continue; if (lo == null || v < lo) lo = v; if (hi == null || v > hi) hi = v; }
      if (lo == null) { pen = false; continue; }
      const x = X(i);
      pen ? g.lineTo(x, Y(arr[i] ?? lo)) : g.moveTo(x, Y(arr[i] ?? lo)); pen = true;
      if (hi !== lo) { g.lineTo(x, Y(hi)); g.lineTo(x, Y(lo)); }
    }
    g.stroke();
  }

  // which colour (if any) shades day bucket i..i+step: a selected component over its cutoff wins, else grey for the headline
  function shade(i, step, i1) {
    let best = null, bestV = -1, headOn = false;
    for (let j = i; j < i + step && j <= i1; j++) {
      if (st.cHi) for (const g of D.groups) { const v = S.comp[g.id][j]; if (st.cSel[g.id] && v != null && v >= st.cCut && v > bestV) { bestV = v; best = g.color; } }
      if (st.hHi && S.head[j] != null && S.head[j] >= st.hCut) headOn = true;
    }
    return best ? best + '33' : headOn ? C.gray : null;
  }

  function draw() {
    if (!build() || !canvas) return;
    const W = canvas.clientWidth, H = canvas.clientHeight, dpr = window.devicePixelRatio || 1;
    if (!W || !H) return;
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
    const g = canvas.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
    const n = D.price.length - 1;
    const i0 = zoom ? zoom[0] : 0, i1 = zoom ? zoom[1] : n;
    const L = 58, R = 46, T = 10, B = 24, pw = W - L - R, ph = H - T - B;
    const X = i => L + (i - i0) / (i1 - i0) * pw;
    const step = Math.max(1, Math.floor((i1 - i0) / (pw * 2)));
    g.font = '11px Inter, sans-serif';

    const last = S.head.length - 1 - [...S.head].reverse().findIndex(v => v != null);
    const latest = document.getElementById('wh-latest');
    if (latest) latest.textContent = `Latest: ${fmtS(S.head[last])} (${dateOf(last).toISOString().slice(0, 10)})`;

    // midterm windows (faint), bottom level, then highlights, under everything
    if (st.bz && D.bz && D.bz.midterm) { g.fillStyle = 'rgba(255,255,255,0.035)'; for (let i = i0; i <= i1; i += step) if (S.win[i]) g.fillRect(X(i), T, Math.max(1, X(i + step) - X(i)), ph); }
    if (st.bz) { g.fillStyle = C.zone; for (let i = i0; i <= i1; i += step) { let on = false; for (let j = i; j < i + step && j <= i1; j++) if (S.bz[j]) { on = true; break; } if (on) g.fillRect(X(i), T, Math.max(1, X(i + step) - X(i)), ph); } }
    if (st.hHi || st.cHi) for (let i = i0; i <= i1; i += step) { const c = shade(i, step, i1); if (c) { g.fillStyle = c; g.fillRect(X(i), T, Math.max(1, X(i + step) - X(i)), ph); } }

    // left axis: price
    let lo = Infinity, hi = -Infinity;
    for (let i = i0; i <= i1; i++) { const v = D.price[i]; if (v > 0) { lo = Math.min(lo, v); hi = Math.max(hi, v); } }
    let Yp; g.textBaseline = 'middle'; g.textAlign = 'right';
    if (st.scale === 'log') {
      const l0 = Math.log10(lo) - 0.05, l1 = Math.max(Math.log10(hi) + 0.08, l0 + 0.3);
      Yp = v => T + (1 - (Math.log10(v) - l0) / (l1 - l0)) * ph;
      const mult = l1 - l0 < 3 ? [1, 2, 5] : [1];
      for (let e = Math.floor(l0); e <= Math.ceil(l1); e++) mult.forEach(m => { const lv = Math.log10(m * 10 ** e); if (lv < l0 || lv > l1) return; g.fillStyle = C.label; g.fillText(tickLbl(m * 10 ** e), L - 8, Yp(m * 10 ** e)); });
    } else {
      const stp = 10 ** Math.floor(Math.log10(hi / 4)), top = Math.ceil(hi / stp) * stp, sp = top / stp > 8 ? stp * 2 : stp;
      Yp = v => T + (1 - v / top) * ph;
      for (let v = 0; v <= top; v += sp) { g.fillStyle = C.label; g.fillText(tickLbl(v), L - 8, Yp(v)); }
    }
    // right axis: score 0..1 (its grid is the chart grid)
    const Ys = v => T + (1 - v) * ph;
    g.textAlign = 'left';
    for (let k = 0; k <= 10; k++) { const v = k / 10, y = Ys(v); g.strokeStyle = C.grid; g.beginPath(); g.moveTo(L, y); g.lineTo(L + pw, y); g.stroke(); g.fillStyle = C.label; g.fillText(v.toFixed(1), L + pw + 6, y); }

    // time grid
    const y0 = dateOf(i0).getUTCFullYear(), y1 = dateOf(i1).getUTCFullYear(), months = y1 - y0 < 2;
    const every = !months && pw / (y1 - y0 + 1) < 34 ? 2 : 1;
    g.textAlign = 'center'; g.textBaseline = 'top';
    for (let y = y0; y <= y1 + 1; y++) for (let m = 0; m < 12; m += months ? 1 : 12) {
      if (!months && y % every) continue;
      const i = (Date.UTC(y, m, 1) - t0) / DAY; if (i < i0 || i > i1) continue;
      const x = X(i); g.strokeStyle = C.grid; g.beginPath(); g.moveTo(x, T); g.lineTo(x, T + ph); g.stroke();
      g.fillStyle = C.label; g.fillText(months ? new Date(Date.UTC(y, m, 1)).toLocaleDateString('en-GB', { month: 'short', timeZone: 'UTC' }) + (m === 0 ? ' ' + y : '') : String(y), x, T + ph + 6);
    }
    g.save(); g.translate(14, T + ph / 2); g.rotate(-Math.PI / 2); g.textBaseline = 'middle'; g.fillStyle = C.label; g.fillText('BTC Price ($)', 0, 0); g.restore();
    g.save(); g.translate(W - 6, T + ph / 2); g.rotate(Math.PI / 2); g.textBaseline = 'middle'; g.fillStyle = C.label; g.fillText('Activity Score', 0, 0); g.restore();

    // past cycle lows (green) and highs (red)
    if (st.ev && D.ev) {
      g.save(); g.setLineDash([4, 4]); g.lineWidth = 1; g.textAlign = 'center'; g.textBaseline = 'top'; g.font = '10px Inter, sans-serif';
      for (const [list, col, lbl] of [[D.ev.lows, C.low, 'Low'], [D.ev.highs, C.high, 'High']]) for (const d of list || []) {
        const i = (Date.parse(d) - t0) / DAY; if (i < i0 || i > i1) continue;
        const x = X(i); g.strokeStyle = col; g.globalAlpha = 0.7; g.beginPath(); g.moveTo(x, T + 14); g.lineTo(x, T + ph); g.stroke();
        g.globalAlpha = 1; g.fillStyle = col; g.fillText(lbl, x, T + 2);
      }
      g.restore();
    }

    // lines: score under price, like the original
    if (st.type === 'raw') { g.lineWidth = 1; g.strokeStyle = C.score; line(g, S.head, i0, i1, X, Ys, step, () => true); }
    for (const gr of D.groups) if (st.cShow[gr.id]) { g.lineWidth = 1.2; g.strokeStyle = gr.color; line(g, S.comp[gr.id], i0, i1, X, Ys, step, () => true); }
    g.lineWidth = 1.6;
    if (st.type === 'color') {
      for (let i = i0; i < i1; i += step) {
        const a = D.price[i], b = D.price[Math.min(i1, i + step)]; if (!(a > 0 && b > 0)) continue;
        let s = null; for (let j = i; j < i + step && j <= i1; j++) if (S.head[j] != null) s = Math.max(s ?? 0, S.head[j]);
        g.strokeStyle = s == null ? '#555b70' : heat(s); g.beginPath(); g.moveTo(X(i), Yp(a)); g.lineTo(X(Math.min(i1, i + step)), Yp(b)); g.stroke();
      }
    } else { g.strokeStyle = C.price; line(g, D.price, i0, i1, X, Yp, step, v => v > 0); }

    if (drag) { g.fillStyle = 'rgba(201,168,76,0.12)'; g.fillRect(Math.min(drag.x0, drag.x1), T, Math.abs(drag.x1 - drag.x0), ph); }
    geo = { L, pw, i0, i1, X, Yp, Ys, T, ph };
  }

  function hover(x) {
    if (!geo || drag) return;
    const { L, pw, X, Yp, Ys, T, ph } = geo;
    if (x < L || x > L + pw) { tip.style.display = 'none'; return; }
    const i = idxAt(x);
    draw();
    const g = canvas.getContext('2d'), cx = X(i), h = S.head[i];
    g.strokeStyle = 'rgba(255,255,255,0.3)'; g.lineWidth = 1; g.beginPath(); g.moveTo(cx, T); g.lineTo(cx, T + ph); g.stroke();
    if (D.price[i] > 0) { g.fillStyle = C.price; g.beginPath(); g.arc(cx, Yp(D.price[i]), 3, 0, 7); g.fill(); }
    if (h != null && st.type === 'raw') { g.fillStyle = C.score; g.beginPath(); g.arc(cx, Ys(h), 3, 0, 7); g.fill(); }
    const ranked = D.groups.map(gr => ({ gr, v: S.comp[gr.id][i] })).sort((a, b) => (b.v ?? -1) - (a.v ?? -1));
    tip.innerHTML = `<b>${fmtDate(i)}</b>` +
      `<div><i style="background:${C.price}"></i>BTC <span>${fmtUsd(D.price[i])}</span></div>` +
      `<div><i style="background:${C.score}"></i>Big Orders <span>${fmtS(h)}</span></div>` +
      (S.bz[i] ? `<div><i style="background:${C.low}"></i>Bottom zone</div>` : '') +
      ranked.map(({ gr, v }) => `<div><i style="background:${gr.color}"></i>${gr.label} <span>${fmtS(v)}</span></div>`).join('');
    tip.style.display = 'block';
    tip.style.left = (cx > canvas.clientWidth / 2 ? Math.max(4, cx - tip.offsetWidth - 14) : cx + 14) + 'px';
  }

  window.LegionWhale = { draw };
})();
