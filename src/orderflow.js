// BTCUSDT perpetual order-flow recorder.
// Binance has no public historical footprint endpoint, so we keep a live aggTrade
// stream open and bucket every trade into 1-minute × $5 cells (bid = market sells,
// ask = market buys). Minutes the stream missed (downtime, sleep, reconnects) are
// backfilled from the aggTrades REST endpoint. Clients fetch this history, then
// continue live from their own socket.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { config } from './config.js';

const STREAM = 'wss://fstream.binance.com/market/ws/btcusdt@aggTrade';
const BASE_BIN = 5;
// Old trade data is never just deleted: once a candle size has been kept for its window, its candles are
// merged into the next bigger size (with coarser price rows), so the file stays small and nothing is lost.
const MIN = 60e3, HOUR = 3600e3, DAY = 864e5, WEEK = 7 * DAY;
const TIERS = [
  { ms: MIN, keep: DAY, bin: BASE_BIN },     // 1m candles for 1 day (the live `minutes` map)
  { ms: 5 * MIN, keep: 2 * DAY, bin: 5 },    // then 5m up to 2 days old
  { ms: 15 * MIN, keep: 3 * DAY, bin: 10 },  // 15m up to 3 days
  { ms: HOUR, keep: 7 * DAY, bin: 25 },      // 1h up to a week
  { ms: 4 * HOUR, keep: 14 * DAY, bin: 50 }, // 4h up to 2 weeks
  { ms: DAY, keep: 30 * DAY, bin: 100 },     // daily up to a month
  { ms: WEEK, keep: 365 * DAY, bin: 250 },   // weekly up to a year
];
// Candle start, UTC like Binance; weeks start on Monday (1 Jan 1970 was a Thursday).
const floorTo = (t, ms) => t - ((((t - (ms === WEEK ? 4 * DAY : 0)) % ms) + ms) % ms);
const REST = 'https://fapi.binance.com/fapi/v1/aggTrades?symbol=BTCUSDT&limit=1000';
const WEIGHT_BUDGET = 1000; // of Binance's 2400/min per-IP request weight
const SNAPSHOT_FILE = path.join(config.dataDir, 'orderflow-btcusdt.json');

const minutes = new Map(); // minuteStart -> Map(priceBin -> [bidQty, askQty])
const partial = new Set(); // minutes the stream didn't cover end-to-end (connect/disconnect/restart)
// Bigger candles, one map per TIERS[1..]: candleStart -> { lv: Map(priceBin -> [bid, ask]), miss }
// where miss = minutes inside the candle that were missing or only partly recorded.
const agg = TIERS.slice(1).map(() => new Map());
const minuteOf = ms => ms - (ms % 60000);
let lastId = 0;
let lastTime = 0;
let lastMsgAt = 0;
let ws = null;
let retry = 0;
let openedAt = 0;
let backfilling = false;
const sleep = ms => new Promise(r => setTimeout(r, ms));

function ingest(tr) {
  if (tr.a <= lastId) return;
  if (lastId && tr.a > lastId + 1) {
    for (let m = minuteOf(lastTime || tr.T); m <= tr.T; m += 60000) partial.add(m);
  }
  lastId = tr.a;
  lastTime = tr.T;
  const t = tr.T - (tr.T % 60000);
  let lv = minutes.get(t);
  if (!lv) minutes.set(t, (lv = new Map()));
  const bin = Math.floor(Number(tr.p) / BASE_BIN) * BASE_BIN;
  let cell = lv.get(bin);
  if (!cell) lv.set(bin, (cell = [0, 0]));
  cell[tr.m ? 0 : 1] += Number(tr.q);
}

function connect() {
  if (typeof WebSocket === 'undefined') {
    console.warn('[orderflow] global WebSocket unavailable — footprint history disabled');
    return;
  }
  const sock = new WebSocket(STREAM);
  ws = sock;
  sock.onopen = () => {
    retry = 0; lastMsgAt = Date.now(); openedAt = Date.now();
    partial.add(minuteOf(Date.now()));
    console.log('[orderflow] aggTrade stream connected');
  };
  sock.onmessage = ev => {
    lastMsgAt = Date.now();
    try { ingest(JSON.parse(ev.data)); } catch { /* malformed frame */ }
  };
  sock.onclose = ev => {
    console.warn(`[orderflow] stream closed (code ${ev.code}${ev.reason ? ', ' + ev.reason : ''}) after ${Math.round((Date.now() - openedAt) / 1000)}s`);
    partial.add(minuteOf(Date.now()));
    if (lastMsgAt) partial.add(minuteOf(lastMsgAt));
    if (ws === sock) ws = null;
    setTimeout(connect, Math.min(30000, 1000 * 2 ** retry++));
  };
  sock.onerror = ev => {
    console.warn('[orderflow] stream error:', ev.message || ev.error?.message || 'unknown'); try { sock.close(); } catch { /* already closed */ } };
}

async function fetchTrades(url) {
  const res = await fetch(url);
  if (res.status === 429 || res.status === 418) throw new Error('rate limited (HTTP ' + res.status + ')');
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return { rows: await res.json(), used: Number(res.headers.get('x-mbx-used-weight-1m')) || 0 };
}

async function backfillMinute(t) {
  const lv = new Map();
  let url = `${REST}&startTime=${t}&endTime=${t + 59999}`;
  let used = 0;
  for (;;) {
    const r = await fetchTrades(url);
    used = r.used;
    let done = r.rows.length < 1000;
    for (const tr of r.rows) {
      if (tr.T >= t + 60000) { done = true; break; }
      const bin = Math.floor(Number(tr.p) / BASE_BIN) * BASE_BIN;
      let cell = lv.get(bin);
      if (!cell) lv.set(bin, (cell = [0, 0]));
      cell[tr.m ? 0 : 1] += Number(tr.q);
    }
    if (done) break;
    url = `${REST}&fromId=${r.rows[r.rows.length - 1].a + 1}`;
    if (used > WEIGHT_BUDGET) await sleep(61000 - (Date.now() % 60000));
  }
  minutes.set(t, lv);
  partial.delete(t);
  return used;
}

// Re-scanned every step so a fresh gap (reconnect, restart) jumps ahead of older ones.
function newestGap() {
  const oldest = minuteOf(Date.now() - TIERS[0].keep) + 60000;
  for (let t = minuteOf(Date.now()) - 120000; t >= oldest; t -= 60000) {
    if (!minutes.has(t) || partial.has(t)) return t;
  }
  return null;
}

// Newest gaps first, so the candles people are looking at fill in quickest.
async function backfill() {
  if (backfilling) return;
  backfilling = true;
  let filled = 0;
  try {
    for (;;) {
      const t = newestGap();
      if (t == null) break;
      const used = await backfillMinute(t);
      filled++;
      await sleep(used > WEIGHT_BUDGET ? 61000 - (Date.now() % 60000) : 200);
    }
  } catch (e) {
    console.warn('[orderflow] backfill paused:', e.message);
  } finally {
    backfilling = false;
    if (filled) console.log(`[orderflow] backfilled ${filled} minutes from REST`);
  }
}

function serializeMinute(lv) {
  const out = [];
  for (const [p, c] of lv) out.push([p, Math.round(c[0] * 1000) / 1000, Math.round(c[1] * 1000) / 1000]);
  return out;
}

// Merge candles that have outlived their window into the next size up. A bigger candle is built only once
// its whole span is past the window, so every moment lives in exactly one size.
function compact(now = Date.now()) {
  for (let i = 0; i < TIERS.length - 1; i++) {
    const src = TIERS[i], dst = TIERS[i + 1], into = agg[i];
    const limit = now - src.keep;
    const groups = new Map();
    for (const t of i === 0 ? minutes.keys() : agg[i - 1].keys()) {
      const P = floorTo(t, dst.ms);
      if (P + dst.ms > limit) continue;
      let g = groups.get(P);
      if (!g) groups.set(P, (g = []));
      g.push(t);
    }
    for (const [P, ts] of groups) {
      let c = into.get(P);
      const fresh = !c;
      if (!c) into.set(P, (c = { lv: new Map(), miss: 0 }));
      let covered = 0, miss = 0;
      for (const t of ts) {
        let lv;
        if (i === 0) {
          lv = minutes.get(t); minutes.delete(t);
          if (partial.delete(t)) miss++;
        } else {
          const ch = agg[i - 1].get(t); agg[i - 1].delete(t);
          lv = ch.lv; miss += ch.miss;
        }
        covered += src.ms / MIN;
        for (const [p, cell] of lv) {
          const k = Math.floor(p / dst.bin) * dst.bin;
          const e = c.lv.get(k);
          if (e) { e[0] += cell[0]; e[1] += cell[1]; } else c.lv.set(k, [cell[0], cell[1]]);
        }
      }
      // Minutes no smaller candle covered count as missing.
      c.miss = fresh ? dst.ms / MIN - covered + miss : Math.max(0, c.miss - covered) + miss;
    }
  }
  const last = agg[agg.length - 1], keep = TIERS[TIERS.length - 1];
  for (const t of last.keys()) if (t + keep.ms <= now - keep.keep) last.delete(t);
  for (const t of partial) if (!minutes.has(t) && t < now - TIERS[0].keep) partial.delete(t);
}

function saveSnapshot() {
  try {
    const data = JSON.stringify({
      lastId, lastTime, partial: [...partial],
      minutes: [...minutes].map(([t, lv]) => [t, serializeMinute(lv)]),
      tiers: agg.map((m, i) => [TIERS[i + 1].ms, [...m].map(([t, c]) => [t, c.miss, serializeMinute(c.lv)])]),
    });
    fs.mkdirSync(path.dirname(SNAPSHOT_FILE), { recursive: true });
    fs.writeFileSync(SNAPSHOT_FILE + '.tmp', data);
    fs.renameSync(SNAPSHOT_FILE + '.tmp', SNAPSHOT_FILE);
  } catch (e) {
    console.error('[orderflow] snapshot save failed:', e.message);
  }
}

function loadSnapshot() {
  try {
    const snap = JSON.parse(fs.readFileSync(SNAPSHOT_FILE, 'utf8'));
    // Older minutes (snapshots from before the tiers kept 48 h of them) are merged by compact(), not dropped.
    for (const [t, rows] of snap.minutes || []) minutes.set(t, new Map(rows.map(([p, b, a]) => [p, [b, a]])));
    for (const t of snap.partial || []) partial.add(t);
    for (const [ms, list] of snap.tiers || []) {
      const i = TIERS.findIndex(x => x.ms === ms) - 1;
      if (i < 0) continue;
      for (const [t, miss, rows] of list) agg[i].set(t, { miss, lv: new Map(rows.map(([p, b, a]) => [p, [b, a]])) });
    }
    // The snapshot was taken mid-minute, so its final minute is incomplete.
    if (snap.lastTime) partial.add(minuteOf(snap.lastTime));
    lastId = snap.lastId || 0;
    lastTime = snap.lastTime || 0;
    console.log(`[orderflow] restored ${minutes.size} minutes + ${agg.reduce((n, m) => n + m.size, 0)} merged candles of footprint history`);
  } catch { /* no snapshot yet */ }
}

export function startOrderflow() {
  loadSnapshot();
  compact();
  connect();
  setInterval(() => {
    // Binance occasionally leaves a socket open but silent; force a reconnect.
    if (ws && ws.readyState === 1 && Date.now() - lastMsgAt > 60000) ws.close();
  }, 15000);
  setTimeout(backfill, 5000);
  setInterval(backfill, 60000);
  setInterval(compact, 5 * 60e3);
  setInterval(saveSnapshot, 5 * 60e3);
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.once(sig, () => { saveSnapshot(); process.exit(0); });
  }
}

// OKX taker buy/sell volume (USD) for the multi-venue CVD. OKX doesn't send CORS headers on this
// endpoint, so the browser reads it through here. Cached briefly; rows are [ts, sellUsd, buyUsd].
const OKX_PERIODS = { '5m': 4, '15m': 4, '30m': 4, '1H': 1, '2H': 4, '4H': 4 }; // pages of 100 the feed will serve per period
const okxCache = new Map();
async function okxTaker(period, recent) {
  const key = period + (recent ? ':r' : '');
  const hit = okxCache.get(key);
  if (hit && hit.exp > Date.now()) return hit.rows;
  const rows = [];
  let end = '';
  for (let p = 0; p < (recent ? 1 : OKX_PERIODS[period]); p++) {
    const r = await fetch(`https://www.okx.com/api/v5/rubik/stat/taker-volume-contract?instId=BTC-USDT-SWAP&period=${period}&unit=2&limit=${recent ? 3 : 100}${end ? '&end=' + end : ''}`, { signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error('OKX HTTP ' + r.status);
    const d = (await r.json()).data || [];
    if (!d.length) break;
    rows.push(...d.map(x => [+x[0], +x[1], +x[2]]));
    end = d[d.length - 1][0];
  }
  okxCache.set(key, { exp: Date.now() + (recent ? 15000 : 60000), rows });
  return rows;
}

export function registerOrderflowRoutes(router) {
  router.get('/api/orderflow/okx-taker', async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const period = u.searchParams.get('period');
    if (!OKX_PERIODS[period]) return res.json(400, { error: 'period must be one of ' + Object.keys(OKX_PERIODS).join(', ') });
    try { res.json(200, { rows: await okxTaker(period, u.searchParams.get('recent') === '1') }); }
    catch (e) { res.json(502, { error: 'OKX unavailable: ' + e.message }); }
  });
  router.get('/api/orderflow/footprint', (req, res) => {
    const since = Number(new URL(req.url, 'http://x').searchParams.get('since')) || 0;
    const out = [];
    let start = 0;
    for (const [t, lv] of minutes) {
      if (!start || t < start) start = t;
      if (t >= since) out.push([t, serializeMinute(lv)]);
    }
    out.sort((a, b) => a[0] - b[0]);
    // Merged candles: [start, size ms, price row $, missing minutes, rows]
    const buckets = [];
    agg.forEach((m, i) => {
      const { ms, bin } = TIERS[i + 1];
      for (const [t, c] of m) {
        if (!start || t < start) start = t;
        if (t + ms > since) buckets.push([t, ms, bin, c.miss, serializeMinute(c.lv)]);
      }
    });
    buckets.sort((a, b) => a[0] - b[0]);
    const body = JSON.stringify({
      symbol: 'BTCUSDT', baseBin: BASE_BIN, start, lastId, lastTime,
      partial: [...partial].filter(t => t >= since),
      live: !!ws && ws.readyState === 1, minutes: out, buckets,
    });
    const gzip = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      ...(gzip ? { 'Content-Encoding': 'gzip' } : {}),
    });
    res.end(gzip ? zlib.gzipSync(body) : body);
  });
}
