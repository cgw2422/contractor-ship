'use strict';
const express = require('express');
const config = require('../../config');
const db = require('../../db/pool');
const money = require('../../lib/money');
const v = require('../../lib/validate');
const files = require('../../lib/files');
const security = require('../../lib/security');
const email = require('../../lib/email');
const { getSettings, saveSettings, DEFAULT_FAQ, DEFAULT_EMAIL_TEMPLATES, DEFAULT_SMS_TEMPLATES } = require('../../lib/settings');

const router = express.Router();
router.use('/', require('./email-settings'));

function envStatus() {
  return {
    baseUrl: config.baseUrl,
    email: { provider: config.emailProvider() || 'not configured', from: config.email.from || '(EMAIL_FROM not set)', configured: config.emailConfigured() },
    storage: config.storage.driver,
    stripe: { configured: config.stripeConfigured(), webhook: Boolean(config.stripe.webhookSecret) },
    uploadMaxMb: config.uploads.maxFileMb,
  };
}

router.get('/', async (req, res, next) => {
  try {
    const settings = await getSettings({ fresh: true });
    res.render('admin/settings/index', { title: 'Settings', s: settings, env: envStatus(), defaults: { faq: DEFAULT_FAQ } });
  } catch (e) { next(e); }
});

function lines(text, max = 20) {
  return String(text || '').split(/[\r\n,;]+/).map((x) => x.trim()).filter(Boolean).slice(0, max);
}

router.post('/', async (req, res, next) => {
  try {
    const b = req.body;
    const section = String(b.section || '');
    const errors = [];
    const patch = {};
    if (section === 'business') {
      patch.business_name = v.oneLine(b.business_name, 120) || 'Contractor Print Supply';
      patch.tagline = v.oneLine(b.tagline, 200);
      patch.business_email = v.normalizeEmail(b.business_email);
      patch.business_phone = b.business_phone ? v.formatPhone(b.business_phone) : '';
      const url = v.oneLine(b.website_url, 200);
      if (url) {
        const u = v.safeHttpUrl(url);
        if (!u) errors.push('Website URL must start with https://'); else patch.website_url = u.replace(/\/+$/, '');
      } else patch.website_url = '';
      patch.mailing_address = v.str(b.mailing_address, 500);
      patch.show_mailing_address = v.bool(b.show_mailing_address);
      patch.email_signature = v.oneLine(b.email_signature, 200) || 'Contractor Print Supply';
      if (patch.business_email && !v.isEmail(patch.business_email)) errors.push('Business email is not valid.');
      if (b.business_phone && !v.isPhone(b.business_phone)) errors.push('Business phone must be a 10-digit US number.');
    } else if (section === 'contact') {
      patch.public_email = v.normalizeEmail(b.public_email);
      patch.public_phone = b.public_phone ? v.formatPhone(b.public_phone) : '';
      patch.public_phone_texts = v.bool(b.public_phone_texts);
      if (patch.public_email && !v.isEmail(patch.public_email)) errors.push('Public email is not valid.');
      if (b.public_phone && !v.isPhone(b.public_phone)) errors.push('Public phone must be a 10-digit US number.');
      const social = {};
      for (const k of ['facebook', 'instagram', 'google', 'linkedin', 'youtube']) {
        const raw = v.oneLine(b[`social_${k}`], 300);
        if (!raw) { social[k] = ''; continue; }
        const u = v.normalizeUrl(raw);
        if (!u) errors.push(`${k} URL is not valid.`); else social[k] = u;
      }
      patch.social = social;
    } else if (section === 'notifications') {
      const list = lines(b.notification_recipients).map((e) => e.toLowerCase());
      const bad = list.filter((e) => !v.isEmail(e));
      if (bad.length) errors.push(`Not valid email address: ${bad.join(', ')}`);
      patch.notification_recipients = list;
    } else if (section === 'orders') {
      patch.shipping_info = v.str(b.shipping_info, 1000);
      patch.default_payment_instructions = v.str(b.default_payment_instructions, 2000);
      const goal = money.parseCents(b.annual_profit_goal);
      if (goal === null || Number.isNaN(goal) || goal < 0) errors.push('Annual gross profit goal must be a dollar amount.'); else patch.annual_profit_goal_cents = goal;
    } else if (section === 'faq') {
      const qs = [].concat(b.faq_q || []); const as = [].concat(b.faq_a || []);
      const faq = [];
      qs.forEach((q, i) => { const qq = v.oneLine(q, 300); const aa = v.str(as[i], 2000); if (qq && aa) faq.push({ q: qq, a: aa }); });
      patch.faq = b.reset_faq === '1' ? DEFAULT_FAQ : faq;
    } else if (section === 'email_templates') {
      const t = {};
      for (const key of Object.keys(DEFAULT_EMAIL_TEMPLATES)) {
        if (b.reset === key) { t[key] = { subject: DEFAULT_EMAIL_TEMPLATES[key].subject, body: DEFAULT_EMAIL_TEMPLATES[key].body }; continue; }
        const subject = v.oneLine(b[`et_${key}_subject`], 200);
        const body = v.str(b[`et_${key}_body`], 5000);
        if (subject && body) t[key] = { subject, body };
      }
      patch.email_templates = t;
    } else if (section === 'sms_templates') {
      const t = {};
      for (const key of Object.keys(DEFAULT_SMS_TEMPLATES)) {
        if (b.reset === key) { t[key] = { body: DEFAULT_SMS_TEMPLATES[key].body }; continue; }
        const body = v.str(b[`sms_${key}`], 1000);
        if (body) t[key] = { body };
      }
      patch.sms_templates = t;
    } else if (section === 'legal') {
      patch.legal_reviewed = v.bool(b.legal_reviewed);
    } else {
      errors.push('Unknown settings section.');
    }
    if (errors.length) { req.flash('error', errors.join(' ')); return res.redirect(303, `/admin/settings#${section}`); }
    await saveSettings(patch, req.admin.id);
    req.flash('ok', 'Settings saved.');
    res.redirect(303, `/admin/settings#${section}`);
  } catch (e) { next(e); }
});

// Custom logo (raster only; the built-in vector logo is used when none is set)
router.post('/logo', files.handleUpload(files.uploadMiddleware({ field: 'logo', maxFiles: 1, maxMb: 5 })), async (req, res, next) => {
  try {
    if (req.body.reset === '1') {
      await saveSettings({ site_logo_file_id: null }, req.admin.id);
      req.flash('ok', 'Logo reset to the standard Contractor Print Supply logo.');
      return res.redirect(303, '/admin/settings#logo');
    }
    const f = (req.files || [])[0];
    const r = f && files.validateFile(f, ['png', 'jpg', 'webp']);
    if (req.uploadError || !r || !r.ok) { req.flash('error', req.uploadError || (r && r.error) || 'Choose a PNG, JPG or WEBP logo.'); return res.redirect(303, '/admin/settings#logo'); }
    const row = await db.tx((c) => files.saveFile(c, { file: f, ext: r.ext, mime: r.mime, kind: 'site_asset', adminId: req.admin.id }));
    await saveSettings({ site_logo_file_id: row.id }, req.admin.id);
    req.flash('ok', 'Logo updated.');
    res.redirect(303, '/admin/settings#logo');
  } catch (e) { next(e); }
});

// Test email
router.post('/test-email', async (req, res, next) => {
  try {
    const to = v.normalizeEmail(req.body.to || req.admin.email);
    if (!v.isEmail(to)) { req.flash('error', 'Enter a valid email address.'); return res.redirect(303, '/admin/settings#notifications'); }
    const settings = await getSettings();
    const text = 'This is a test email from your Contractor Print Supply dashboard. If you received it, transactional email is working.';
    const r = await email.sendLogged({ template: 'test', dedupeKey: `test:${Date.now()}:${to}`, to, subject: 'Test email — Contractor Print Supply', text, html: email.renderHtml(text, settings, email.publicBase(settings)), adminId: req.admin.id });
    req.flash(r.row.status === 'sent' ? 'ok' : 'error', r.row.status === 'sent' ? `Test email sent to ${to}.` : `Test email ${r.row.status}: ${r.row.error}`);
    res.redirect(303, '/admin/settings#notifications');
  } catch (e) { next(e); }
});

// Notification log + retry
router.get('/notifications', async (req, res, next) => {
  try {
    const rows = await db.many(`SELECT n.*, o.request_number FROM email_notifications n LEFT JOIN orders o ON o.id = n.order_id ORDER BY n.created_at DESC LIMIT 200`);
    res.render('admin/settings/notifications', { title: 'Email log', rows, env: envStatus() });
  } catch (e) { next(e); }
});

router.post('/notifications/:id/retry', async (req, res, next) => {
  try {
    const n = await db.one('SELECT * FROM email_notifications WHERE id = $1', [req.params.id]);
    if (!n) return next();
    if (n.status === 'sent') { req.flash('warn', 'That email was already sent.'); return res.redirect(303, '/admin/settings/notifications'); }
    const row = await email.retry(n.id, async (note) => {
      const settings = await getSettings();
      if (!note.order_id) throw new Error('Cannot rebuild this message.');
      const order = await db.one('SELECT * FROM orders WHERE id = $1', [note.order_id]);
      if (note.template === 'admin_new_order') {
        const base = (config.baseUrl || settings.website_url || '').replace(/\/+$/, '');
        const text = `New order request ${order.request_number} — ${order.business_name}\n\nOpen in admin: ${base}/admin/orders/${order.id}`;
        return { subject: note.subject, text, html: email.renderHtml(text, settings, base) };
      }
      const link = await db.one('SELECT token FROM proof_links WHERE order_id = $1 AND revoked_at IS NULL ORDER BY id DESC LIMIT 1', [order.id]);
      const base = email.publicBase(settings) || `${req.protocol}://${req.get('host')}`;
      return email.renderCustomerEmail(note.template, order, { proof_link: link ? `${base}/proof/${link.token}` : '' });
    });
    req.flash(row.status === 'sent' ? 'ok' : 'error', row.status === 'sent' ? 'Email sent.' : `Email ${row.status}: ${row.error}`);
    res.redirect(303, '/admin/settings/notifications');
  } catch (e) {
    req.flash('error', e.message);
    res.redirect(303, '/admin/settings/notifications');
  }
});

// ---------------------------------------------------------------------------
// Administrators & own account
// ---------------------------------------------------------------------------
router.get('/admins', async (req, res, next) => {
  try {
    const admins = await db.many('SELECT id, email, name, disabled, last_login_at, created_at FROM admins ORDER BY id');
    res.render('admin/settings/admins', { title: 'Administrators', admins });
  } catch (e) { next(e); }
});

router.post('/admins', async (req, res, next) => {
  try {
    const em = v.normalizeEmail(req.body.email);
    const pw = String(req.body.password || '');
    const problems = security.passwordProblems(pw);
    if (!v.isEmail(em)) problems.unshift('Enter a valid email.');
    if (problems.length) { req.flash('error', problems.join(' ')); return res.redirect(303, '/admin/settings/admins'); }
    const exists = await db.one('SELECT id FROM admins WHERE lower(email) = $1', [em]);
    if (exists) { req.flash('error', 'An administrator with that email already exists.'); return res.redirect(303, '/admin/settings/admins'); }
    await db.query('INSERT INTO admins (email, name, password_hash) VALUES ($1,$2,$3)', [em, v.oneLine(req.body.name, 100), await security.hashPassword(pw)]);
    req.flash('ok', `Administrator ${em} added. Share the password securely.`);
    res.redirect(303, '/admin/settings/admins');
  } catch (e) { next(e); }
});

router.post('/admins/:id/toggle', async (req, res, next) => {
  try {
    if (String(req.params.id) === String(req.admin.id)) { req.flash('error', 'You cannot disable your own account.'); return res.redirect(303, '/admin/settings/admins'); }
    const target = await db.one('SELECT id, disabled FROM admins WHERE id = $1', [req.params.id]);
    if (!target) return next();
    if (!target.disabled) {
      const active = (await db.one('SELECT count(*)::int AS n FROM admins WHERE NOT disabled')).n;
      if (active <= 1) { req.flash('error', 'At least one active administrator is required.'); return res.redirect(303, '/admin/settings/admins'); }
    }
    await db.query('UPDATE admins SET disabled = NOT disabled, session_version = session_version + 1, updated_at = now() WHERE id = $1', [target.id]);
    req.flash('ok', target.disabled ? 'Administrator re-enabled.' : 'Administrator disabled and signed out.');
    res.redirect(303, '/admin/settings/admins');
  } catch (e) { next(e); }
});

router.post('/password', async (req, res, next) => {
  try {
    const me = await db.one('SELECT * FROM admins WHERE id = $1', [req.admin.id]);
    const ok = await security.verifyPassword(String(req.body.current_password || ''), me.password_hash);
    const pw = String(req.body.new_password || '');
    const problems = security.passwordProblems(pw);
    if (!ok) problems.unshift('Current password is incorrect.');
    if (pw !== String(req.body.confirm_password || '')) problems.push('New passwords do not match.');
    if (problems.length) { req.flash('error', problems.join(' ')); return res.redirect(303, '/admin/settings/admins'); }
    const upd = await db.one('UPDATE admins SET password_hash = $2, password_changed_at = now(), session_version = session_version + 1, updated_at = now() WHERE id = $1 RETURNING session_version', [me.id, await security.hashPassword(pw)]);
    // All other sessions are signed out (session_version changed); keep this one valid.
    req.session.sv = upd.session_version;
    req.flash('ok', 'Password changed. Other sessions have been signed out.');
    res.redirect(303, '/admin/settings/admins');
  } catch (e) { next(e); }
});

module.exports = router;
