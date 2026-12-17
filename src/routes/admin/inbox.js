'use strict';
// Unified inbox: threads across all connected accounts, compose/reply/forward/archive, drafts & scheduled.
const express = require('express');
const db = require('../../db/pool');
const v = require('../../lib/validate');
const accounts = require('../../lib/mail/accounts');
const outbox = require('../../lib/mail/outbox');
const store = require('../../lib/mail/store');
const compliance = require('../../lib/mail/compliance');
const sync = require('../../lib/mail/sync');
const H = require('./_crm');

const router = express.Router();
const PAGE = 40;
const FOLDERS = { inbox: 'Inbox', unread: 'Unread', sent: 'Sent', drafts: 'Drafts', scheduled: 'Scheduled & outbox', archive: 'Archive' };

async function sendableAccounts() {
  return db.many(`SELECT * FROM email_accounts ORDER BY CASE purpose WHEN 'general' THEN 0 WHEN 'outreach' THEN 1 ELSE 2 END, email`);
}

function likeTerm(s) { return `%${s.replace(/[\\%_]/g, (m) => '\\' + m)}%`; }

router.get('/', async (req, res, next) => {
  try {
    const folder = FOLDERS[req.query.folder] ? req.query.folder : 'inbox';
    const q = v.oneLine(req.query.q, 100);
    const accountId = H.isId(req.query.account) ? req.query.account : '';
    const page = Math.max(1, v.intOr(req.query.page, 1));
    const params = []; const where = [];
    if (accountId) { params.push(accountId); where.push(`t.account_id = $${params.length}`); }
    let rows; let total;
    if (folder === 'drafts' || folder === 'scheduled') {
      const mw = folder === 'drafts' ? [`m.status = 'draft'`] : [`m.status IN ('scheduled','queued','sending','failed')`, `m.direction = 'out'`];
      if (accountId) { mw.push(`m.account_id = $1`); }
      if (q) { params.push(likeTerm(q)); mw.push(`(m.subject ILIKE $${params.length} OR m.to_addresses ILIKE $${params.length} OR m.body_text ILIKE $${params.length})`); }
      const w = mw.join(' AND ');
      total = (await db.one(`SELECT count(*)::int AS n FROM email_messages m WHERE ${w}`, params)).n;
      rows = await db.many(
        `SELECT m.*, a.email AS account_email, p.business_name AS prospect_name, cu.business_name AS customer_name, cp.name AS campaign_name
         FROM email_messages m LEFT JOIN email_accounts a ON a.id = m.account_id LEFT JOIN prospects p ON p.id = m.prospect_id
         LEFT JOIN customers cu ON cu.id = m.customer_id LEFT JOIN campaigns cp ON cp.id = m.campaign_id
         WHERE ${w} ORDER BY COALESCE(m.scheduled_at, m.updated_at) ${folder === 'drafts' ? 'DESC' : 'ASC'} LIMIT ${PAGE} OFFSET ${(page - 1) * PAGE}`, params);
    } else {
      if (folder === 'inbox') where.push('t.archived_at IS NULL', 't.has_inbound');
      if (folder === 'unread') where.push('t.unread_count > 0');
      if (folder === 'archive') where.push('t.archived_at IS NOT NULL');
      if (folder === 'sent') where.push(`EXISTS (SELECT 1 FROM email_messages s WHERE s.thread_id = t.id AND s.direction = 'out' AND s.status = 'sent')`);
      if (q) {
        params.push(likeTerm(q));
        const p = `$${params.length}`;
        where.push(`(t.subject ILIKE ${p} OR array_to_string(t.participants, ' ') ILIKE ${p} OR EXISTS (SELECT 1 FROM email_messages s WHERE s.thread_id = t.id AND (s.body_text ILIKE ${p} OR s.from_name ILIKE ${p})) OR EXISTS (SELECT 1 FROM prospects pp WHERE pp.id = t.prospect_id AND pp.business_name ILIKE ${p}) OR EXISTS (SELECT 1 FROM customers cc WHERE cc.id = t.customer_id AND cc.business_name ILIKE ${p}))`);
      }
      where.push('t.message_count > 0');
      const w = where.join(' AND ');
      total = (await db.one(`SELECT count(*)::int AS n FROM email_threads t WHERE ${w}`, params)).n;
      rows = await db.many(
        `SELECT t.*, a.email AS account_email, p.business_name AS prospect_name, p.stage AS prospect_stage, cu.business_name AS customer_name, o.request_number,
           (SELECT row_to_json(x) FROM (SELECT m.from_name, m.from_address, m.snippet, m.direction, m.kind,
              (SELECT count(*) FROM email_attachments ea WHERE ea.message_id = m.id)::int AS atts
            FROM email_messages m WHERE m.thread_id = t.id AND m.status IN ('sent','received','sending') ORDER BY COALESCE(m.sent_at, m.received_at) DESC LIMIT 1) x) AS last
         FROM email_threads t LEFT JOIN email_accounts a ON a.id = t.account_id LEFT JOIN prospects p ON p.id = t.prospect_id
         LEFT JOIN customers cu ON cu.id = t.customer_id LEFT JOIN orders o ON o.id = t.order_id
         WHERE ${w} ORDER BY ${folder === 'sent' ? 't.last_message_at' : 'COALESCE(t.last_inbound_at, t.last_message_at)'} DESC LIMIT ${PAGE} OFFSET ${(page - 1) * PAGE}`, params);
    }
    const counts = await db.one(`SELECT
      (SELECT count(*) FROM email_threads WHERE unread_count > 0)::int AS unread,
      (SELECT count(*) FROM email_messages WHERE status = 'draft')::int AS drafts,
      (SELECT count(*) FROM email_messages WHERE direction = 'out' AND status IN ('scheduled','queued','sending','failed'))::int AS scheduled,
      (SELECT count(*) FROM email_messages WHERE direction = 'out' AND status = 'failed')::int AS failed`);
    const accts = await accounts.list();
    res.render('admin/inbox/list', {
      title: FOLDERS[folder], folder, FOLDERS, rows, total, q, accountId, accts, counts, page, pages: Math.max(1, Math.ceil(total / PAGE)),
      mockAccounts: accts.filter((a) => a.provider === 'mock'), mockAllowed: accounts.mockAllowed(),
    });
  } catch (e) { next(e); }
});

// ---------------------------------------------------------------------------
// Compose
// ---------------------------------------------------------------------------
async function composeDefaults(req) {
  const d = { to: '', cc: '', subject: '', body: '', account_id: '', prospect_id: null, customer_id: null, order_id: null, send_at: '', draft_id: null, kind: 'normal' };
  if (H.isId(req.query.draft)) {
    const m = await db.one(`SELECT * FROM email_messages WHERE id = $1 AND status = 'draft'`, [req.query.draft]);
    if (m) Object.assign(d, { to: m.to_addresses, cc: m.cc_addresses, subject: m.subject, body: m.body_text, account_id: m.account_id, prospect_id: m.prospect_id, customer_id: m.customer_id, order_id: m.order_id, draft_id: m.id });
  }
  if (H.isId(req.query.prospect)) {
    const p = await db.one('SELECT * FROM prospects WHERE id = $1', [req.query.prospect]);
    if (p) { d.prospect_id = p.id; d.customer_id = p.customer_id; if (!d.to && p.email) d.to = p.contact_name ? `${p.contact_name} <${p.email}>` : p.email; }
  }
  if (H.isId(req.query.customer)) {
    const cu = await db.one('SELECT * FROM customers WHERE id = $1', [req.query.customer]);
    if (cu) { d.customer_id = cu.id; if (!d.to && cu.email) d.to = cu.contact_name ? `${cu.contact_name} <${cu.email}>` : cu.email; }
  }
  if (H.isId(req.query.order)) {
    const o = await db.one('SELECT id, request_number, email, contact_name, customer_id FROM orders WHERE id = $1', [req.query.order]);
    if (o) { d.order_id = o.id; d.customer_id = d.customer_id || o.customer_id; if (!d.to && o.email) d.to = o.contact_name ? `${o.contact_name} <${o.email}>` : o.email; if (!d.subject) d.subject = `Your order ${o.request_number}`; }
  }
  if (!d.to && req.query.to) d.to = v.oneLine(req.query.to, 300);
  return d;
}

async function renderCompose(res, d, errors = {}, status = 200) {
  const accts = await sendableAccounts();
  if (!d.account_id) {
    const pick = accts.find((a) => a.status === 'active' && a.purpose === (d.order_id || d.customer_id ? 'transactional' : 'general'))
      || accts.find((a) => a.status === 'active' && a.purpose !== 'transactional') || accts.find((a) => a.status === 'active');
    d.account_id = pick ? pick.id : '';
  }
  const links = {
    prospect: d.prospect_id ? await db.one('SELECT id, business_name FROM prospects WHERE id = $1', [d.prospect_id]) : null,
    customer: d.customer_id ? await db.one('SELECT id, business_name FROM customers WHERE id = $1', [d.customer_id]) : null,
    order: d.order_id ? await db.one('SELECT id, request_number FROM orders WHERE id = $1', [d.order_id]) : null,
  };
  res.status(status).render('admin/inbox/compose', { title: 'New email', d, errors, accts, links, attachExts: H.ATTACH_EXTS, H, tzName: require('../../lib/tz').TZ });
}

router.get('/compose', async (req, res, next) => {
  try { await renderCompose(res, await composeDefaults(req)); } catch (e) { next(e); }
});

function readCompose(b) {
  return {
    to: v.str(b.to, 2000).replace(/[\r\n]+/g, ', '), cc: v.str(b.cc, 2000).replace(/[\r\n]+/g, ', '), subject: v.oneLine(b.subject, 300), body: v.str(b.body, 100000),
    account_id: H.isId(b.account_id) ? b.account_id : '', prospect_id: H.isId(b.prospect_id) ? b.prospect_id : null,
    customer_id: H.isId(b.customer_id) ? b.customer_id : null, order_id: H.isId(b.order_id) ? b.order_id : null,
    send_at: v.oneLine(b.send_at, 30), draft_id: H.isId(b.draft_id) ? b.draft_id : null, action: ['send', 'schedule', 'draft'].includes(b.action) ? b.action : 'send',
  };
}

function validateCompose(d, { draft = false } = {}) {
  const errors = {};
  const rcpts = [...store.parseAddressList(d.to), ...store.parseAddressList(d.cc)];
  if (!draft) {
    if (!store.parseAddressList(d.to).length) errors.to = 'Add at least one recipient.';
    if (!d.subject) errors.subject = 'Add a subject.';
    if (!d.body.trim()) errors.body = 'Write a message.';
    if (!d.account_id) errors.account_id = 'Choose the account to send from.';
  }
  const bad = rcpts.filter((a) => !v.isEmail(a));
  if (bad.length) errors.to = `Not a valid email address: ${bad.slice(0, 3).join(', ')}`;
  if (rcpts.length > 20) errors.to = 'Send to at most 20 recipients. For outreach, use a campaign — each prospect gets an individual email.';
  if (d.action === 'schedule') {
    const at = H.parseLocalDateTime(d.send_at);
    if (!at) errors.send_at = 'Choose a date and time.';
    else if (at.getTime() < Date.now() - 60000) errors.send_at = 'Choose a time in the future.';
  }
  return errors;
}

router.post('/compose', ...H.upload(), async (req, res, next) => {
  try {
    const d = readCompose(req.body);
    const errors = validateCompose(d, { draft: d.action === 'draft' });
    const att = H.validateAttachments(req);
    if (att.error) errors.attachments = att.error;
    const account = d.account_id ? await accounts.get(d.account_id) : null;
    if (d.account_id && !account) errors.account_id = 'Choose the account to send from.';
    if (Object.keys(errors).length) return renderCompose(res, d, errors, 422);
    const blocked = [];
    for (const a of [...store.parseAddressList(d.to), ...store.parseAddressList(d.cc)]) {
      const s = await compliance.findSuppression(a);
      if (s && ['bounce', 'complaint'].includes(s.reason)) blocked.push(`${a} (${s.reason})`);
    }
    if (blocked.length && d.action !== 'draft') return renderCompose(res, d, { to: `Can't send to suppressed address: ${blocked.join(', ')}` }, 422);

    const msg = await db.tx(async (c) => {
      const attIds = await H.saveAttachments(c, att.list, req.admin.id);
      if (d.draft_id) {
        const old = (await c.query(`SELECT * FROM email_messages WHERE id = $1 AND status = 'draft' FOR UPDATE`, [d.draft_id])).rows[0];
        if (old) {
          const keep = (await c.query('SELECT file_id FROM email_attachments WHERE message_id = $1', [old.id])).rows.map((r) => r.file_id);
          attIds.unshift(...keep);
          await c.query('DELETE FROM email_messages WHERE id = $1', [old.id]);
        }
      }
      const status = d.action === 'draft' ? 'draft' : d.action === 'schedule' ? 'scheduled' : 'queued';
      const r = await outbox.queueMessage(c, {
        account, to: d.to, cc: d.cc, subject: d.subject || '(no subject)', body: d.action === 'draft' ? d.body : outbox.composeBody({ body: d.body, account, kind: 'normal' }),
        status, scheduledAt: status === 'scheduled' ? H.parseLocalDateTime(d.send_at) : null, prospectId: d.prospect_id, customerId: d.customer_id,
        orderId: d.order_id, adminId: req.admin.id, attachments: attIds,
      });
      if (d.prospect_id && status !== 'draft') await compliance.logProspect(c, d.prospect_id, 'email', `Email ${status === 'scheduled' ? 'scheduled' : 'sent'}: "${d.subject}"`, { adminId: req.admin.id, data: { message_id: r.message.id } });
      return r.message;
    });
    if (d.action === 'draft') { req.flash('ok', 'Draft saved.'); return res.redirect(303, '/admin/inbox?folder=drafts'); }
    H.kick();
    req.flash('ok', d.action === 'schedule' ? `Email scheduled for ${H.localInputValue(msg.scheduled_at).replace('T', ' ')}.` : 'Email queued — it will be sent within a few seconds.');
    res.redirect(303, msg.thread_id ? `/admin/inbox/${msg.thread_id}` : '/admin/inbox?folder=sent');
  } catch (e) { next(e); }
});

// ---------------------------------------------------------------------------
// Messages (drafts, scheduled, failed)
// ---------------------------------------------------------------------------
router.post('/messages/:id/cancel', async (req, res, next) => {
  try {
    if (!H.isId(req.params.id)) return next();
    const m = await db.tx(async (c) => {
      const r = (await c.query(`UPDATE email_messages SET status = 'cancelled', last_error = 'Cancelled by administrator', updated_at = now()
        WHERE id = $1 AND direction = 'out' AND status IN ('scheduled','queued','failed') RETURNING *`, [req.params.id])).rows[0];
      if (r) {
        await compliance.logEvent(c, { messageId: r.id, accountId: r.account_id, campaignId: r.campaign_id, recipient: r.to_addresses, event: 'cancelled', detail: 'Cancelled by administrator', adminId: req.admin.id });
        if (r.enrollment_id) await c.query('UPDATE campaign_enrollments SET pending_message_id = NULL WHERE id = $1 AND pending_message_id = $2', [r.enrollment_id, r.id]);
        await store.refreshThread(c, r.thread_id);
      }
      return r;
    });
    req.flash(m ? 'ok' : 'error', m ? 'Email cancelled — it will not be sent.' : 'That email is already being sent or was sent.');
    res.redirect(303, H.backTo(req, '/admin/inbox?folder=scheduled'));
  } catch (e) { next(e); }
});

router.post('/messages/:id/retry', async (req, res, next) => {
  try {
    if (!H.isId(req.params.id)) return next();
    const m = await outbox.retryMessage(req.params.id, req.admin.id);
    if (m) H.kick();
    req.flash(m ? 'ok' : 'error', m ? 'Email re-queued.' : 'Only failed or cancelled emails can be retried.');
    res.redirect(303, H.backTo(req, '/admin/inbox?folder=scheduled'));
  } catch (e) { next(e); }
});

router.post('/messages/:id/send-now', async (req, res, next) => {
  try {
    if (!H.isId(req.params.id)) return next();
    const r = await db.query(`UPDATE email_messages SET status = 'queued', scheduled_at = now(), updated_at = now() WHERE id = $1 AND status = 'scheduled' AND kind <> 'outreach' RETURNING id`, [req.params.id]);
    if (r.rowCount) H.kick();
    req.flash(r.rowCount ? 'ok' : 'error', r.rowCount ? 'Sending now.' : 'Only scheduled one-to-one emails can be sent early.');
    res.redirect(303, H.backTo(req, '/admin/inbox?folder=scheduled'));
  } catch (e) { next(e); }
});

router.post('/messages/:id/delete-draft', async (req, res, next) => {
  try {
    if (!H.isId(req.params.id)) return next();
    const r = await db.query(`DELETE FROM email_messages WHERE id = $1 AND status = 'draft'`, [req.params.id]);
    req.flash(r.rowCount ? 'ok' : 'error', r.rowCount ? 'Draft deleted.' : 'Draft not found.');
    res.redirect(303, '/admin/inbox?folder=drafts');
  } catch (e) { next(e); }
});

// ---------------------------------------------------------------------------
// Development helper: simulate an incoming email on a test mailbox
// ---------------------------------------------------------------------------
router.post('/simulate', async (req, res, next) => {
  try {
    if (!accounts.mockAllowed()) return next();
    const acct = H.isId(req.body.account_id) ? await accounts.get(req.body.account_id) : null;
    if (!acct || acct.provider !== 'mock') { req.flash('error', 'Choose a test mailbox.'); return res.redirect(303, '/admin/inbox'); }
    const from = v.normalizeEmail(req.body.from || '');
    if (!v.isEmail(from)) { req.flash('error', 'Enter a valid “from” address.'); return res.redirect(303, '/admin/inbox'); }
    let inReplyTo = '';
    if (H.isId(req.body.thread_id)) {
      const last = await db.one(`SELECT message_id_header FROM email_messages WHERE thread_id = $1 AND direction = 'out' AND status = 'sent' ORDER BY sent_at DESC LIMIT 1`, [req.body.thread_id]);
      if (last) inReplyTo = last.message_id_header;
    }
    const MailComposer = require('nodemailer/lib/mail-composer');
    const raw = await new MailComposer({
      from, to: acct.email, subject: v.oneLine(req.body.subject, 200) || 'Re: hello', text: v.str(req.body.body, 5000) || 'Thanks — tell me more.',
      messageId: store.newMessageId(from), inReplyTo: inReplyTo || undefined, references: inReplyTo || undefined,
    }).compile().build();
    await db.query(`INSERT INTO mock_mailbox (account_id, direction, raw, envelope_to) VALUES ($1,'in',$2,$3)`, [acct.id, raw.toString('utf8'), [acct.email]]);
    const r = await sync.syncAccount(acct.id);
    req.flash('ok', `Test email delivered to ${acct.email}${r && r.ok ? ` (${r.fetched} synced)` : ''}.`);
    res.redirect(303, H.backTo(req, '/admin/inbox'));
  } catch (e) { next(e); }
});

router.post('/sync-all', async (req, res, next) => {
  try {
    const accts = await db.many(`SELECT id FROM email_accounts WHERE sync_enabled AND status <> 'paused'`);
    let fetched = 0; const errs = [];
    for (const a of accts) {
      const r = await sync.syncAccount(a.id);
      if (r && r.ok) fetched += r.fetched; else if (r && r.error) errs.push(r.error);
    }
    req.flash(errs.length ? 'warn' : 'ok', accts.length ? `Checked ${accts.length} mailbox(es): ${fetched} new message(s).${errs.length ? ` Errors: ${errs.slice(0, 2).join('; ')}` : ''}` : 'No mailboxes have inbox sync turned on.');
    res.redirect(303, '/admin/inbox');
  } catch (e) { next(e); }
});

// ---------------------------------------------------------------------------
// Thread view & actions
// ---------------------------------------------------------------------------
async function loadThread(id) {
  if (!H.isId(id)) return null;
  return db.one(
    `SELECT t.*, a.email AS account_email, p.business_name AS prospect_name, p.stage AS prospect_stage, p.email AS prospect_email,
       cu.business_name AS customer_name, o.request_number
     FROM email_threads t LEFT JOIN email_accounts a ON a.id = t.account_id LEFT JOIN prospects p ON p.id = t.prospect_id
     LEFT JOIN customers cu ON cu.id = t.customer_id LEFT JOIN orders o ON o.id = t.order_id WHERE t.id = $1`, [id]);
}

router.get('/:id', async (req, res, next) => {
  try {
    const t = await loadThread(req.params.id);
    if (!t) return next();
    if (t.unread_count > 0) {
      await db.tx(async (c) => {
        await c.query(`UPDATE email_messages SET read_at = now() WHERE thread_id = $1 AND direction = 'in' AND read_at IS NULL`, [t.id]);
        await store.refreshThread(c, t.id);
      });
    }
    const messages = await db.many(
      `SELECT m.*, a.email AS account_email, cp.name AS campaign_name FROM email_messages m LEFT JOIN email_accounts a ON a.id = m.account_id
       LEFT JOIN campaigns cp ON cp.id = m.campaign_id
       WHERE m.thread_id = $1 AND m.status <> 'draft' ORDER BY COALESCE(m.sent_at, m.received_at, m.scheduled_at, m.created_at)`, [t.id]);
    const atts = await db.many(
      `SELECT ea.message_id, f.id, f.original_name, f.size_bytes, f.ext FROM email_attachments ea JOIN files f ON f.id = ea.file_id
       WHERE ea.message_id = ANY($1) ORDER BY ea.id`, [messages.map((m) => m.id)]);
    const attByMsg = {};
    for (const a of atts) (attByMsg[a.message_id] = attByMsg[a.message_id] || []).push(a);
    const accts = await sendableAccounts();
    const lastIn = [...messages].reverse().find((m) => m.direction === 'in' && m.kind === 'normal');
    const lastAny = [...messages].reverse().find((m) => ['sent', 'received'].includes(m.status)) || messages[messages.length - 1];
    const replyAccount = (lastIn && lastIn.account_id) || t.account_id || (accts[0] && accts[0].id);
    const suppression = lastIn ? await compliance.findSuppression(lastIn.from_address) : (t.prospect_email ? await compliance.findSuppression(t.prospect_email) : null);
    res.render('admin/inbox/thread', {
      title: t.subject || '(no subject)', t, messages, forwardId: messages.some((m) => String(m.id) === String(req.query.forward)) ? String(req.query.forward) : null, attByMsg, accts, replyAccount, lastIn, lastAny, suppression,
      mockAllowed: accounts.mockAllowed(), H, stopLabels: compliance.STOP_LABELS,
    });
  } catch (e) { next(e); }
});

router.post('/:id/reply', ...H.upload(), async (req, res, next) => {
  try {
    const t = await loadThread(req.params.id);
    if (!t) return next();
    const mode = ['reply', 'reply_all', 'forward'].includes(req.body.mode) ? req.body.mode : 'reply';
    const src = H.isId(req.body.message_id) ? await db.one('SELECT * FROM email_messages WHERE id = $1 AND thread_id = $2', [req.body.message_id, t.id]) : null;
    if (!src) { req.flash('error', 'Message not found.'); return res.redirect(303, `/admin/inbox/${t.id}`); }
    const account = H.isId(req.body.account_id) ? await accounts.get(req.body.account_id) : null;
    const body = v.str(req.body.body, 100000);
    const att = H.validateAttachments(req);
    let to = v.str(req.body.to, 2000).replace(/[\r\n]+/g, ', ');
    const cc = v.str(req.body.cc, 2000).replace(/[\r\n]+/g, ', ');
    const problems = [];
    if (!account) problems.push('Choose the account to send from.');
    if (!body.trim() && mode !== 'forward') problems.push('Write a reply.');
    if (att.error) problems.push(att.error);
    if (!to) {
      if (mode === 'forward') problems.push('Enter who to forward to.');
      else to = src.direction === 'in' ? (src.from_name ? `${src.from_name} <${src.from_address}>` : src.from_address) : src.to_addresses;
    }
    const rcpts = [...store.parseAddressList(to), ...store.parseAddressList(cc)];
    if (rcpts.some((a) => !v.isEmail(a))) problems.push('Check the recipient addresses.');
    if (rcpts.length > 20) problems.push('Send to at most 20 recipients.');
    if (problems.length) { req.flash('error', problems.join(' ')); return res.redirect(303, `/admin/inbox/${t.id}#reply`); }
    for (const a of rcpts) {
      const s = await compliance.findSuppression(a);
      if (s && ['bounce', 'complaint'].includes(s.reason)) { req.flash('error', `Can't send to ${a}: ${s.reason}.`); return res.redirect(303, `/admin/inbox/${t.id}`); }
    }
    const isFwd = mode === 'forward';
    const baseSubject = String(src.subject || '').replace(/^\s*((re|fwd?)\s*:\s*)+/i, '');
    const subject = v.oneLine(req.body.subject, 300) || `${isFwd ? 'Fwd' : 'Re'}: ${baseSubject}`;
    const refs = [src.references_header, src.message_id_header].filter(Boolean).join(' ').trim().slice(-3000);
    const sendAt = req.body.action === 'schedule' ? H.parseLocalDateTime(req.body.send_at) : null;
    if (req.body.action === 'schedule' && (!sendAt || sendAt.getTime() < Date.now() - 60000)) { req.flash('error', 'Choose a future date and time to schedule.'); return res.redirect(303, `/admin/inbox/${t.id}#reply`); }
    const msg = await db.tx(async (c) => {
      const attIds = await H.saveAttachments(c, att.list, req.admin.id);
      if (isFwd && req.body.include_attachments) {
        attIds.push(...(await c.query('SELECT file_id FROM email_attachments WHERE message_id = $1', [src.id])).rows.map((r) => r.file_id));
      }
      const full = outbox.composeBody({ body, account, kind: 'normal', quote: isFwd ? outbox.forwardBlock(src) : (req.body.include_quote ? outbox.quoteFor(src) : '') });
      const r = await outbox.queueMessage(c, {
        account, threadId: isFwd ? null : t.id, to, cc, subject, body: full, status: sendAt ? 'scheduled' : 'queued', scheduledAt: sendAt,
        inReplyTo: isFwd ? '' : src.message_id_header, references: isFwd ? '' : refs, prospectId: isFwd ? null : t.prospect_id,
        customerId: isFwd ? null : t.customer_id, orderId: isFwd ? null : t.order_id, adminId: req.admin.id, attachments: [...new Set(attIds)], forwardOfId: isFwd ? src.id : null,
      });
      if (!isFwd) await c.query('UPDATE email_threads SET archived_at = NULL WHERE id = $1', [t.id]);
      if (!isFwd && t.prospect_id) await compliance.logProspect(c, t.prospect_id, 'email', `Replied: "${subject}"`, { adminId: req.admin.id, data: { message_id: r.message.id, thread_id: t.id } });
      return r.message;
    });
    H.kick();
    req.flash('ok', sendAt ? 'Reply scheduled.' : isFwd ? 'Forward queued.' : 'Reply queued — it will be sent within a few seconds.');
    res.redirect(303, `/admin/inbox/${isFwd ? msg.thread_id : t.id}`);
  } catch (e) { next(e); }
});

router.post('/:id/archive', async (req, res, next) => {
  try {
    const t = await loadThread(req.params.id);
    if (!t) return next();
    const archive = req.body.archive !== '0';
    await db.query('UPDATE email_threads SET archived_at = CASE WHEN $2 THEN now() ELSE NULL END WHERE id = $1', [t.id, archive]);
    req.flash('ok', archive ? 'Conversation archived.' : 'Moved back to the inbox.');
    res.redirect(303, archive ? '/admin/inbox' : `/admin/inbox/${t.id}`);
  } catch (e) { next(e); }
});

router.post('/:id/unread', async (req, res, next) => {
  try {
    const t = await loadThread(req.params.id);
    if (!t) return next();
    await db.tx(async (c) => {
      await c.query(`UPDATE email_messages SET read_at = NULL WHERE id = (SELECT id FROM email_messages WHERE thread_id = $1 AND direction = 'in' ORDER BY received_at DESC LIMIT 1)`, [t.id]);
      await store.refreshThread(c, t.id);
    });
    req.flash('ok', 'Marked as unread.');
    res.redirect(303, '/admin/inbox');
  } catch (e) { next(e); }
});

router.post('/bulk', async (req, res, next) => {
  try {
    const ids = [].concat(req.body.ids || []).filter(H.isId).slice(0, 200);
    const act = req.body.bulk;
    if (ids.length && act === 'archive') await db.query('UPDATE email_threads SET archived_at = now() WHERE id = ANY($1)', [ids]);
    if (ids.length && act === 'unarchive') await db.query('UPDATE email_threads SET archived_at = NULL WHERE id = ANY($1)', [ids]);
    if (ids.length && act === 'read') {
      await db.tx(async (c) => {
        await c.query(`UPDATE email_messages SET read_at = now() WHERE thread_id = ANY($1) AND direction = 'in' AND read_at IS NULL`, [ids]);
        for (const id of ids) await store.refreshThread(c, id);
      });
    }
    req.flash('ok', ids.length ? `${ids.length} conversation(s) updated.` : 'Select at least one conversation.');
    res.redirect(303, H.backTo(req, '/admin/inbox'));
  } catch (e) { next(e); }
});

/** Link a conversation to a prospect / customer / order (by id or request number). */
router.post('/:id/link', async (req, res, next) => {
  try {
    const t = await loadThread(req.params.id);
    if (!t) return next();
    const b = req.body;
    let prospectId = t.prospect_id; let customerId = t.customer_id; let orderId = t.order_id;
    const errs = [];
    if (b.prospect !== undefined) {
      if (!b.prospect) prospectId = null;
      else { const p = await db.one('SELECT id, customer_id FROM prospects WHERE id = $1', [String(b.prospect).replace(/\D/g, '') || 0]); if (p) { prospectId = p.id; customerId = customerId || p.customer_id; } else errs.push('Prospect not found.'); }
    }
    if (b.customer !== undefined) {
      if (!b.customer) customerId = null;
      else { const cu = await db.one('SELECT id FROM customers WHERE id = $1', [String(b.customer).replace(/\D/g, '') || 0]); if (cu) customerId = cu.id; else errs.push('Customer not found.'); }
    }
    if (b.order !== undefined) {
      if (!b.order) orderId = null;
      else {
        const term = v.oneLine(b.order, 30).toUpperCase();
        const o = await db.one('SELECT id, customer_id FROM orders WHERE request_number = $1 OR id::text = $2', [term.startsWith('CPS-') ? term : `CPS-${term}`, term.replace(/\D/g, '') || '0']);
        if (o) { orderId = o.id; customerId = customerId || o.customer_id; } else errs.push('Order not found.');
      }
    }
    if (errs.length) { req.flash('error', errs.join(' ')); return res.redirect(303, `/admin/inbox/${t.id}`); }
    await db.tx(async (c) => {
      await c.query('UPDATE email_threads SET prospect_id = $2, customer_id = $3, order_id = $4 WHERE id = $1', [t.id, prospectId, customerId, orderId]);
      await c.query('UPDATE email_messages SET prospect_id = $2, customer_id = $3, order_id = $4 WHERE thread_id = $1', [t.id, prospectId, customerId, orderId]);
    });
    req.flash('ok', 'Conversation links updated.');
    res.redirect(303, `/admin/inbox/${t.id}`);
  } catch (e) { next(e); }
});

module.exports = router;
