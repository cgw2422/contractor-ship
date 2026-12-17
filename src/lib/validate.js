'use strict';
// Input normalization & validation helpers (server-side is the source of truth).

function str(v, max = 500) {
  if (v === undefined || v === null) return '';
  if (Array.isArray(v)) v = v[0];
  // strip control chars except newline/tab, normalize whitespace at ends
  return String(v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, max);
}

function oneLine(v, max = 200) {
  return str(v, max).replace(/\s+/g, ' ');
}

const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[A-Za-z]{2,}$/;
function normalizeEmail(v) {
  return oneLine(v, 254).toLowerCase();
}
function isEmail(v) {
  return v.length <= 254 && EMAIL_RE.test(v);
}

// US phone numbers: returns 10 digits, or '' if not parseable.
function phoneDigits(v) {
  let d = String(v || '').replace(/\D/g, '');
  if (d.length === 11 && d.startsWith('1')) d = d.slice(1);
  return d;
}
function isPhone(v) {
  const d = phoneDigits(v);
  return d.length === 10 && /^[2-9]\d{2}[2-9]\d{6}$/.test(d);
}
function formatPhone(v) {
  const d = phoneDigits(v);
  if (d.length !== 10) return oneLine(v, 40);
  return `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`;
}

function normalizeZip(v) {
  const s = oneLine(v, 12).replace(/\s/g, '');
  return s;
}
function isZip(v) {
  return /^\d{5}(-\d{4})?$/.test(v);
}

// Accepts "mysite.com", "facebook.com/x", "https://..." — returns https URL or '' if invalid.
function normalizeUrl(v) {
  let s = oneLine(v, 500);
  if (!s) return '';
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = 'https://' + s.replace(/^\/+/, '');
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (!u.hostname.includes('.')) return null;
    return u.toString();
  } catch (_) {
    return null;
  }
}

// For admin-entered links (payment/tracking) — must be http(s).
function safeHttpUrl(v) {
  const s = oneLine(v, 1000);
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return u.toString();
  } catch (_) {
    return null;
  }
}

function firstName(name) {
  const s = oneLine(name, 100);
  return s.split(' ')[0] || 'there';
}

function businessNorm(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\b(llc|l l c|inc|incorporated|co|company|corp|corporation|ltd|pllc|the)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function intOr(v, def) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : def;
}

function bool(v) {
  return v === true || v === 'on' || v === '1' || v === 'true' || v === 'yes';
}

function isoDate(v) {
  const s = oneLine(v, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(s + 'T00:00:00Z');
  return Number.isNaN(d.getTime()) ? null : s;
}

module.exports = {
  str, oneLine, normalizeEmail, isEmail, phoneDigits, isPhone, formatPhone,
  normalizeZip, isZip, normalizeUrl, safeHttpUrl, firstName, businessNorm, intOr, bool, isoDate,
};
