'use strict';
const crypto = require('crypto');
const config = require('../config');

// ---------------------------------------------------------------------------
// Password hashing — scrypt (memory-hard, built into Node; no native deps)
// Format: scrypt$N$r$p$salt(b64)$hash(b64)
// ---------------------------------------------------------------------------
const SCRYPT = { N: 32768, r: 8, p: 1, keylen: 64 };

function hashPassword(password) {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16);
    crypto.scrypt(password, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: 128 * SCRYPT.N * SCRYPT.r * 2 }, (err, key) => {
      if (err) return reject(err);
      resolve(`scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${key.toString('base64')}`);
    });
  });
}

function verifyPassword(password, stored) {
  return new Promise((resolve) => {
    try {
      const [alg, N, r, p, saltB64, hashB64] = String(stored).split('$');
      if (alg !== 'scrypt') return resolve(false);
      const salt = Buffer.from(saltB64, 'base64');
      const expected = Buffer.from(hashB64, 'base64');
      const n = parseInt(N, 10); const rr = parseInt(r, 10); const pp = parseInt(p, 10);
      crypto.scrypt(password, salt, expected.length, { N: n, r: rr, p: pp, maxmem: 128 * n * rr * 2 }, (err, key) => {
        if (err) return resolve(false);
        resolve(key.length === expected.length && crypto.timingSafeEqual(key, expected));
      });
    } catch (_) {
      resolve(false);
    }
  });
}

// A dummy hash so login timing does not reveal whether an account exists.
let dummyHash = null;
async function dummyVerify(password) {
  if (!dummyHash) dummyHash = await hashPassword('dummy-password-for-timing');
  await verifyPassword(password, dummyHash);
  return false;
}

function passwordProblems(pw) {
  const problems = [];
  if (typeof pw !== 'string' || pw.length < 12) problems.push('Password must be at least 12 characters.');
  if (pw && pw.length > 200) problems.push('Password is too long.');
  if (pw && /^(.)\1+$/.test(pw)) problems.push('Password is too simple.');
  return problems;
}

// ---------------------------------------------------------------------------
// Random tokens & hashing
// ---------------------------------------------------------------------------
function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}
function sha256(s) {
  return crypto.createHash('sha256').update(String(s)).digest('hex');
}
function hmac(data) {
  return crypto.createHmac('sha256', config.sessionSecret).update(String(data)).digest('base64url');
}
function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

// ---------------------------------------------------------------------------
// Signed, stateless public-form tokens (no cookies needed on the public site).
// Encodes the purpose + issue time + a nonce; used for spam timing checks,
// CSRF-style origin binding, and idempotent submission keys.
// ---------------------------------------------------------------------------
function issueFormToken(purpose) {
  const nonce = randomToken(12);
  const ts = Date.now();
  const payload = `${purpose}.${ts}.${nonce}`;
  return `${payload}.${hmac(payload)}`;
}

function verifyFormToken(token, purpose, { maxAgeMs = 24 * 3600 * 1000, minAgeMs = 0 } = {}) {
  if (typeof token !== 'string') return { ok: false, reason: 'missing' };
  const parts = token.split('.');
  if (parts.length !== 4) return { ok: false, reason: 'malformed' };
  const [p, ts, nonce, sig] = parts;
  if (p !== purpose) return { ok: false, reason: 'purpose' };
  if (!safeEqual(sig, hmac(`${p}.${ts}.${nonce}`))) return { ok: false, reason: 'signature' };
  const age = Date.now() - parseInt(ts, 10);
  if (!Number.isFinite(age) || age < 0) return { ok: false, reason: 'time' };
  if (age > maxAgeMs) return { ok: false, reason: 'expired' };
  if (age < minAgeMs) return { ok: false, reason: 'too_fast' };
  return { ok: true, nonce, issuedAt: parseInt(ts, 10) };
}

// ---------------------------------------------------------------------------
// Session CSRF (synchronizer token) for the admin area
// ---------------------------------------------------------------------------
function csrfToken(req) {
  if (!req.session) return '';
  if (!req.session.csrf) req.session.csrf = randomToken(24);
  return req.session.csrf;
}

function verifyCsrf(req) {
  // Multipart forms carry the token in the query string (body is parsed later by multer).
  const sent = (req.body && req.body._csrf) || req.get('x-csrf-token') || (req.query && req.query._csrf) || '';
  const expected = req.session && req.session.csrf;
  return Boolean(expected) && safeEqual(sent, expected);
}

function requireCsrf(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (!verifyCsrf(req)) {
    const err = new Error('Invalid or missing security token. Please reload the page and try again.');
    err.status = 403;
    return next(err);
  }
  next();
}

module.exports = {
  hashPassword, verifyPassword, dummyVerify, passwordProblems,
  randomToken, sha256, hmac, safeEqual,
  issueFormToken, verifyFormToken,
  csrfToken, verifyCsrf, requireCsrf,
};
