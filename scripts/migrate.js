#!/usr/bin/env node
'use strict';
// Usage: npm run migrate   (runs pending SQL migrations, then seeds launch defaults if empty)
const { migrate } = require('../src/db/migrate');
const { seed } = require('../src/db/seed');
const { pool } = require('../src/db/pool');

(async () => {
  try {
    const applied = await migrate();
    await seed();
    console.log(applied.length ? `Applied migrations: ${applied.join(', ')}` : 'Database schema is up to date.');
    await pool.end();
  } catch (err) {
    console.error(err.message);
    await pool.end().catch(() => {});
    process.exit(1);
  }
})();
