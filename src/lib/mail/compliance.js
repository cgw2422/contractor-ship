'use strict';
// U.S. commercial email (CAN-SPAM) safeguards: sender identification, physical address, working
// unsubscribe, a global suppression list, and immediate stop of all outreach to opted-out contacts.
const config = require('../../config');
const db = require('../../db/pool');
const security = require('../security');
const v = require('../validate');
const { getSettings } = require('../settings');

function normAddress(a) {
  return v.normalizeEmail(String(a || '').replace(/^.*<([^>]+)>.*$/, '$1'));
}

function domainOf(addr) {
  const i = addr.lastIndexOf('@');
  return i > 0 ? addr.slice(i) : '';
}

// Returns the matching suppression row (exact address or "@domain") or null.
async function findSuppression(address, c = db) {
  const a = normAddress(address);
  if (!a) return null;
  const r = await c.query('SELECT * FROM suppressions WHERE address = $1 OR address = $2 ORDER BY id LIMIT 1', [a, domainOf(a) || a]);
  return r.rows[0] || null;
}

async function logEvent(c, { messageId = null, accountId = null, campaignId = null, recipient = '', event, detail = '', adminId = null }) {
  await c.query(
    `INSERT INTO email_send_log (message_id, account_id, campaign_id, recipient, event, detail, admin_id) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [messageId, accountId, campaignId, String(recipient || '').slice(0, 300), event, String(detail || '').slice(0, 2000), adminId]
  );
}

async function logProspect(c, prospectId, type, message, { adminId = null, data = {} } = {}) {
  await c.query('INSERT INTO prospect_activity (prospect_id, admin_id, type, message, data) VALUES ($1,$2,$3,$4,$5)',
    [prospectId, adminId, type, message, JSON.stringify(data)]);
}

const STOP_LABELS = {
  replied: 'they replied', unsubscribed: 'they unsubscribed', do_not_contact: 'they asked not to be contacted',
  bounced: 'their email bounced', customer: 'they became a customer', manual: 'stopped manually',
  order_requested: 'they requested an order', not_interested: 'marked not interested', complaint: 'spam complaint',
  suppressed: 'address is on the suppression list', archived: 'prospect archived', campaign_removed: 'removed from campaign',
};

/**
 * Stop ALL scheduled outreach to a prospect: stops active/paused sequence enrollments and cancels any
 * queued/scheduled outreach email that has not started sending. Returns the number of items stopped.
 */
async function stopProspectOutreach(c, prospectId, reason, { adminId = null } = {}) {
  const enr = await c.query(
    `UPDATE campaign_enrollments SET status = 'stopped', stop_reason = $2, pending_message_id = NULL, next_step_due_at = NULL, updated_at = now()
     WHERE prospect_id = $1 AND status IN ('active','paused') RETURNING id, campaign_id`, [prospectId, reason]
  );
  const msgs = await c.query(
    `UPDATE email_messages SET status = 'cancelled', last_error = $2, updated_at = now()
     WHERE prospect_id = $1 AND kind = 'outreach' AND direction = 'out' AND status IN ('queued','scheduled') RETURNING id, account_id, campaign_id, to_addresses`,
    [prospectId, `Outreach stopped: ${STOP_LABELS[reason] || reason}`]
  );
  for (const m of msgs.rows) {
    await logEvent(c, { messageId: m.id, accountId: m.account_id, campaignId: m.campaign_id, recipient: m.to_addresses, event: 'cancelled', detail: `Outreach stopped: ${STOP_LABELS[reason] || reason}`, adminId });
  }
  const n = enr.rowCount + msgs.rowCount;
  if (n) {
    await logProspect(c, prospectId, 'sequence', `All scheduled outreach stopped — ${STOP_LABELS[reason] || reason} (${enr.rowCount} sequence${enr.rowCount === 1 ? '' : 's'}, ${msgs.rowCount} queued email${msgs.rowCount === 1 ? '' : 's'}).`, { adminId, data: { reason } });
  }
  return n;
}

const REASON_TO_STOP = { unsubscribe: 'unsubscribed', bounce: 'bounced', complaint: 'complaint', manual: 'suppressed', do_not_contact: 'do_not_contact', reply_opt_out: 'do_not_contact' };

/**
 * Add an address (or "@domain") to the global suppression list and immediately stop outreach to every
 * matching prospect. Opt-outs also move the prospect to "Do Not Contact".
 */
async function suppress(c, { address, reason, source = '', note = '', adminId = null }) {
  let a = String(address || '').trim().toLowerCase();
  if (a.startsWith('@')) {
    if (!/^@[a-z0-9.-]+\.[a-z]{2,}$/.test(a)) throw new Error('Enter a valid domain, like @example.com');
  } else {
    a = normAddress(a);
    if (!v.isEmail(a)) throw new Error('Enter a valid email address.');
  }
  const ins = await c.query(
    `INSERT INTO suppressions (address, reason, source, note, created_by) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (address) DO NOTHING RETURNING *`, [a, reason, source.slice(0, 200), note.slice(0, 1000), adminId]
  );
  const prospects = a.startsWith('@')
    ? (await c.query(`SELECT id, stage FROM prospects WHERE email_norm LIKE $1`, ['%' + a])).rows
    : (await c.query(`SELECT id, stage FROM prospects WHERE email_norm = $1`, [a])).rows;
  for (const p of prospects) {
    await stopProspectOutreach(c, p.id, REASON_TO_STOP[reason] || 'suppressed', { adminId });
    if (['unsubscribe', 'complaint', 'reply_opt_out', 'do_not_contact', 'manual'].includes(reason) && p.stage !== 'do_not_contact' && p.stage !== 'customer') {
      await c.query(`UPDATE prospects SET stage = 'do_not_contact', stage_changed_at = now(), updated_at = now() WHERE id = $1`, [p.id]);
      await logProspect(c, p.id, 'stage', `Stage set to Do Not Contact (${reason.replace(/_/g, ' ')}).`, { adminId });
    }
    if (ins.rowCount) await logProspect(c, p.id, 'system', `Email address added to the suppression list (${reason.replace(/_/g, ' ')}).`, { adminId });
  }
  if (ins.rowCount) await logEvent(c, { recipient: a, event: reason === 'bounce' ? 'bounce' : reason === 'complaint' ? 'complaint' : reason === 'unsubscribe' ? 'unsubscribe' : 'suppressed', detail: `${reason}${source ? ` via ${source}` : ''}${note ? ` — ${note}` : ''}`, adminId });
  return { added: ins.rowCount > 0, address: a, prospects: prospects.length };
}

async function unsuppress(c, id, adminId) {
  const r = await c.query('DELETE FROM suppressions WHERE id = $1 RETURNING *', [id]);
  if (r.rows[0]) await logEvent(c, { recipient: r.rows[0].address, event: 'unsuppressed', detail: `Removed from suppression list (was: ${r.rows[0].reason})`, adminId });
  return r.rows[0] || null;
}

function publicBase(settings) {
  return (config.baseUrl || settings.website_url || '').replace(/\/+$/, '');
}

// Creates a per-recipient unsubscribe token; only its hash is stored.
async function unsubscribeUrl(c, address, messageId, settings) {
  const token = security.randomToken(24);
  await c.query('INSERT INTO unsubscribe_tokens (token_hash, address, message_id) VALUES ($1,$2,$3)', [security.sha256(token), normAddress(address), messageId || null]);
  return { url: `${publicBase(settings)}/u/${token}`, token };
}

async function findUnsubscribeToken(token) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{20,64}$/.test(token)) return null;
  return db.one('SELECT * FROM unsubscribe_tokens WHERE token_hash = $1', [security.sha256(token)]);
}

function oneLineAddress(addr) {
  return String(addr || '').split(/\n+/).map((s) => s.trim()).filter(Boolean).join(', ');
}

function plausibleMailingAddress(addr) {
  const s = oneLineAddress(addr);
  return s.length >= 12 && /\d/.test(s) && /[A-Za-z]{2,}/.test(s);
}

// Footer appended to every outreach (commercial) email.
function footer(settings, unsubUrl) {
  const name = settings.outreach_legal_name || settings.business_name;
  return [
    '--',
    settings.outreach_identification || `This is a commercial message from ${name}.`,
    `${name} · ${oneLineAddress(settings.mailing_address)}`,
    `To stop receiving these emails, unsubscribe here: ${unsubUrl}`,
    'Or simply reply "unsubscribe".',
  ].join('\n');
}

/** Everything that must be configured before live outreach can be activated. */
async function outreachReadiness({ account = null } = {}) {
  const settings = await getSettings();
  const problems = [];
  if (!plausibleMailingAddress(settings.mailing_address)) problems.push({ key: 'address', msg: 'A valid physical business mailing address (Settings → Outreach & compliance).', href: '/admin/settings/outreach' });
  if (!String(settings.outreach_identification || '').trim() || !(settings.outreach_legal_name || settings.business_name)) problems.push({ key: 'identification', msg: 'Sender identification and legal business name (Settings → Outreach & compliance).', href: '/admin/settings/outreach' });
  if (!publicBase(settings)) problems.push({ key: 'base_url', msg: 'A public website URL (BASE_URL) so unsubscribe links work.', href: '/admin/settings#business' });
  if (settings.outreach_global_pause) problems.push({ key: 'paused', msg: 'All outreach is currently paused (Settings → Outreach & compliance).', href: '/admin/settings/outreach' });
  if (account) {
    if (account.purpose !== 'outreach') problems.push({ key: 'account_purpose', msg: `The sending account ${account.email} is not an outreach account.`, href: `/admin/settings/email-accounts/${account.id}` });
    if (account.status !== 'active') problems.push({ key: 'account_status', msg: `The sending account ${account.email} is ${account.status}.`, href: `/admin/settings/email-accounts/${account.id}` });
    if (!String(account.from_name || '').trim()) problems.push({ key: 'from_name', msg: `The sending account ${account.email} needs an accurate sender name.`, href: `/admin/settings/email-accounts/${account.id}` });
    if (account.provider === 'mock' && config.isProd && process.env.ALLOW_MOCK_EMAIL !== 'true') problems.push({ key: 'mock', msg: 'Test mailboxes cannot send in production.', href: `/admin/settings/email-accounts/${account.id}` });
  }
  return { ready: problems.length === 0, problems, settings };
}

module.exports = {
  normAddress, findSuppression, suppress, unsuppress, stopProspectOutreach, logEvent, logProspect,
  unsubscribeUrl, findUnsubscribeToken, footer, outreachReadiness, plausibleMailingAddress, oneLineAddress, publicBase, STOP_LABELS,
};
