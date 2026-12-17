'use strict';
const { Pool, types } = require('pg');
const config = require('../config');
const logger = require('../lib/logger');

// BIGINT (int8) -> JS number. All money values are cents and stay far below 2^53.
types.setTypeParser(20, (v) => (v === null ? null : parseInt(v, 10)));
// NUMERIC -> string (never used for money math)
// DATE -> keep as 'YYYY-MM-DD' string to avoid timezone shifting
types.setTypeParser(1082, (v) => v);

function sslOption() {
  const mode = config.databaseSsl;
  if (mode === 'disable' || mode === 'false') return false;
  if (mode === 'require' || mode === 'true') return { rejectUnauthorized: true };
  if (mode === 'no-verify') return { rejectUnauthorized: false };
  // Railway internal networking (postgres.railway.internal) does not use TLS.
  return false;
}

if (!config.databaseUrl) {
  logger.warn('DATABASE_URL is not set');
}

const pool = new Pool({
  connectionString: config.databaseUrl,
  ssl: sslOption(),
  max: parseInt(process.env.DATABASE_POOL_MAX || '10', 10),
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
});

pool.on('error', (err) => logger.error('postgres pool error', { err }));

async function query(text, params) {
  return pool.query(text, params);
}

async function one(text, params) {
  const r = await pool.query(text, params);
  return r.rows[0] || null;
}

async function many(text, params) {
  const r = await pool.query(text, params);
  return r.rows;
}

// Run fn(client) inside a transaction.
async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { pool, query, one, many, tx };
