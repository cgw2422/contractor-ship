'use strict';
// Outreach campaigns & follow-up sequences. Campaigns never send until an administrator explicitly
// activates them, and every message is created individually (one recipient per email).
const db = require('../db/pool');
const logger = require('./logger');
const v = require('./validate');
const { getSettings } = require('./settings');
const { NO_OUTREACH_STAGES } = require('./constants');
const accounts = require('./mail/accounts');
const compliance = require('./mail/compliance');
const personalize = require('./mail/personalize');
const outbox = require('./mail/outbox');
const tz = require('./tz');

const DEFAULT_TEMPLATES = [
  {
    key: 'introduction', name: 'Introduction', category: 'introduction', subject: 'Printing for your business',
    body: "Hey {{first_name}},\n\nI'm Cody with Contractor Print Supply. We help contractors get things like door hangers, yard signs, and business cards without having to worry about designing everything or dealing with a complicated print ordering process.\n\nI wanted to introduce myself in case you ever need anything printed for {{business_name}}.\n\nI'd be happy to help.\n\nCody\nContractor Print Supply",
  },
  {
    key: 'door_hangers', name: 'Door hanger outreach', category: 'introduction', subject: 'Door hangers for {{business_name}}',
    body: "Hey {{first_name}},\n\nDo you ever leave door hangers around the neighborhoods where you're already working?\n\nWe handle the design, printing, and shipping of custom door hangers for contractors.\n\nWe currently offer 1,000 custom door hangers for $249, including basic design and standard shipping to eligible addresses.\n\nIf you ever need some, I'd be happy to help.\n\nCody",
  },
  {
    key: 'first_follow_up', name: 'First follow-up', category: 'follow_up', subject: 'Following up',
    body: 'Hey {{first_name}},\n\nJust wanted to follow up on my previous email.\n\nIf you ever need yard signs, door hangers, business cards, or anything else printed, feel free to reach out.\n\nHappy to help whenever you need something.\n\nCody',
  },
  {
    key: 'final_follow_up', name: 'Final follow-up', category: 'follow_up', subject: 'Keep us in mind',
    body: "Hey {{first_name}},\n\nI'll leave you with my information in case you need any printing down the road.\n\nWe handle everything from the design to getting your printed materials delivered.\n\nThanks for your time!\n\nCody\nContractor Print Supply",
  },
];

// Default sequence: Day 1 introduction, Day 4 first follow-up, Day 10 final follow-up.
const DEFAULT_SEQUENCE = [
  { day_offset: 1, template: 'Introduction', thread_reply: false },
  { day_offset: 4, template: 'First follow-up', thread_reply: true },
  { day_offset: 10, template: 'Final follow-up', thread_reply: true },
];

async function seedTemplates(c) {
  const n = (await c.query('SELECT count(*)::int AS n FROM outreach_templates')).rows[0].n;
  if (n > 0) return 0;
  for (const t of DEFAULT_TEMPLATES) {
    await c.query('INSERT INTO outreach_templates (name, subject, body, category) VALUES ($1,$2,$3,$4)', [t.name, t.subject, t.body, t.category]);
  }
  return DEFAULT_TEMPLATES.length;
}

function orderFormUrl(settings) {
  const base = compliance.publicBase(settings);
  return base ? `${base}/#order` : '';
}

function campaignWindow(campaign, account) {
  const w = { days: campaign.send_days || [], start: campaign.send_start_hour, end: campaign.send_end_hour };
  return account ? tz.intersectWindows(w, accounts.windowOf(account)) : w;
}

/** Render subject/body for a prospect (no side effects). */
function renderFor(prospect, tpl, { account, settings, unsubscribeUrl }) {
  const vars = personalize.prospectVars(prospect, {
    senderName: (account && account.from_name) || settings.business_name,
    orderFormUrl: orderFormUrl(settings),
    unsubscribeUrl,
  });
  return personalize.renderTemplate(tpl, vars);
}

/** Full preview (body + signature + compliance footer) exactly as it would be sent. */
function preview(prospect, tpl, { account, settings }) {
  const unsub = `${compliance.publicBase(settings) || 'https://your-site'}/u/example-unsubscribe-link`;
  const r = renderFor(prospect, tpl, { account, settings, unsubscribeUrl: unsub });
  const body = outbox.composeBody({ body: r.body, account, kind: 'outreach', footer: compliance.footer(settings, unsub) });
  return { subject: r.subject, body, from: account ? outbox.fromHeader(account) : '', to: prospect.email };
}

/**
 * Queue one outreach email to a prospect (individual send, scheduled send, or a campaign step).
 * Adds the unsubscribe link, List-Unsubscribe headers and the commercial footer.
 */
async function queueOutreach(c, { account, prospect, subject, body, settings, scheduledAt = null, status = 'queued', campaignId = null,
  enrollmentId = null, stepNo = null, threadId = null, inReplyTo = '', references = '', dedupeKey = null, adminId = null, renderTemplate = true, attachments = [] }) {
  if (!prospect.email || !v.isEmail(prospect.email_norm || v.normalizeEmail(prospect.email))) throw new Error('This prospect has no valid email address.');
  const sup = await compliance.findSuppression(prospect.email, c);
  if (sup) throw new Error(`${prospect.email} is on the suppression list (${sup.reason.replace(/_/g, ' ')}).`);
  if (prospect.stage === 'do_not_contact') throw new Error('This prospect is marked Do Not Contact.');
  if (dedupeKey) {
    const existing = (await c.query('SELECT * FROM email_messages WHERE dedupe_key = $1', [dedupeKey])).rows[0];
    if (existing) return { message: existing, duplicate: true };
  }
  const { url: unsubUrl } = await compliance.unsubscribeUrl(c, prospect.email, null, settings);
  let finalSubject = subject; let finalBody = body;
  if (renderTemplate) {
    const r = renderFor(prospect, { subject, body }, { account, settings, unsubscribeUrl: unsubUrl });
    finalSubject = r.subject; finalBody = r.body;
  }
  const fullBody = outbox.composeBody({ body: finalBody, account, kind: 'outreach', footer: compliance.footer(settings, unsubUrl) });
  const extraHeaders = {
    'List-Unsubscribe': `<${unsubUrl}>, <mailto:${account.email}?subject=unsubscribe>`,
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
  };
  const tracking = settings.outreach_track_opens || settings.outreach_track_clicks ? outbox.newTrackingToken() : null;
  const res = await outbox.queueMessage(c, {
    account, threadId, kind: 'outreach', to: prospect.contact_name ? `"${prospect.contact_name.replace(/["\r\n]/g, '')}" <${prospect.email}>` : prospect.email,
    subject: finalSubject, body: fullBody, status, scheduledAt, inReplyTo, references, prospectId: prospect.id,
    customerId: prospect.customer_id || null, campaignId, enrollmentId, stepNo, dedupeKey, adminId, extraHeaders, trackingToken: tracking, attachments,
  });
  if (!res.duplicate) {
    await c.query('UPDATE unsubscribe_tokens SET message_id = $1 WHERE message_id IS NULL AND address = $2 AND created_at > now() - interval \'1 minute\'', [res.message.id, v.normalizeEmail(prospect.email)]);
  }
  return res;
}

// ---------------------------------------------------------------------------
// Enrollment
// ---------------------------------------------------------------------------
async function enroll(c, campaignId, prospectIds, adminId) {
  const added = []; const skipped = [];
  for (const pid of prospectIds) {
    const p = (await c.query('SELECT * FROM prospects WHERE id = $1', [pid])).rows[0];
    if (!p || p.archived_at) { skipped.push({ id: pid, reason: 'not found' }); continue; }
    if (!p.email || !v.isEmail(p.email_norm)) { skipped.push({ id: pid, name: p.business_name, reason: 'no valid email' }); continue; }
    if (NO_OUTREACH_STAGES.includes(p.stage)) { skipped.push({ id: pid, name: p.business_name, reason: `stage is ${p.stage.replace(/_/g, ' ')}` }); continue; }
    if (await compliance.findSuppression(p.email, c)) { skipped.push({ id: pid, name: p.business_name, reason: 'on suppression list' }); continue; }
    const other = (await c.query(`SELECT campaign_id FROM campaign_enrollments WHERE prospect_id = $1 AND status IN ('active','paused') AND campaign_id <> $2 LIMIT 1`, [pid, campaignId])).rows[0];
    if (other) { skipped.push({ id: pid, name: p.business_name, reason: `already in campaign #${other.campaign_id}` }); continue; }
    const r = await c.query(
      `INSERT INTO campaign_enrollments (campaign_id, prospect_id, status, next_step_due_at) VALUES ($1,$2,'active', now())
       ON CONFLICT (campaign_id, prospect_id) DO NOTHING RETURNING id`, [campaignId, pid]
    );
    if (r.rowCount) {
      added.push(pid);
      await compliance.logProspect(c, pid, 'sequence', `Added to campaign #${campaignId}.`, { adminId, data: { campaign_id: campaignId } });
    } else skipped.push({ id: pid, name: p.business_name, reason: 'already in this campaign' });
  }
  return { added, skipped };
}

async function stopEnrollment(c, enrollmentId, reason, adminId) {
  const e = (await c.query(
    `UPDATE campaign_enrollments SET status = 'stopped', stop_reason = $2, pending_message_id = NULL, next_step_due_at = NULL, updated_at = now()
     WHERE id = $1 AND status IN ('active','paused') RETURNING *`, [enrollmentId, reason]
  )).rows[0];
  if (!e) return null;
  await c.query(`UPDATE email_messages SET status = 'cancelled', last_error = 'Sequence stopped', updated_at = now() WHERE enrollment_id = $1 AND status IN ('queued','scheduled')`, [e.id]);
  await compliance.logProspect(c, e.prospect_id, 'sequence', `Sequence in campaign #${e.campaign_id} stopped (${reason}).`, { adminId });
  return e;
}

async function setEnrollmentPaused(c, enrollmentId, paused, adminId) {
  const e = (await c.query(
    `UPDATE campaign_enrollments SET status = $2, stop_reason = CASE WHEN $2 = 'paused' THEN 'manual pause' ELSE '' END,
       next_step_due_at = CASE WHEN $2 = 'active' THEN GREATEST(COALESCE(next_step_due_at, now()), now()) ELSE next_step_due_at END, updated_at = now()
     WHERE id = $1 AND status IN ('active','paused') RETURNING *`, [enrollmentId, paused ? 'paused' : 'active']
  )).rows[0];
  if (e && paused) {
    await c.query(`UPDATE email_messages SET status = 'cancelled', last_error = 'Sequence paused' WHERE enrollment_id = $1 AND status IN ('queued','scheduled')`, [e.id]);
    await c.query('UPDATE campaign_enrollments SET pending_message_id = NULL WHERE id = $1', [e.id]);
  }
  if (e) await compliance.logProspect(c, e.prospect_id, 'sequence', `Sequence in campaign #${e.campaign_id} ${paused ? 'paused' : 'resumed'}.`, { adminId });
  return e;
}

// ---------------------------------------------------------------------------
// Activation (explicit, with compliance checks)
// ---------------------------------------------------------------------------
async function activationProblems(campaign) {
  const account = campaign.account_id ? await accounts.get(campaign.account_id) : null;
  const ready = await compliance.outreachReadiness({ account });
  const problems = ready.problems.map((p) => p.msg);
  if (!account) problems.push('Choose an outreach sending account.');
  const steps = await db.many('SELECT * FROM campaign_steps WHERE campaign_id = $1 ORDER BY step_no', [campaign.id]);
  if (!steps.length) problems.push('Add at least one email step.');
  for (const s of steps) {
    const bad = personalize.unknownVariables(s.subject, s.body);
    if (bad.length) problems.push(`Step ${s.step_no} uses unknown variables: ${bad.join(', ')}.`);
  }
  const n = (await db.one(`SELECT count(*)::int AS n FROM campaign_enrollments WHERE campaign_id = $1 AND status = 'active'`, [campaign.id])).n;
  if (!n) problems.push('Add at least one prospect.');
  const win = campaignWindow(campaign, account);
  if (!win.days.length || win.end <= win.start) problems.push('The campaign and account sending schedules do not overlap.');
  if (campaign.daily_limit < 1) problems.push('Set a daily sending limit of at least 1.');
  return { problems, account, steps, enrolled: n, window: win };
}

async function activate(campaignId, adminId) {
  const camp = await db.one('SELECT * FROM campaigns WHERE id = $1', [campaignId]);
  if (!camp) throw new Error('Campaign not found');
  const { problems } = await activationProblems(camp);
  if (problems.length) return { ok: false, problems };
  await db.tx(async (c) => {
    await c.query(`UPDATE campaigns SET status = 'active', activated_at = COALESCE(activated_at, now()), activated_by = $2, paused_at = NULL,
      start_date = COALESCE(start_date, $3::date), updated_at = now() WHERE id = $1`, [campaignId, adminId, tz.localYmd(new Date())]);
    await compliance.logEvent(c, { campaignId, event: 'activated', detail: `Campaign "${camp.name}" activated`, adminId });
  });
  logger.info('campaign activated', { campaign: campaignId, admin: adminId });
  return { ok: true };
}

async function pause(campaignId, adminId) {
  await db.tx(async (c) => {
    const r = await c.query(`UPDATE campaigns SET status = 'paused', paused_at = now(), updated_at = now() WHERE id = $1 AND status = 'active' RETURNING name`, [campaignId]);
    if (!r.rowCount) return;
    // Pull back anything queued but not yet sending; enrollments stay due and resume later.
    const msgs = await c.query(`UPDATE email_messages SET status = 'cancelled', last_error = 'Campaign paused' WHERE campaign_id = $1 AND status IN ('queued','scheduled') RETURNING id`, [campaignId]);
    await c.query('UPDATE campaign_enrollments SET pending_message_id = NULL WHERE campaign_id = $1 AND pending_message_id = ANY($2)', [campaignId, msgs.rows.map((m) => m.id)]);
    await compliance.logEvent(c, { campaignId, event: 'paused', detail: `Campaign "${r.rows[0].name}" paused (${msgs.rowCount} queued email(s) pulled back)`, adminId });
  });
}

/** Emergency stop: pauses every active campaign and pulls back all queued outreach. */
async function pauseAllOutreach(adminId) {
  const { saveSettings } = require('./settings');
  await saveSettings({ outreach_global_pause: true }, adminId);
  const active = await db.many(`SELECT id FROM campaigns WHERE status = 'active'`);
  for (const camp of active) await pause(camp.id, adminId);
  const r = await db.tx(async (c) => {
    const msgs = await c.query(`UPDATE email_messages SET status = 'cancelled', last_error = 'All outreach paused' WHERE kind = 'outreach' AND status IN ('queued','scheduled') RETURNING id`);
    await c.query('UPDATE campaign_enrollments SET pending_message_id = NULL WHERE pending_message_id = ANY($1)', [msgs.rows.map((m) => m.id)]);
    await compliance.logEvent(c, { event: 'paused', detail: `ALL outreach paused (${active.length} campaign(s), ${msgs.rowCount} queued email(s) pulled back)`, adminId });
    return msgs.rowCount;
  });
  return { campaigns: active.length, messages: r };
}

// ---------------------------------------------------------------------------
// Scheduler: turn due sequence steps into individual queued emails
// ---------------------------------------------------------------------------
async function nextStep(c, campaignId, afterStepNo) {
  return (await c.query('SELECT * FROM campaign_steps WHERE campaign_id = $1 AND step_no > $2 ORDER BY step_no LIMIT 1', [campaignId, afterStepNo])).rows[0] || null;
}

async function campaignSentToday(c, campaignId) {
  return (await c.query(
    `SELECT count(*)::int AS n FROM email_messages WHERE campaign_id = $1 AND status IN ('queued','scheduled','sending','sent') AND created_at >= $2`,
    [campaignId, tz.startOfLocalDay()]
  )).rows[0].n;
}

async function materialize({ now = new Date() } = {}) {
  const settings = await getSettings();
  if (settings.outreach_global_pause) return { created: 0, reason: 'paused' };
  const ready = await compliance.outreachReadiness();
  if (ready.problems.some((p) => p.key !== 'paused')) return { created: 0, reason: 'not_ready' };
  const camps = await db.many(`SELECT * FROM campaigns WHERE status = 'active' AND (start_date IS NULL OR start_date <= $1::date) ORDER BY id`, [tz.localYmd(now)]);
  let created = 0;
  for (const camp of camps) {
    const account = camp.account_id ? await accounts.get(camp.account_id) : null;
    if (!account || account.status !== 'active' || account.purpose !== 'outreach') continue;
    if (!tz.inWindow(now, campaignWindow(camp, account))) continue;
    created += await db.tx(async (c) => {
      const pendingForAccount = (await c.query(`SELECT count(*)::int AS n FROM email_messages WHERE account_id = $1 AND status IN ('queued','scheduled','sending') AND kind = 'outreach'`, [account.id])).rows[0].n;
      const acctRemaining = accounts.effectiveDailyLimit(account) - (await accounts.sentLast24h(account.id, c)) - pendingForAccount;
      const campRemaining = camp.daily_limit - (await campaignSentToday(c, camp.id));
      const capacity = Math.min(acctRemaining, campRemaining);
      if (capacity <= 0) return 0;
      const due = (await c.query(
        `SELECT e.* FROM campaign_enrollments e WHERE e.campaign_id = $1 AND e.status = 'active' AND e.pending_message_id IS NULL
           AND e.next_step_due_at <= $2 ORDER BY e.next_step_due_at, e.id LIMIT $3 FOR UPDATE SKIP LOCKED`, [camp.id, now, capacity]
      )).rows;
      let n = 0;
      for (const e of due) {
        const p = (await c.query('SELECT * FROM prospects WHERE id = $1', [e.prospect_id])).rows[0];
        if (!p || p.archived_at || NO_OUTREACH_STAGES.includes(p.stage)) {
          await compliance.stopProspectOutreach(c, e.prospect_id, p && p.stage === 'customer' ? 'customer' : p && p.stage === 'replied' ? 'replied' : p && p.stage === 'do_not_contact' ? 'do_not_contact' : p && p.archived_at ? 'archived' : 'manual');
          continue;
        }
        if (p.outreach_paused) continue;
        if (await compliance.findSuppression(p.email, c)) { await compliance.stopProspectOutreach(c, p.id, 'suppressed'); continue; }
        const step = await nextStep(c, camp.id, e.current_step);
        if (!step) { await c.query(`UPDATE campaign_enrollments SET status = 'completed', next_step_due_at = NULL, updated_at = now() WHERE id = $1`, [e.id]); continue; }
        let threadId = null; let subject = step.subject; let inReplyTo = ''; let references = '';
        if (step.thread_reply && e.thread_id) {
          const prev = (await c.query(`SELECT message_id_header, subject, references_header FROM email_messages WHERE thread_id = $1 AND direction = 'out' AND status = 'sent' ORDER BY sent_at DESC LIMIT 1`, [e.thread_id])).rows[0];
          if (prev) {
            threadId = e.thread_id;
            const first = (await c.query(`SELECT subject FROM email_messages WHERE thread_id = $1 AND direction = 'out' ORDER BY id LIMIT 1`, [e.thread_id])).rows[0];
            subject = `Re: ${String(first ? first.subject : prev.subject).replace(/^(re:\s*)+/i, '')}`;
            inReplyTo = prev.message_id_header;
            references = [prev.references_header, prev.message_id_header].filter(Boolean).join(' ').trim();
          }
        }
        try {
          const res = await queueOutreach(c, {
            account, prospect: p, subject, body: step.body, settings, campaignId: camp.id, enrollmentId: e.id, stepNo: step.step_no,
            threadId, inReplyTo, references, dedupeKey: `campaign:${e.id}:step:${step.step_no}`, renderTemplate: true,
          });
          await c.query('UPDATE campaign_enrollments SET pending_message_id = $2, updated_at = now() WHERE id = $1', [e.id, res.message.id]);
          if (!res.duplicate) n++;
        } catch (err) {
          await compliance.stopProspectOutreach(c, p.id, 'suppressed');
          logger.warn('campaign step not queued', { enrollment: e.id, err: err.message });
        }
      }
      return n;
    });
  }
  return { created };
}

/** Called in the send transaction once a campaign email is accepted by the provider. */
async function afterCampaignSend(c, msg) {
  const e = (await c.query('SELECT * FROM campaign_enrollments WHERE id = $1 FOR UPDATE', [msg.enrollment_id])).rows[0];
  if (!e) return;
  const firstStep = (await c.query('SELECT day_offset FROM campaign_steps WHERE campaign_id = $1 ORDER BY step_no LIMIT 1', [e.campaign_id])).rows[0];
  const next = await nextStep(c, e.campaign_id, msg.step_no);
  const firstSent = e.first_sent_at ? new Date(e.first_sent_at) : new Date();
  let due = null;
  if (next) {
    const baseOffset = firstStep ? firstStep.day_offset : 1;
    const target = new Date(firstSent.getTime() + (next.day_offset - baseOffset) * 86400000);
    const minGap = new Date(Date.now() + 12 * 3600000); // never two sequence emails within 12 hours
    due = target > minGap ? target : minGap;
  }
  await c.query(
    `UPDATE campaign_enrollments SET current_step = $2, pending_message_id = NULL, first_sent_at = COALESCE(first_sent_at, now()),
       last_sent_at = now(), thread_id = COALESCE(thread_id, $3), next_step_due_at = $4,
       status = CASE WHEN $4::timestamptz IS NULL AND status = 'active' THEN 'completed' ELSE status END, updated_at = now()
     WHERE id = $1`, [e.id, msg.step_no, msg.thread_id, due]
  );
}

async function campaignStats(campaignId) {
  return db.one(`
    SELECT
      (SELECT count(*) FROM campaign_enrollments WHERE campaign_id = $1)::int AS enrolled,
      (SELECT count(*) FROM campaign_enrollments WHERE campaign_id = $1 AND status = 'active')::int AS active,
      (SELECT count(*) FROM campaign_enrollments WHERE campaign_id = $1 AND status = 'completed')::int AS completed,
      (SELECT count(*) FROM campaign_enrollments WHERE campaign_id = $1 AND status = 'stopped')::int AS stopped,
      (SELECT count(*) FROM email_messages WHERE campaign_id = $1 AND status = 'sent')::int AS sent,
      (SELECT count(*) FROM email_messages WHERE campaign_id = $1 AND status IN ('queued','scheduled','sending'))::int AS queued,
      (SELECT count(*) FROM email_messages WHERE campaign_id = $1 AND status = 'failed')::int AS failed,
      (SELECT count(*) FROM email_messages WHERE campaign_id = $1 AND bounced_at IS NOT NULL)::int AS bounced,
      (SELECT count(*) FROM campaign_enrollments WHERE campaign_id = $1 AND stop_reason = 'replied')::int AS replied,
      (SELECT count(*) FROM campaign_enrollments WHERE campaign_id = $1 AND stop_reason IN ('unsubscribed','do_not_contact','complaint'))::int AS opted_out
  `, [campaignId]);
}

module.exports = {
  DEFAULT_TEMPLATES, DEFAULT_SEQUENCE, seedTemplates, renderFor, preview, queueOutreach, enroll, stopEnrollment,
  setEnrollmentPaused, activationProblems, activate, pause, pauseAllOutreach, materialize, afterCampaignSend,
  campaignStats, campaignWindow, orderFormUrl,
};
