'use strict';
// Settings → Email accounts, Outreach & compliance, Suppression list, Send log.
const express = require('express');
const dns = require('dns').promises;
const config = require('../../config');
const db = require('../../db/pool');
const logger = require('../../lib/logger');
const v = require('../../lib/validate');
const security = require('../../lib/security');
const secretbox = require('../../lib/secretbox');
const { toCsv } = require('../../lib/csv');
const { getSettings, saveSettings } = require('../../lib/settings');
const C = require('../../lib/constants');
const accounts = require('../../lib/mail/accounts');
const oauth = require('../../lib/mail/oauth');
const sync = require('../../lib/mail/sync');
const compliance = require('../../lib/mail/compliance');
const outreach = require('../../lib/outreach');
const tz = require('../../lib/tz');

const router = express.Router();

function baseUrl(req) {
  return (config.baseUrl || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
}
function redirectUri(req, provider) {
  return `${baseUrl(req)}/admin/settings/email-accounts/oauth/${provider}/callback`;
}

// ---------------------------------------------------------------------------
// Email accounts
// ---------------------------------------------------------------------------
router.get('/email-accounts', async (req, res, next) => {
  try {
    const list = await accounts.list();
    const usage = {};
    for (const a of list) usage[a.id] = await accounts.sentLast24h(a.id);
    res.render('admin/settings/email-accounts', {
      title: 'Email accounts', list, usage, accounts, oauthReady: { gmail: oauth.configured('gmail'), microsoft: oauth.configured('microsoft') },
      mockAllowed: accounts.mockAllowed(), dedicatedKey: secretbox.usingDedicatedKey(), redirect: { gmail: redirectUri(req, 'gmail'), microsoft: redirectUri(req, 'microsoft') },
    });
  } catch (e) { next(e); }
});

function blankAccount(provider) {
  const preset = accounts.PRESETS[provider] || {};
  return {
    id: null, provider, auth_type: provider === 'mock' ? 'none' : (provider === 'smtp' ? 'password' : (oauth.configured(provider) ? 'oauth' : 'password')),
    email: '', from_name: '', signature: '', purpose: 'outreach', status: 'active', daily_limit: 30, min_interval_seconds: 90,
    send_days: [1, 2, 3, 4, 5], send_start_hour: 8, send_end_hour: 17, smtp_host: preset.smtp_host || '', smtp_port: preset.smtp_port || 587,
    smtp_secure: Boolean(preset.smtp_secure), imap_host: preset.imap_host || '', imap_port: preset.imap_port || 993, imap_secure: preset.imap_secure !== false,
    username: '', sync_enabled: provider !== 'smtp' || true, imap_mailbox: 'INBOX',
  };
}

function renderAccount(res, a, { errors = {}, status = 200 } = {}) {
  res.status(status).render('admin/settings/email-account', {
    title: a.id ? `Email account — ${a.email}` : 'Connect an email account', a, errors, accounts, oauthReady: oauth.configured(a.provider),
    weekdays: tz.WEEKDAYS, purposes: C.ACCOUNT_PURPOSES, tzName: tz.TZ,
  });
}

router.get('/email-accounts/new', (req, res) => {
  const provider = accounts.PRESETS[req.query.provider] ? req.query.provider : 'smtp';
  if (provider === 'mock' && !accounts.mockAllowed()) return res.redirect(303, '/admin/settings/email-accounts');
  renderAccount(res, blankAccount(provider));
});

function readAccountForm(b, existing) {
  const provider = existing ? existing.provider : (accounts.PRESETS[b.provider] ? b.provider : 'smtp');
  const days = [].concat(b.send_days || []).map((d) => parseInt(d, 10)).filter((d) => d >= 0 && d <= 6);
  const a = {
    ...(existing || blankAccount(provider)),
    provider,
    auth_type: existing ? existing.auth_type : (provider === 'mock' ? 'none' : (b.auth_type === 'oauth' ? 'oauth' : 'password')),
    email: existing && existing.auth_type === 'oauth' ? existing.email : v.normalizeEmail(b.email),
    from_name: v.oneLine(b.from_name, 100),
    signature: v.str(b.signature, 2000),
    purpose: C.ACCOUNT_PURPOSES[b.purpose] ? b.purpose : 'general',
    daily_limit: Math.max(0, Math.min(10000, v.intOr(b.daily_limit, 30))),
    min_interval_seconds: Math.max(0, Math.min(3600, v.intOr(b.min_interval_seconds, 90))),
    send_days: days,
    send_start_hour: Math.max(0, Math.min(23, v.intOr(b.send_start_hour, 8))),
    send_end_hour: Math.max(1, Math.min(24, v.intOr(b.send_end_hour, 17))),
    sync_enabled: v.bool(b.sync_enabled),
    imap_mailbox: v.oneLine(b.imap_mailbox, 100) || 'INBOX',
  };
  if (provider === 'smtp' || (provider !== 'mock' && a.auth_type === 'password')) {
    a.smtp_host = v.oneLine(b.smtp_host, 200) || a.smtp_host;
    a.smtp_port = v.intOr(b.smtp_port, a.smtp_port || 587);
    a.smtp_secure = v.bool(b.smtp_secure);
    a.imap_host = v.oneLine(b.imap_host, 200);
    a.imap_port = v.intOr(b.imap_port, 993);
    a.imap_secure = v.bool(b.imap_secure);
    a.username = v.oneLine(b.username, 200);
  }
  const errors = {};
  if (!v.isEmail(a.email) && a.auth_type !== 'oauth') errors.email = 'Enter the account’s email address.';
  if (!a.from_name) errors.from_name = 'Enter an accurate sender name (e.g. Cody at Contractor Print Supply).';
  if (!a.send_days.length) errors.send_days = 'Choose at least one sending day.';
  if (a.send_end_hour <= a.send_start_hour) errors.send_end_hour = 'End hour must be after start hour.';
  if (a.provider !== 'mock' && a.auth_type === 'password' && !a.smtp_host) errors.smtp_host = 'SMTP server is required.';
  if (a.purpose === 'outreach' && a.daily_limit > accounts.OUTREACH_DAILY_CAP) errors.daily_limit = `Outreach accounts are capped at ${accounts.OUTREACH_DAILY_CAP} per day (we recommend ${accounts.OUTREACH_RECOMMENDED} or fewer).`;
  return { a, errors };
}

async function separationError(a) {
  // Transactional and outreach mail must use different mailboxes/addresses.
  const other = await db.one('SELECT id, purpose FROM email_accounts WHERE email_norm = $1 AND id IS DISTINCT FROM $2', [a.email.toLowerCase(), a.id || null]);
  if (other) return 'This email address is already connected.';
  return null;
}

router.post('/email-accounts', async (req, res, next) => {
  try {
    const { a, errors } = readAccountForm(req.body, null);
    if (a.provider === 'mock' && !accounts.mockAllowed()) return res.redirect(303, '/admin/settings/email-accounts');
    if (a.auth_type === 'oauth') {
      delete errors.email;
      if (Object.keys(errors).length) return renderAccount(res, a, { errors, status: 422 });
      if (!oauth.configured(a.provider)) return renderAccount(res, a, { errors: { form: 'OAuth is not configured for this provider. See the setup notes, or use an app password.' }, status: 422 });
      const state = security.randomToken(24);
      req.session.oauthPending = { state, provider: a.provider, account: a, at: Date.now() };
      return req.session.save(() => res.redirect(303, oauth.authorizationUrl(a.provider, { state, redirectUri: redirectUri(req, a.provider), loginHint: v.isEmail(v.normalizeEmail(req.body.email)) ? v.normalizeEmail(req.body.email) : '' })));
    }
    const sep = v.isEmail(a.email) ? await separationError(a) : null;
    if (sep) errors.email = sep;
    const password = String(req.body.password || '');
    if (a.auth_type === 'password' && !password) errors.password = 'Enter the password or app password.';
    if (Object.keys(errors).length) return renderAccount(res, a, { errors, status: 422 });
    const row = await db.one(
      `INSERT INTO email_accounts (provider, auth_type, email, from_name, signature, purpose, daily_limit, min_interval_seconds, send_days, send_start_hour, send_end_hour,
         smtp_host, smtp_port, smtp_secure, imap_host, imap_port, imap_secure, username, credentials_enc, sync_enabled, imap_mailbox, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22) RETURNING *`,
      [a.provider, a.auth_type, a.email, a.from_name, a.signature, a.purpose, a.daily_limit, a.min_interval_seconds, a.send_days, a.send_start_hour, a.send_end_hour,
        a.smtp_host, a.smtp_port, a.smtp_secure, a.imap_host, a.imap_port, a.imap_secure, a.username, a.auth_type === 'password' ? secretbox.encrypt({ password }) : '',
        a.sync_enabled && (a.provider === 'mock' || Boolean(a.imap_host)), a.imap_mailbox, req.admin.id]
    );
    logger.info('email account connected', { account: row.id, provider: row.provider, admin: req.admin.id });
    const t = await accounts.testConnection(row);
    req.flash(t.ok ? 'ok' : 'warn', t.ok ? `Account connected. ${t.message}` : `Account saved, but the connection test failed: ${t.message}`);
    res.redirect(303, `/admin/settings/email-accounts/${row.id}`);
  } catch (e) { next(e); }
});

router.get('/email-accounts/oauth/:provider/callback', async (req, res, next) => {
  try {
    const pending = req.session.oauthPending;
    delete req.session.oauthPending;
    const provider = req.params.provider;
    if (!pending || pending.provider !== provider || !req.query.state || !security.safeEqual(String(req.query.state), pending.state) || Date.now() - pending.at > 15 * 60000) {
      req.flash('error', 'The sign-in session expired or did not match. Please try connecting again.');
      return res.redirect(303, '/admin/settings/email-accounts');
    }
    if (req.query.error) {
      req.flash('error', `Sign-in was cancelled or denied: ${v.oneLine(req.query.error_description || req.query.error, 200)}`);
      return res.redirect(303, '/admin/settings/email-accounts');
    }
    const result = await oauth.exchangeCode(provider, String(req.query.code || ''), redirectUri(req, provider));
    if (!v.isEmail(result.email)) throw new Error('The provider did not return an email address.');
    if (!result.tokens.refresh_token) throw new Error('No refresh token was returned. Remove the app’s access in your account settings and connect again.');
    const a = pending.account;
    const preset = accounts.PRESETS[provider];
    const existing = await db.one('SELECT * FROM email_accounts WHERE email_norm = $1', [result.email]);
    let row;
    if (existing && pending.reconnectId && Number(pending.reconnectId) === existing.id) {
      row = await db.one(`UPDATE email_accounts SET credentials_enc = $2, auth_type = 'oauth', status = 'active', last_error = '', updated_at = now() WHERE id = $1 RETURNING *`, [existing.id, secretbox.encrypt(result.tokens)]);
    } else if (existing) {
      req.flash('error', `${result.email} is already connected.`);
      return res.redirect(303, `/admin/settings/email-accounts/${existing.id}`);
    } else {
      row = await db.one(
        `INSERT INTO email_accounts (provider, auth_type, email, from_name, signature, purpose, daily_limit, min_interval_seconds, send_days, send_start_hour, send_end_hour,
           smtp_host, smtp_port, smtp_secure, imap_host, imap_port, imap_secure, username, credentials_enc, sync_enabled, imap_mailbox, created_by)
         VALUES ($1,'oauth',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$2,$17,$18,'INBOX',$19) RETURNING *`,
        [provider, result.email, a.from_name || result.name, a.signature, a.purpose, a.daily_limit, a.min_interval_seconds, a.send_days, a.send_start_hour, a.send_end_hour,
          preset.smtp_host, preset.smtp_port, preset.smtp_secure, preset.imap_host, preset.imap_port, preset.imap_secure, secretbox.encrypt(result.tokens), a.sync_enabled !== false, req.admin.id]
      );
    }
    logger.info('email account connected via oauth', { account: row.id, provider });
    const t = await accounts.testConnection(row);
    req.flash(t.ok ? 'ok' : 'warn', t.ok ? `${row.email} connected. ${t.message}` : `${row.email} connected, but the connection test failed: ${t.message}`);
    res.redirect(303, `/admin/settings/email-accounts/${row.id}`);
  } catch (e) {
    logger.warn('oauth connection failed', { err: e.message });
    req.flash('error', `Could not connect the account: ${e.message}`);
    res.redirect(303, '/admin/settings/email-accounts');
  }
});

async function loadAccount(req, res) {
  if (!/^\d+$/.test(req.params.id)) return null;
  return accounts.get(req.params.id);
}

router.get('/email-accounts/:id', async (req, res, next) => {
  try {
    const a = await loadAccount(req, res);
    if (!a) return next();
    const used = await accounts.sentLast24h(a.id);
    const queued = await db.one(`SELECT count(*)::int AS n FROM email_messages WHERE account_id = $1 AND status IN ('queued','scheduled')`, [a.id]);
    res.locals.used = used; res.locals.queued = queued.n;
    renderAccount(res, a);
  } catch (e) { next(e); }
});

router.post('/email-accounts/:id', async (req, res, next) => {
  try {
    const existing = await loadAccount(req, res);
    if (!existing) return next();
    const { a, errors } = readAccountForm(req.body, existing);
    const sep = a.email !== existing.email && v.isEmail(a.email) ? await separationError(a) : null;
    if (sep) errors.email = sep;
    if (Object.keys(errors).length) { res.locals.used = 0; res.locals.queued = 0; return renderAccount(res, a, { errors, status: 422 }); }
    await db.query(
      `UPDATE email_accounts SET email = $2, from_name = $3, signature = $4, purpose = $5, daily_limit = $6, min_interval_seconds = $7, send_days = $8,
         send_start_hour = $9, send_end_hour = $10, smtp_host = $11, smtp_port = $12, smtp_secure = $13, imap_host = $14, imap_port = $15, imap_secure = $16,
         username = $17, sync_enabled = $18, imap_mailbox = $19, updated_at = now() WHERE id = $1`,
      [a.id, a.email, a.from_name, a.signature, a.purpose, a.daily_limit, a.min_interval_seconds, a.send_days, a.send_start_hour, a.send_end_hour,
        a.smtp_host, a.smtp_port, a.smtp_secure, a.imap_host, a.imap_port, a.imap_secure, a.username, a.sync_enabled && (a.provider === 'mock' || Boolean(a.imap_host)), a.imap_mailbox]
    );
    const password = String(req.body.password || '');
    if (password && a.auth_type === 'password') await accounts.saveCredentials(a.id, { password });
    req.flash('ok', password ? 'Account updated and the new password saved (encrypted).' : 'Account updated.');
    res.redirect(303, `/admin/settings/email-accounts/${a.id}`);
  } catch (e) { next(e); }
});

router.post('/email-accounts/:id/test', async (req, res, next) => {
  try {
    const a = await loadAccount(req, res);
    if (!a) return next();
    const t = await accounts.testConnection(a);
    req.flash(t.ok ? 'ok' : 'error', t.message);
    res.redirect(303, `/admin/settings/email-accounts/${a.id}`);
  } catch (e) { next(e); }
});

router.post('/email-accounts/:id/sync', async (req, res, next) => {
  try {
    const a = await loadAccount(req, res);
    if (!a) return next();
    const r = await sync.syncAccount(a.id);
    req.flash(r.ok ? 'ok' : r.skipped ? 'warn' : 'error', r.ok ? `Inbox synchronized — ${r.fetched} new message(s).` : r.skipped ? r.reason : `Sync failed: ${r.error}`);
    res.redirect(303, req.body.return_to === 'inbox' ? '/admin/inbox' : `/admin/settings/email-accounts/${a.id}`);
  } catch (e) { next(e); }
});

router.post('/email-accounts/:id/status', async (req, res, next) => {
  try {
    const a = await loadAccount(req, res);
    if (!a) return next();
    const status = req.body.status === 'paused' ? 'paused' : 'active';
    await db.query(`UPDATE email_accounts SET status = $2, last_error = CASE WHEN $2 = 'active' THEN '' ELSE last_error END, updated_at = now() WHERE id = $1`, [a.id, status]);
    await compliance.logEvent(db, { accountId: a.id, event: status === 'paused' ? 'paused' : 'resumed', detail: `Account ${a.email} ${status === 'paused' ? 'paused' : 'resumed'}`, adminId: req.admin.id });
    req.flash('ok', status === 'paused' ? 'Account paused — nothing will be sent from it until resumed.' : 'Account resumed.');
    res.redirect(303, `/admin/settings/email-accounts/${a.id}`);
  } catch (e) { next(e); }
});

router.post('/email-accounts/:id/reconnect', async (req, res, next) => {
  try {
    const a = await loadAccount(req, res);
    if (!a || a.auth_type !== 'oauth') return next();
    if (!oauth.configured(a.provider)) { req.flash('error', 'OAuth is not configured on the server.'); return res.redirect(303, `/admin/settings/email-accounts/${a.id}`); }
    const state = security.randomToken(24);
    req.session.oauthPending = { state, provider: a.provider, account: a, reconnectId: a.id, at: Date.now() };
    req.session.save(() => res.redirect(303, oauth.authorizationUrl(a.provider, { state, redirectUri: redirectUri(req, a.provider), loginHint: a.email })));
  } catch (e) { next(e); }
});

router.post('/email-accounts/:id/delete', async (req, res, next) => {
  try {
    const a = await loadAccount(req, res);
    if (!a) return next();
    await db.tx(async (c) => {
      await c.query(`UPDATE email_messages SET status = 'cancelled', last_error = 'Sending account removed' WHERE account_id = $1 AND status IN ('queued','scheduled')`, [a.id]);
      await c.query('DELETE FROM email_accounts WHERE id = $1', [a.id]);
      await compliance.logEvent(c, { event: 'account_removed', detail: `Disconnected ${a.email}; stored credentials deleted.`, adminId: req.admin.id });
    });
    req.flash('ok', `${a.email} disconnected and its stored credentials deleted. Existing conversations are kept.`);
    res.redirect(303, '/admin/settings/email-accounts');
  } catch (e) { next(e); }
});

// ---------------------------------------------------------------------------
// Outreach & compliance
// ---------------------------------------------------------------------------
async function renderOutreach(res, extra = {}) {
  const s = await getSettings({ fresh: true });
  const readiness = await compliance.outreachReadiness();
  const domains = (await db.many(`SELECT DISTINCT split_part(email_norm, '@', 2) AS d FROM email_accounts`)).map((r) => r.d).filter(Boolean);
  res.render('admin/settings/outreach', { title: 'Outreach & compliance', s, readiness, domains, dnsResults: null, ...extra });
}

router.get('/outreach', (req, res, next) => renderOutreach(res).catch(next));

router.post('/outreach', async (req, res, next) => {
  try {
    const b = req.body;
    const lines = (t, max) => [...new Set(String(t || '').split(/[\r\n]+/).map((x) => v.oneLine(x, 80)).filter(Boolean))].slice(0, max);
    const dollars = (x) => Math.max(0, Math.round(parseFloat(String(x || '0').replace(/[$,\s]/g, '')) * 100) || 0);
    const patch = {
      outreach_legal_name: v.oneLine(b.outreach_legal_name, 150),
      outreach_identification: v.str(b.outreach_identification, 300),
      mailing_address: v.str(b.mailing_address, 300),
      outreach_track_opens: v.bool(b.outreach_track_opens),
      outreach_track_clicks: v.bool(b.outreach_track_clicks),
      outreach_detect_opt_out: v.bool(b.outreach_detect_opt_out),
      prospect_industries: lines(b.prospect_industries, 60),
      lead_sources: lines(b.lead_sources, 40),
      daily_goals: {
        prospects_added: Math.max(0, v.intOr(b.goal_prospects_added, 50)),
        initial_contacts: Math.max(0, v.intOr(b.goal_initial_contacts, 25)),
        conversations: Math.max(0, v.intOr(b.goal_conversations, 5)),
        gross_profit_cents: dollars(b.goal_gross_profit),
      },
    };
    if (!patch.prospect_industries.length) patch.prospect_industries = C.DEFAULT_INDUSTRIES;
    if (patch.mailing_address && !compliance.plausibleMailingAddress(patch.mailing_address)) {
      req.flash('error', 'Enter a complete physical mailing address (street or P.O. box, city, state and ZIP).');
      return res.redirect(303, '/admin/settings/outreach');
    }
    await saveSettings(patch, req.admin.id);
    req.flash('ok', 'Outreach settings saved.');
    res.redirect(303, '/admin/settings/outreach');
  } catch (e) { next(e); }
});

router.post('/outreach/pause-all', async (req, res, next) => {
  try {
    const r = await outreach.pauseAllOutreach(req.admin.id);
    req.flash('ok', `All outreach paused immediately (${r.campaigns} campaign(s) paused, ${r.messages} queued email(s) pulled back).`);
    res.redirect(303, req.body.return_to === 'campaigns' ? '/admin/campaigns' : '/admin/settings/outreach');
  } catch (e) { next(e); }
});

router.post('/outreach/resume', async (req, res, next) => {
  try {
    await saveSettings({ outreach_global_pause: false }, req.admin.id);
    await compliance.logEvent(db, { event: 'resumed', detail: 'Global outreach pause lifted (campaigns stay paused until resumed individually)', adminId: req.admin.id });
    req.flash('ok', 'Outreach un-paused. Paused campaigns stay paused until you resume them individually.');
    res.redirect(303, '/admin/settings/outreach');
  } catch (e) { next(e); }
});

async function txt(name) {
  try {
    const r = await Promise.race([dns.resolveTxt(name), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 4000))]);
    return r.map((parts) => parts.join(''));
  } catch (_) { return []; }
}

router.post('/outreach/dns-check', async (req, res, next) => {
  try {
    const domain = v.oneLine(req.body.domain, 200).toLowerCase().replace(/^@/, '');
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) { req.flash('error', 'Enter a domain like contractorprintsupply.com'); return res.redirect(303, '/admin/settings/outreach#deliverability'); }
    const root = await txt(domain);
    const spf = root.filter((r) => /^v=spf1/i.test(r));
    const dmarc = (await txt(`_dmarc.${domain}`)).filter((r) => /^v=DMARC1/i.test(r));
    const selectors = ['google', 'selector1', 'selector2', 'default', 'k1', 's1', 's2', 'resend', 'pm', 'mail', 'dkim'];
    const dkim = [];
    for (const sel of selectors) {
      const r = (await txt(`${sel}._domainkey.${domain}`)).filter((x) => /v=DKIM1|p=/i.test(x));
      if (r.length) dkim.push(sel);
    }
    const dnsResults = {
      domain, spf, dmarc, dkim,
      notes: [
        spf.length > 1 ? 'More than one SPF record found — merge them into a single v=spf1 record.' : '',
        !spf.length ? 'No SPF record found.' : '',
        !dmarc.length ? 'No DMARC record found.' : (/p=none/i.test(dmarc[0]) ? 'DMARC is in monitoring mode (p=none). Move to p=quarantine once reports look clean.' : ''),
        !dkim.length ? 'No DKIM key found at common selectors. Your provider shows the exact selector to publish (Google: google._domainkey, Microsoft: selector1/selector2).' : '',
      ].filter(Boolean),
    };
    await renderOutreach(res, { dnsResults });
  } catch (e) { next(e); }
});

// ---------------------------------------------------------------------------
// Suppression list (global do-not-contact)
// ---------------------------------------------------------------------------
router.get('/suppressions', async (req, res, next) => {
  try {
    const q = v.oneLine(req.query.q, 100).toLowerCase();
    const reason = C.SUPPRESSION_REASONS[req.query.reason] ? req.query.reason : '';
    const params = []; const where = ['TRUE'];
    if (q) { params.push(`%${q}%`); where.push(`address LIKE $${params.length}`); }
    if (reason) { params.push(reason); where.push(`reason = $${params.length}`); }
    const rows = await db.many(`SELECT s.*, a.name AS admin_name FROM suppressions s LEFT JOIN admins a ON a.id = s.created_by WHERE ${where.join(' AND ')} ORDER BY s.created_at DESC LIMIT 500`, params);
    if (req.query.format === 'csv') {
      res.set('Content-Type', 'text/csv; charset=utf-8').set('Content-Disposition', 'attachment; filename="suppression-list.csv"');
      return res.send('\uFEFF' + toCsv([['Address', 'Reason', 'Source', 'Note', 'Added'], ...rows.map((r) => [r.address, r.reason, r.source, r.note, new Date(r.created_at).toISOString()])]));
    }
    const counts = await db.many('SELECT reason, count(*)::int AS n FROM suppressions GROUP BY reason');
    res.render('admin/settings/suppressions', { title: 'Suppression list', rows, q, reason, counts });
  } catch (e) { next(e); }
});

router.post('/suppressions', async (req, res, next) => {
  try {
    const entries = String(req.body.addresses || '').split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean).slice(0, 500);
    const reason = ['manual', 'do_not_contact', 'complaint', 'bounce', 'unsubscribe'].includes(req.body.reason) ? req.body.reason : 'manual';
    let added = 0; const bad = [];
    await db.tx(async (c) => {
      for (const e of entries) {
        try {
          const r = await compliance.suppress(c, { address: e, reason, source: 'admin', note: v.oneLine(req.body.note, 300), adminId: req.admin.id });
          if (r.added) added++;
        } catch (err) { bad.push(e); }
      }
    });
    req.flash(bad.length ? 'warn' : 'ok', `${added} address(es) added to the suppression list.${bad.length ? ` Skipped invalid: ${bad.slice(0, 10).join(', ')}` : ''}`);
    res.redirect(303, '/admin/settings/suppressions');
  } catch (e) { next(e); }
});

router.post('/suppressions/:id/delete', async (req, res, next) => {
  try {
    if (!/^\d+$/.test(req.params.id)) return next();
    const r = await db.tx((c) => compliance.unsuppress(c, req.params.id, req.admin.id));
    req.flash(r ? 'ok' : 'error', r ? `${r.address} removed from the suppression list. Only do this if they asked to hear from you again.` : 'Entry not found.');
    res.redirect(303, '/admin/settings/suppressions');
  } catch (e) { next(e); }
});

// ---------------------------------------------------------------------------
// Email audit log
// ---------------------------------------------------------------------------
router.get('/email-log', async (req, res, next) => {
  try {
    const page = Math.max(1, v.intOr(req.query.page, 1));
    const q = v.oneLine(req.query.q, 100);
    const event = v.oneLine(req.query.event, 30);
    const params = []; const where = ['TRUE'];
    if (q) { params.push(`%${q.toLowerCase()}%`); where.push(`(lower(l.recipient) LIKE $${params.length} OR lower(l.detail) LIKE $${params.length})`); }
    if (event) { params.push(event); where.push(`l.event = $${params.length}`); }
    params.push(100, (page - 1) * 100);
    const rows = await db.many(
      `SELECT l.*, a.email AS account_email, ad.name AS admin_name, c.name AS campaign_name, m.thread_id
       FROM email_send_log l LEFT JOIN email_accounts a ON a.id = l.account_id LEFT JOIN admins ad ON ad.id = l.admin_id
       LEFT JOIN campaigns c ON c.id = l.campaign_id LEFT JOIN email_messages m ON m.id = l.message_id
       WHERE ${where.join(' AND ')} ORDER BY l.id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params
    );
    const events = (await db.many('SELECT DISTINCT event FROM email_send_log ORDER BY event')).map((r) => r.event);
    res.render('admin/settings/email-log', { title: 'Email send log', rows, q, event, events, page });
  } catch (e) { next(e); }
});

module.exports = router;
