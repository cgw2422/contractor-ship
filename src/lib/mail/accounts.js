'use strict';
// Connected email accounts: provider presets, encrypted credentials, sending limits and transports.
const config = require('../../config');
const db = require('../../db/pool');
const logger = require('../logger');
const secretbox = require('../secretbox');
const oauth = require('./oauth');

const PRESETS = {
  gmail: { label: 'Google Workspace / Gmail', smtp_host: 'smtp.gmail.com', smtp_port: 465, smtp_secure: true, imap_host: 'imap.gmail.com', imap_port: 993, imap_secure: true },
  microsoft: { label: 'Microsoft 365 / Outlook', smtp_host: 'smtp.office365.com', smtp_port: 587, smtp_secure: false, imap_host: 'outlook.office365.com', imap_port: 993, imap_secure: true },
  smtp: { label: 'Custom SMTP + IMAP' },
  mock: { label: 'Test mailbox (development only — nothing leaves the server)' },
};

// Hard ceilings regardless of the configured daily limit. Outreach is intentionally low-volume.
const PROVIDER_DAILY_CAP = { gmail: 500, microsoft: 1000, smtp: 2000, mock: 10000 };
const OUTREACH_DAILY_CAP = 200;
const OUTREACH_RECOMMENDED = 50;

function mockAllowed() {
  return !config.isProd || process.env.ALLOW_MOCK_EMAIL === 'true';
}

function effectiveDailyLimit(acct) {
  let n = Math.min(Number(acct.daily_limit) || 0, PROVIDER_DAILY_CAP[acct.provider] || 500);
  if (acct.purpose === 'outreach') n = Math.min(n, OUTREACH_DAILY_CAP);
  return n;
}

function windowOf(acct) {
  return { days: acct.send_days || [], start: acct.send_start_hour, end: acct.send_end_hour };
}

async function get(id, c = db) {
  const r = await c.query('SELECT * FROM email_accounts WHERE id = $1', [id]);
  return r.rows[0] || null;
}

async function list() {
  return db.many('SELECT * FROM email_accounts ORDER BY purpose, email');
}

// The account used for customer/order emails when one is connected and active.
async function transactionalAccount() {
  return db.one(`SELECT * FROM email_accounts WHERE purpose = 'transactional' AND status = 'active' ORDER BY id LIMIT 1`);
}

function credentials(acct) {
  return secretbox.decrypt(acct.credentials_enc);
}

async function saveCredentials(id, creds) {
  await db.query('UPDATE email_accounts SET credentials_enc = $2, updated_at = now() WHERE id = $1', [id, secretbox.encrypt(creds)]);
}

// Auth object for nodemailer / imapflow; refreshes OAuth access tokens when needed.
async function authFor(acct) {
  if (acct.auth_type === 'none') return null;
  const creds = credentials(acct);
  const user = acct.username || acct.email;
  if (acct.auth_type === 'password') return { user, pass: creds.password || '' };
  let tokens = creds;
  if (!tokens.access_token || !tokens.expires_at || tokens.expires_at - Date.now() < 120000) {
    tokens = await oauth.refresh(acct.provider, creds.refresh_token);
    await saveCredentials(acct.id, tokens);
  }
  return { user: acct.email, accessToken: tokens.access_token, oauth: true };
}

async function smtpTransport(acct) {
  const nodemailer = require('nodemailer');
  const a = await authFor(acct);
  return nodemailer.createTransport({
    host: acct.smtp_host, port: acct.smtp_port, secure: acct.smtp_secure, requireTLS: !acct.smtp_secure && acct.provider !== 'smtp' ? true : undefined,
    auth: a ? (a.oauth ? { type: 'OAuth2', user: a.user, accessToken: a.accessToken } : { user: a.user, pass: a.pass }) : undefined,
    connectionTimeout: 20000, greetingTimeout: 20000, socketTimeout: 60000,
    tls: process.env.SMTP_ALLOW_INSECURE_TLS === 'true' ? { rejectUnauthorized: false } : undefined,
  });
}

async function imapClient(acct) {
  const { ImapFlow } = require('imapflow');
  const a = await authFor(acct);
  return new ImapFlow({
    host: acct.imap_host, port: acct.imap_port, secure: acct.imap_secure,
    auth: a ? (a.oauth ? { user: a.user, accessToken: a.accessToken } : { user: a.user, pass: a.pass }) : undefined,
    logger: false, emitLogs: false, connectionTimeout: 20000, greetingTimeout: 20000, socketTimeout: 120000,
  });
}

// Verifies SMTP (and IMAP when sync is enabled). Never sends a message.
async function testConnection(acct) {
  const results = [];
  let ok = true;
  try {
    if (acct.provider === 'mock') {
      if (!mockAllowed()) throw new Error('Test mailboxes are disabled in production.');
      results.push('Test mailbox ready (messages are stored locally and never delivered).');
    } else {
      const t = await smtpTransport(acct);
      await t.verify();
      t.close();
      results.push(`SMTP OK (${acct.smtp_host}:${acct.smtp_port}).`);
      if (acct.sync_enabled && acct.imap_host) {
        const client = await imapClient(acct);
        await client.connect();
        const mb = await client.mailboxOpen(acct.imap_mailbox || 'INBOX', { readOnly: true });
        results.push(`IMAP OK (${acct.imap_host}, ${mb.exists} messages in ${mb.path}).`);
        await client.logout().catch(() => {});
      }
    }
  } catch (err) {
    ok = false;
    results.push(`Failed: ${friendlyError(err)}`);
  }
  const message = results.join(' ');
  await db.query(
    `UPDATE email_accounts SET last_test_at = now(), last_test_ok = $2, last_test_message = $3,
       status = CASE WHEN $2 AND status = 'error' THEN 'active' ELSE status END, updated_at = now() WHERE id = $1`,
    [acct.id, ok, message.slice(0, 1000)]
  );
  logger.info('email account connection test', { account: acct.id, ok });
  return { ok, message };
}

function friendlyError(err) {
  const m = String((err && (err.response || err.message)) || err);
  if (/Invalid login|authentication failed|AUTHENTICATIONFAILED|535/i.test(m)) {
    return `Sign-in was rejected. Check the username/password (Gmail and Outlook need an app password or OAuth). (${m.slice(0, 160)})`;
  }
  if (/ENOTFOUND|EAI_AGAIN/.test(m)) return `Server not found — check the host name. (${m.slice(0, 120)})`;
  if (/ECONNREFUSED|ETIMEDOUT|timeout/i.test(m)) return `Could not connect — check the host, port and security setting. (${m.slice(0, 120)})`;
  return m.slice(0, 300);
}

// Messages sent (or in flight) from this account in the last 24 hours.
async function sentLast24h(accountId, c = db, excludeId = null) {
  const r = await c.query(
    `SELECT count(*)::int AS n FROM email_messages WHERE account_id = $1 AND direction = 'out' AND id IS DISTINCT FROM $2
       AND ((status = 'sent' AND sent_at > now() - interval '24 hours') OR status = 'sending')`, [accountId, excludeId]
  );
  return r.rows[0].n;
}

module.exports = {
  PRESETS, PROVIDER_DAILY_CAP, OUTREACH_DAILY_CAP, OUTREACH_RECOMMENDED,
  mockAllowed, effectiveDailyLimit, windowOf, get, list, transactionalAccount,
  credentials, saveCredentials, authFor, smtpTransport, imapClient, testConnection, friendlyError, sentLast24h,
};
