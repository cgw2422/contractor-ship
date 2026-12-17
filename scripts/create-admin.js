#!/usr/bin/env node
'use strict';
// Create (or reset the password of) an administrator.
//   npm run create-admin -- --email you@example.com [--name "Your Name"] [--reset]
// The password is read interactively (hidden), or from the ADMIN_PASSWORD env var for automation.
const readline = require('readline');
const { pool } = require('../src/db/pool');
const security = require('../src/lib/security');
const v = require('../src/lib/validate');

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 ? process.argv[i + 1] : undefined;
}

function askHidden(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const write = rl._writeToOutput;
    rl._writeToOutput = function (s) { if (rl.stdoutMuted) rl.output.write('*'); else write.call(rl, s); };
    rl.stdoutMuted = false;
    rl.question(question, (answer) => { rl.close(); process.stdout.write('\n'); resolve(answer); });
    rl.stdoutMuted = true;
  });
}

(async () => {
  try {
    const email = v.normalizeEmail(arg('email') || '');
    const name = arg('name') || '';
    const reset = process.argv.includes('--reset');
    if (!v.isEmail(email)) throw new Error('Usage: npm run create-admin -- --email you@example.com [--name "Name"] [--reset]');
    let password = process.env.ADMIN_PASSWORD;
    if (!password) {
      if (!process.stdin.isTTY) throw new Error('Set ADMIN_PASSWORD or run interactively.');
      password = await askHidden('Password (12+ characters): ');
      const again = await askHidden('Confirm password: ');
      if (password !== again) throw new Error('Passwords do not match.');
    }
    const problems = security.passwordProblems(password);
    if (problems.length) throw new Error(problems.join(' '));
    const hash = await security.hashPassword(password);
    const existing = await pool.query('SELECT id FROM admins WHERE lower(email) = $1', [email]);
    if (existing.rows.length) {
      if (!reset) throw new Error('An administrator with that email exists. Use --reset to set a new password.');
      await pool.query('UPDATE admins SET password_hash = $2, password_changed_at = now(), session_version = session_version + 1, failed_logins = 0, locked_until = NULL, disabled = FALSE WHERE id = $1', [existing.rows[0].id, hash]);
      console.log(`Password reset for ${email}. Existing sessions were signed out.`);
    } else {
      await pool.query('INSERT INTO admins (email, name, password_hash) VALUES ($1,$2,$3)', [email, name, hash]);
      console.log(`Administrator ${email} created. Sign in at /admin/login`);
    }
    await pool.end();
  } catch (err) {
    console.error(err.message);
    await pool.end().catch(() => {});
    process.exit(1);
  }
})();
