'use strict';
// Authenticated encryption (AES-256-GCM) for stored credentials such as email passwords and OAuth tokens.
// Key: CREDENTIALS_ENCRYPTION_KEY (32 bytes as 64 hex chars or base64). If it is not set, a key is derived
// from SESSION_SECRET with HKDF — rotating SESSION_SECRET would then require reconnecting email accounts.
const crypto = require('crypto');
const config = require('../config');

let cachedKey = null;
function key() {
  if (cachedKey) return cachedKey;
  const raw = process.env.CREDENTIALS_ENCRYPTION_KEY || '';
  if (raw) {
    const buf = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
    if (buf.length !== 32) throw new Error('CREDENTIALS_ENCRYPTION_KEY must be 32 bytes (64 hex characters or base64).');
    cachedKey = buf;
  } else {
    cachedKey = Buffer.from(crypto.hkdfSync('sha256', Buffer.from(config.sessionSecret), Buffer.from('cps-credentials'), Buffer.from('email-credentials-v1'), 32));
  }
  return cachedKey;
}

function encrypt(obj) {
  if (obj === null || obj === undefined) return '';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), data.toString('base64url')].join('.');
}

function decrypt(str) {
  if (!str) return {};
  const [ver, iv, tag, data] = String(str).split('.');
  if (ver !== 'v1' || !iv || !tag || data === undefined) throw new Error('Stored credentials are in an unknown format.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  try {
    const out = Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()]);
    return JSON.parse(out.toString('utf8'));
  } catch (_) {
    throw new Error('Stored credentials could not be decrypted (was the encryption key changed?). Reconnect this account.');
  }
}

module.exports = { encrypt, decrypt, usingDedicatedKey: () => Boolean(process.env.CREDENTIALS_ENCRYPTION_KEY) };
