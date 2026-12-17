'use strict';
// Dashboard and profitability reporting. All money math in integer cents.
const db = require('../db/pool');
const { computeFinancials } = require('./orders');

const TZ = /^[A-Za-z_]+(\/[A-Za-z_+-]+){0,2}$/.test(process.env.BUSINESS_TIMEZONE || '') ? process.env.BUSINESS_TIMEZONE : 'America/New_York';

function todayInTz(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}
function parseYmd(s) { const [y, m, d] = s.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)); }
function ymd(d) { return d.toISOString().slice(0, 10); }
function addDays(d, n) { const x = new Date(d); x.setUTCDate(x.getUTCDate() + n); return x; }

const PERIODS = [
  { key: 'today', label: 'Today' },
  { key: 'week', label: 'This week' },
  { key: 'month', label: 'This month' },
  { key: 'quarter', label: 'This quarter' },
  { key: 'year', label: 'This year' },
  { key: 'all', label: 'All time' },
  { key: 'custom', label: 'Custom range' },
];

// Returns { key, label, from: 'YYYY-MM-DD', to: 'YYYY-MM-DD' } (inclusive, business timezone)
function resolvePeriod(key, fromStr, toStr, now = new Date()) {
  const today = parseYmd(todayInTz(now));
  const y = today.getUTCFullYear(); const m = today.getUTCMonth();
  let from; let to = today;
  switch (key) {
    case 'today': from = today; break;
    case 'week': { const dow = (today.getUTCDay() + 6) % 7; from = addDays(today, -dow); to = addDays(from, 6); break; }
    case 'quarter': { const q = Math.floor(m / 3) * 3; from = new Date(Date.UTC(y, q, 1)); to = new Date(Date.UTC(y, q + 3, 0)); break; }
    case 'year': from = new Date(Date.UTC(y, 0, 1)); to = new Date(Date.UTC(y, 11, 31)); break;
    case 'all': from = new Date(Date.UTC(2000, 0, 1)); to = new Date(Date.UTC(2999, 11, 31)); break;
    case 'custom': {
      const okF = /^\d{4}-\d{2}-\d{2}$/.test(fromStr || ''); const okT = /^\d{4}-\d{2}-\d{2}$/.test(toStr || '');
      from = okF ? parseYmd(fromStr) : new Date(Date.UTC(y, m, 1));
      to = okT ? parseYmd(toStr) : today;
      if (from > to) [from, to] = [to, from];
      break;
    }
    default: key = 'month'; from = new Date(Date.UTC(y, m, 1)); to = new Date(Date.UTC(y, m + 1, 0));
  }
  const label = (PERIODS.find((p) => p.key === key) || {}).label;
  return { key, label, from: ymd(from), to: ymd(to) };
}

async function ordersWithMoney(whereSql, params) {
  const orders = await db.many(
    `SELECT o.* FROM orders o WHERE ${whereSql}`, params
  );
  if (!orders.length) return [];
  const ids = orders.map((o) => o.id);
  const expenses = await db.many('SELECT order_id, category, amount_cents FROM order_expenses WHERE order_id = ANY($1)', [ids]);
  const payments = await db.many('SELECT order_id, kind, amount_cents FROM payments WHERE order_id = ANY($1)', [ids]);
  const ex = new Map(); const pa = new Map();
  for (const e of expenses) { if (!ex.has(e.order_id)) ex.set(e.order_id, []); ex.get(e.order_id).push(e); }
  for (const p of payments) { if (!pa.has(p.order_id)) pa.set(p.order_id, []); pa.get(p.order_id).push(p); }
  return orders.map((o) => ({ order: o, fin: computeFinancials(o, ex.get(o.id) || [], pa.get(o.id) || []) }));
}

function aggregate(rows) {
  const t = { count: 0, netSales: 0, supplierCost: 0, designCost: 0, processingCost: 0, otherCost: 0, totalCosts: 0, grossProfit: 0, estimatedCount: 0 };
  for (const { fin } of rows) {
    if (fin.netSales === null) continue;
    t.count++;
    t.netSales += fin.netSales;
    t.supplierCost += fin.supplierCost;
    t.designCost += fin.byCat.design;
    t.processingCost += fin.byCat.payment_processing;
    t.otherCost += fin.byCat.other;
    t.totalCosts += fin.totalCosts;
    t.grossProfit += fin.grossProfit;
    if (fin.usingEstimate) t.estimatedCount++;
  }
  t.margin = t.netSales ? Math.round((t.grossProfit * 1000) / t.netSales) / 10 : null;
  t.avgOrderValue = t.count ? Math.round(t.netSales / t.count) : null;
  t.avgGrossProfit = t.count ? Math.round(t.grossProfit / t.count) : null;
  return t;
}

// Orders count toward profit when fully paid (paid_at) and not cancelled/refunded.
const RECOGNIZED = `o.paid_at IS NOT NULL AND o.status <> 'cancelled' AND o.payment_status <> 'refunded'`;
const IN_RANGE = (col) => `(${col} AT TIME ZONE '${TZ}')::date BETWEEN $1::date AND $2::date`;

async function profitReport(period) {
  const p = [period.from, period.to];
  const recognized = await ordersWithMoney(`${RECOGNIZED} AND ${IN_RANGE('o.paid_at')}`, p);
  const totals = aggregate(recognized);
  const collected = await db.one(
    `SELECT COALESCE(SUM(CASE WHEN kind = 'refund' THEN -amount_cents ELSE amount_cents END), 0)::bigint AS net,
            COALESCE(SUM(CASE WHEN kind = 'payment' THEN amount_cents ELSE 0 END), 0)::bigint AS gross,
            COALESCE(SUM(CASE WHEN kind = 'refund' THEN amount_cents ELSE 0 END), 0)::bigint AS refunds
     FROM payments WHERE ${IN_RANGE('received_at')}`, p
  );
  const completed = await db.one(`SELECT count(*)::int AS n FROM orders o WHERE o.status = 'completed' AND ${IN_RANGE('o.completed_at')}`, p);
  const repeat = await db.one(
    `SELECT count(DISTINCT o.customer_id)::int AS n FROM orders o
     WHERE ${RECOGNIZED} AND ${IN_RANGE('o.paid_at')} AND o.customer_id IS NOT NULL
       AND (SELECT count(*) FROM orders o2 WHERE o2.customer_id = o.customer_id AND o2.status <> 'cancelled') > 1`, p
  );
  const customers = await db.one(`SELECT count(DISTINCT o.customer_id)::int AS n FROM orders o WHERE ${RECOGNIZED} AND ${IN_RANGE('o.paid_at')}`, p);
  return {
    period, totals, recognized,
    collected: collected.net, collectedGross: collected.gross, refunds: collected.refunds,
    completedOrders: completed.n, repeatCustomers: repeat.n, customers: customers.n,
  };
}

function workingDaysRemaining(todayStr) {
  const today = parseYmd(todayStr);
  const end = new Date(Date.UTC(today.getUTCFullYear(), 11, 31));
  let n = 0;
  for (let d = today; d <= end; d = addDays(d, 1)) {
    const dow = d.getUTCDay();
    if (dow !== 0 && dow !== 6) n++;
  }
  return n;
}

async function goalProgress(goalCents, now = new Date()) {
  const period = resolvePeriod('year', null, null, now);
  const rows = await ordersWithMoney(`${RECOGNIZED} AND ${IN_RANGE('o.paid_at')}`, [period.from, period.to]);
  const t = aggregate(rows);
  const goal = Number(goalCents) || 0;
  const remaining = Math.max(0, goal - t.grossProfit);
  const days = workingDaysRemaining(todayInTz(now));
  return {
    year: period.from.slice(0, 4), goal, achieved: t.grossProfit, remaining,
    pct: goal ? Math.min(100, Math.round((t.grossProfit * 1000) / goal) / 10) : 0,
    workingDaysRemaining: days,
    requiredPerDay: days ? Math.ceil(remaining / days) : remaining,
  };
}

async function dashboard(period) {
  const counts = await db.one(`
    SELECT
      count(*) FILTER (WHERE status = 'new') ::int AS new,
      count(*) FILTER (WHERE status NOT IN ('completed','cancelled')) ::int AS active,
      count(*) FILTER (WHERE status = 'proof_sent') ::int AS awaiting_approval,
      count(*) FILTER (WHERE status = 'revision_requested') ::int AS revision_requested,
      count(*) FILTER (WHERE status = 'awaiting_payment' OR (status = 'proof_approved' AND payment_status <> 'paid')) ::int AS awaiting_payment,
      count(*) FILTER (WHERE status = 'in_production') ::int AS in_production,
      count(*) FILTER (WHERE status = 'shipped') ::int AS shipped,
      count(*) FILTER (WHERE status = 'completed') ::int AS completed
    FROM orders WHERE archived_at IS NULL`);
  const p = [period.from, period.to];
  const created = await ordersWithMoney(`o.status <> 'cancelled' AND ${IN_RANGE('o.created_at')}`, p);
  const quoted = aggregate(created);
  const report = await profitReport(period);
  const needsReview = await db.one('SELECT count(*)::int AS n FROM customers WHERE needs_review AND merged_into_id IS NULL');
  const failedEmails = await db.one(`SELECT count(*)::int AS n FROM email_notifications WHERE status = 'failed' AND created_at > now() - interval '14 days'`);
  return {
    counts,
    requests: created.length,
    quotedRevenue: quoted.netSales,
    estimatedGrossProfit: quoted.grossProfit,
    collected: report.collected,
    realizedGrossProfit: report.totals.grossProfit,
    needsReview: needsReview.n,
    failedEmails: failedEmails.n,
  };
}

module.exports = { ordersWithMoney, RECOGNIZED, IN_RANGE, PERIODS, resolvePeriod, profitReport, goalProgress, dashboard, workingDaysRemaining, todayInTz, aggregate, TZ };
