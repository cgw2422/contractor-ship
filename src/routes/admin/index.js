'use strict';
const express = require('express');
const session = require('express-session');
const PgStore = require('connect-pg-simple')(session);
const { rateLimit } = require('express-rate-limit');
const config = require('../../config');
const db = require('../../db/pool');
const logger = require('../../lib/logger');
const security = require('../../lib/security');
const v = require('../../lib/validate');

const router = express.Router();

// Admin pages are private: never cached or indexed.
router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  res.set('X-Robots-Tag', 'noindex, nofollow');
  res.locals.noindex = true;
  next();
});

router.use(session({
  store: new PgStore({ pool: db.pool, tableName: 'user_sessions', pruneSessionInterval: config.isTest ? false : 60 * 15 }),
  name: config.isProd ? '__Host-cps_admin' : 'cps_admin',
  secret: config.sessionSecret,
  resave: false,
  saveUninitialized: false,
  rolling: true,
  proxy: true,
  cookie: {
    httpOnly: true,
    secure: config.isProd,
    sameSite: 'lax',
    path: '/',
    maxAge: 12 * 60 * 60 * 1000, // 12h idle timeout (rolling)
  },
}));

// View locals for admin pages
router.use((req, res, next) => {
  res.locals.csrf = security.csrfToken(req);
  res.locals.admin = null;
  res.locals.flash = req.session.flash || null;
  delete req.session.flash;
  res.locals.emailConfigured = config.emailConfigured();
  res.locals.stripeConfigured = config.stripeConfigured();
  next();
});

function flash(req, type, msg) {
  req.session.flash = { type, msg };
}

// ---------------------------------------------------------------------------
// Login / logout / first-time setup
// ---------------------------------------------------------------------------
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: config.rateLimit.loginPerWindow,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  skip: () => config.isTest && !process.env.TEST_RATE_LIMIT,
  handler: (req, res) => {
    res.status(429).render('admin/login', { title: 'Sign in', error: 'Too many sign-in attempts. Please wait 15 minutes and try again.', email: '' });
  },
});

async function adminCount() {
  return (await db.one('SELECT count(*)::int AS n FROM admins')).n;
}

router.get('/login', async (req, res, next) => {
  try {
    if (req.session.adminId) return res.redirect('/admin');
    const needsSetup = (await adminCount()) === 0;
    res.render('admin/login', { title: 'Sign in', error: null, email: '', needsSetup });
  } catch (e) { next(e); }
});

router.post('/login', loginLimiter, security.requireCsrf, async (req, res, next) => {
  try {
    const email = v.normalizeEmail(req.body.email);
    const password = String(req.body.password || '').slice(0, 200);
    const admin = email ? await db.one('SELECT * FROM admins WHERE lower(email) = $1', [email]) : null;
    const fail = (msg = 'Incorrect email or password.') => res.status(401).render('admin/login', { title: 'Sign in', error: msg, email, needsSetup: false });
    if (!admin) { await security.dummyVerify(password); return fail(); }
    if (admin.locked_until && new Date(admin.locked_until) > new Date()) {
      await security.dummyVerify(password);
      return fail('This account is temporarily locked after repeated failed sign-ins. Try again in 15 minutes.');
    }
    const ok = await security.verifyPassword(password, admin.password_hash);
    if (!ok || admin.disabled) {
      if (!ok) {
        await db.query(
          `UPDATE admins SET failed_logins = failed_logins + 1,
             locked_until = CASE WHEN failed_logins + 1 >= 8 THEN now() + interval '15 minutes' ELSE locked_until END
           WHERE id = $1`, [admin.id]);
        logger.warn('admin login failed', { admin: admin.id, ip: req.ip });
      }
      return fail();
    }
    await db.query('UPDATE admins SET failed_logins = 0, locked_until = NULL, last_login_at = now() WHERE id = $1', [admin.id]);
    const returnTo = typeof req.session.returnTo === 'string' && /^\/admin(\/[A-Za-z0-9/_\-?=&.%]*)?$/.test(req.session.returnTo) ? req.session.returnTo : '/admin';
    req.session.regenerate((err) => {
      if (err) return next(err);
      req.session.adminId = admin.id;
      req.session.loginAt = Date.now();
      req.session.sv = admin.session_version;
      req.session.csrf = security.randomToken(24);
      logger.info('admin login', { admin: admin.id });
      req.session.save(() => res.redirect(303, returnTo));
    });
  } catch (e) { next(e); }
});

router.post('/logout', security.requireCsrf, (req, res) => {
  req.session.destroy(() => {
    res.clearCookie(config.isProd ? '__Host-cps_admin' : 'cps_admin', { path: '/' });
    res.redirect(303, '/admin/login');
  });
});

// One-time web setup: only when there are NO admins AND ADMIN_SETUP_TOKEN is configured.
router.get('/setup', async (req, res, next) => {
  try {
    if ((await adminCount()) > 0) return res.redirect('/admin/login');
    res.render('admin/setup', { title: 'Create administrator', error: null, values: {}, tokenConfigured: Boolean(config.setupToken) });
  } catch (e) { next(e); }
});

router.post('/setup', loginLimiter, security.requireCsrf, async (req, res, next) => {
  try {
    if ((await adminCount()) > 0) return res.redirect('/admin/login');
    const values = { email: v.normalizeEmail(req.body.email), name: v.oneLine(req.body.name, 100) };
    const render = (error) => res.status(400).render('admin/setup', { title: 'Create administrator', error, values, tokenConfigured: Boolean(config.setupToken) });
    if (!config.setupToken) return render('Web setup is disabled. Set ADMIN_SETUP_TOKEN or use the create-admin command.');
    if (!security.safeEqual(String(req.body.setup_token || ''), config.setupToken)) return render('The setup token is incorrect.');
    if (!v.isEmail(values.email)) return render('Enter a valid email address.');
    const pw = String(req.body.password || '');
    const problems = security.passwordProblems(pw);
    if (pw !== String(req.body.password_confirm || '')) problems.push('Passwords do not match.');
    if (problems.length) return render(problems.join(' '));
    const hash = await security.hashPassword(pw);
    // Insert only if still no admins (race-safe via advisory lock)
    const created = await db.tx(async (c) => {
      await c.query('SELECT pg_advisory_xact_lock(4242)');
      const n = (await c.query('SELECT count(*)::int AS n FROM admins')).rows[0].n;
      if (n > 0) return null;
      return (await c.query('INSERT INTO admins (email, name, password_hash) VALUES ($1,$2,$3) RETURNING id', [values.email, values.name, hash])).rows[0];
    });
    if (!created) return res.redirect('/admin/login');
    logger.info('initial administrator created via web setup', { admin: created.id });
    flash(req, 'ok', 'Administrator account created. Please sign in. You can now remove ADMIN_SETUP_TOKEN.');
    res.redirect(303, '/admin/login');
  } catch (e) { next(e); }
});

// ---------------------------------------------------------------------------
// Everything below requires an authenticated administrator
// ---------------------------------------------------------------------------
async function requireAdmin(req, res, next) {
  try {
    if (!req.session.adminId) {
      if (req.method === 'GET') req.session.returnTo = req.originalUrl;
      return res.redirect(303, '/admin/login');
    }
    const admin = await db.one('SELECT id, email, name, disabled, session_version FROM admins WHERE id = $1', [req.session.adminId]);
    // Invalidate sessions for disabled accounts or after a password change.
    if (!admin || admin.disabled || admin.session_version !== req.session.sv) {
      return req.session.destroy(() => res.redirect(303, '/admin/login'));
    }
    req.admin = admin;
    res.locals.admin = admin;
    next();
  } catch (e) { next(e); }
}

router.use(requireAdmin);
router.use(security.requireCsrf);
router.use((req, res, next) => { req.flash = (t, m) => flash(req, t, m); next(); });

// Navigation badges & email status for every admin page
router.use(async (req, res, next) => {
  try {
    const r = await db.one(`SELECT
      (SELECT COALESCE(sum(unread_count),0) FROM email_threads WHERE archived_at IS NULL)::int AS unread,
      (SELECT count(*) FROM email_accounts WHERE purpose = 'transactional' AND status = 'active')::int AS tx_accounts,
      (SELECT count(*) FROM email_accounts WHERE status = 'error')::int AS account_errors`);
    res.locals.navUnread = r.unread;
    res.locals.accountErrors = r.account_errors;
    res.locals.emailConfigured = res.locals.emailConfigured || r.tx_accounts > 0;
    res.locals.isProd = config.isProd;
    next();
  } catch (e) { next(e); }
});

router.use('/', require('./dashboard'));
router.use('/today', require('./today'));
router.use('/inbox', require('./inbox'));
router.use('/prospects', require('./prospects'));
router.use('/campaigns', require('./campaigns'));
router.use('/orders', require('./orders'));
router.use('/customers', require('./customers'));
router.use('/products', require('./products'));
router.use('/suppliers', require('./suppliers'));
router.use('/financials', require('./financials'));
router.use('/reports', require('./reports'));
router.use('/settings', require('./settings'));
router.use('/files', require('./files'));

module.exports = router;
