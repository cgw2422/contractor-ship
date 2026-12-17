'use strict';
// "Today" workspace: what needs attention now, daily goals, and a one-at-a-time work queue.
const express = require('express');
const db = require('../../db/pool');
const v = require('../../lib/validate');
const tz = require('../../lib/tz');
const analytics = require('../../lib/analytics');
const compliance = require('../../lib/mail/compliance');
const { getSettings } = require('../../lib/settings');
const H = require('./_crm');

const router = express.Router();

const CLOSED = `('customer','not_interested','do_not_contact')`;
const QUEUES = {
  followups: {
    label: 'Follow-ups due',
    where: `p.archived_at IS NULL AND p.next_follow_up_at IS NOT NULL AND p.next_follow_up_at <= $1::date AND p.stage NOT IN ${CLOSED}`,
    order: 'p.next_follow_up_at, p.id',
  },
  new: {
    label: 'New prospects to contact',
    where: `p.archived_at IS NULL AND p.stage IN ('new','ready') AND p.last_contacted_at IS NULL AND (p.email <> '' OR p.phone <> '')
      AND NOT EXISTS (SELECT 1 FROM campaign_enrollments e WHERE e.prospect_id = p.id AND e.status IN ('active','paused')) AND $1::date IS NOT NULL`,
    order: `p.stage = 'ready' DESC, p.created_at, p.id`,
  },
  interested: {
    label: 'Replied & interested',
    where: `p.archived_at IS NULL AND p.stage IN ('replied','interested','quote_requested') AND $1::date IS NOT NULL`,
    order: `array_position(ARRAY['interested','quote_requested','replied'], p.stage), p.stage_changed_at, p.id`,
  },
};

function skipped(req, queue) {
  const today = tz.localYmd(new Date());
  if (!req.session.todaySkip || req.session.todaySkip.day !== today) req.session.todaySkip = { day: today, followups: [], new: [], interested: [] };
  return req.session.todaySkip[queue] || [];
}

async function queueCount(q, today, skip = []) {
  return (await db.one(`SELECT count(*)::int AS n FROM prospects p WHERE ${QUEUES[q].where} AND NOT (p.id = ANY($2::bigint[]))`, [today, skip])).n;
}

router.get('/', async (req, res, next) => {
  try {
    const today = tz.localYmd(new Date());
    const endOfDay = new Date(tz.startOfLocalDay(new Date()).getTime() + 86400000);
    const settings = await getSettings();
    const [counts, unread, scheduled, followups, interested, newOnes, quotes, orders, overdue, progress, readiness, failed] = await Promise.all([
      Promise.all(Object.keys(QUEUES).map((q) => queueCount(q, today))).then((arr) => Object.fromEntries(Object.keys(QUEUES).map((q, i) => [q, arr[i]]))),
      db.many(`SELECT t.id, t.subject, t.last_inbound_at, t.unread_count, p.business_name AS prospect_name, cu.business_name AS customer_name,
          (SELECT m.from_name || ' ' || m.from_address FROM email_messages m WHERE m.thread_id = t.id AND m.direction = 'in' ORDER BY m.received_at DESC LIMIT 1) AS who,
          (SELECT m.snippet FROM email_messages m WHERE m.thread_id = t.id AND m.direction = 'in' ORDER BY m.received_at DESC LIMIT 1) AS snippet
        FROM email_threads t LEFT JOIN prospects p ON p.id = t.prospect_id LEFT JOIN customers cu ON cu.id = t.customer_id
        WHERE t.unread_count > 0 ORDER BY t.last_inbound_at DESC NULLS LAST LIMIT 10`),
      db.one(`SELECT count(*)::int AS n, count(*) FILTER (WHERE kind = 'outreach')::int AS outreach FROM email_messages WHERE direction = 'out' AND status IN ('scheduled','queued') AND COALESCE(scheduled_at, now()) < $1`, [endOfDay]),
      db.many(`SELECT p.* FROM prospects p WHERE ${QUEUES.followups.where} ORDER BY ${QUEUES.followups.order} LIMIT 8`, [today]),
      db.many(`SELECT p.* FROM prospects p WHERE ${QUEUES.interested.where} ORDER BY ${QUEUES.interested.order} LIMIT 8`, [today]),
      db.many(`SELECT p.* FROM prospects p WHERE ${QUEUES.new.where} ORDER BY ${QUEUES.new.order} LIMIT 8`, [today]),
      db.many(`SELECT id, request_number, business_name, status, created_at FROM orders WHERE archived_at IS NULL AND (package_snapshot->>'is_quote')::boolean IS TRUE AND status IN ('new','contacted','awaiting_info') ORDER BY created_at LIMIT 10`),
      db.many(`SELECT id, request_number, business_name, status, payment_status, created_at FROM orders WHERE archived_at IS NULL AND (package_snapshot->>'is_quote')::boolean IS NOT TRUE
        AND status IN ('new','revision_requested','proof_approved','paid') ORDER BY created_at LIMIT 10`),
      db.one(`SELECT count(*)::int AS n FROM prospects WHERE archived_at IS NULL AND next_follow_up_at < $1::date AND stage NOT IN ${CLOSED}`, [today]),
      analytics.dailyProgress(settings.daily_goals),
      compliance.outreachReadiness(),
      db.one(`SELECT count(*)::int AS n FROM email_messages WHERE direction = 'out' AND status = 'failed' AND updated_at > now() - interval '7 days'`),
    ]);
    res.render('admin/today', {
      title: 'Today', today, counts, unread, scheduled, followups, interested, newOnes, quotes, orders, overdue: overdue.n, progress, readiness,
      paused: settings.outreach_global_pause, failed: failed.n, QUEUES,
    });
  } catch (e) { next(e); }
});

/** Work through a queue one prospect at a time. */
router.get('/work/:queue', async (req, res, next) => {
  try {
    const queue = QUEUES[req.params.queue] ? req.params.queue : null;
    if (!queue) return next();
    const today = tz.localYmd(new Date());
    const skip = skipped(req, queue);
    const p = await db.one(`SELECT p.* FROM prospects p WHERE ${QUEUES[queue].where} AND NOT (p.id = ANY($2::bigint[])) ORDER BY ${QUEUES[queue].order} LIMIT 1`, [today, skip]);
    const remaining = await queueCount(queue, today, skip);
    let activity = []; let threads = []; let suppression = null; let enrollment = null;
    if (p) {
      [activity, threads, suppression, enrollment] = await Promise.all([
        db.many(`SELECT * FROM prospect_activity WHERE prospect_id = $1 ORDER BY created_at DESC LIMIT 8`, [p.id]),
        db.many(`SELECT id, subject, last_message_at, unread_count FROM email_threads WHERE prospect_id = $1 ORDER BY last_message_at DESC LIMIT 5`, [p.id]),
        p.email ? compliance.findSuppression(p.email) : null,
        db.one(`SELECT e.*, c.name AS campaign_name FROM campaign_enrollments e JOIN campaigns c ON c.id = e.campaign_id WHERE e.prospect_id = $1 AND e.status IN ('active','paused') LIMIT 1`, [p.id]),
      ]);
    }
    const digits = p ? v.phoneDigits(p.phone || '') : '';
    res.render('admin/today-work', {
      title: QUEUES[queue].label, queue, label: QUEUES[queue].label, p, remaining, skippedCount: skip.length, activity, threads, suppression, enrollment, today,
      tel: digits.length === 10 ? `tel:+1${digits}` : '', sms: digits.length === 10 ? `sms:+1${digits}` : '',
      returnTo: `/admin/today/work/${queue}`,
    });
  } catch (e) { next(e); }
});

router.post('/work/:queue/skip', (req, res, next) => {
  const queue = QUEUES[req.params.queue] ? req.params.queue : null;
  if (!queue || !H.isId(req.body.id)) return next();
  const list = skipped(req, queue);
  if (!list.includes(Number(req.body.id))) list.push(Number(req.body.id));
  req.session.todaySkip[queue] = list.slice(-500);
  res.redirect(303, `/admin/today/work/${queue}`);
});

router.post('/work/:queue/reset', (req, res, next) => {
  const queue = QUEUES[req.params.queue] ? req.params.queue : null;
  if (!queue) return next();
  skipped(req, queue);
  req.session.todaySkip[queue] = [];
  res.redirect(303, `/admin/today/work/${queue}`);
});

module.exports = router;
