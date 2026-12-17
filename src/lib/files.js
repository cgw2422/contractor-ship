'use strict';
// Upload validation (by file signature, never by client-declared type) and persistence.
const crypto = require('crypto');
const path = require('path');
const multer = require('multer');
const storage = require('./storage');
const config = require('../config');

const TYPES = {
  png: { mime: 'image/png', image: true },
  jpg: { mime: 'image/jpeg', image: true },
  webp: { mime: 'image/webp', image: true },
  pdf: { mime: 'application/pdf', image: false },
  svg: { mime: 'image/svg+xml', image: false }, // never rendered inline as a document
};

const CUSTOMER_EXTS = ['png', 'jpg', 'webp', 'pdf', 'svg'];
const PROOF_EXTS = ['png', 'jpg', 'webp', 'pdf'];
const ACCEPT_ATTR = '.png,.jpg,.jpeg,.webp,.pdf,.svg,image/png,image/jpeg,image/webp,application/pdf,image/svg+xml';
const PROOF_ACCEPT_ATTR = '.png,.jpg,.jpeg,.webp,.pdf,image/png,image/jpeg,image/webp,application/pdf';

function detectType(buf) {
  if (!buf || buf.length < 4) return null;
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  const head = buf.subarray(0, 1024).toString('latin1');
  if (head.indexOf('%PDF-') !== -1 && head.indexOf('%PDF-') < 1024) return 'pdf';
  if (looksLikeSvg(buf)) return 'svg';
  return null;
}

function looksLikeSvg(buf) {
  if (buf.includes(0)) return false; // binary
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, Math.min(buf.length, 64 * 1024)));
  } catch (_) {
    return false;
  }
  // strip BOM, XML declaration, comments, doctype
  const stripped = text.replace(/^\uFEFF/, '')
    .replace(/<\?xml[\s\S]*?\?>/i, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<!DOCTYPE[\s\S]*?>/i, '')
    .trimStart();
  return /^<svg[\s>]/i.test(stripped);
}

function cleanName(name) {
  const base = path.basename(String(name || 'file')).replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, '_').trim();
  return (base || 'file').slice(0, 150);
}

function uploadMiddleware({ field, maxFiles, maxMb }) {
  return multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: maxMb * 1024 * 1024, files: maxFiles, fields: 60, fieldSize: 64 * 1024, parts: maxFiles + 60 },
  }).array(field, maxFiles);
}

// Wrap multer so limit errors become friendly validation errors rather than 500s.
function handleUpload(mw) {
  return (req, res, next) => {
    mw(req, res, (err) => {
      if (err) {
        req.uploadError = err.code === 'LIMIT_FILE_SIZE'
          ? `Each file must be ${req.uploadMaxMb || config.uploads.maxFileMb} MB or smaller.`
          : err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE'
            ? 'Too many files were attached.'
            : 'The upload could not be processed. Please try again.';
        req.files = [];
        if (!req.body) req.body = {};
      }
      next();
    });
  };
}

// Validate an in-memory multer file. Returns {ok, ext, mime, error}
function validateFile(file, allowed) {
  if (!file || !file.buffer || file.size === 0) return { ok: false, error: 'The file is empty.' };
  const ext = detectType(file.buffer);
  if (!ext || !allowed.includes(ext)) {
    return { ok: false, error: `"${cleanName(file.originalname)}" is not a supported file type. Use ${allowed.map((e) => e.toUpperCase()).join(', ')}.` };
  }
  return { ok: true, ext, mime: TYPES[ext].mime };
}

// Persist a validated file and create its `files` row. `client` = optional transaction client.
async function saveFile(client, { file, ext, mime, kind, orderId = null, customerId = null, adminId = null }) {
  const now = new Date();
  const key = `${kind}/${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}/${crypto.randomBytes(18).toString('hex')}.${ext}`;
  const driver = await storage.put(key, file.buffer, mime, client);
  const sha = crypto.createHash('sha256').update(file.buffer).digest('hex');
  const r = await client.query(
    `INSERT INTO files (kind, order_id, customer_id, original_name, mime_type, ext, size_bytes, sha256, storage_driver, storage_key, uploaded_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
    [kind, orderId, customerId, cleanName(file.originalname), mime, ext, file.size, sha, driver, key, adminId]
  );
  return r.rows[0];
}

// Send a stored file with hardened headers. SVG and PDF are forced to download unless trusted.
async function sendFile(res, fileRow, { inline = false, trustedPdf = false } = {}) {
  const buf = await storage.get(fileRow.storage_driver, fileRow.storage_key);
  if (!buf) {
    res.status(404).type('text/plain').send('File not found');
    return;
  }
  const isImage = TYPES[fileRow.ext] && TYPES[fileRow.ext].image;
  const canInline = inline && (isImage || fileRow.ext === 'svg' || (fileRow.ext === 'pdf' && trustedPdf));
  const safeName = fileRow.original_name.replace(/["\\\r\n]/g, '_');
  res.set({
    'Content-Type': fileRow.mime_type,
    'Content-Length': buf.length,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store',
    'Content-Disposition': `${canInline ? 'inline' : 'attachment'}; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(fileRow.original_name)}`,
    'Cross-Origin-Resource-Policy': 'same-origin',
  });
  // Uploaded documents can never run script, even if opened directly.
  if (fileRow.ext === 'pdf' && trustedPdf && canInline) {
    res.set('Content-Security-Policy', "default-src 'none'; frame-ancestors 'self'");
  } else {
    res.set('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox; frame-ancestors 'self'");
  }
  res.end(buf);
}

module.exports = {
  TYPES, CUSTOMER_EXTS, PROOF_EXTS, ACCEPT_ATTR, PROOF_ACCEPT_ATTR,
  detectType, validateFile, saveFile, sendFile, uploadMiddleware, handleUpload, cleanName,
};
