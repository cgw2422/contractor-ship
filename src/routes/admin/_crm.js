'use strict';
// Small helpers shared by the CRM / email admin routers.
const tz = require('../../lib/tz');
const files = require('../../lib/files');
const config = require('../../config');

const ATTACH_EXTS = ['png', 'jpg', 'webp', 'pdf'];
const ATTACH_MAX_MB = 10;

function isId(x) { return /^\d{1,12}$/.test(String(x || '')); }

/** "2026-05-04T14:30" (business time zone) -> Date, or null. */
function parseLocalDateTime(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/.exec(String(s || ''));
  if (!m) return null;
  const d = tz.zonedToUtc(+m[1], +m[2], +m[3], +m[4], +m[5]);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Date -> value for <input type="datetime-local"> in the business time zone. */
function localInputValue(date) {
  if (!date) return '';
  const p = tz.zonedParts(new Date(date));
  const pad = (n) => String(n).padStart(2, '0');
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}`;
}

function upload(field = 'attachments', maxFiles = 5) {
  return [
    (req, res, next) => { req.uploadMaxMb = ATTACH_MAX_MB; next(); },
    files.handleUpload(files.uploadMiddleware({ field, maxFiles, maxMb: Math.min(ATTACH_MAX_MB, config.uploads.maxFileMb || ATTACH_MAX_MB) })),
  ];
}

/** Validate uploaded attachments; returns { list, error }. */
function validateAttachments(req) {
  if (req.uploadError) return { list: [], error: req.uploadError };
  const list = [];
  for (const f of (req.files || []).filter((x) => x.size)) {
    const r = files.validateFile(f, ATTACH_EXTS);
    if (!r.ok) return { list: [], error: r.error };
    list.push({ file: f, ext: r.ext, mime: r.mime });
  }
  return { list, error: '' };
}

async function saveAttachments(c, list, adminId) {
  const ids = [];
  for (const vf of list) ids.push((await files.saveFile(c, { ...vf, kind: 'email_attachment', adminId })).id);
  return ids;
}

function kick() {
  try { require('../../lib/worker').kick(); } catch (_) { /* worker optional */ }
}

function backTo(req, fallback) {
  const r = String((req.body && req.body.return_to) || '');
  return /^\/admin\/[A-Za-z0-9/_?=&.%-]*$/.test(r) && !r.startsWith('//') ? r : fallback;
}

module.exports = { isId, parseLocalDateTime, localInputValue, upload, validateAttachments, saveAttachments, kick, backTo, ATTACH_EXTS };
