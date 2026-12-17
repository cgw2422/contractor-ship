'use strict';
const express = require('express');
const reports = require('../../lib/reports');
const money = require('../../lib/money');
const C = require('../../lib/constants');
const { toCsv } = require('../../lib/csv');

const router = express.Router();

router.get('/', async (req, res, next) => {
  try {
    const period = reports.resolvePeriod(req.query.period || 'month', req.query.from, req.query.to);
    const [r, goal] = await Promise.all([reports.profitReport(period), reports.goalProgress(res.locals.settings.annual_profit_goal_cents)]);
    if (req.query.format === 'csv') {
      const d = (x) => (x === null || x === undefined ? '' : money.centsToInput(x));
      const rows = [['Request', 'Business', 'Paid date', 'Status', 'Net sales', 'Supplier cost', 'Supplier cost is estimate', 'Design', 'Processing', 'Other', 'Gross profit', 'Margin %']];
      for (const { order: o, fin } of r.recognized) rows.push([o.request_number, o.business_name, new Date(o.paid_at).toISOString().slice(0, 10), C.STATUS_LABELS[o.status], d(fin.netSales), d(fin.supplierCost), fin.usingEstimate ? 'yes' : 'no', d(fin.byCat.design), d(fin.byCat.payment_processing), d(fin.byCat.other), d(fin.grossProfit), fin.margin ?? '']);
      res.set('Content-Type', 'text/csv; charset=utf-8').set('Content-Disposition', `attachment; filename="cps-profit-${period.from}-to-${period.to}.csv"`);
      return res.send('\uFEFF' + toCsv(rows));
    }
    res.render('admin/financials', { title: 'Financials', period, periods: reports.PERIODS, r, goal });
  } catch (e) { next(e); }
});

module.exports = router;
