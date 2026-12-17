'use strict';
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const helmet = require('helmet');
const compression = require('compression');
const config = require('./config');
const logger = require('./lib/logger');
const money = require('./lib/money');
const constants = require('./lib/constants');
const { getSettings } = require('./lib/settings');
const db = require('./db/pool');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');

// Content hash per static asset for cache-busting (?v=...)
const assetVersions = new Map();
function assetUrl(p) {
  if (!assetVersions.has(p)) {
    try {
      const buf = fs.readFileSync(path.join(PUBLIC_DIR, p));
      assetVersions.set(p, crypto.createHash('sha1').update(buf).digest('hex').slice(0, 10));
    } catch (_) {
      assetVersions.set(p, '0');
    }
  }
  return `${p}?v=${assetVersions.get(p)}`;
}

function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, 'views'));
  if (config.isProd) app.set('view cache', true);

  app.use(helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        'default-src': ["'self'"],
        'base-uri': ["'self'"],
        'script-src': ["'self'"],
        'style-src': ["'self'"],
        'img-src': ["'self'", 'data:', 'blob:'],
        'font-src': ["'self'"],
        'connect-src': ["'self'"],
        'frame-src': ["'self'"],
        'object-src': ["'none'"],
        'form-action': ["'self'"],
        'frame-ancestors': ["'none'"],
        ...(config.isProd ? { 'upgrade-insecure-requests': [] } : {}),
      },
    },
    crossOriginEmbedderPolicy: false,
    strictTransportSecurity: config.isProd ? { maxAge: 31536000, includeSubDomains: false } : false,
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  }));
  app.use((req, res, next) => {
    res.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    next();
  });
  app.use(compression());

  // Health check (Railway) — before anything that might touch sessions
  app.get('/healthz', async (req, res) => {
    try {
      await db.query('SELECT 1');
      res.set('Cache-Control', 'no-store').json({ status: 'ok' });
    } catch (err) {
      logger.error('health check failed', { err });
      res.status(503).json({ status: 'error' });
    }
  });

  // Request logging (skip static)
  app.use((req, res, next) => {
    const start = process.hrtime.bigint();
    res.on('finish', () => {
      const p = (req.originalUrl || '').split('?')[0];
      if (/^\/(css|js|img|fonts)\//.test(p) || p === '/healthz') return;
      const ms = Number(process.hrtime.bigint() - start) / 1e6;
      // Never log secret tokens from proof/confirmation URLs
      const safePath = p.replace(/^\/proof\/[^/]+/, '/proof/[token]').replace(/^\/order\/received\/[^/]+/, '/order/received/[token]').replace(/^\/u\/[^/]+/, '/u/[token]').replace(/^\/t\/(o|c)\/[^/]+/, '/t/$1/[token]');
      logger.info('request', { method: req.method, path: safePath, status: res.statusCode, ms: Math.round(ms), ip: req.ip });
    });
    next();
  });

  app.use(express.static(PUBLIC_DIR, {
    index: false,
    setHeaders(res, filePath) {
      if (/\.(woff2|png|jpg|webp|svg|ico)$/.test(filePath)) res.set('Cache-Control', 'public, max-age=31536000, immutable');
      else if (/\.(css|js)$/.test(filePath)) res.set('Cache-Control', 'public, max-age=31536000, immutable');
      else res.set('Cache-Control', 'public, max-age=3600');
    },
  }));

  // Stripe webhook needs the raw body — mounted before body parsers.
  app.use('/webhooks/stripe', require('./routes/stripe-webhook'));

  app.use(express.urlencoded({ extended: false, limit: '300kb', parameterLimit: 500 }));

  // Shared view helpers
  app.use(async (req, res, next) => {
    try {
      res.locals.settings = await getSettings();
    } catch (err) {
      return next(err);
    }
    res.locals.money = money;
    res.locals.c = constants;
    res.locals.assetUrl = assetUrl;
    res.locals.path = req.path;
    res.locals.baseUrl = (res.locals.settings.website_url || config.baseUrl || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
    res.locals.noindex = false;
    res.locals.fmtDate = fmtDate;
    res.locals.fmtDateTime = fmtDateTime;
    next();
  });

  app.use('/', require('./routes/unsubscribe'));
  app.use('/', require('./routes/public'));
  app.use('/proof', require('./routes/proof'));
  app.use('/admin', require('./routes/admin'));

  // 404
  app.use((req, res) => {
    res.status(404);
    res.locals.noindex = true;
    if (req.accepts('html')) return res.render('public/error', { title: 'Page not found', message: "We couldn't find that page.", status: 404 });
    res.type('text/plain').send('Not found');
  });

  // Errors
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    const status = err.status || err.statusCode || 500;
    if (status >= 500) logger.error('unhandled error', { err, path: req.path, method: req.method });
    res.status(status);
    res.locals.noindex = true;
    const message = status >= 500 ? 'Something went wrong on our end. Please try again in a moment.' : err.expose === false ? 'Request failed.' : err.message;
    if (req.accepts('html')) {
      try {
        if (!res.locals.money) {
          res.locals.money = money; res.locals.assetUrl = assetUrl; res.locals.settings = res.locals.settings || require('./lib/settings').DEFAULTS;
          res.locals.baseUrl = config.baseUrl;
        }
        return res.render('public/error', { title: status === 403 ? 'Not allowed' : 'Error', message, status });
      } catch (e) {
        return res.type('text/plain').send(message);
      }
    }
    res.type('text/plain').send(message);
  });

  return app;
}

const { TZ } = require('./lib/reports');
function fmtDate(d) {
  if (!d) return '—';
  const date = typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) ? new Date(d + 'T12:00:00Z') : new Date(d);
  return date.toLocaleDateString('en-US', { timeZone: typeof d === 'string' && d.length === 10 ? 'UTC' : TZ, month: 'short', day: 'numeric', year: 'numeric' });
}
function fmtDateTime(d) {
  if (!d) return '—';
  return new Date(d).toLocaleString('en-US', { timeZone: TZ, month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
}

module.exports = { createApp, assetUrl, fmtDate, fmtDateTime, TZ };
