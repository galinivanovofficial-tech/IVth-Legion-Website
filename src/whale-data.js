// Whale Activity Score: an anomaly score (0..1) of how unusual Bitcoin whale activity is versus its own recent history.
// Free data only:
//   Coin Metrics community API (no key)  - price, exchange inflow/outflow/reserve, transfer count   (2011 →)
//   Google BigQuery public Bitcoin data  - per-day count / USD value of $100K+ and $1M+ transactions (2011 →), history in
//                                          src/whale-bq-seed.json, new days asked by the VM's service account (LEG-122)
//   blockchain.com charts (no key)       - output volume (2010 →)
//   BGeometrics (free, 15 requests/day)  - supply + address counts of 100-1K, 1K-10K, 10K+ BTC wallets (last 4 years),
//                                          seeded in src/whale-seed.json and grown in data/whale-cache.json
//   CDD                                  - measured days from src/cdd-history.json + data/cdd-cache.json (2022-11 →)
// Each input becomes a robust z-score against the trailing 365 days (median / MAD), so a value only scores when it is
// unusual for its own time. The browser combines them with the user's weights; this file ships one anomaly per input.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { whaleTx } from './whale-bq.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(config.dataDir, 'charts', 'whale-activity.js');
const FORMAT = 7;   // bump when the shape of LEGION_WHALE changes, so a cached old file is rebuilt (LEG-121)
const SEED = path.join(__dirname, 'whale-seed.json');
const CACHE = path.join(config.dataDir, 'whale-cache.json');
const BQ_SEED = path.join(__dirname, 'whale-bq-seed.json');
const BQ_CACHE = path.join(config.dataDir, 'whale-bq-cache.json');
const BQ_COLS = ['n', 'vall', 'c100k', 'v100k', 'c1m', 'v1m']; // USD columns stored in $K
const CDD_HISTORY = path.join(__dirname, 'cdd-history.json');
const CDD_CACHE = path.join(config.dataDir, 'cdd-cache.json');
const START = '2012-01-01', WINDOW = 365, MIN_DAYS = 120, SMOOTH = 7, DAY = 864e5;
// Score scale: a reference distribution (0%, 5% … 100% quantiles) of a daily whale-activity score, 2012-04 → 2026-12-04.
// Our combined anomaly is mapped quantile-to-quantile onto it, so a 0.7 marks equally rare days.
const REF_Q = [0.002, 0.019, 0.055, 0.078, 0.101, 0.133, 0.162, 0.193, 0.225, 0.261, 0.295, 0.335, 0.373, 0.409, 0.456, 0.524, 0.586, 0.668, 0.766, 0.89, 0.981];
// 101 knots (every 1%): with only 21 the top 5% of days was stretched linearly over a long tail, so 0.95 was rarer than 1.5%
const NQ = 101;
const REF_K = Array.from({ length: NQ }, (_, k) => { const x = k / (NQ - 1) * (REF_Q.length - 1), i = Math.min(REF_Q.length - 2, Math.floor(x)); return +(REF_Q[i] + (REF_Q[i + 1] - REF_Q[i]) * (x - i)).toFixed(4); });
const BG = { sup100: 'coins-addr-1K-100-BTC', sup1k: 'coins-addr-10K-1K-BTC', sup10k: 'coins-addr-10K-BTC',
  adr100: 'balance-addr-1K-100-BTC', adr1k: 'balance-addr-10K-1K-BTC', adr10k: 'balance-addr-10K-BTC' };

export const GROUPS = [
  { id: 'wt', label: 'Whale Transactions', color: '#f39c12' },
  { id: 'ea', label: 'Exchange Activity', color: '#a66bff' },
  { id: 'ec', label: 'Exchange Inflow Composition', color: '#22c7d6' },
  { id: 'wh', label: 'Whale Holder Positioning', color: '#3ecf6e' },
];

const readJSON = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
async function getJSON(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(60000) });
  if (!r.ok) throw new Error(`${url} -> ${r.status}`);
  return r.json();
}

async function coinMetrics() {
  const out = {};
  let url = 'https://community-api.coinmetrics.io/v4/timeseries/asset-metrics?assets=btc&metrics=PriceUSD,FlowInExNtv,FlowOutExNtv,SplyExNtv,TxTfrCnt,AdrBalCnt&frequency=1d&page_size=10000&start_time=2011-01-01';
  while (url) {
    const d = await getJSON(url);
    for (const r of d.data) out[r.time.slice(0, 10)] = { p: +r.PriceUSD || null, fin: +r.FlowInExNtv || null, fout: +r.FlowOutExNtv || null, res: +r.SplyExNtv || null, tfr: +r.TxTfrCnt || null, adr: +r.AdrBalCnt || null };
    url = d.next_page_url || null;
  }
  return out;
}

async function blockchainCom(chart) {
  const d = await getJSON(`https://api.blockchain.info/charts/${chart}?timespan=all&sampled=false&format=json`);
  const o = {};
  for (const v of d.values) o[new Date(v.x * 1000).toISOString().slice(0, 10)] = v.y;
  return o;
}

// BGeometrics allows 15 requests a day per IP and CDD already uses some, so the 6 cohort series are asked at most once a day.
async function cohorts() {
  const seed = readJSON(SEED, { series: {} }).series;
  const cache = readJSON(CACHE, { at: 0, series: {} });
  if (Date.now() - (cache.at || 0) > 22 * 3600 * 1000) {
    let got = 0;
    for (const [k, ep] of Object.entries(BG)) {
      try {
        const rows = await getJSON(`https://bitcoin-data.com/v1/${ep}`);
        const vk = rows.length && Object.keys(rows[0]).find(x => x !== 'd' && x !== 'unixTs');
        cache.series[k] = cache.series[k] || {};
        for (const r of rows) if (r[vk] != null) cache.series[k][r.d] = +(+r[vk]).toFixed(1);
        got++;
      } catch (e) { console.log(`[data] whale cohort ${ep} failed:`, e.message); break; } // 429: stop, try again next run
    }
    if (got === Object.keys(BG).length) cache.at = Date.now();
    if (got) { fs.mkdirSync(path.dirname(CACHE), { recursive: true }); fs.writeFileSync(CACHE, JSON.stringify(cache)); }
  }
  const s = {};
  for (const k of Object.keys(BG)) s[k] = { ...(seed[k] || {}), ...(cache.series[k] || {}) };
  return s;
}

// Whale transactions: the history ships in src/whale-bq-seed.json; days after it are asked from BigQuery at most every 20h
// (the last 2 known days are asked again, in case late blocks changed them). If BigQuery fails, the seed + cache are used.
async function bigQueryTx(cm, end) {
  const cache = readJSON(BQ_CACHE, { at: 0, rows: {} });
  const rows = { ...readJSON(BQ_SEED, { rows: {} }).rows, ...cache.rows };
  const last = Object.keys(rows).sort().pop() || '2011-01-01';
  if (last < end && Date.now() - (cache.at || 0) > 20 * 3600 * 1000) {
    try {
      const from = new Date(Date.parse(last) - 2 * DAY).toISOString().slice(0, 10);
      const prices = {}; for (const [d, v] of Object.entries(cm)) if (v.p) prices[d] = v.p;
      const got = await whaleTx(from, end, prices, 5e9); // cap: 5 GB scanned per query
      for (const [d, r] of Object.entries(got)) cache.rows[d] = BQ_COLS.map(k => (k === 'n' || k[0] === 'c' ? r[k] : Math.round(r[k] / 1e3)));
      cache.at = Date.now();
      fs.mkdirSync(path.dirname(BQ_CACHE), { recursive: true }); fs.writeFileSync(BQ_CACHE, JSON.stringify(cache));
      Object.assign(rows, cache.rows);
      console.log(`[data] whale BigQuery: ${Object.keys(got).length} days ${from} → ${end}`);
    } catch (e) { console.log('[data] whale BigQuery failed:', e.message); }
  }
  const out = {};
  for (const [d, a] of Object.entries(rows)) out[d] = Object.fromEntries(BQ_COLS.map((k, i) => [k, k === 'n' || k[0] === 'c' ? a[i] : a[i] * 1e3]));
  return out;
}

function measuredCDD() {
  const h = readJSON(CDD_HISTORY, {}), c = readJSON(CDD_CACHE, {}), out = {};
  for (const [d, v] of Object.entries(h.cdd || {})) if (!h.reconTo || d > h.reconTo) out[d] = v; // skip the reconstructed (smooth) part
  return Object.assign(out, c);
}

// Robust z of today versus the trailing WINDOW days (today excluded). mode 'up' = only unusually HIGH counts, 'abs' = either way.
export function robustZ(x, mode) {
  const out = new Array(x.length).fill(null);
  for (let i = 0; i < x.length; i++) {
    if (x[i] == null || !isFinite(x[i])) continue;
    const w = [];
    for (let j = Math.max(0, i - WINDOW); j < i; j++) if (x[j] != null && isFinite(x[j])) w.push(x[j]);
    if (w.length < MIN_DAYS) continue;
    w.sort((a, b) => a - b);
    const med = w[w.length >> 1];
    const dev = w.map(v => Math.abs(v - med)).sort((a, b) => a - b);
    const mad = dev[dev.length >> 1] * 1.4826 || 1e-9;
    const z = (x[i] - med) / mad;
    out[i] = Math.min(10, Math.max(0, mode === 'abs' ? Math.abs(z) : z));
  }
  return out;
}

// trailing SMOOTH-day mean (smooths day-to-day noise), rounded to 0.1 to keep the file small
function smooth(x) {
  return x.map((v, i) => {
    if (v == null) return null;
    let s = 0, c = 0;
    for (let j = Math.max(0, i - SMOOTH + 1); j <= i; j++) if (x[j] != null) { s += x[j]; c++; }
    return Math.round(s / c * 10) / 10;
  });
}

const quantiles = (vals, n) => { const v = vals.filter(x => x != null).sort((a, b) => a - b); return Array.from({ length: n }, (_, k) => +v[Math.round(k / (n - 1) * (v.length - 1))].toFixed(4)); };
// weighted mean of the inputs' anomalies on day t (w(input) = weight); null when no weighted input has data
export function combine(inputs, t, w) {
  let s = 0, c = 0;
  for (const i of inputs) { const v = t < i.from ? null : i.a[t - i.from]; const k = w(i); if (v != null && k > 0) { s += k * v; c += k; } }
  return c ? s / c : null;
}

// ---- Bottom level (LEG-122), Big Orders data only, US midterm-election years ----
// Bitcoin's cycle lows came in midterm years or the January after (Jan 2015, Dec 2018, Nov 2022; 2026 is the next one).
// Default weights were fitted so those three lows reach the same score: 0.9399; the line is at 0.935 (May 2022 peaked at 0.9338). Inside the midterm windows (midterm year +
// the January after) the level also fired in October 2014, three months before the 2015 low (then -46%). Fitted on three
// lows, so read it as history, not a forecast.
const DEFAULT_W = { inflow: 0.75, outflow: 0.5, reserve7: 0.25, inShare: 1, cdd: 1, dormancy: 1, adrSh1k: 0.25 };
export const BOTTOM_ZONE = { score: 0.935, midterm: true };
const LOWS = ['2015-01-14', '2018-12-15', '2020-03-12', '2022-11-21'];   // cycle lows (2020 = COVID crash low)
const CYCLE_LOWS = ['2015-01-14', '2018-12-15', '2022-11-21'];

// cycle highs = the highest close between two cycle lows (and since the last one)
function events(days, price) {
  const highs = [], edges = [days[0], ...CYCLE_LOWS, days[days.length - 1]];
  for (let k = 0; k < edges.length - 1; k++) {
    let best = -1, bd = null;
    days.forEach((d, i) => { if (d > edges[k] && d < edges[k + 1] && price[i] > best) { best = price[i]; bd = d; } });
    if (bd) highs.push(bd);
  }
  return { lows: LOWS, highs };
}

export function computeWhale({ cm, tx, outv, cdd, coh }, end) {
  const days = [];
  for (let t = Date.parse('2011-01-01'); ; t += DAY) { const d = new Date(t).toISOString().slice(0, 10); if (d > end) break; days.push(d); }
  const col = f => days.map(d => { const v = f(d); return v == null || !isFinite(v) ? null : v; });
  const ln = v => (v > 0 ? Math.log(v) : null);
  const lag = (o, d, n) => o[new Date(Date.parse(d) - n * DAY).toISOString().slice(0, 10)];
  const pct = (o, n) => d => (o[d] && lag(o, d, n) ? o[d] / lag(o, d, n) - 1 : null);
  const c = d => cm[d] || {}, x = d => tx[d] || {};
  const sum = (a, b) => { const o = {}; for (const d of Object.keys(a)) if (b[d] != null) o[d] = a[d] + b[d]; return o; };
  const share = a => { const o = {}; for (const d of Object.keys(a)) if (c(d).adr) o[d] = a[d] / c(d).adr; return o; };
  const sup1k = sum(coh.sup1k, coh.sup10k), adr1k = sum(coh.adr1k, coh.adr10k); // 1K+ = 1K-10K + 10K+
  const inputs = [
    ['wt', 'c100k', '$100K+ Count', 'up', d => ln(x(d).c100k)],
    ['wt', 'c1m', '$1M+ Count', 'up', d => ln(x(d).c1m)],
    ['wt', 'share1m', '$1M+ Share', 'up0', d => (x(d).vall ? x(d).v1m / x(d).vall : null)],
    ['wt', 'avg100k', 'Avg. $100K+ Value', 'up0', d => (x(d).c100k ? ln(x(d).v100k / x(d).c100k) : null)],
    ['wt', 'avg1m', 'Avg. $1M+ Value', 'up0', d => (x(d).c1m ? ln(x(d).v1m / x(d).c1m) : null)],
    ['wt', 'v100k', '$100K+ Volume', 'up0', d => ln(x(d).v100k)],
    ['wt', 'v1m', '$1M+ Volume', 'up0', d => ln(x(d).v1m)],
    ['ea', 'inflow', 'Exchange Inflow', 'up', d => ln(c(d).fin)],
    ['ea', 'outflow', 'Exchange Outflow', 'up', d => ln(c(d).fout)],
    ['ea', 'netflow', 'Net Flow vs Reserve', 'abs', d => (c(d).res ? (c(d).fin - c(d).fout) / c(d).res : null)],
    ['ea', 'reserve7', 'Reserve Change (7d)', 'abs', d => { const a = c(d).res, b = (cm[new Date(Date.parse(d) - 7 * DAY).toISOString().slice(0, 10)] || {}).res; return a && b ? a / b - 1 : null; }],
    ['ec', 'inShare', 'Inflow Share of Volume', 'up', d => (outv[d] && c(d).fin ? c(d).fin / outv[d] : null)],
    ['ec', 'cdd', 'Coin Days Destroyed', 'up', d => ln(cdd[d])],
    ['ec', 'dormancy', 'Dormancy (CDD / Volume)', 'up', d => (cdd[d] && outv[d] ? ln(cdd[d] / outv[d]) : null)],
    ['wh', 'sup100', '100–1K Supply (30d)', 'abs', pct(coh.sup100, 30)],
    ['wh', 'sup1k', '1K+ Supply (30d)', 'abs', pct(sup1k, 30)],
    ['wh', 'adr100', '100–1K Addresses (30d)', 'abs', pct(coh.adr100, 30)],
    ['wh', 'adr1k', '1K+ Addresses (30d)', 'abs0', pct(adr1k, 30)],
    ['wh', 'adrSh100', '100–1K Address Share (30d)', 'abs0', pct(share(coh.adr100), 30)],
    ['wh', 'adrSh1k', '1K+ Address Share (30d)', 'abs0', pct(share(adr1k), 30)],
  ];
  const s0 = days.indexOf(START);
  const o = { start: START, end, groups: GROUPS, price: days.slice(s0).map(d => (c(d).p ? +c(d).p.toPrecision(5) : null)), inputs: [] };
  for (const [g, id, label, m, f] of inputs) {
    const off = m.endsWith('0'), mode = off ? m.slice(0, -1) : m; // '…0' = shipped with weight 0 (user can raise it)
    const a = smooth(robustZ(col(f), mode)).slice(s0);
    const from = a.findIndex(v => v != null);
    if (from < 0) continue;
    o.inputs.push({ g, id, label, w0: DEFAULT_W[id] ?? 0, from, a: a.slice(from) }); // leading empty days dropped (from = offset)
  }
  o.bz = BOTTOM_ZONE; o.ev = events(days.slice(s0), o.price);
  // calibration knots: quantiles of our default-weight headline and of each component, matched to REF_Q in the browser
  const n = o.price.length, days0 = [...Array(n).keys()];
  o.cal = { q: REF_K, head: quantiles(days0.map(t => combine(o.inputs, t, i => i.w0)), NQ), comp: {} };
  for (const gr of GROUPS) o.cal.comp[gr.id] = quantiles(days0.map(t => combine(o.inputs.filter(i => i.g === gr.id), t, i => i.w0 || 0.0001)), NQ);
  return o;
}

// The inputs are daily, so rebuilding more often than every 6 hours only costs CPU (~3 s) and API calls.
export async function buildWhale() {
  // Skip only if the file is fresh AND in the current format; an old-format file is rebuilt at once (LEG-121).
  try {
    const fresh = Date.now() - fs.statSync(OUT).mtimeMs < 6 * 3600 * 1000;
    if (fresh && fs.readFileSync(OUT, 'utf8').startsWith(`window.LEGION_WHALE={"v":${FORMAT},`)) return null;
  } catch {}
  const [cm, outv, coh] = await Promise.all([coinMetrics(), blockchainCom('output-volume'), cohorts()]);
  const end = Object.keys(cm).filter(d => cm[d].p).sort().pop();
  const tx = await bigQueryTx(cm, end);
  const o = { v: FORMAT, ...computeWhale({ cm, tx, outv, cdd: measuredCDD(), coh }, end) };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, `window.LEGION_WHALE=${JSON.stringify(o)};\n`);
  console.log(`[data] whale-activity.js updated — ${end}, ${o.inputs.length} inputs`);
  return o;
}
