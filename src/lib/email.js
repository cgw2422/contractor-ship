'use strict';
// Transactional email: SMTP (nodemailer), Resend, or Postmark — selected by environment variables.
// Every send is logged in email_notifications with a unique dedupe key, so the same notification
// is never sent twice. When email isn't configured, the notification is recorded as "skipped".
const config = require('../config');
const db = require('../db/pool');
const logger = require('./logger');
const { getSettings } = require('./settings');
const { formatCents } = require('./money');
const v = require('./validate');

let transport = null;
function smtpTransport() {
  if (!transport) {
    const nodemailer = require('nodemailer');
    const s = config.email.smtp;
    transport = nodemailer.createTransport({
      host: s.host, port: s.port, secure: s.secure,
      auth: s.user ? { user: s.user, pass: s.pass } : undefined,
    });
  }
  return transport;
}

async function deliver({ to, subject, text, html, replyTo }) {
  const provider = config.emailProvider();
  const from = config.email.from;
  const reply = replyTo || config.email.replyTo || undefined;
  if (provider === 'smtp') {
    const info = await smtpTransport().sendMail({ from, to, subject, text, html, replyTo: reply });
    return { provider, id: info.messageId || '' };
  }
  if (provider === 'resend') {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.email.resendApiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to: [to], subject, text, html, reply_to: reply }),
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`Resend error ${r.status}: ${body.message || JSON.stringify(body).slice(0, 200)}`);
    return { provider, id: body.id || '' };
  }
  if (provider === 'postmark') {
    const r = await fetch('https://api.postmarkapp.com/email', {
      method: 'POST',
      headers: { 'X-Postmark-Server-Token': config.email.postmarkToken, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ From: from, To: to, Subject: subject, TextBody: text, HtmlBody: html, ReplyTo: reply, MessageStream: 'outbound' }),
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`Postmark error ${r.status}: ${body.Message || ''}`);
    return { provider, id: body.MessageID || '' };
  }
  if (provider === 'log') {
    logger.info('email (log provider)', { to, subject });
    return { provider, id: 'logged' };
  }
  throw new Error('Email is not configured');
}

// ---------------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------------
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function fill(template, vars) {
  return String(template || '').replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (_, k) => (vars[k] !== undefined && vars[k] !== null ? String(vars[k]) : ''));
}

function linkify(escaped) {
  return escaped.replace(/(https?:\/\/[^\s<]+)/g, (u) => `<a href="${u}" style="color:#F36C21;font-weight:600;">${u}</a>`);
}

function renderHtml(bodyText, settings, base, { signature = true } = {}) {
  const paragraphs = escapeHtml(bodyText).split(/\n{2,}/).map((p) => `<p style="margin:0 0 16px;">${linkify(p).replace(/\n/g, '<br>')}</p>`).join('');
  const logo = base ? `<img src="${base}/img/logo-email.png" width="220" height="42" alt="${escapeHtml(settings.business_name)}" style="display:block;border:0;">`
    : `<span style="font:700 22px Arial,sans-serif;color:#ffffff;">${escapeHtml(settings.business_name)}</span>`;
  const contact = [settings.public_phone, settings.public_email].filter(Boolean).map(escapeHtml).join(' &middot; ');
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head>
<body style="margin:0;padding:0;background:#F4F2EC;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F4F2EC;"><tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border:1px solid #d9d6cc;">
<tr><td style="background:#142536;padding:18px 24px;">${logo}</td></tr>
<tr><td style="height:4px;background:#F36C21;line-height:4px;font-size:0;">&nbsp;</td></tr>
<tr><td style="padding:28px 24px 12px;font:16px/1.55 Arial,Helvetica,sans-serif;color:#252A2E;">${paragraphs}
${signature ? `<p style="margin:0 0 16px;">${escapeHtml(settings.email_signature || settings.business_name)}</p>` : ''}</td></tr>
<tr><td style="padding:16px 24px;border-top:1px solid #ece9e0;font:12px/1.5 Arial,Helvetica,sans-serif;color:#5b636a;">
${escapeHtml(settings.tagline)}${contact ? `<br>${contact}` : ''}</td></tr>
</table></td></tr></table></body></html>`;
}

function orderTotalLines(order) {
  const price = order.selling_price_cents ?? order.quoted_price_cents;
  if (price === null || price === undefined) return '';
  const lines = [`Order: ${order.package_snapshot?.name || ''} — ${formatCents(price)}`];
  if (Number(order.shipping_charge_cents) > 0) lines.push(`Shipping: ${formatCents(order.shipping_charge_cents)}`);
  if (Number(order.sales_tax_cents) > 0) lines.push(`Sales tax: ${formatCents(order.sales_tax_cents)}`);
  const total = Number(price) + Number(order.shipping_charge_cents || 0) + Number(order.sales_tax_cents || 0);
  lines.push(`Total: ${formatCents(total)}`);
  return lines.join('\n');
}

function publicBase(settings) {
  return (settings.website_url || config.baseUrl || '').replace(/\/+$/, '');
}

function templateVars(order, settings, extra = {}) {
  const base = publicBase(settings);
  return {
    first_name: v.firstName(order.contact_name),
    contact_name: order.contact_name,
    business_name: order.business_name,
    request_number: order.request_number,
    package_name: order.package_snapshot?.name || '',
    proof_link: extra.proof_link || '',
    payment_link: order.payment_url || '',
    tracking_link: order.tracking_url || '',
    tracking_number: order.tracking_number || '',
    carrier: order.tracking_carrier || '',
    amount_due: extra.amount_due || '',
    amount_paid: extra.amount_paid || '',
    business_phone: settings.public_phone || settings.business_phone || '',
    business_email: settings.public_email || settings.business_email || '',
    payment_instructions: order.payment_instructions || settings.default_payment_instructions || '',
    order_total_lines: orderTotalLines(order),
    site_url: base,
    ...extra,
  };
}

function cleanupText(t) {
  return t.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

async function renderCustomerEmail(templateKey, order, extra = {}) {
  const settings = await getSettings();
  const tpl = settings.email_templates[templateKey];
  if (!tpl) throw new Error(`Unknown email template ${templateKey}`);
  const vars = templateVars(order, settings, extra);
  const subject = fill(tpl.subject, vars).replace(/\s+/g, ' ').trim();
  const text = cleanupText(fill(tpl.body, vars));
  const html = renderHtml(text, settings, publicBase(settings));
  return { subject, text: `${text}\n\n${settings.email_signature || settings.business_name}`, html };
}

// ---------------------------------------------------------------------------
// Sending with de-duplication + logging
// ---------------------------------------------------------------------------
/**
 * Record & send one email. Returns the notification row.
 * If a notification with the same dedupe key already exists, nothing is sent (no duplicates).
 */
async function sendLogged({ orderId = null, template, dedupeKey, to, subject, text, html, adminId = null }) {
  const ins = await db.query(
    `INSERT INTO email_notifications (order_id, template, dedupe_key, to_address, subject, created_by)
     VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (dedupe_key) DO NOTHING RETURNING *`,
    [orderId, template, dedupeKey, to, subject, adminId]
  );
  if (!ins.rows.length) {
    return { duplicate: true, row: await db.one('SELECT * FROM email_notifications WHERE dedupe_key = $1', [dedupeKey]) };
  }
  const row = ins.rows[0];
  return { duplicate: false, row: await attempt(row, { to, subject, text, html }) };
}

// When a transactional mailbox is connected (Settings → Email accounts), customer & order emails are sent
// through it and appear in the dashboard inbox, threaded with the customer and order.
async function attemptViaAccount(row, msg, acct) {
  const outbox = require('./mail/outbox');
  const queued = await db.tx(async (c) => {
    const order = row.order_id ? (await c.query('SELECT id, customer_id FROM orders WHERE id = $1', [row.order_id])).rows[0] : null;
    const existingThread = order ? (await c.query('SELECT id FROM email_threads WHERE order_id = $1 AND account_id = $2 ORDER BY last_message_at DESC LIMIT 1', [order.id, acct.id])).rows[0] : null;
    const body = outbox.composeBody({ body: msg.text, account: acct, kind: 'transactional' });
    return outbox.queueMessage(c, {
      account: acct, threadId: existingThread ? existingThread.id : null, kind: 'transactional', to: msg.to, subject: msg.subject, body,
      orderId: order ? order.id : null, customerId: order ? order.customer_id : null, dedupeKey: `notif:${row.id}`, adminId: row.created_by,
    });
  });
  const res = await outbox.deliver(queued.message.id);
  const m = await db.one('SELECT status, last_error FROM email_messages WHERE id = $1', [queued.message.id]);
  if (m.status === 'sent') {
    return db.one(`UPDATE email_notifications SET status = 'sent', provider = $2, provider_message_id = $3, error = '', attempts = attempts + 1, sent_at = now() WHERE id = $1 RETURNING *`,
      [row.id, `account:${acct.email}`, String(queued.message.id)]);
  }
  const queuedLater = ['queued', 'scheduled', 'sending'].includes(m.status);
  return db.one(`UPDATE email_notifications SET status = $2, provider = $3, error = $4, attempts = attempts + 1 WHERE id = $1 RETURNING *`,
    [row.id, queuedLater ? 'pending' : 'failed', `account:${acct.email}`, (queuedLater ? `Queued in outbox: ${m.last_error || res.status}` : m.last_error || res.status).slice(0, 1000)]);
}

async function attempt(row, msg) {
  const acct = await require('./mail/accounts').transactionalAccount().catch(() => null);
  if (acct) {
    try {
      return await attemptViaAccount(row, msg, acct);
    } catch (err) {
      logger.error('email delivery via connected account failed', { notification: row.id, err });
      return db.one(`UPDATE email_notifications SET status = 'failed', error = $2, attempts = attempts + 1 WHERE id = $1 RETURNING *`, [row.id, String(err.message).slice(0, 1000)]);
    }
  }
  if (!config.emailConfigured()) {
    const upd = await db.one(
      `UPDATE email_notifications SET status = 'skipped', error = $2, attempts = attempts + 1 WHERE id = $1 RETURNING *`,
      [row.id, 'Email delivery is not configured (set EMAIL_FROM and an email provider).']
    );
    logger.warn('email not configured; notification skipped', { template: row.template, notification: row.id });
    return upd;
  }
  try {
    const res = await deliver(msg);
    return await db.one(
      `UPDATE email_notifications SET status = 'sent', provider = $2, provider_message_id = $3, error = '', attempts = attempts + 1, sent_at = now() WHERE id = $1 RETURNING *`,
      [row.id, res.provider, String(res.id || '').slice(0, 300)]
    );
  } catch (err) {
    logger.error('email delivery failed', { template: row.template, notification: row.id, err });
    return db.one(
      `UPDATE email_notifications SET status = 'failed', provider = $2, error = $3, attempts = attempts + 1 WHERE id = $1 RETURNING *`,
      [row.id, config.emailProvider(), String(err.message).slice(0, 1000)]
    );
  }
}

// Retry a failed/skipped notification (admin action). Rebuilds content from the template.
async function retry(notificationId, contentBuilder) {
  const row = await db.one('SELECT * FROM email_notifications WHERE id = $1', [notificationId]);
  if (!row) throw new Error('Notification not found');
  if (row.status === 'sent') return row;
  const msg = await contentBuilder(row);
  await db.query(`UPDATE email_notifications SET status = 'pending' WHERE id = $1`, [row.id]);
  return attempt(row, { to: row.to_address, ...msg });
}

async function sendCustomerTemplate(templateKey, order, { dedupeKey, extra = {}, adminId = null } = {}) {
  if (!order.email || !v.isEmail(order.email)) return { skipped: 'no_email' };
  const msg = await renderCustomerEmail(templateKey, order, extra);
  return sendLogged({
    orderId: order.id, template: templateKey, dedupeKey: dedupeKey || `${templateKey}:${order.id}`,
    to: order.email, adminId, ...msg,
  });
}

async function adminNewOrderEmail(order) {
  const settings = await getSettings();
  const recipients = (settings.notification_recipients || []).filter((e) => v.isEmail(e));
  if (!recipients.length && settings.business_email && v.isEmail(settings.business_email)) recipients.push(settings.business_email);
  if (!recipients.length && process.env.ADMIN_NOTIFICATION_EMAIL && v.isEmail(process.env.ADMIN_NOTIFICATION_EMAIL)) {
    recipients.push(process.env.ADMIN_NOTIFICATION_EMAIL);
  }
  const base = (config.baseUrl || settings.website_url || '').replace(/\/+$/, '');
  const snap = order.package_snapshot || {};
  const lines = [
    `New order request ${order.request_number}`,
    '',
    `Business: ${order.business_name}`,
    `Name: ${order.contact_name}`,
    `Phone: ${order.phone || '—'}`,
    `Email: ${order.email || '—'}`,
    `Website: ${order.website || '—'}`,
    `Shipping ZIP: ${order.shipping_zip}`,
    `Package: ${snap.name}${snap.price_cents !== null && snap.price_cents !== undefined ? ` — ${formatCents(snap.price_cents)}` : ' (quote request)'}`,
  ];
  if (order.custom_request) lines.push('', 'What they need:', order.custom_request);
  if (order.customer_notes) lines.push('', 'Customer notes:', order.customer_notes);
  if (order.file_count) lines.push('', `Files uploaded: ${order.file_count}`);
  lines.push('', `Open in admin: ${base ? `${base}/admin/orders/${order.id}` : `/admin/orders/${order.id}`}`);
  const text = lines.join('\n');
  const subject = `New Order Request — ${order.business_name}`.replace(/[\r\n]+/g, ' ');
  const results = [];
  for (const to of recipients) {
    results.push(await sendLogged({
      orderId: order.id, template: 'admin_new_order', dedupeKey: `admin_new_order:${order.id}:${to.toLowerCase()}`,
      to, subject, text, html: renderHtml(text, settings, base),
    }));
  }
  if (!recipients.length) {
    logger.warn('no admin notification recipients configured', { order: order.request_number });
  }
  return results;
}

module.exports = {
  deliver, fill, renderCustomerEmail, renderHtml, sendLogged, sendCustomerTemplate, adminNewOrderEmail,
  retry, templateVars, orderTotalLines, publicBase, escapeHtml,
};
