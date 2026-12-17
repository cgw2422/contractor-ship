'use strict';
// Public unsubscribe (CAN-SPAM) and optional engagement tracking endpoints.
// The unsubscribe link works without login, with a single click/confirmation, and also supports
// RFC 8058 one-click POSTs from mailbox providers. Opt-outs take effect immediately.
const express = require('express');
const db = require('../db/pool');
const logger = require('../lib/logger');
const security = require('../lib/security');
const compliance = require('../lib/mail/compliance');

const router = express.Router();

router.use(['/u', '/t'], (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  res.set('X-Robots-Tag', 'noindex, nofollow');
  res.set('Referrer-Policy', 'no-referrer');
  res.locals.noindex = true;
  next();
});

function maskEmail(a) {
  const [user, domain] = String(a).split('@');
  if (!domain) return a;
  return `${user.slice(0, 2)}${'•'.repeat(Math.max(1, Math.min(6, user.length - 2)))}@${domain}`;
}

router.get('/u/:token', async (req, res, next) => {
  try {
    const t = await compliance.findUnsubscribeToken(req.params.token);
    if (!t) return res.status(404).render('public/unsubscribe', { title: 'Unsubscribe', state: 'invalid', email: '', formToken: '' });
    const sup = await compliance.findSuppression(t.address);
    res.render('public/unsubscribe', {
      title: 'Unsubscribe', state: sup ? 'done' : 'confirm', email: maskEmail(t.address), fullEmail: t.address,
      formToken: security.issueFormToken('unsub'),
    });
  } catch (e) { next(e); }
});

router.post('/u/:token', async (req, res, next) => {
  try {
    const t = await compliance.findUnsubscribeToken(req.params.token);
    if (!t) return res.status(404).render('public/unsubscribe', { title: 'Unsubscribe', state: 'invalid', email: '', formToken: '' });
    const oneClick = String((req.body && req.body['List-Unsubscribe']) || '') === 'One-Click';
    await db.tx(async (c) => {
      await compliance.suppress(c, { address: t.address, reason: 'unsubscribe', source: oneClick ? 'one-click unsubscribe' : 'unsubscribe link' });
      await c.query('UPDATE unsubscribe_tokens SET used_at = COALESCE(used_at, now()) WHERE token_hash = $1', [t.token_hash]);
    });
    logger.info('unsubscribe', { oneClick });
    if (oneClick) return res.status(200).type('text/plain').send('Unsubscribed');
    res.render('public/unsubscribe', { title: 'Unsubscribed', state: 'done', email: maskEmail(t.address), fullEmail: t.address, formToken: '' });
  } catch (e) { next(e); }
});

// ---- Optional tracking (off by default; only active when enabled in Settings) ----
const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
router.get('/t/o/:token.gif', async (req, res) => {
  if (/^[A-Za-z0-9_-]{10,64}$/.test(req.params.token)) {
    await db.query('UPDATE email_messages SET opened_at = COALESCE(opened_at, now()) WHERE tracking_token = $1', [req.params.token]).catch(() => {});
  }
  res.set({ 'Content-Type': 'image/gif', 'Content-Length': GIF.length }).end(GIF);
});

router.get('/t/c/:token', async (req, res) => {
  const url = String(req.query.u || '');
  const sig = String(req.query.s || '');
  const valid = /^[A-Za-z0-9_-]{10,64}$/.test(req.params.token) && /^https?:\/\//i.test(url)
    && security.safeEqual(sig, security.hmac(`${req.params.token}|${url}`).slice(0, 22));
  if (!valid) return res.status(400).type('text/plain').send('Invalid link');
  await db.query('UPDATE email_messages SET clicked_at = COALESCE(clicked_at, now()) WHERE tracking_token = $1', [req.params.token]).catch(() => {});
  res.redirect(302, url);
});

module.exports = router;
