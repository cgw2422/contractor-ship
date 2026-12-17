'use strict';
// Inbox synchronization: IMAP (Gmail / Microsoft 365 via OAuth, or any IMAP server) and the local test mailbox.
// Fetches only new messages (UID-based) and never changes flags in the user's mailbox.
const db = require('../../db/pool');
const logger = require('../logger');
const accounts = require('./accounts');
const ingest = require('./ingest');

const FIRST_SYNC_DAYS = 14;
const MAX_PER_SYNC = 200;

async function withAccountLock(accountId, fn) {
  const client = await db.pool.connect();
  try {
    const got = (await client.query('SELECT pg_try_advisory_lock(7700, $1::int) AS ok', [Number(accountId)])).rows[0].ok;
    if (!got) return { skipped: true, reason: 'A sync is already running for this account.' };
    try {
      return await fn();
    } finally {
      await client.query('SELECT pg_advisory_unlock(7700, $1::int)', [Number(accountId)]);
    }
  } finally {
    client.release();
  }
}

async function syncMock(acct) {
  const rows = await db.many(`SELECT * FROM mock_mailbox WHERE account_id = $1 AND direction = 'in' AND NOT fetched ORDER BY id LIMIT $2`, [acct.id, MAX_PER_SYNC]);
  let n = 0;
  for (const r of rows) {
    const res = await ingest.ingestRaw(acct, Buffer.from(r.raw, 'utf8'));
    await db.query('UPDATE mock_mailbox SET fetched = TRUE WHERE id = $1', [r.id]);
    if (!res.duplicate) n++;
  }
  return n;
}

async function syncImap(acct) {
  const client = await accounts.imapClient(acct);
  let n = 0;
  await client.connect();
  try {
    const lock = await client.getMailboxLock(acct.imap_mailbox || 'INBOX');
    try {
      const mb = client.mailbox;
      let lastUid = Number(acct.imap_last_uid) || 0;
      if (acct.imap_uidvalidity && String(acct.imap_uidvalidity) !== String(mb.uidValidity)) lastUid = 0; // mailbox was rebuilt
      let uids;
      if (lastUid > 0) {
        uids = (await client.search({ uid: `${lastUid + 1}:*` }, { uid: true })) || [];
      } else {
        uids = (await client.search({ since: new Date(Date.now() - FIRST_SYNC_DAYS * 86400000) }, { uid: true })) || [];
      }
      uids = uids.filter((u) => u > lastUid).sort((a, b) => a - b).slice(-MAX_PER_SYNC);
      for (const uid of uids) {
        const msg = await client.fetchOne(String(uid), { source: true, uid: true }, { uid: true });
        if (msg && msg.source) {
          const res = await ingest.ingestRaw(acct, msg.source, { imapUid: uid });
          if (!res.duplicate) n++;
        }
        lastUid = Math.max(lastUid, uid);
        await db.query('UPDATE email_accounts SET imap_last_uid = $2, imap_uidvalidity = $3 WHERE id = $1', [acct.id, lastUid, String(mb.uidValidity)]);
      }
      if (!uids.length) await db.query('UPDATE email_accounts SET imap_uidvalidity = $2 WHERE id = $1', [acct.id, String(mb.uidValidity)]);
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => {});
  }
  return n;
}

/** Sync one account. Records status/errors on the account row; never throws. */
async function syncAccount(accountId) {
  return withAccountLock(accountId, async () => {
    const acct = await accounts.get(accountId);
    if (!acct || !acct.sync_enabled) return { skipped: true, reason: 'Sync disabled' };
    if (acct.provider !== 'mock' && !acct.imap_host) return { skipped: true, reason: 'No IMAP server configured' };
    await db.query(`UPDATE email_accounts SET last_sync_status = 'running' WHERE id = $1`, [acct.id]);
    try {
      const n = acct.provider === 'mock' ? await syncMock(acct) : await syncImap(acct);
      await db.query(`UPDATE email_accounts SET last_sync_at = now(), last_sync_status = 'ok', last_sync_error = '' WHERE id = $1`, [acct.id]);
      return { ok: true, fetched: n };
    } catch (err) {
      const msg = accounts.friendlyError(err);
      await db.query(`UPDATE email_accounts SET last_sync_at = now(), last_sync_status = 'error', last_sync_error = $2 WHERE id = $1`, [acct.id, msg]);
      logger.warn('email sync failed', { account: acct.id, err: msg });
      return { ok: false, error: msg };
    }
  });
}

module.exports = { syncAccount, withAccountLock };
