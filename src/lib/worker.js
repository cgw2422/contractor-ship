'use strict';
// Background job runner (in-process). One tick:
//   1. recover messages interrupted by a crash/restart (never re-sending blindly)
//   2. turn due follow-up sequence steps into individual queued emails
//   3. send due messages per account (respecting limits, windows and spacing)
//   4. sync inboxes that are due
// A PostgreSQL advisory lock guarantees only one runner works at a time, even with several app replicas.
// All state lives in the database, so scheduled campaigns survive restarts and redeploys.
const db = require('../db/pool');
const logger = require('./logger');
const { getSettings } = require('./settings');

const LOCK_KEY = 880021;
const INTERVAL_MS = Math.max(5000, parseInt(process.env.WORKER_INTERVAL_SECONDS || '20', 10) * 1000);
const SYNC_EVERY_MS = Math.max(60000, parseInt(process.env.EMAIL_SYNC_MINUTES || '3', 10) * 60000);

let timer = null;
let running = null;
let stopping = false;
let kickTimer = null;

async function tick({ force = false } = {}) {
  const client = await db.pool.connect();
  let locked = false;
  try {
    locked = (await client.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK_KEY])).rows[0].ok;
    if (!locked) return { skipped: true };
    const outbox = require('./mail/outbox');
    const outreach = require('./outreach');
    const sync = require('./mail/sync');
    const result = { recovered: null, materialized: 0, sent: 0, synced: 0 };
    result.recovered = await outbox.recoverStale();
    try { result.materialized = (await outreach.materialize()).created; } catch (err) { logger.error('campaign scheduling failed', { err }); }
    const settings = await getSettings({ fresh: true });
    const accts = await db.many(`SELECT * FROM email_accounts WHERE status = 'active' ORDER BY id`);
    for (const a of accts) {
      if (stopping) break;
      try {
        const res = await outbox.processAccount(a, settings);
        result.sent += res.filter((r) => r.status === 'sent').length;
      } catch (err) { logger.error('send queue failed', { account: a.id, err }); }
    }
    for (const a of accts) {
      if (stopping) break;
      if (!a.sync_enabled) continue;
      const due = force || !a.last_sync_at || Date.now() - new Date(a.last_sync_at).getTime() >= SYNC_EVERY_MS;
      if (!due) continue;
      try {
        const r = await sync.syncAccount(a.id);
        if (r && r.ok) result.synced++;
      } catch (err) { logger.error('inbox sync failed', { account: a.id, err }); }
    }
    return result;
  } finally {
    if (locked) await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => {});
    client.release();
  }
}

// Missing table/column: the database is behind the code. Say so plainly, once in a while,
// instead of repeating the raw error every tick.
const SCHEMA_CODES = new Set(['42P01', '42703']);
let lastErrKey = '';
let lastErrAt = 0;
function reportTickError(err) {
  const key = `${err.code || ''}:${err.message}`;
  const now = Date.now();
  if (key === lastErrKey && now - lastErrAt < 10 * 60000) return; // same error: at most every 10 minutes
  lastErrKey = key;
  lastErrAt = now;
  if (SCHEMA_CODES.has(err.code)) {
    logger.error('worker tick failed: database schema is out of date. Email sending and inbox sync are paused until migrations run. Redeploy (migrations apply automatically at startup) or run `npm run migrate`.', { err });
  } else if (['ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', '28P01', '3D000'].includes(err.code)) {
    logger.error('worker tick failed: cannot reach the database. Check DATABASE_URL.', { err });
  } else {
    logger.error('worker tick failed', { err });
  }
}

function runTick(opts) {
  if (running) return running;
  running = tick(opts)
    .then((r) => { lastErrKey = ''; return r; })
    .catch((err) => { reportTickError(err); return { error: err.message }; })
    .finally(() => { running = null; });
  return running;
}

function start() {
  if (timer || process.env.WORKER_ENABLED === 'false') return;
  stopping = false;
  timer = setInterval(() => { if (!stopping) runTick(); }, INTERVAL_MS);
  timer.unref();
  setTimeout(() => { if (!stopping) runTick(); }, 3000).unref();
  logger.info('background worker started', { intervalSeconds: INTERVAL_MS / 1000 });
}

// Ask for a prompt run (e.g. right after a campaign is activated). Debounced.
function kick() {
  if (!timer || kickTimer) return;
  kickTimer = setTimeout(() => { kickTimer = null; if (!stopping) runTick(); }, 500);
  kickTimer.unref();
}

async function stop() {
  stopping = true;
  if (timer) clearInterval(timer);
  timer = null;
  if (running) await running;
}

module.exports = { start, stop, kick, runOnce: (opts) => runTick(opts), tick };
