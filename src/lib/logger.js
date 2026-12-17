'use strict';
// Minimal structured JSON logger (stdout) — Railway collects stdout/stderr.
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };
const config = require('../config');

const threshold = LEVELS[config.logLevel] ?? LEVELS.info;

function serializeErr(err) {
  if (!err) return undefined;
  return { message: err.message, code: err.code, stack: config.isProd ? undefined : err.stack };
}

function log(level, msg, data) {
  if (LEVELS[level] < threshold) return;
  const entry = { time: new Date().toISOString(), level, msg };
  if (data) {
    for (const [k, v] of Object.entries(data)) entry[k] = v instanceof Error ? serializeErr(v) : v;
  }
  const line = JSON.stringify(entry);
  if (level === 'error' || level === 'warn') process.stderr.write(line + '\n');
  else process.stdout.write(line + '\n');
}

module.exports = {
  debug: (m, d) => log('debug', m, d),
  info: (m, d) => log('info', m, d),
  warn: (m, d) => log('warn', m, d),
  error: (m, d) => log('error', m, d),
};
