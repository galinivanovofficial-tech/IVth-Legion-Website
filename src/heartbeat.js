// Legion Heartbeat: services report "I'm alive" (HB-202) and events (HB-203).
// Machine-to-machine auth: one shared Bearer token from HB_TOKEN, compared in constant time.
import crypto from 'node:crypto';
import { config } from './config.js';
import { db, now } from './db.js';

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;   // 'web', 'autodeploy', 'weex-bot'

function authorized(req) {
  const header = req.headers.authorization || '';
  const given = Buffer.from(header.replace(/^Bearer /, ''));
  const expected = Buffer.from(config.hbToken);
  if (!config.hbToken || given.length !== expected.length) return false;
  return crypto.timingSafeEqual(given, expected);
}

// HB-205: a state change (not a heartbeat) is stored once as an event.
const GRACE_FACTOR = 2; // offline only after 2 missed intervals, so one late heartbeat is not an outage

function recordEvent(service, type, level, message) {
  const t = now();
  db.prepare(`INSERT OR IGNORE INTO hb_events (id, service, type, level, message, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(`${type}-${service}-${t}`, service, type, level, message, t);
}

export function detectOffline() {
  const t = now();
  const stale = db.prepare(`
    SELECT name, last_seen_at FROM hb_services
    WHERE status = 'up' AND last_seen_at + interval_sec * ? < ?
  `).all(GRACE_FACTOR, t);

  for (const s of stale) {
    const { changes } = db.prepare(`UPDATE hb_services SET status = 'offline' WHERE name = ? AND status = 'up'`).run(s.name);
    if (changes) recordEvent(s.name, 'service_offline', 'critical', `no heartbeat for ${t - s.last_seen_at}s`);
  }
}

export function startOfflineDetector() {
  setInterval(() => {
    try { detectOffline(); } catch (e) { console.error('[hb] detector:', e.message); }
  }, 30_000).unref();
}

export function registerHeartbeatRoutes(router) {
  router.post('/api/hb', (req, res) => {
    if (!authorized(req)) return res.json(401, { error: 'Unauthorized' });

    const { service, version = '', intervalSec = 120 } = req.body || {};
    if (!NAME_RE.test(String(service || ''))) return res.json(400, { error: 'Invalid service name' });

    const interval = Math.min(Math.max(parseInt(intervalSec, 10) || 120, 10), 86400);
    const t = now();
    const prev = db.prepare('SELECT status FROM hb_services WHERE name = ?').get(service);

    db.prepare(`
      INSERT INTO hb_services (name, status, version, interval_sec, last_seen_at, created_at)
      VALUES (?, 'up', ?, ?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET
        status       = 'up',
        version      = excluded.version,
        interval_sec = excluded.interval_sec,
        last_seen_at = excluded.last_seen_at
    `).run(service, String(version).slice(0, 40), interval, t, t);
    if (prev?.status === 'offline') recordEvent(service, 'service_online', 'info', 'heartbeat received again');

    res.json(200, { ok: true });
  });
}
