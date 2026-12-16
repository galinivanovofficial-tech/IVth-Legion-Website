// Fed Rates chart (LEG-124): BTC candles with the market's probability of each Fed rate range at every meeting in the
// next ~12 months (like the CME FedWatch table), every trading day since 2011.
// Odds come from the 30-Day Fed Funds futures, the way CME FedWatch computes them: a contract's price says what average
// rate the market expects for that month. The rate before the meeting comes from the month before (or the current rate),
// the rate after it from the meeting month (or the month after, when the meeting is in the last days of its month).
// Futures: expired contracts 2011-2026 from a one-time TradingView backfill (fed-futures-seed.json), live contracts from
// Yahoo (ZQ<month><yy>.CBT), kept in a cache so they stay after they expire.
// Rates: New York Fed API (effective fed funds rate + target range), FRED as the fallback
// (FRED's CSV times out from the production server).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(config.dataDir, 'charts', 'fed-rates.js');
const CACHE = path.join(config.dataDir, 'fed-futures-cache.json');
const SEED = path.join(__dirname, 'fed-futures-seed.json');
export const FORMAT = 4;
const START = '2011-01-01';
export const MIN_AFTER = 7;  // days of the month after the meeting needed to read the move from the meeting month; else the next month
const DEADBAND = 0;          // bp: no dead band, like CME FedWatch (a 1.5 bp priced move shows as 6%)
const DAY = 864e5;
const CODES = 'FGHJKMNQUVXZ';

const iso = t => new Date(t).toISOString().slice(0, 10);
const addDays = (d, n) => iso(Date.parse(d) + n * DAY);
const daysIn = ym => new Date(Date.UTC(+ym.slice(0, 4), +ym.slice(5, 7), 0)).getUTCDate();
const addMonths = (ym, k) => { const t = new Date(Date.UTC(+ym.slice(0, 4), +ym.slice(5, 7) - 1 + k, 1)); return iso(t).slice(0, 7); };

async function fred(id) {
  const r = await fetch(`https://fred.stlouisfed.org/graph/fredgraph.csv?id=${id}&cosd=2010-11-01`, { signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`FRED ${id} -> ${r.status}`);
  const out = {};
  for (const line of (await r.text()).split('\n').slice(1)) {
    const [d, v] = line.trim().split(',');
    if (d && v && v !== '.' && !isNaN(+v)) out[d] = +v;
  }
  return out;
}

// NY Fed: one call for the whole history; weekends and holidays are filled by asOf() with the last business day, like FRED's DFF
async function nyFed() {
  const url = `https://markets.newyorkfed.org/api/rates/unsecured/effr/search.json?startDate=2010-11-01&endDate=${iso(Date.now())}`;
  const r = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`NY Fed EFFR -> ${r.status}`);
  const effr = {}, lo = {}, up = {};
  for (const x of (await r.json()).refRates || []) {
    if (x.percentRate == null) continue;
    effr[x.effectiveDate] = +x.percentRate; lo[x.effectiveDate] = +x.targetRateFrom; up[x.effectiveDate] = +x.targetRateTo;
  }
  if (Object.keys(effr).length < 1000) throw new Error('NY Fed EFFR: too few rows');
  return { effr, lo, up };
}

async function rates() {
  try { return await nyFed(); } catch (e) {
    console.log('[data] fed rates: NY Fed failed, trying FRED:', e.message);
    const [effr, lo, up] = await Promise.all([fred('DFF'), fred('DFEDTARL'), fred('DFEDTARU')]);
    return { effr, lo, up };
  }
}

// seed format: { "2024-09": { s: "2023-07-12", d: [day offsets], p: [prices] } } -> { "2024-09": { "2024-09-17": 94.8275, ... } }
function loadSeed() {
  const out = {};
  try {
    const raw = JSON.parse(fs.readFileSync(SEED, 'utf8'));
    for (const [ym, c] of Object.entries(raw.contracts || {})) {
      const t0 = Date.parse(c.s + 'T00:00:00Z'), m = out[ym] = {};
      c.d.forEach((k, i) => { m[iso(t0 + k * DAY)] = c.p[i]; });
    }
  } catch (e) { console.log('[data] fed futures seed missing:', e.message); }
  return out;
}

async function yahooContract(ym) {
  const sym = `ZQ${CODES[+ym.slice(5, 7) - 1]}${ym.slice(2, 4)}.CBT`;
  const p1 = Math.floor(Date.now() / 1000) - 400 * 86400, p2 = Math.floor(Date.now() / 1000) + 86400;
  for (const host of ['query1', 'query2']) {   // the second Yahoo host answers when the first one rate-limits
    const r = await fetch(`https://${host}.finance.yahoo.com/v8/finance/chart/${sym}?period1=${p1}&period2=${p2}&interval=1d`,
      { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(30000) });
    if (!r.ok) continue;
    const res = (await r.json()).chart?.result?.[0];
    if (!res?.timestamp) return null;
    const q = res.indicators.quote[0].close, out = {};
    res.timestamp.forEach((t, i) => { if (q[i] > 0) out[iso(t * 1000)] = q[i]; });
    return out;
  }
  throw new Error(`Yahoo ${sym} failed`);
}

// expired contracts (seed) + cached live ones + today's live prices (this month .. 14 months ahead, enough for the 12-month profile)
async function futures() {
  const fut = loadSeed();
  let cache = {};
  try { cache = JSON.parse(fs.readFileSync(CACHE, 'utf8')); } catch {}
  const now = iso(Date.now()).slice(0, 7);
  for (let k = 0; k <= 14; k++) {
    const ym = addMonths(now, k);
    try { const c = await yahooContract(ym); if (c) cache[ym] = { ...(cache[ym] || {}), ...c }; }
    catch (e) { console.log('[data] fed futures:', e.message); }
  }
  fs.mkdirSync(path.dirname(CACHE), { recursive: true });
  fs.writeFileSync(CACHE, JSON.stringify(cache));
  for (const [ym, m] of Object.entries(cache)) fut[ym] = { ...(fut[ym] || {}), ...m };
  return fut;
}

// last known value on or before day d
function asOf(map, d) {
  for (let k = 0; k < 15; k++, d = addDays(d, -1)) if (map[d] != null) return map[d];
  return null;
}

// implied move in bp -> odds; 2 steps when the move is larger than 25 bp (e.g. -39 bp = 56% for -50, 44% for -25)
export function odds(bp) {
  const a = Math.abs(bp) < DEADBAND ? 0 : Math.abs(bp), steps = a / 25, lo = Math.floor(steps), f = steps - lo;
  const move = lo === 0 ? f : 1;                         // probability of any move in that direction
  const p = v => Math.round(Math.min(1, v) * 100);
  const big = lo >= 1 && p(f) >= 5 ? { size: 25 * (lo + 1), p: p(f) } : null;   // chance of the bigger step (under 5% is noise)
  return { cut: bp < 0 ? p(move) : 0, hike: bp > 0 ? p(move) : 0, hold: p(1 - move), exp: Math.round(bp * 10) / 10, big };
}

export const HORIZON_DAYS = 380;   // meetings up to ~12.5 months ahead get a full probability profile
// The market can only price meetings it knows about: the two emergency cuts of March 2020 are left out of the profile and
// the scheduled 18 Mar 2020 meeting (replaced by the 15 Mar emergency one) is used until 15 Mar 2020.
const UNSCHEDULED = new Set(['2020-03-03', '2020-03-15']);
const CANCELLED = { '2020-03-18': '2020-03-15' };   // scheduled meeting → day it stopped being expected

// FedWatch conditional meeting probabilities for trading day t: a chain of expected rates (one per meeting) and a
// binomial tree (each meeting splits between the two nearest 25 bp outcomes). Returns { lo, first, levels } where
// lo = current lower bound (bp), first = move priced for the next meeting (bp), levels = [{ md, mv, base, p }] with
// mv = move priced at that meeting alone (in 25 bp steps) and p = % for consecutive 25 bp ranges after it, starting at
// lower bound `base`. The page rebuilds the tree from mv (same steps, same 0% floor), so any window of meetings can be
// shown. null when a needed contract has no price that day.
export function meetingTree(t, fut, effr, lower, meetings, meetingMonths) {
  const cur = t.slice(0, 7), e = asOf(effr, t), lo = asOf(lower, t);
  if (e == null || lo == null) return null;
  const rate = ym => (fut[ym] && fut[ym][t] != null ? 100 - fut[ym][t] : null);
  const ups = meetings.filter(m => m > t && Date.parse(m) - Date.parse(t) <= HORIZON_DAYS * DAY && !(CANCELLED[m] && t >= CANCELLED[m]));
  let dist = new Map([[0, 1]]), prevEnd = null, first = null;
  const levels = [];
  for (let i = 0; i < ups.length; i++) {
    const md = ups[i], M = md.slice(0, 7), N = daysIn(M), d = +md.slice(8), after = N - d, pm = addMonths(M, -1);
    let start, realized = null;
    if (i === 0 && M === cur) {             // meeting this month: the days so far are known
      start = e; realized = 0;
      for (let j = 1; j <= +t.slice(8); j++) realized += asOf(effr, cur + '-' + String(j).padStart(2, '0'));
    } else if (i === 0) {                   // month before is clean unless it is this month and this month had a meeting
      start = !(pm === cur && meetingMonths.has(cur)) && rate(pm) != null ? rate(pm) : e;
    } else {                                // a later meeting: the month before if it has no meeting, else the last result
      start = !meetingMonths.has(pm) && pm > cur && rate(pm) != null ? rate(pm) : prevEnd;
    }
    const nx = addMonths(M, 1);
    let end = null;
    if (after < MIN_AFTER && !meetingMonths.has(nx) && rate(nx) != null) end = rate(nx);
    else if (rate(M) != null) end = realized != null ? (rate(M) * N - realized - e * (d - +t.slice(8))) / after : (rate(M) * N - start * d) / after;
    if (end == null || start == null) break;
    const mv = (end - start) * 4, k = Math.floor(mv), f = mv - k;   // move in 25 bp steps
    if (i === 0) first = Math.round((end - start) * 1000) / 10;
    const nd = new Map();
    const floor = -Math.round(lo * 4);   // the range cannot go below 0–0.25%
    const add = (s, p) => { const q = Math.max(s, floor); nd.set(q, (nd.get(q) || 0) + p); };
    for (const [s, p] of dist) { add(s + k, p * (1 - f)); add(s + k + 1, p * f); }
    dist = new Map([...nd].filter(([, p]) => p > 1e-5));
    prevEnd = end;
    const steps = [...dist.keys()].sort((a, b) => a - b), pct = steps.map(s => Math.round(dist.get(s) * 100));
    while (pct.length > 1 && pct[0] === 0) { pct.shift(); steps.shift(); }
    while (pct.length > 1 && pct[pct.length - 1] === 0) pct.pop();
    levels.push({ md, mv: Math.round(mv * 1000) / 1000, base: Math.round(lo * 100) + 25 * steps[0], p: pct });
  }
  return levels.length ? { lo: Math.round(lo * 100), first, levels } : null;
}

export function computeFed({ btc, fut, effr, lo, up, meetings }) {
  const meetingMonths = new Set(meetings.map(m => m.slice(0, 7)));
  const days = Object.keys(btc).filter(d => d >= START).sort();
  const lastRate = Object.keys(up).sort().pop();
  const scheduled = [...meetings.filter(m => !UNSCHEDULED.has(m)), ...Object.keys(CANCELLED)].sort();
  const all = [...new Set([...meetings, ...scheduled])].sort();   // index list shipped to the page
  const mIdx = new Map(all.map((m, i) => [m, i]));
  const trees = {};
  const rows = days.map(t => {
    const b = btc[t], row = [t, b.o, b.h, b.l, b.c, asOf(up, t)];
    // on a meeting day the futures already trade the decision but the day's EFFR is still the old rate: no tree that day,
    // the page keeps the day before (as on weekends and holidays, when futures do not trade)
    if (meetings.includes(t)) return row;
    const tr = meetingTree(t, fut, effr, lo, scheduled, meetingMonths);
    if (tr) { trees[t] = tr; row.push([tr.lo, ...tr.levels.flatMap(l => [mIdx.get(l.md), l.mv])]); }
    return row;
  });
  // decisions (target range: the change shows the day after the meeting) with the odds of the last trading day before
  const close = d => { const b = btc[d] || btc[addDays(d, -1)] || btc[addDays(d, -2)]; return b ? b.c : null; };
  const lastDay = days[days.length - 1];
  const decisions = meetings.filter(md => md <= lastRate).map(md => {
    const after = addDays(md, 1) > lastRate ? lastRate : addDays(md, 1);
    const pre = asOf(up, addDays(md, -1)), post = asOf(up, after);
    let before = null;
    for (let k = 1; k <= 5 && !before; k++) {
      const d = addDays(md, -k), tr = trees[d] || meetingTree(d, fut, effr, lo, scheduled, meetingMonths);   // BTC days start in Aug 2011
      if (tr && tr.levels[0].md === md) before = odds(tr.first);
    }
    const b0 = close(md), at = n => (addDays(md, n) <= lastDay ? close(addDays(md, n)) : null);
    const pct = b => (b0 && b ? Math.round((b / b0 - 1) * 1000) / 10 : null);
    return { d: md, bp: Math.round((post - pre) * 100), lo: asOf(lo, after), up: post, odds: before, btc: b0, r30: pct(at(30)), r90: pct(at(90)) };
  });
  return { updated: lastDay, rate: { lo: asOf(lo, lastRate), up: asOf(up, lastRate), d: lastRate }, next: meetings.find(m => m >= lastDay), horizonDays: HORIZON_DAYS,
    meetings: all, cols: ['date', 'o', 'h', 'l', 'c', 'rateUp', ['lowerBp', 'meetingIndex', 'moveSteps', 'meetingIndex', 'moveSteps', '...']],
    days: rows, decisions };
}

// btcRows: Bitstamp daily bars [{ts, o, h, l, close}] from data-refresh.js
export async function buildFed(btcRows) {
  const [fut, { effr, lo, up }] = await Promise.all([futures(), rates()]);
  const meetings = JSON.parse(fs.readFileSync(path.join(__dirname, 'fomc-dates.json'), 'utf8'));
  const r2 = v => Math.round(v * 100) / 100;
  const btc = {};
  for (const r of btcRows) if (r.o > 0 && r.h > 0 && r.l > 0) btc[iso(r.ts * 1000)] = { o: r2(r.o), h: r2(r.h), l: r2(r.l), c: r2(r.close) };
  const o = { v: FORMAT, ...computeFed({ btc, fut, effr, lo, up, meetings }) };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, `window.LEGION_FED=${JSON.stringify(o)};\n`);
  console.log(`[data] fed-rates.js updated — ${o.updated}, ${o.days.filter(r => r[6]).length}/${o.days.length} days with a rate profile, next meeting ${o.next}`);
  return o;
}
