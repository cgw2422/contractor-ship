'use strict';
// Simple, ordered, transactional SQL migrations. Each file in ./migrations runs once.
const fs = require('fs');
const path = require('path');
const { pool } = require('./pool');
const logger = require('../lib/logger');

const DIR = path.join(__dirname, 'migrations');
const LOCK_ID = 74230811; // arbitrary advisory lock key

async function migrate() {
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_ID]);
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
    const done = new Set((await client.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
    const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.sql')).sort();
    const applied = [];
    for (const f of files) {
      if (done.has(f)) continue;
      const sql = fs.readFileSync(path.join(DIR, f), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [f]);
        await client.query('COMMIT');
        applied.push(f);
        logger.info('migration applied', { migration: f });
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${f} failed: ${err.message}`);
      }
    }
    return applied;
  } finally {
    try { await client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]); } catch (_) { /* ignore */ }
    client.release();
  }
}

/** Migration files not yet recorded as applied (all of them on an empty database). */
async function pending() {
  const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.sql')).sort();
  const exists = (await pool.query(`SELECT to_regclass('schema_migrations') AS t`)).rows[0].t;
  if (!exists) return files;
  const done = new Set((await pool.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
  return files.filter((f) => !done.has(f));
}

module.exports = { migrate, pending };
