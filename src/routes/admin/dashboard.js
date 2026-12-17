'use strict';
const express = require('express');
const db = require('../../db/pool');
const reports = require('../../lib/reports');
const config = require('../../config');
const analytics = require('../../lib/analytics');
const compliance = require('../../lib/mail/compliance');

const router = express.Router();

router.get('/', async (req, res, next) => {
  try {
    const period = reports.resolvePeriod(req.query.period || 'month', req.query.from, req.query.to);
    const [d, goal, recent, progress, readiness, crm, accts] = await Promise.all([
      reports.dashboard(period),
      reports.goalProgress(res.locals.settings.annual_profit_goal_cents),
      db.many(`SELECT id, request_number, business_name, contact_name, status, payment_status, package_snapshot, quoted_price_cents, selling_price_cents, created_at
               FROM orders WHERE archived_at IS NULL AND status NOT IN ('completed','cancelled') ORDER BY created_at DESC LIMIT 12`),
      analytics.dailyProgress(res.locals.settings.daily_goals),
      compliance.outreachReadiness(),
      db.one(`SELECT
        (SELECT count(*) FROM email_threads WHERE unread_count > 0)::int AS unread,
        (SELECT count(*) FROM prospects WHERE archived_at IS NULL AND stage IN ('replied','interested','quote_requested'))::int AS warm,
        (SELECT count(*) FROM prospects WHERE archived_at IS NULL AND next_follow_up_at <= CURRENT_DATE AND stage NOT IN ('customer','not_interested','do_not_contact'))::int AS followups,
        (SELECT count(*) FROM campaigns WHERE status = 'active')::int AS active_campaigns,
        (SELECT count(*) FROM prospects WHERE archived_at IS NULL)::int AS prospects`),
      db.many(`SELECT purpose, status FROM email_accounts`),
    ]);
    const s = res.locals.settings;
    const checklist = [
      { done: Boolean(s.public_phone || s.public_email), label: 'Public contact phone or email', href: '/admin/settings#contact' },
      { done: Boolean((s.notification_recipients || []).length || s.business_email), label: 'New-order notification email recipients', href: '/admin/settings#notifications' },
      { done: config.emailConfigured() || accts.some((a) => a.purpose === 'transactional' && a.status === 'active'), label: 'Order email: connect a transactional mailbox (Settings → Email accounts) or set EMAIL_FROM + provider env vars', href: '/admin/settings/email-accounts' },
      { done: accts.some((a) => a.purpose === 'outreach'), label: 'Outreach: connect a separate outreach mailbox', href: '/admin/settings/email-accounts' },
      { done: !readiness.problems.some((p) => ['address', 'identification'].includes(p.key)), label: 'Outreach compliance: legal name, identification and physical mailing address', href: '/admin/settings/outreach' },
      { done: Boolean(s.website_url || config.baseUrl), label: 'Website URL / BASE_URL (used for canonical links, proof & email links)', href: '/admin/settings#business' },
      { done: Boolean(s.legal_reviewed), label: 'Owner review of Privacy Policy and Terms (drafts)', href: '/admin/settings#legal' },
    ];
    res.render('admin/dashboard', { title: 'Dashboard', period, periods: reports.PERIODS, d, goal, recent, checklist, progress, crm });
  } catch (e) { next(e); }
});

module.exports = router;
