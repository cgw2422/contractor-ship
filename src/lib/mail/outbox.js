'use strict';
// Outgoing mail queue (PostgreSQL-backed). Every email — manual, scheduled, campaign or transactional —
// is a row in email_messages. Sending is done one message at a time with an atomic claim, so a message
// is never sent twice, even across restarts or multiple app instances:
//   queued/scheduled --claim--> sending --(send_started_at set)--> SMTP --> sent | queued(retry) | failed
// If the process dies after send_started_at is set we cannot know whether the provider accepted the
// message, so recovery marks it "failed (interrupted)" for manual review instead of re-sending it.
const crypto = require('crypto');
const db = require('../../db/pool');
const logger = require('../logger');
const storage = require('../storage');
const security = require('../security');
const { getSettings } = require('../settings');
const { NO_OUTREACH_STAGES } = require('../constants');
const accounts = require('./accounts');
const compliance = require('./compliance');
const store = require('./store');
const tz = require('../tz');

const MAX_ATTEMPTS = 5;
const BACKOFF_MIN = [1, 5, 15, 60, 180];

function fromHeader(acct) {
  const name = String(acct.from_name || '').replace(/["\r\n]/g, '').trim();
  return name ? `"${name}" <${acct.email}>` : acct.email;
}

/** Final text body: message + signature (+ quoted text) + compliance footer for outreach. */
function composeBody({ body, account, kind, footer = '', quote = '' }) {
  const parts = [String(body || '').trim()];
  const sig = String((account && account.signature) || '').trim();
  if (sig && !parts[0].includes(sig)) parts.push(sig);
  if (quote) parts.push(quote);
  if (kind === 'outreach' && footer) parts.push(footer);
  return parts.filter(Boolean).join('\n\n');
}

function quoteFor(msg) {
  const when = msg.sent_at || msg.received_at || msg.created_at;
  const who = msg.from_name ? `${msg.from_name} <${msg.from_address}>` : msg.from_address;
  const quoted = String(msg.body_text || '').split('\n').map((l) => `> ${l}`).join('\n');
  return `On ${new Date(when).toUTCString()}, ${who} wrote:\n${quoted}`;
}

function forwardBlock(msg) {
  return [
    '---------- Forwarded message ---------',
    `From: ${msg.from_name ? `${msg.from_name} <${msg.from_address}>` : msg.from_address}`,
    `Date: ${new Date(msg.sent_at || msg.received_at || msg.created_at).toUTCString()}`,
    `Subject: ${msg.subject}`,
    `To: ${msg.to_addresses}`,
    '',
    msg.body_text,
  ].join('\n');
}

/**
 * Insert an outgoing message (draft, scheduled or queued). Creates a thread when needed.
 * A dedupeKey makes the call idempotent: the same key never creates (or sends) a second email.
 */
async function queueMessage(c, opts) {
  const {
    account, threadId = null, kind = 'normal', to, cc = '', subject, body, status = 'queued', scheduledAt = null,
    inReplyTo = '', references = '', prospectId = null, customerId = null, orderId = null, campaignId = null,
    enrollmentId = null, stepNo = null, dedupeKey = null, adminId = null, attachments = [], forwardOfId = null,
    extraHeaders = {}, trackingToken = null,
  } = opts;
  if (dedupeKey) {
    const existing = (await c.query('SELECT * FROM email_messages WHERE dedupe_key = $1', [dedupeKey])).rows[0];
    if (existing) return { message: existing, duplicate: true };
  }
  const recipients = [...new Set([...store.parseAddressList(to), ...store.parseAddressList(cc)])];
  let tid = threadId;
  if (!tid && status !== 'draft') {
    const t = await store.createThread(c, { accountId: account ? account.id : null, subject, participants: recipients, prospectId, customerId, orderId });
    tid = t.id;
  }
  const r = await c.query(
    `INSERT INTO email_messages (thread_id, account_id, direction, status, kind, message_id_header, in_reply_to, references_header,
       from_address, from_name, to_addresses, cc_addresses, recipients, subject, body_text, snippet, scheduled_at,
       dedupe_key, prospect_id, customer_id, order_id, campaign_id, enrollment_id, step_no, forward_of_id, extra_headers,
       tracking_token, created_by)
     VALUES ($1,$2,'out',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27)
     ON CONFLICT (dedupe_key) DO NOTHING RETURNING *`,
    [tid, account ? account.id : null, status, kind, account ? store.newMessageId(account.email) : '', inReplyTo, references,
      account ? account.email : '', account ? account.from_name : '', String(to || '').slice(0, 2000), String(cc || '').slice(0, 2000), recipients,
      String(subject || '').replace(/[\r\n]+/g, ' ').slice(0, 300), body, store.snippetOf(body),
      status === 'draft' ? null : (scheduledAt || new Date()), dedupeKey, prospectId, customerId, orderId, campaignId, enrollmentId,
      stepNo, forwardOfId, JSON.stringify(extraHeaders), trackingToken, adminId]
  );
  if (!r.rows.length) {
    return { message: (await c.query('SELECT * FROM email_messages WHERE dedupe_key = $1', [dedupeKey])).rows[0], duplicate: true };
  }
  const msg = r.rows[0];
  await store.attachFiles(c, msg.id, attachments);
  if (status !== 'draft') {
    await compliance.logEvent(c, {
      messageId: msg.id, accountId: msg.account_id, campaignId, recipient: msg.to_addresses, adminId,
      event: 'queued', detail: status === 'scheduled' ? `Scheduled for ${new Date(msg.scheduled_at).toISOString()}` : `Queued (${kind})`,
    });
  }
  return { message: msg, duplicate: false };
}

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------
function sendError(message, responseCode, extra = {}) {
  const e = new Error(message);
  e.responseCode = responseCode;
  Object.assign(e, extra);
  return e;
}

async function transportSend(account, mail) {
  if (account.provider === 'mock') {
    if (!accounts.mockAllowed()) throw sendError('Test mailboxes cannot send in production.', 550, { permanentConfig: true });
    const rcpts = store.parseAddressList([mail.to, mail.cc].filter(Boolean).join(','));
    // Deterministic behaviours for testing failure handling without real providers:
    if (rcpts.some((a) => a.endsWith('@fail.test'))) throw sendError('421 4.7.0 Temporary failure (test)', 421);
    const rejected = rcpts.filter((a) => a.endsWith('@reject.test'));
    if (rejected.length) throw sendError('550 5.1.1 User unknown (test)', 550, { rejected });
    const MailComposer = require('nodemailer/lib/mail-composer');
    const raw = await new MailComposer(mail).compile().build();
    await db.query('INSERT INTO mock_mailbox (account_id, direction, raw, envelope_to) VALUES ($1,$2,$3,$4)', [account.id, 'out', raw.toString('utf8'), rcpts]);
    return { accepted: rcpts, rejected: [] };
  }
  const t = await accounts.smtpTransport(account);
  try {
    const info = await t.sendMail(mail);
    if ((!info.accepted || !info.accepted.length) && info.rejected && info.rejected.length) {
      throw sendError(`Recipient rejected: ${info.rejected.join(', ')}`, 550, { rejected: info.rejected });
    }
    return info;
  } finally {
    t.close();
  }
}

function classify(err) {
  const code = Number(err.responseCode) || 0;
  const text = String(err.response || err.message || '');
  if (err.code === 'EAUTH' || [530, 534, 535].includes(code) || /token request failed|reconnect this account|could not be decrypted/i.test(text)) return { type: 'auth' };
  if (err.permanentConfig) return { type: 'permanent' };
  if (code >= 500 && code < 600) {
    const hard = /\b5\.1\.\d\b|user unknown|no such user|does not exist|mailbox (is )?unavailable|recipient (address )?rejected|address rejected|invalid recipient|unknown recipient/i.test(text) || [550, 551, 553].includes(code) && /5\.1\./.test(text);
    return { type: hard ? 'bounce' : 'permanent' };
  }
  return { type: 'transient' };
}

// Optional tracking (disabled by default): click redirects are HMAC-signed so they can't be abused as open redirects.
function trackedUrl(base, token, url) {
  return `${base}/t/c/${token}?u=${encodeURIComponent(url)}&s=${security.hmac(`${token}|${url}`).slice(0, 22)}`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

async function buildMail(msg, account, settings) {
  const atts = await db.many(
    `SELECT f.* FROM email_attachments ea JOIN files f ON f.id = ea.file_id WHERE ea.message_id = $1 ORDER BY ea.id`, [msg.id]
  );
  const attachments = [];
  for (const f of atts) {
    const buf = await storage.get(f.storage_driver, f.storage_key);
    if (buf) attachments.push({ filename: f.original_name, content: buf, contentType: f.mime_type });
  }
  let text = msg.body_text;
  let html;
  const base = compliance.publicBase(settings);
  if (msg.kind === 'outreach' && msg.tracking_token && base) {
    if (settings.outreach_track_clicks) {
      text = text.replace(/https?:\/\/[^\s<>"]+/g, (u) => (u.includes('/u/') ? u : trackedUrl(base, msg.tracking_token, u)));
    }
    if (settings.outreach_track_opens) {
      const paras = escapeHtml(text).split(/\n{2,}/).map((p) => `<p>${p.replace(/\n/g, '<br>')}</p>`).join('\n');
      html = `<!DOCTYPE html><html><body style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#222;">${paras.replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1">$1</a>')}<img src="${base}/t/o/${msg.tracking_token}.gif" width="1" height="1" alt=""></body></html>`;
    }
  }
  if (msg.kind === 'transactional' && !html) {
    html = require('../email').renderHtml(text, settings, base, { signature: false });
  }
  const headers = { ...(msg.extra_headers || {}) };
  return {
    from: fromHeader(account),
    to: msg.to_addresses,
    cc: msg.cc_addresses || undefined,
    subject: msg.subject,
    text,
    html,
    messageId: msg.message_id_header,
    inReplyTo: msg.in_reply_to || undefined,
    references: msg.references_header || undefined,
    headers,
    attachments,
    disableUrlAccess: true,
    disableFileAccess: true,
  };
}

// ---------------------------------------------------------------------------
// Pre-send checks (run immediately before every send)
// ---------------------------------------------------------------------------
async function preflight(msg, account, settings) {
  if (!account) return { action: 'cancel', reason: 'The sending account no longer exists.' };
  if (account.status === 'paused') return { action: 'defer', until: new Date(Date.now() + 15 * 60000), reason: `Account ${account.email} is paused.` };
  if (account.status === 'error') return { action: 'defer', until: new Date(Date.now() + 15 * 60000), reason: `Account ${account.email} needs attention: ${account.last_error || 'connection error'}` };
  if (account.provider === 'mock' && !accounts.mockAllowed()) return { action: 'cancel', reason: 'Test mailboxes cannot send in production.' };
  if (!msg.recipients || !msg.recipients.length) return { action: 'cancel', reason: 'No recipients.' };

  const isOutreach = msg.kind === 'outreach';
  // Suppression applies to all outreach, and to any email to an address that bounced or complained.
  for (const r of msg.recipients) {
    const s = await compliance.findSuppression(r);
    if (s && (isOutreach || ['bounce', 'complaint'].includes(s.reason))) {
      return { action: 'cancel', reason: `${r} is on the suppression list (${s.reason.replace(/_/g, ' ')}).`, suppressed: true };
    }
  }
  if (isOutreach) {
    if (account.purpose === 'transactional') return { action: 'cancel', reason: 'Outreach cannot be sent from a transactional account.' };
    if (settings.outreach_global_pause) return { action: 'defer', until: new Date(Date.now() + 30 * 60000), reason: 'All outreach is paused.' };
    const ready = await compliance.outreachReadiness();
    const blocking = ready.problems.filter((p) => p.key !== 'paused');
    if (blocking.length) return { action: 'defer', until: new Date(Date.now() + 60 * 60000), reason: `Outreach requirements missing: ${blocking.map((p) => p.msg).join(' ')}` };
    if (msg.prospect_id) {
      const p = await db.one('SELECT stage, outreach_paused, archived_at FROM prospects WHERE id = $1', [msg.prospect_id]);
      if (p && p.stage === 'do_not_contact') return { action: 'cancel', reason: 'Prospect is marked Do Not Contact.' };
      if (msg.campaign_id && p && (NO_OUTREACH_STAGES.includes(p.stage) || p.archived_at)) return { action: 'cancel', reason: `Prospect stage is ${p.stage.replace(/_/g, ' ')} — sequence stopped.`, stopReason: p.stage === 'customer' ? 'customer' : p.stage === 'replied' ? 'replied' : 'manual' };
      if (msg.campaign_id && p && p.outreach_paused) return { action: 'defer', until: new Date(Date.now() + 60 * 60000), reason: 'Outreach to this prospect is paused.' };
    }
    if (msg.campaign_id) {
      const camp = await db.one('SELECT * FROM campaigns WHERE id = $1', [msg.campaign_id]);
      const enr = msg.enrollment_id ? await db.one('SELECT * FROM campaign_enrollments WHERE id = $1', [msg.enrollment_id]) : null;
      if (!camp || camp.status !== 'active') return { action: 'cancel', reason: 'Campaign is not active.', releaseEnrollment: true };
      if (!enr || enr.status !== 'active') return { action: 'cancel', reason: `Sequence is ${enr ? enr.status : 'missing'}.` };
      const win = tz.intersectWindows({ days: camp.send_days, start: camp.send_start_hour, end: camp.send_end_hour }, accounts.windowOf(account));
      const now = new Date();
      if (!tz.inWindow(now, win)) {
        const next = tz.nextWindowStart(now, win);
        return { action: 'defer', until: next || new Date(Date.now() + 24 * 3600000), reason: `Outside the sending window (${tz.describeWindow(win)}).` };
      }
    }
    const last = account.last_sent_at ? new Date(account.last_sent_at).getTime() : 0;
    const gap = (Number(account.min_interval_seconds) || 0) * 1000;
    if (gap && Date.now() - last < gap) return { action: 'defer', until: new Date(last + gap), reason: 'Spacing messages out for deliverability.', quiet: true };
  }
  const limit = accounts.effectiveDailyLimit(account);
  const used = await accounts.sentLast24h(account.id, db, msg.id);
  if (used >= limit) return { action: 'defer', until: new Date(Date.now() + 60 * 60000), reason: `Daily sending limit reached for ${account.email} (${limit} per 24 hours).` };
  return { action: 'send' };
}

// ---------------------------------------------------------------------------
// Deliver one message
// ---------------------------------------------------------------------------
async function claim(id) {
  return db.one(
    `UPDATE email_messages SET status = 'sending', locked_at = now(), attempts = attempts + 1, updated_at = now()
     WHERE id = $1 AND status IN ('queued','scheduled') AND scheduled_at <= now() RETURNING *`, [id]
  );
}

async function releaseEnrollment(c, msg) {
  if (msg.enrollment_id) {
    await c.query('UPDATE campaign_enrollments SET pending_message_id = NULL, updated_at = now() WHERE id = $1 AND pending_message_id = $2', [msg.enrollment_id, msg.id]);
  }
}

async function deliver(id, { settings = null } = {}) {
  const msg = await claim(id);
  if (!msg) return { status: 'not_claimed' };
  settings = settings || await getSettings();
  const account = msg.account_id ? await accounts.get(msg.account_id) : null;
  let pre;
  try {
    pre = await preflight(msg, account, settings);
  } catch (err) {
    pre = { action: 'defer', until: new Date(Date.now() + 5 * 60000), reason: `Pre-send check failed: ${err.message}` };
  }

  if (pre.action === 'defer') {
    await db.query(
      `UPDATE email_messages SET status = CASE WHEN status = 'sending' THEN 'queued' ELSE status END, scheduled_at = $2, locked_at = NULL,
         attempts = GREATEST(attempts - 1, 0), last_error = $3, updated_at = now() WHERE id = $1`, [msg.id, pre.until, pre.reason]
    );
    if (!pre.quiet) await compliance.logEvent(db, { messageId: msg.id, accountId: msg.account_id, campaignId: msg.campaign_id, recipient: msg.to_addresses, event: 'deferred', detail: pre.reason });
    return { status: 'deferred', reason: pre.reason, until: pre.until };
  }
  if (pre.action === 'cancel') {
    await db.tx(async (c) => {
      await c.query(`UPDATE email_messages SET status = 'cancelled', locked_at = NULL, last_error = $2, updated_at = now() WHERE id = $1`, [msg.id, pre.reason]);
      await compliance.logEvent(c, { messageId: msg.id, accountId: msg.account_id, campaignId: msg.campaign_id, recipient: msg.to_addresses, event: 'blocked', detail: pre.reason });
      await releaseEnrollment(c, msg);
      if (msg.prospect_id && (pre.suppressed || pre.stopReason)) await compliance.stopProspectOutreach(c, msg.prospect_id, pre.suppressed ? 'suppressed' : pre.stopReason);
      await store.refreshThread(c, msg.thread_id);
    });
    return { status: 'cancelled', reason: pre.reason };
  }

  await db.query('UPDATE email_messages SET send_started_at = now() WHERE id = $1', [msg.id]);
  try {
    const mail = await buildMail(msg, account, settings);
    await transportSend(account, mail);
  } catch (err) {
    return handleFailure(msg, account, err);
  }
  await db.tx(async (c) => {
    await c.query(
      `UPDATE email_messages SET status = 'sent', sent_at = now(), locked_at = NULL, send_started_at = NULL, last_error = '', updated_at = now() WHERE id = $1`, [msg.id]
    );
    await c.query(`UPDATE email_accounts SET last_sent_at = now(), last_error = '' WHERE id = $1`, [account.id]);
    await compliance.logEvent(c, { messageId: msg.id, accountId: account.id, campaignId: msg.campaign_id, recipient: msg.to_addresses, event: 'sent', detail: `${msg.kind} · ${msg.subject}` });
    await store.refreshThread(c, msg.thread_id);
    await afterSent(c, { ...msg, sent_at: new Date() });
  });
  logger.info('email sent', { message: msg.id, account: account.id, kind: msg.kind });
  return { status: 'sent' };
}

async function afterSent(c, msg) {
  if (msg.prospect_id) {
    const p = (await c.query('SELECT id, stage FROM prospects WHERE id = $1 FOR UPDATE', [msg.prospect_id])).rows[0];
    if (p) {
      await c.query('UPDATE prospects SET last_contacted_at = now(), updated_at = now() WHERE id = $1', [p.id]);
      if (['new', 'ready'].includes(p.stage)) {
        await c.query(`UPDATE prospects SET stage = 'contacted', stage_changed_at = now() WHERE id = $1`, [p.id]);
        await compliance.logProspect(c, p.id, 'stage', 'Stage changed to Contacted (email sent).');
      }
      await compliance.logProspect(c, p.id, 'email', `Email sent: "${msg.subject}"${msg.campaign_id ? ` (campaign step ${msg.step_no})` : ''}`, { data: { message_id: msg.id, thread_id: msg.thread_id } });
    }
  }
  if (msg.campaign_id && msg.enrollment_id) {
    await require('../outreach').afterCampaignSend(c, msg);
  }
  if (msg.dedupe_key && msg.dedupe_key.startsWith('notif:')) {
    await c.query(`UPDATE email_notifications SET status = 'sent', sent_at = now(), error = '' WHERE id = $1 AND status <> 'sent'`, [Number(msg.dedupe_key.slice(6))]);
  }
}

async function handleFailure(msg, account, err) {
  const kind = classify(err);
  const detail = accounts.friendlyError(err);
  await db.tx(async (c) => {
    if (kind.type === 'auth') {
      // Credentials problem: pause this account's sending (status "error") and keep the message queued.
      await c.query(`UPDATE email_accounts SET status = 'error', last_error = $2, updated_at = now() WHERE id = $1`, [account.id, detail]);
      await c.query(`UPDATE email_messages SET status = 'queued', locked_at = NULL, send_started_at = NULL, attempts = GREATEST(attempts - 1, 0), scheduled_at = now() + interval '15 minutes', last_error = $2 WHERE id = $1`, [msg.id, detail]);
      await compliance.logEvent(c, { messageId: msg.id, accountId: account.id, campaignId: msg.campaign_id, recipient: msg.to_addresses, event: 'failed', detail: `Account error (message kept in queue): ${detail}` });
      return;
    }
    if (kind.type === 'transient' && msg.attempts < MAX_ATTEMPTS) {
      const delay = BACKOFF_MIN[Math.min(msg.attempts - 1, BACKOFF_MIN.length - 1)];
      await c.query(`UPDATE email_messages SET status = 'queued', locked_at = NULL, send_started_at = NULL, scheduled_at = now() + ($2 || ' minutes')::interval, last_error = $3 WHERE id = $1`, [msg.id, String(delay), detail]);
      await compliance.logEvent(c, { messageId: msg.id, accountId: account.id, campaignId: msg.campaign_id, recipient: msg.to_addresses, event: 'retry', detail: `Attempt ${msg.attempts} failed; retrying in ${delay} min: ${detail}` });
      return;
    }
    await c.query(`UPDATE email_messages SET status = 'failed', locked_at = NULL, send_started_at = NULL, last_error = $2, bounced_at = CASE WHEN $3 THEN now() ELSE bounced_at END WHERE id = $1`, [msg.id, detail, kind.type === 'bounce']);
    if (msg.dedupe_key && msg.dedupe_key.startsWith('notif:')) {
      await c.query(`UPDATE email_notifications SET status = 'failed', error = $2 WHERE id = $1 AND status <> 'sent'`, [Number(msg.dedupe_key.slice(6)), detail.slice(0, 1000)]);
    }
    await compliance.logEvent(c, { messageId: msg.id, accountId: account.id, campaignId: msg.campaign_id, recipient: msg.to_addresses, event: 'failed', detail });
    await releaseEnrollment(c, msg);
    if (kind.type === 'bounce') {
      const bad = (err.rejected && err.rejected.length ? err.rejected : msg.recipients).map((a) => String(a).toLowerCase());
      for (const a of bad) await compliance.suppress(c, { address: a, reason: 'bounce', source: 'smtp rejection', note: detail.slice(0, 300) });
    } else if (msg.enrollment_id) {
      await c.query(`UPDATE campaign_enrollments SET status = 'paused', stop_reason = 'send_failed', updated_at = now() WHERE id = $1 AND status = 'active'`, [msg.enrollment_id]);
    }
    await store.refreshThread(c, msg.thread_id);
  });
  logger.warn('email send failed', { message: msg.id, account: account.id, type: kind.type, err: detail });
  return { status: kind.type === 'transient' && msg.attempts < MAX_ATTEMPTS ? 'retry' : 'failed', error: detail, type: kind.type };
}

/** Process due messages for one account. Outreach accounts send at most one message per pass. */
async function processAccount(account, settings) {
  const max = account.purpose === 'outreach' ? 1 : 10;
  const results = [];
  for (let i = 0; i < max; i++) {
    const next = await db.one(
      `SELECT id FROM email_messages WHERE account_id = $1 AND status IN ('queued','scheduled') AND scheduled_at <= now()
       ORDER BY (kind = 'transactional') DESC, (kind = 'outreach') ASC, scheduled_at, id LIMIT 1`, [account.id]
    );
    if (!next) break;
    const res = await deliver(next.id, { settings });
    results.push(res);
    if (res.status !== 'sent') break;
    account = await accounts.get(account.id);
  }
  return results;
}

/** Recover messages stuck in "sending" after a crash/restart — without ever re-sending blindly. */
async function recoverStale({ olderThanMinutes = 10 } = {}) {
  return db.tx(async (c) => {
    const requeued = await c.query(
      `UPDATE email_messages SET status = 'queued', locked_at = NULL, attempts = GREATEST(attempts - 1, 0), updated_at = now()
       WHERE status = 'sending' AND send_started_at IS NULL AND locked_at < now() - ($1 || ' minutes')::interval RETURNING id`, [String(olderThanMinutes)]
    );
    const interrupted = await c.query(
      `UPDATE email_messages SET status = 'failed', locked_at = NULL,
         last_error = 'Interrupted while sending. It was NOT re-sent automatically to avoid a duplicate. Check the mailbox''s Sent folder and resend manually if needed.', updated_at = now()
       WHERE status = 'sending' AND send_started_at IS NOT NULL AND locked_at < now() - ($1 || ' minutes')::interval RETURNING *`, [String(olderThanMinutes)]
    );
    for (const m of interrupted.rows) {
      await compliance.logEvent(c, { messageId: m.id, accountId: m.account_id, campaignId: m.campaign_id, recipient: m.to_addresses, event: 'interrupted', detail: 'Process stopped during send; marked for manual review (not re-sent).' });
      if (m.enrollment_id) {
        await c.query(`UPDATE campaign_enrollments SET status = 'paused', stop_reason = 'send_interrupted', pending_message_id = NULL, updated_at = now() WHERE id = $1 AND status = 'active'`, [m.enrollment_id]);
      }
    }
    return { requeued: requeued.rowCount, interrupted: interrupted.rowCount };
  });
}

/** Admin "retry": put a failed message back in the queue (only failed/cancelled messages). */
async function retryMessage(id, adminId) {
  return db.tx(async (c) => {
    const r = await c.query(
      `UPDATE email_messages SET status = 'queued', scheduled_at = now(), attempts = 0, last_error = '', updated_at = now()
       WHERE id = $1 AND direction = 'out' AND status IN ('failed','cancelled') RETURNING *`, [id]
    );
    if (r.rows[0]) await compliance.logEvent(c, { messageId: id, accountId: r.rows[0].account_id, recipient: r.rows[0].to_addresses, event: 'queued', detail: 'Re-queued by administrator', adminId });
    return r.rows[0] || null;
  });
}

function newTrackingToken() {
  return crypto.randomBytes(16).toString('base64url');
}

module.exports = {
  queueMessage, deliver, processAccount, recoverStale, retryMessage, composeBody, quoteFor, forwardBlock,
  preflight, classify, transportSend, buildMail, fromHeader, newTrackingToken, trackedUrl, MAX_ATTEMPTS,
};
