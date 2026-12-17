'use strict';
// Threads & messages persistence helpers shared by the outbox (sending) and ingest (receiving).
const crypto = require('crypto');

function subjectNorm(subject) {
  let s = String(subject || '').trim();
  for (let i = 0; i < 5; i++) s = s.replace(/^\s*((re|fw|fwd|aw|sv)\s*(\[\d+\])?\s*:\s*)/i, '');
  return s.toLowerCase().replace(/\s+/g, ' ').slice(0, 200);
}

function snippetOf(text) {
  return String(text || '').replace(/^>.*$/gm, '').replace(/\s+/g, ' ').trim().slice(0, 180);
}

function domainFor(email) {
  const d = String(email || '').split('@')[1] || 'contractorprintsupply.local';
  return d.replace(/[^a-z0-9.-]/gi, '') || 'contractorprintsupply.local';
}

function newMessageId(fromEmail) {
  return `<${crypto.randomBytes(16).toString('hex')}@${domainFor(fromEmail)}>`;
}

// Parse "a@x.com, Bob <b@y.com>" into normalized addresses.
function parseAddressList(str) {
  const out = [];
  for (const part of String(str || '').split(/[,;\n]+/)) {
    const m = /<([^>]+)>/.exec(part);
    const a = (m ? m[1] : part).trim().toLowerCase();
    if (a) out.push(a);
  }
  return [...new Set(out)];
}

async function createThread(c, { accountId = null, subject = '', participants = [], prospectId = null, customerId = null, orderId = null }) {
  const r = await c.query(
    `INSERT INTO email_threads (account_id, subject, subject_norm, participants, prospect_id, customer_id, order_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [accountId, String(subject).slice(0, 300), subjectNorm(subject), participants, prospectId, customerId, orderId]
  );
  return r.rows[0];
}

// Recompute denormalized thread counters from its messages.
async function refreshThread(c, threadId) {
  if (!threadId) return;
  await c.query(
    `UPDATE email_threads t SET
       message_count = s.cnt, unread_count = s.unread, has_inbound = s.inbound > 0,
       last_message_at = COALESCE(s.last_at, t.last_message_at), last_inbound_at = s.last_in,
       participants = (SELECT ARRAY(SELECT DISTINCT unnest(t.participants || s.addrs)))
     FROM (
       SELECT count(*) FILTER (WHERE status IN ('sent','received','sending'))::int AS cnt,
              count(*) FILTER (WHERE direction = 'in' AND read_at IS NULL)::int AS unread,
              count(*) FILTER (WHERE direction = 'in')::int AS inbound,
              max(COALESCE(sent_at, received_at)) AS last_at,
              max(received_at) FILTER (WHERE direction = 'in') AS last_in,
              COALESCE(array_agg(DISTINCT lower(from_address)) FILTER (WHERE direction = 'in' AND from_address <> ''), '{}') AS addrs
       FROM email_messages WHERE thread_id = $1 AND status NOT IN ('draft','cancelled')
     ) s WHERE t.id = $1`, [threadId]
  );
}

async function attachFiles(c, messageId, fileIds) {
  for (const fid of fileIds || []) {
    await c.query('INSERT INTO email_attachments (message_id, file_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [messageId, fid]);
  }
}

module.exports = { subjectNorm, snippetOf, newMessageId, parseAddressList, createThread, refreshThread, attachFiles, domainFor };
