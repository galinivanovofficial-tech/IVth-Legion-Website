// Whale Activity Score: an anomaly score (0..1) of how unusual Bitcoin whale activity is versus its own recent history.
// Free data only:
//   Coin Metrics community API (no key)  - price, exchange inflow/outflow/reserve, transfer count   (2011 →)
//   blockchain.com charts (no key)       - on-chain USD volume, transaction count, output volume   (2010 →)
//   BGeometrics (free, 15 requests/day)  - supply + address counts of 100-1K, 1K-10K, 10K+ BTC wallets (last 4 years),
//                                          seeded in src/whale-seed.json and grown in data/whale-cache.json
//   CDD                                  - measured days from src/cdd-history.json + data/cdd-cache.json (2022-11 →)
// Each input becomes a robust z-score against the trailing 365 days (median / MAD), so a value only scores when it is
// unusual for its own time. The browser combines them with the user's weights; this file ships one anomaly per input.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(config.dataDir, 'charts', 'whale-activity.js');
const FORMAT = 2;   // bump when the shape of LEGION_WHALE changes, so a cached old file is rebuilt (LEG-121)
const SEED = path.join(__dirname, 'whale-seed.json');
const CACHE = path.join(config.dataDir, 'whale-cache.json');
const CDD_HISTORY = path.join(__dirname, 'cdd-history.json');
const CDD_CACHE = path.join(config.dataDir, 'cdd-cache.json');
const START = '2012-01-01', WINDOW = 365, MIN_DAYS = 120, SMOOTH = 7, DAY = 864e5;
// Score scale: the distribution (0%, 5% … 100% quantiles) of Into The Cryptoverse's Whale Activity Score, read from their
// chart (2012-04 → 2026-12-04). Our combined anomaly is mapped quantile-to-quantile onto it, so our 0.7 is as rare as theirs.
// The inputs differ (theirs are paid data), so timing matches only partly (rank correlation ~0.36 vs 0.31 before calibration).
const ITC_Q = [0.002, 0.019, 0.055, 0.078, 0.101, 0.133, 0.162, 0.193, 0.225, 0.261, 0.295, 0.335, 0.373, 0.409, 0.456, 0.524, 0.586, 0.668, 0.766, 0.89, 0.981];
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
  let url = 'https://community-api.coinmetrics.io/v4/timeseries/asset-metrics?assets=btc&metrics=PriceUSD,FlowInExNtv,FlowOutExNtv,SplyExNtv,TxTfrCnt&frequency=1d&page_size=10000&start_time=2011-01-01';
  while (url) {
    const d = await getJSON(url);
    for (const r of d.data) out[r.time.slice(0, 10)] = { p: +r.PriceUSD || null, fin: +r.FlowInExNtv || null, fout: +r.FlowOutExNtv || null, res: +r.SplyExNtv || null, tfr: +r.TxTfrCnt || null };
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

// trailing SMOOTH-day mean (ITC also smooths day-to-day noise), rounded to 0.1 to keep the file small
function smooth(x) {
  return x.map((v, i) => {
    if (v == null) return null;
    let s = 0, c = 0;
    for (let j = Math.max(0, i - SMOOTH + 1); j <= i; j++) if (x[j] != null) { s += x[j]; c++; }
    return Math.round(s / c * 10) / 10;
  });
}

const quantiles = (vals, n) => { const v = vals.filter(x => x != null).sort((a, b) => a - b); return Array.from({ length: n }, (_, k) => +v[Math.round(k / (n - 1) * (v.length - 1))].toFixed(3)); };
// weighted mean of the inputs' anomalies on day t (w(input) = weight); null when no weighted input has data
export function combine(inputs, t, w) {
  let s = 0, c = 0;
  for (const i of inputs) { const v = t < i.from ? null : i.a[t - i.from]; const k = w(i); if (v != null && k > 0) { s += k * v; c += k; } }
  return c ? s / c : null;
}

export function computeWhale({ cm, vol, ntx, outv, cdd, coh }, end) {
  const days = [];
  for (let t = Date.parse('2011-01-01'); ; t += DAY) { const d = new Date(t).toISOString().slice(0, 10); if (d > end) break; days.push(d); }
  const col = f => days.map(d => { const v = f(d); return v == null || !isFinite(v) ? null : v; });
  const ln = v => (v > 0 ? Math.log(v) : null);
  const lag = (o, d, n) => o[new Date(Date.parse(d) - n * DAY).toISOString().slice(0, 10)];
  const pct = (o, n) => d => (o[d] && lag(o, d, n) ? o[d] / lag(o, d, n) - 1 : null);
  const adr1k = {}; for (const d of Object.keys(coh.adr1k)) if (coh.adr10k[d] != null) adr1k[d] = coh.adr1k[d] + coh.adr10k[d];
  const c = d => cm[d] || {};
  const inputs = [
    ['wt', 'usdVol', 'On-chain USD Volume', 'up', d => ln(vol[d])],
    ['wt', 'avgTx', 'Avg. Transaction Value ($)', 'up', d => (vol[d] && ntx[d] ? ln(vol[d] / ntx[d]) : null)],
    ['wt', 'avgTfr', 'Avg. Transfer Size (BTC)', 'up0', d => (outv[d] && c(d).tfr ? ln(outv[d] / c(d).tfr) : null)],
    ['ea', 'inflow', 'Exchange Inflow', 'up', d => ln(c(d).fin)],
    ['ea', 'outflow', 'Exchange Outflow', 'up', d => ln(c(d).fout)],
    ['ea', 'netflow', 'Net Flow vs Reserve', 'abs0', d => (c(d).res ? (c(d).fin - c(d).fout) / c(d).res : null)],
    ['ea', 'reserve7', 'Reserve Change (7d)', 'abs0', d => { const a = c(d).res, b = (cm[new Date(Date.parse(d) - 7 * DAY).toISOString().slice(0, 10)] || {}).res; return a && b ? a / b - 1 : null; }],
    ['ec', 'inShare', 'Inflow Share of Volume', 'up0', d => (outv[d] && c(d).fin ? c(d).fin / outv[d] : null)],
    ['ec', 'cdd', 'Coin Days Destroyed', 'up', d => ln(cdd[d])],
    ['ec', 'dormancy', 'Dormancy (CDD / Volume)', 'up', d => (cdd[d] && outv[d] ? ln(cdd[d] / outv[d]) : null)],
    ['wh', 'sup100', '100–1K Supply (30d)', 'abs', pct(coh.sup100, 30)],
    ['wh', 'sup1k', '1K–10K Supply (30d)', 'abs', pct(coh.sup1k, 30)],
    ['wh', 'sup10k', '10K+ Supply (30d)', 'abs0', pct(coh.sup10k, 30)],
    ['wh', 'adr100', '100–1K Addresses (30d)', 'abs', pct(coh.adr100, 30)],
    ['wh', 'adr1k', '1K+ Addresses (30d)', 'abs0', pct(adr1k, 30)],
  ];
  const s0 = days.indexOf(START);
  const o = { start: START, end, groups: GROUPS, price: days.slice(s0).map(d => (c(d).p ? +c(d).p.toPrecision(5) : null)), inputs: [] };
  for (const [g, id, label, m, f] of inputs) {
    const off = m.endsWith('0'), mode = off ? m.slice(0, -1) : m; // '…0' = shipped with weight 0 (user can raise it)
    const a = smooth(robustZ(col(f), mode)).slice(s0);
    const from = a.findIndex(v => v != null);
    if (from < 0) continue;
    o.inputs.push({ g, id, label, w0: off ? 0 : 1, from, a: a.slice(from) }); // leading empty days dropped (from = offset)
  }
  // calibration knots: quantiles of our default-weight headline and of each component, matched to ITC_Q in the browser
  const n = o.price.length, days0 = [...Array(n).keys()];
  o.cal = { q: ITC_Q, head: quantiles(days0.map(t => combine(o.inputs, t, i => i.w0)), ITC_Q.length), comp: {} };
  for (const gr of GROUPS) o.cal.comp[gr.id] = quantiles(days0.map(t => combine(o.inputs.filter(i => i.g === gr.id), t, i => i.w0 || 0.0001)), ITC_Q.length);
  return o;
}

// The inputs are daily, so rebuilding more often than every 6 hours only costs CPU (~3 s) and API calls.
export async function buildWhale() {
  // Skip only if the file is fresh AND in the current format; an old-format file is rebuilt at once (LEG-121).
  try {
    const fresh = Date.now() - fs.statSync(OUT).mtimeMs < 6 * 3600 * 1000;
    if (fresh && fs.readFileSync(OUT, 'utf8').startsWith(`window.LEGION_WHALE={"v":${FORMAT},`)) return null;
  } catch {}
  const [cm, vol, ntx, outv, coh] = await Promise.all([coinMetrics(), blockchainCom('estimated-transaction-volume-usd'),
    blockchainCom('n-transactions'), blockchainCom('output-volume'), cohorts()]);
  const end = Object.keys(cm).filter(d => cm[d].p).sort().pop();
  const o = { v: FORMAT, ...computeWhale({ cm, vol, ntx, outv, cdd: measuredCDD(), coh }, end) };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, `window.LEGION_WHALE=${JSON.stringify(o)};\n`);
  console.log(`[data] whale-activity.js updated — ${end}, ${o.inputs.length} inputs`);
  return o;
}
