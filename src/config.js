'use strict';
// Central configuration. Secrets come ONLY from environment variables.

const crypto = require('crypto');

function bool(v, def = false) {
  if (v === undefined || v === '') return def;
  return ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase());
}
function int(v, def) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : def;
}

const env = process.env.NODE_ENV || 'development';
const isProd = env === 'production';
const isTest = env === 'test';

let sessionSecret = process.env.SESSION_SECRET || '';
if (!sessionSecret) {
  if (isProd) {
    throw new Error('SESSION_SECRET must be set in production (use a long random value).');
  }
  // Development/test only: ephemeral secret.
  sessionSecret = crypto.randomBytes(32).toString('hex');
}
if (isProd && sessionSecret.length < 32) {
  throw new Error('SESSION_SECRET must be at least 32 characters.');
}

function baseUrl() {
  let u = process.env.BASE_URL || process.env.PUBLIC_URL || '';
  if (!u && process.env.RAILWAY_PUBLIC_DOMAIN) u = `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`;
  return u.replace(/\/+$/, '');
}

const config = {
  env,
  isProd,
  isTest,
  port: int(process.env.PORT, 3000),
  baseUrl: baseUrl(),
  databaseUrl: process.env.DATABASE_URL || '',
  databaseSsl: process.env.DATABASE_SSL || '', // 'require' | 'no-verify' | '' (auto)
  sessionSecret,
  trustProxy: process.env.TRUST_PROXY !== undefined ? int(process.env.TRUST_PROXY, 1) : 1,
  logLevel: process.env.LOG_LEVEL || (isTest ? 'silent' : 'info'),
  setupToken: process.env.ADMIN_SETUP_TOKEN || '',
  uploads: {
    maxFileMb: int(process.env.UPLOAD_MAX_MB, 15),
    maxFiles: int(process.env.UPLOAD_MAX_FILES, 5),
    proofMaxMb: int(process.env.PROOF_MAX_MB, 25),
  },
  storage: {
    driver: (process.env.STORAGE_DRIVER || 'database').toLowerCase(), // database | s3 | local
    localDir: process.env.STORAGE_LOCAL_DIR || './storage',
    s3: {
      bucket: process.env.S3_BUCKET || '',
      region: process.env.S3_REGION || 'auto',
      endpoint: process.env.S3_ENDPOINT || '',
      accessKeyId: process.env.S3_ACCESS_KEY_ID || '',
      secretAccessKey: process.env.S3_SECRET_ACCESS_KEY || '',
      forcePathStyle: bool(process.env.S3_FORCE_PATH_STYLE, true),
      prefix: process.env.S3_PREFIX || 'cps/',
    },
  },
  email: {
    provider: (process.env.EMAIL_PROVIDER || '').toLowerCase(), // smtp | resend | postmark | '' (auto)
    from: process.env.EMAIL_FROM || '',
    replyTo: process.env.EMAIL_REPLY_TO || '',
    smtp: {
      host: process.env.SMTP_HOST || '',
      port: int(process.env.SMTP_PORT, 587),
      secure: bool(process.env.SMTP_SECURE, false),
      user: process.env.SMTP_USER || '',
      pass: process.env.SMTP_PASS || '',
    },
    resendApiKey: process.env.RESEND_API_KEY || '',
    postmarkToken: process.env.POSTMARK_SERVER_TOKEN || '',
  },
  stripe: {
    secretKey: process.env.STRIPE_SECRET_KEY || '',
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET || '',
  },
  rateLimit: {
    orderPerWindow: int(process.env.RATE_LIMIT_ORDERS, 6),
    orderWindowMin: int(process.env.RATE_LIMIT_ORDERS_WINDOW_MIN, 15),
    loginPerWindow: int(process.env.RATE_LIMIT_LOGIN, 10),
  },
  minFormSeconds: int(process.env.MIN_FORM_SECONDS, isTest ? 0 : 3),
};

config.emailConfigured = () => {
  const e = config.email;
  if (!e.from) return false;
  const p = emailProvider();
  return Boolean(p);
};

function emailProvider() {
  const e = config.email;
  if (e.provider === 'smtp') return e.smtp.host ? 'smtp' : '';
  if (e.provider === 'resend') return e.resendApiKey ? 'resend' : '';
  if (e.provider === 'postmark') return e.postmarkToken ? 'postmark' : '';
  if (e.provider === 'log') return 'log';
  if (e.resendApiKey) return 'resend';
  if (e.postmarkToken) return 'postmark';
  if (e.smtp.host) return 'smtp';
  return '';
}
config.emailProvider = emailProvider;
config.stripeConfigured = () => Boolean(config.stripe.secretKey);

module.exports = config;
