'use strict';
// Private file storage. Drivers:
//   database (default) — bytes stored in Postgres (file_blobs). Durable on Railway Postgres, no extra setup.
//   s3                 — any S3-compatible bucket (AWS S3, Cloudflare R2, Railway Buckets, Backblaze B2...).
//   local              — a directory; on Railway this MUST be a mounted Volume (e.g. /data/uploads).
// Files are never served directly; they are streamed through authorized routes only.
const fs = require('fs');
const path = require('path');
const config = require('../config');
const db = require('../db/pool');

let s3Client = null;
function s3() {
  if (!s3Client) {
    const { S3Client } = require('@aws-sdk/client-s3');
    const c = config.storage.s3;
    s3Client = new S3Client({
      region: c.region,
      endpoint: c.endpoint || undefined,
      forcePathStyle: c.forcePathStyle,
      credentials: { accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey },
    });
  }
  return s3Client;
}

async function streamToBuffer(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

const drivers = {
  database: {
    async put(key, buf, _mime, client) {
      await (client || db).query('INSERT INTO file_blobs (storage_key, data) VALUES ($1, $2)', [key, buf]);
    },
    async get(key) {
      const r = await db.one('SELECT data FROM file_blobs WHERE storage_key = $1', [key]);
      return r ? r.data : null;
    },
  },
  local: {
    async put(key, buf) {
      const full = safeLocalPath(key);
      await fs.promises.mkdir(path.dirname(full), { recursive: true });
      await fs.promises.writeFile(full, buf, { mode: 0o600 });
    },
    async get(key) {
      try { return await fs.promises.readFile(safeLocalPath(key)); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    },
  },
  s3: {
    async put(key, buf, mime) {
      const { PutObjectCommand } = require('@aws-sdk/client-s3');
      await s3().send(new PutObjectCommand({
        Bucket: config.storage.s3.bucket, Key: config.storage.s3.prefix + key, Body: buf, ContentType: mime,
      }));
    },
    async get(key) {
      const { GetObjectCommand } = require('@aws-sdk/client-s3');
      try {
        const r = await s3().send(new GetObjectCommand({ Bucket: config.storage.s3.bucket, Key: config.storage.s3.prefix + key }));
        return streamToBuffer(r.Body);
      } catch (e) {
        if (e.name === 'NoSuchKey') return null;
        throw e;
      }
    },
  },
};

function safeLocalPath(key) {
  const root = path.resolve(config.storage.localDir);
  const full = path.resolve(root, key);
  if (!full.startsWith(root + path.sep)) throw new Error('Invalid storage key');
  return full;
}

function activeDriver() {
  const d = config.storage.driver;
  if (!drivers[d]) throw new Error(`Unknown STORAGE_DRIVER "${d}"`);
  if (d === 's3') {
    const c = config.storage.s3;
    if (!c.bucket || !c.accessKeyId || !c.secretAccessKey) throw new Error('S3 storage selected but S3_BUCKET / S3_ACCESS_KEY_ID / S3_SECRET_ACCESS_KEY are missing');
  }
  return d;
}

async function put(key, buf, mime, client) {
  const name = activeDriver();
  await drivers[name].put(key, buf, mime, client);
  return name;
}

async function get(driverName, key) {
  const d = drivers[driverName];
  if (!d) throw new Error(`Unknown storage driver ${driverName}`);
  return d.get(key);
}

module.exports = { put, get, activeDriver };
