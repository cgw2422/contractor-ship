'use strict';
// Outreach & sales analytics: replies, orders, revenue and profit by campaign, industry, location and date range.
const express = require('express');
const db = require('../../db/pool');
const v = require('../../lib/validate');
const reports = require('../../lib/reports');
const analytics = require('../../lib/analytics');
const { getSettings } = require('../../lib/settings');
const { toCsv } = require('../../lib/csv');
const H = require('./_crm');

const router = express.Router();

router.get('/', async (req, res, next) => {
  try {
    const period = reports.resolvePeriod(req.query.period || 'month', req.query.from, req.query.to);
    const filters = {
      period, campaignId: H.isId(req.query.campaign) ? req.query.campaign : '', industry: v.oneLine(req.query.industry, 80),
      state: v.oneLine(req.query.state, 30).toUpperCase(), city: v.oneLine(req.query.city, 80),
    };
    const by = ['campaign', 'industry', 'state'].includes(req.query.by) ? req.query.by : 'campaign';
    const [m, rows, campaigns, settings, states] = await Promise.all([
      analytics.outreachReport(filters),
      analytics.breakdown(period, by),
      db.many(`SELECT id, name FROM campaigns ORDER BY id DESC LIMIT 100`),
      getSettings(),
      db.many(`SELECT DISTINCT upper(state) AS s FROM prospects WHERE state <> '' ORDER BY 1`),
    ]);
    if (req.query.format === 'csv') {
      res.set('Content-Type', 'text/csv; charset=utf-8').set('Content-Disposition', `attachment; filename="outreach-by-${by}-${period.from}-to-${period.to}.csv"`);
      return res.send('\uFEFF' + toCsv([
        [by, 'Prospects added', 'Emails sent', 'Prospects contacted', 'Replies', 'Reply rate %', 'Positive', 'Unsubscribes', 'Bounces', 'Quotes requested', 'Orders', 'Customers', 'Revenue', 'Gross profit'],
        ...rows.map((r) => [r.label, r.m.prospects_added, r.m.emails_sent, r.m.prospects_contacted, r.m.replies, r.m.reply_rate ?? '', r.m.positive, r.m.unsubscribes, r.m.bounces,
          r.m.quotes_requested, r.m.orders_generated, r.m.customers_acquired, (r.m.revenue / 100).toFixed(2), (r.m.gross_profit / 100).toFixed(2)]),
      ]));
    }
    res.render('admin/reports', {
      title: 'Reports', period, periods: reports.PERIODS, m, rows, by, filters, campaigns, industries: settings.prospect_industries, states: states.map((x) => x.s),
      tracking: settings.outreach_track_opens || settings.outreach_track_clicks,
    });
  } catch (e) { next(e); }
});

module.exports = router;
