'use strict';
// Incoming mail: parse, de-duplicate, thread, associate with prospect/customer/order, and react
// (stop sequences on genuine replies, suppress opt-outs / hard bounces / complaints).
const crypto = require('crypto');
const db = require('../../db/pool');
const logger = require('../logger');
const files = require('../files');
const v = require('../validate');
const { getSettings } = require('../settings');
const compliance = require('./compliance');
const store = require('./store');

const MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024;

function headerValue(parsed, name) {
  const h = parsed.headers && parsed.headers.get(name);
  if (!h) return '';
  if (typeof h === 'string') return h;
  if (h.value !== undefined) return String(h.value);
  if (h.text) return h.text;
  return String(h);
}

function contentType(parsed) {
  const h = parsed.headers && parsed.headers.get('content-type');
  if (!h) return { value: '', params: {} };
  return { value: String(h.value || '').toLowerCase(), params: h.params || {} };
}

function addressesOf(field) {
  if (!field) return [];
  const list = Array.isArray(field) ? field : [field];
  const out = [];
  for (const f of list) for (const a of f.value || []) if (a.address) out.push({ address: a.address.toLowerCase(), name: a.name || '' });
  return out;
}

function attachmentText(parsed, types) {
  return (parsed.attachments || [])
    .filter((a) => types.includes(String(a.contentType || '').toLowerCase()))
    .map((a) => (Buffer.isBuffer(a.content) ? a.content.toString('utf8') : String(a.content || '')))
    .join('\n');
}

/** Bounce (DSN) details: failed recipients with status codes, plus the original Message-ID when present. */
function parseBounce(parsed) {
  const ct = contentType(parsed);
  const from = addressesOf(parsed.from).map((a) => a.address).join(' ');
  const isReport = ct.value === 'multipart/report' && String(ct.params['report-type'] || '').toLowerCase() === 'delivery-status';
  const failedHeader = headerValue(parsed, 'x-failed-recipients');
  const looksLikeBounce = isReport || Boolean(failedHeader) || (/mailer-daemon|postmaster/i.test(from) && /undeliver|delivery (status|failure|has failed)|returned mail|failure notice/i.test(parsed.subject || ''));
  if (!looksLikeBounce) return null;
  const dsn = attachmentText(parsed, ['message/delivery-status', 'message/global-delivery-status']) || parsed.text || '';
  const recipients = [];
  const blocks = dsn.split(/\n\s*\n/);
  for (const b of blocks) {
    const rm = /(?:Final|Original)-Recipient:\s*(?:rfc822;)?\s*<?([^\s>]+@[^\s>]+)>?/i.exec(b);
    if (!rm) continue;
    const status = (/^Status:\s*([245]\.\d{1,3}\.\d{1,3})/im.exec(b) || [])[1] || '';
    const action = (/^Action:\s*(\w+)/im.exec(b) || [])[1] || '';
    recipients.push({ address: rm[1].toLowerCase(), status, hard: status.startsWith('5') || (!status && /failed/i.test(action)) });
  }
  if (!recipients.length && failedHeader) {
    for (const a of failedHeader.split(/[,\s]+/).filter((x) => x.includes('@'))) recipients.push({ address: a.toLowerCase(), status: '', hard: true });
  }
  const orig = attachmentText(parsed, ['message/rfc822', 'text/rfc822-headers', 'message/global-headers']) || dsn;
  const origId = (/^Message-ID:\s*(<[^>]+>)/im.exec(orig) || [])[1] || '';
  // De-duplicate by address (Original- and Final-Recipient often both appear)
  const seen = new Map();
  for (const r of recipients) if (!seen.has(r.address) || r.hard) seen.set(r.address, r);
  return { recipients: [...seen.values()], originalMessageId: origId };
}

/** Abuse/spam complaint (ARF feedback report). */
function parseComplaint(parsed) {
  const ct = contentType(parsed);
  if (!(ct.value === 'multipart/report' && String(ct.params['report-type'] || '').toLowerCase() === 'feedback-report')) return null;
  const fb = attachmentText(parsed, ['message/feedback-report']);
  const orig = attachmentText(parsed, ['message/rfc822', 'text/rfc822-headers']);
  const addrs = new Set();
  for (const m of fb.matchAll(/^(?:Original-Rcpt-To|Removal-Recipient):\s*<?([^\s>]+@[^\s>]+)>?/gim)) addrs.add(m[1].toLowerCase());
  if (!addrs.size) {
    const to = (/^To:\s*(.+)$/im.exec(orig) || [])[1] || '';
    for (const a of store.parseAddressList(to)) addrs.add(a);
  }
  return { recipients: [...addrs], originalMessageId: (/^Message-ID:\s*(<[^>]+>)/im.exec(orig) || [])[1] || '' };
}

function isAutoReply(parsed) {
  const auto = headerValue(parsed, 'auto-submitted').toLowerCase();
  if (auto && auto !== 'no') return true;
  if (headerValue(parsed, 'x-autoreply') || headerValue(parsed, 'x-autorespond')) return true;
  if (/^auto_reply$/i.test(headerValue(parsed, 'precedence'))) return true;
  return /^(auto(matic)?[ -]?reply|out of (the )?office|autoreply|away from (the )?office|on vacation)\b/i.test(String(parsed.subject || '').trim());
}

// Only the newly written part of a reply (quoted history and our footer are ignored).
function latestReplyText(text) {
  const lines = String(text || '').split('\n');
  const out = [];
  for (const line of lines) {
    if (/^\s*>/.test(line)) break;
    if (/^On .{4,200}wrote:\s*$/i.test(line.trim())) break;
    if (/^-{2,}\s*(Original|Forwarded) Message/i.test(line.trim())) break;
    if (/^_{5,}$/.test(line.trim())) break;
    if (/^From:\s.+/i.test(line.trim()) && out.length) break;
    out.push(line);
  }
  return out.join('\n').trim();
}

const OPT_OUT_RE = /\b(unsubscribe|remove me|take me off|opt[ -]?out|stop (e-?mailing|emailing|contacting|sending)|do not (e-?mail|contact)|don'?t (e-?mail|contact)|no more emails?)\b/i;

function detectOptOut(text) {
  const t = latestReplyText(text);
  return t.length > 0 && t.length < 2000 && OPT_OUT_RE.test(t);
}

async function findThreadByRefs(c, accountId, refs) {
  if (!refs.length) return null;
  const r = await c.query(
    `SELECT thread_id FROM email_messages WHERE message_id_header = ANY($1) AND thread_id IS NOT NULL
     ORDER BY (account_id = $2) DESC, id DESC LIMIT 1`, [refs, accountId]
  );
  return r.rows[0] ? r.rows[0].thread_id : null;
}

async function findThreadBySubject(c, accountId, subject, fromAddr) {
  const norm = store.subjectNorm(subject);
  if (!norm || norm.length < 4) return null;
  const r = await c.query(
    `SELECT id FROM email_threads WHERE account_id = $1 AND subject_norm = $2 AND $3 = ANY(participants)
       AND last_message_at > now() - interval '60 days' ORDER BY last_message_at DESC LIMIT 1`, [accountId, norm, fromAddr]
  );
  return r.rows[0] ? r.rows[0].id : null;
}

async function associate(c, fromAddr, subject) {
  const prospect = (await c.query(`SELECT id, customer_id FROM prospects WHERE email_norm = $1 AND archived_at IS NULL ORDER BY id LIMIT 1`, [fromAddr])).rows[0] || null;
  let customerId = prospect && prospect.customer_id ? prospect.customer_id : null;
  if (!customerId) {
    const cu = (await c.query(`SELECT id FROM customers WHERE email_norm = $1 AND merged_into_id IS NULL ORDER BY id LIMIT 1`, [fromAddr])).rows[0];
    customerId = cu ? cu.id : null;
  }
  let orderId = null;
  const num = /\bCPS-(\d{3,9})\b/i.exec(subject || '');
  if (num) {
    const o = (await c.query('SELECT id, customer_id FROM orders WHERE request_number = $1', [`CPS-${num[1]}`])).rows[0];
    if (o && (!customerId || o.customer_id === customerId)) { orderId = o.id; customerId = customerId || o.customer_id; }
  }
  if (!orderId && customerId) {
    const o = (await c.query(`SELECT id FROM orders WHERE customer_id = $1 AND archived_at IS NULL AND status NOT IN ('completed','cancelled') ORDER BY created_at DESC LIMIT 1`, [customerId])).rows[0];
    orderId = o ? o.id : null;
  }
  return { prospectId: prospect ? prospect.id : null, customerId, orderId };
}

async function saveAttachments(c, messageId, parsed, { skip = false } = {}) {
  if (skip) return 0;
  let n = 0;
  for (const a of parsed.attachments || []) {
    const ctype = String(a.contentType || '').toLowerCase();
    if (ctype.startsWith('message/') || ctype === 'text/rfc822-headers') continue;
    const buf = Buffer.isBuffer(a.content) ? a.content : Buffer.from(String(a.content || ''));
    if (!buf.length || buf.length > MAX_ATTACHMENT_BYTES) continue;
    if (a.related && a.contentDisposition !== 'attachment' && buf.length < 20 * 1024) continue; // tiny inline images (signatures, logos)
    const detected = files.detectType(buf);
    const nameExt = (/\.([a-z0-9]{1,8})$/i.exec(a.filename || '') || [])[1];
    const ext = detected || (nameExt ? nameExt.toLowerCase() : 'bin');
    const mime = detected ? files.TYPES[detected].mime : 'application/octet-stream';
    const row = await files.saveFile(c, { file: { buffer: buf, size: buf.length, originalname: a.filename || `attachment.${ext}` }, ext, mime, kind: 'email_attachment' });
    await store.attachFiles(c, messageId, [row.id]);
    n++;
  }
  return n;
}

/**
 * Ingest one raw RFC 822 message for an account. Idempotent per (account, Message-ID).
 * Returns { message, duplicate, effects[] }.
 */
async function ingestRaw(account, raw, { imapUid = null } = {}) {
  const { simpleParser } = require('mailparser');
  const parsed = await simpleParser(raw, { skipHtmlToText: false, skipTextLinks: true });
  return ingestParsed(account, parsed, { imapUid, rawHash: crypto.createHash('sha256').update(raw).digest('hex') });
}

async function ingestParsed(account, parsed, { imapUid = null, rawHash = '' } = {}) {
  const settings = await getSettings();
  const messageId = (parsed.messageId || '').trim() || `<${rawHash.slice(0, 32) || crypto.randomBytes(16).toString('hex')}@no-message-id.local>`;
  const from = addressesOf(parsed.from)[0] || { address: '', name: '' };
  const to = addressesOf(parsed.to);
  const cc = addressesOf(parsed.cc);
  const effects = [];

  return db.tx(async (c) => {
    const dup = (await c.query(`SELECT * FROM email_messages WHERE account_id = $1 AND direction = 'in' AND message_id_header = $2`, [account.id, messageId])).rows[0];
    if (dup) return { message: dup, duplicate: true, effects };
    // A copy of a message we sent ourselves (e.g. a Bcc/self-copy) is not new inbound mail.
    const own = (await c.query(`SELECT id FROM email_messages WHERE direction = 'out' AND message_id_header = $1`, [messageId])).rows[0];
    if (own) return { message: null, duplicate: true, effects };

    const bounce = parseBounce(parsed);
    const complaint = bounce ? null : parseComplaint(parsed);
    const auto = !bounce && !complaint && isAutoReply(parsed);
    const kind = bounce ? 'bounce' : complaint ? 'complaint' : auto ? 'auto_reply' : 'normal';

    const refs = [parsed.inReplyTo, ...(Array.isArray(parsed.references) ? parsed.references : parsed.references ? String(parsed.references).split(/\s+/) : [])]
      .concat(bounce && bounce.originalMessageId ? [bounce.originalMessageId] : [], complaint && complaint.originalMessageId ? [complaint.originalMessageId] : [])
      .map((s) => String(s || '').trim()).filter(Boolean);

    let threadId = await findThreadByRefs(c, account.id, refs);
    if (!threadId && kind === 'normal') threadId = await findThreadBySubject(c, account.id, parsed.subject, from.address);
    let thread = threadId ? (await c.query('SELECT * FROM email_threads WHERE id = $1', [threadId])).rows[0] : null;
    const assoc = kind === 'normal' || kind === 'auto_reply' ? await associate(c, from.address, parsed.subject) : { prospectId: null, customerId: null, orderId: null };
    if (!thread) {
      thread = await store.createThread(c, {
        accountId: account.id, subject: parsed.subject || '(no subject)', participants: from.address ? [from.address] : [],
        prospectId: assoc.prospectId, customerId: assoc.customerId, orderId: assoc.orderId,
      });
    } else {
      await c.query(
        `UPDATE email_threads SET prospect_id = COALESCE(prospect_id, $2), customer_id = COALESCE(customer_id, $3), order_id = COALESCE(order_id, $4), archived_at = NULL WHERE id = $1`,
        [thread.id, assoc.prospectId, assoc.customerId, assoc.orderId]
      );
    }
    const prospectId = thread.prospect_id || assoc.prospectId;
    const received = parsed.date && !Number.isNaN(parsed.date.getTime()) && parsed.date.getTime() < Date.now() + 3600000 ? parsed.date : new Date();
    const text = String(parsed.text || '').slice(0, 500000);
    const flags = [];
    if (kind === 'normal' && settings.outreach_detect_opt_out && detectOptOut(text)) flags.push('opt_out_detected');

    const ins = await c.query(
      `INSERT INTO email_messages (thread_id, account_id, direction, status, kind, message_id_header, in_reply_to, references_header,
         from_address, from_name, to_addresses, cc_addresses, recipients, subject, body_text, snippet, received_at, imap_uid,
         prospect_id, customer_id, order_id, auto_flags)
       VALUES ($1,$2,'in','received',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
       ON CONFLICT DO NOTHING RETURNING *`,
      [thread.id, account.id, kind, messageId, String(parsed.inReplyTo || '').slice(0, 500), refs.join(' ').slice(0, 4000),
        from.address, from.name.slice(0, 200), to.map((a) => (a.name ? `${a.name} <${a.address}>` : a.address)).join(', ').slice(0, 2000),
        cc.map((a) => a.address).join(', ').slice(0, 2000), [...to, ...cc].map((a) => a.address),
        String(parsed.subject || '(no subject)').slice(0, 300), text, store.snippetOf(latestReplyText(text) || text), received, imapUid,
        prospectId, thread.customer_id || assoc.customerId, thread.order_id || assoc.orderId, flags]
    );
    if (!ins.rows.length) return { message: null, duplicate: true, effects };
    const msg = ins.rows[0];
    await saveAttachments(c, msg.id, parsed, { skip: kind === 'bounce' || kind === 'complaint' });
    await store.refreshThread(c, thread.id);

    // ---- Effects ----
    if (bounce) {
      for (const r of bounce.recipients) {
        const orig = (await c.query(
          `UPDATE email_messages SET bounced_at = now() WHERE id = (SELECT id FROM email_messages WHERE direction = 'out' AND status = 'sent' AND $1 = ANY(recipients) ORDER BY sent_at DESC LIMIT 1) RETURNING id, prospect_id`, [r.address]
        )).rows[0];
        if (r.hard) {
          await compliance.suppress(c, { address: r.address, reason: 'bounce', source: 'bounce notification', note: r.status ? `Status ${r.status}` : '' });
          effects.push(`suppressed:${r.address}`);
        } else {
          await compliance.logEvent(c, { messageId: orig ? orig.id : null, accountId: account.id, recipient: r.address, event: 'bounce', detail: `Soft bounce ${r.status} (not suppressed)` });
        }
        if (orig && orig.prospect_id) await compliance.logProspect(c, orig.prospect_id, 'email', `Email ${r.hard ? 'bounced (permanent)' : 'delayed/soft bounce'}${r.status ? ` — ${r.status}` : ''}.`);
      }
    } else if (complaint) {
      for (const a of complaint.recipients) {
        await compliance.suppress(c, { address: a, reason: 'complaint', source: 'feedback report' });
        effects.push(`complaint:${a}`);
      }
    } else if (kind === 'normal' && prospectId) {
      const p = (await c.query('SELECT * FROM prospects WHERE id = $1 FOR UPDATE', [prospectId])).rows[0];
      if (p && p.email_norm === from.address) {
        await c.query(`UPDATE prospects SET replied_at = COALESCE(replied_at, now()), last_contacted_at = GREATEST(last_contacted_at, now()), updated_at = now() WHERE id = $1`, [p.id]);
        await compliance.logProspect(c, p.id, 'email', `Reply received: "${msg.subject}" — ${msg.snippet}`, { data: { message_id: msg.id, thread_id: thread.id } });
        if (['new', 'ready', 'contacted'].includes(p.stage)) {
          await c.query(`UPDATE prospects SET stage = 'replied', stage_changed_at = now() WHERE id = $1`, [p.id]);
          await compliance.logProspect(c, p.id, 'stage', 'Stage changed to Replied (reply received).');
        }
        await compliance.stopProspectOutreach(c, p.id, 'replied');
        effects.push('sequence_stopped');
        if (flags.includes('opt_out_detected')) {
          await compliance.suppress(c, { address: from.address, reason: 'reply_opt_out', source: 'reply', note: latestReplyText(text).slice(0, 300) });
          effects.push('opt_out');
        }
      }
    } else if (kind === 'normal' && flags.includes('opt_out_detected')) {
      // Not a known prospect, but they asked to stop: honor it anyway.
      const sent = (await c.query(`SELECT 1 FROM email_messages WHERE direction = 'out' AND kind = 'outreach' AND $1 = ANY(recipients) LIMIT 1`, [from.address])).rows[0];
      if (sent) { await compliance.suppress(c, { address: from.address, reason: 'reply_opt_out', source: 'reply' }); effects.push('opt_out'); }
    }
    logger.info('email received', { account: account.id, message: msg.id, kind, effects });
    return { message: msg, duplicate: false, effects };
  });
}

module.exports = { ingestRaw, ingestParsed, parseBounce, parseComplaint, isAutoReply, latestReplyText, detectOptOut };
