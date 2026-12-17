'use strict';
const express = require('express');
const db = require('../../db/pool');
const reports = require('../../lib/reports');
const config = require('../../config');

const router = express.Router();

router.get('/', async (req, res, next) => {
  try {
    const period = reports.resolvePeriod(req.query.period || 'month', req.query.from, req.query.to);
    const [d, goal, recent] = await Promise.all([
      reports.dashboard(period),
      reports.goalProgress(res.locals.settings.annual_profit_goal_cents),
      db.many(`SELECT id, request_number, business_name, contact_name, status, payment_status, package_snapshot, quoted_price_cents, selling_price_cents, created_at
               FROM orders WHERE archived_at IS NULL AND status NOT IN ('completed','cancelled') ORDER BY created_at DESC LIMIT 12`),
    ]);
    const s = res.locals.settings;
    const checklist = [
      { done: Boolean(s.public_phone || s.public_email), label: 'Public contact phone or email', href: '/admin/settings#contact' },
      { done: Boolean((s.notification_recipients || []).length || s.business_email), label: 'New-order notification email recipients', href: '/admin/settings#notifications' },
      { done: config.emailConfigured(), label: 'Transactional email provider (EMAIL_FROM + SMTP/Resend/Postmark env vars)', href: null },
      { done: Boolean(s.website_url || config.baseUrl), label: 'Website URL / BASE_URL (used for canonical links, proof & email links)', href: '/admin/settings#business' },
      { done: Boolean(s.legal_reviewed), label: 'Owner review of Privacy Policy and Terms (drafts)', href: '/admin/settings#legal' },
    ];
    res.render('admin/dashboard', { title: 'Dashboard', period, periods: reports.PERIODS, d, goal, recent, checklist });
  } catch (e) { next(e); }
});

module.exports = router;
