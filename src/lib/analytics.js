'use strict';
// Outreach analytics & daily activity goals. Prioritizes genuine replies, orders, revenue and gross
// profit (opens/clicks are optional and shown only when tracking is enabled).
const db = require('../db/pool');
const reports = require('./reports');
const tz = require('./tz');

const { IN_RANGE } = reports;

/**
 * filters: { period: {from,to}, campaignId, industry, state, city }
 * Prospect-scoped metrics use the prospect's attributes; email metrics are restricted to matching prospects.
 */
async function outreachReport(filters) {
  const { period } = filters;
  const params = [period.from, period.to];
  const pw = ['TRUE'];
  if (filters.industry) { params.push(filters.industry); pw.push(`p.industry = $${params.length}`); }
  if (filters.state) { params.push(filters.state); pw.push(`p.state = $${params.length}`); }
  if (filters.city) { params.push(filters.city.toLowerCase()); pw.push(`lower(p.city) = $${params.length}`); }
  let campaignClause = '';
  if (filters.campaignId) {
    params.push(Number(filters.campaignId));
    campaignClause = ` AND p.id IN (SELECT prospect_id FROM campaign_enrollments WHERE campaign_id = $${params.length})`;
  }
  const P = `(${pw.join(' AND ')})${campaignClause}`;
  const msgCampaign = filters.campaignId ? ` AND m.campaign_id = $${params.length}` : '';

  const r = await db.one(`
    SELECT
      (SELECT count(*) FROM prospects p WHERE ${P} AND ${IN_RANGE('p.created_at')})::int AS prospects_added,
      (SELECT count(*) FROM email_messages m JOIN prospects p ON p.id = m.prospect_id
         WHERE ${P} AND m.direction = 'out' AND m.kind = 'outreach' AND m.status = 'sent' AND ${IN_RANGE('m.sent_at')}${msgCampaign})::int AS emails_sent,
      (SELECT count(DISTINCT m.prospect_id) FROM email_messages m JOIN prospects p ON p.id = m.prospect_id
         WHERE ${P} AND m.direction = 'out' AND m.kind = 'outreach' AND m.status = 'sent' AND ${IN_RANGE('m.sent_at')}${msgCampaign})::int AS prospects_contacted,
      (SELECT count(DISTINCT m.prospect_id) FROM email_messages m JOIN prospects p ON p.id = m.prospect_id
         WHERE ${P} AND m.direction = 'in' AND m.kind = 'normal' AND m.from_address = p.email_norm AND ${IN_RANGE('m.received_at')})::int AS replies,
      (SELECT count(*) FROM prospects p WHERE ${P} AND p.interested_at IS NOT NULL AND ${IN_RANGE('p.interested_at')})::int AS positive,
      (SELECT count(*) FROM suppressions s JOIN prospects p ON p.email_norm = s.address
         WHERE ${P} AND s.reason IN ('unsubscribe','reply_opt_out') AND ${IN_RANGE('s.created_at')})::int AS unsubscribes,
      (SELECT count(*) FROM email_messages m JOIN prospects p ON p.id = m.prospect_id
         WHERE ${P} AND m.direction = 'out' AND m.bounced_at IS NOT NULL AND ${IN_RANGE('m.bounced_at')}${msgCampaign})::int AS bounces,
      (SELECT count(*) FROM suppressions s JOIN prospects p ON p.email_norm = s.address
         WHERE ${P} AND s.reason = 'complaint' AND ${IN_RANGE('s.created_at')})::int AS complaints,
      (SELECT count(*) FROM prospects p WHERE ${P} AND p.quote_requested_at IS NOT NULL AND ${IN_RANGE('p.quote_requested_at')})::int AS quotes_requested,
      (SELECT count(*) FROM prospects p WHERE ${P} AND p.converted_at IS NOT NULL AND ${IN_RANGE('p.converted_at')})::int AS customers_acquired,
      (SELECT count(*) FROM orders o JOIN prospects p ON p.id = o.prospect_id WHERE ${P} AND o.status <> 'cancelled' AND ${IN_RANGE('o.created_at')}${filters.campaignId ? ` AND o.campaign_id = $${params.length}` : ''})::int AS orders_generated,
      (SELECT count(*) FROM email_messages m JOIN prospects p ON p.id = m.prospect_id
         WHERE ${P} AND m.direction = 'out' AND m.opened_at IS NOT NULL AND ${IN_RANGE('m.sent_at')}${msgCampaign})::int AS opens,
      (SELECT count(*) FROM email_messages m JOIN prospects p ON p.id = m.prospect_id
         WHERE ${P} AND m.direction = 'out' AND m.clicked_at IS NOT NULL AND ${IN_RANGE('m.sent_at')}${msgCampaign})::int AS clicks
  `, params);

  // Revenue & gross profit from paid orders attributed to prospects (recognized on paid date).
  const oParams = [period.from, period.to];
  const ow = [`${reports.RECOGNIZED} AND ${IN_RANGE('o.paid_at')}`, 'o.prospect_id IS NOT NULL'];
  if (filters.industry) { oParams.push(filters.industry); ow.push(`EXISTS (SELECT 1 FROM prospects p WHERE p.id = o.prospect_id AND p.industry = $${oParams.length})`); }
  if (filters.state) { oParams.push(filters.state); ow.push(`EXISTS (SELECT 1 FROM prospects p WHERE p.id = o.prospect_id AND p.state = $${oParams.length})`); }
  if (filters.city) { oParams.push(filters.city.toLowerCase()); ow.push(`EXISTS (SELECT 1 FROM prospects p WHERE p.id = o.prospect_id AND lower(p.city) = $${oParams.length})`); }
  if (filters.campaignId) { oParams.push(Number(filters.campaignId)); ow.push(`o.campaign_id = $${oParams.length}`); }
  const paid = await reports.ordersWithMoney(ow.join(' AND '), oParams);
  const money = reports.aggregate(paid);
  const customersPaid = new Set(paid.map((x) => x.order.prospect_id)).size;

  r.revenue = money.netSales;
  r.gross_profit = money.grossProfit;
  r.reply_rate = r.prospects_contacted ? Math.round((r.replies * 1000) / r.prospects_contacted) / 10 : null;
  r.positive_rate = r.prospects_contacted ? Math.round((r.positive * 1000) / r.prospects_contacted) / 10 : null;
  r.conversion_rate = r.prospects_contacted ? Math.round((r.customers_acquired * 1000) / r.prospects_contacted) / 10 : null;
  r.bounce_rate = r.emails_sent ? Math.round((r.bounces * 1000) / r.emails_sent) / 10 : null;
  r.avg_profit_per_customer = customersPaid ? Math.round(money.grossProfit / customersPaid) : null;
  r.paid_orders = paid;
  return r;
}

/** Breakdown rows (by campaign, industry or state) using the same metrics. */
async function breakdown(period, by) {
  let keys = [];
  if (by === 'campaign') keys = (await db.many(`SELECT id, name FROM campaigns WHERE status <> 'archived' ORDER BY id DESC LIMIT 50`)).map((c) => ({ label: c.name, f: { campaignId: c.id } }));
  if (by === 'industry') keys = (await db.many(`SELECT DISTINCT industry FROM prospects WHERE industry <> '' ORDER BY industry`)).map((x) => ({ label: x.industry, f: { industry: x.industry } }));
  if (by === 'state') keys = (await db.many(`SELECT DISTINCT state FROM prospects WHERE state <> '' ORDER BY state`)).map((x) => ({ label: x.state, f: { state: x.state } }));
  const rows = [];
  for (const k of keys.slice(0, 60)) {
    const m = await outreachReport({ period, ...k.f });
    if (m.prospects_added || m.emails_sent || m.replies || m.orders_generated || m.revenue) rows.push({ label: k.label, m });
  }
  return rows;
}

/** Today's activity vs. daily goals (business time zone). */
async function dailyProgress(goals) {
  const today = tz.localYmd(new Date());
  const p = [today, today];
  const r = await db.one(`
    SELECT
      (SELECT count(*) FROM prospects WHERE ${IN_RANGE('created_at')})::int AS prospects_added,
      (SELECT count(*) FROM email_messages WHERE direction = 'out' AND kind = 'outreach' AND status = 'sent' AND ${IN_RANGE('sent_at')}
         AND (step_no IS NULL OR step_no = 1)
         AND NOT EXISTS (SELECT 1 FROM email_messages e2 WHERE e2.prospect_id = email_messages.prospect_id AND e2.direction = 'out' AND e2.status = 'sent' AND e2.sent_at < email_messages.sent_at))::int AS initial_contacts,
      (SELECT count(*) FROM prospects WHERE next_follow_up_at IS NOT NULL AND next_follow_up_at <= $2::date AND archived_at IS NULL AND stage NOT IN ('customer','not_interested','do_not_contact'))::int AS followups_due,
      (SELECT count(*) FROM prospect_activity WHERE type = 'follow_up_done' AND ${IN_RANGE('created_at')})::int AS followups_done,
      (SELECT count(*) FROM prospect_activity WHERE type IN ('call','text','conversation') AND (data->>'meaningful')::boolean IS TRUE AND ${IN_RANGE('created_at')})::int
        + (SELECT count(DISTINCT m.prospect_id) FROM email_messages m JOIN prospects pr ON pr.id = m.prospect_id WHERE m.direction = 'in' AND m.kind = 'normal' AND m.from_address = pr.email_norm AND ${IN_RANGE('m.received_at')})::int AS conversations
  `, p);
  const profit = await reports.profitReport({ from: today, to: today });
  r.gross_profit_cents = profit.totals.grossProfit;
  const pct = (a, b) => (b ? Math.min(100, Math.round((a * 100) / b)) : 100);
  return {
    today,
    items: [
      { key: 'prospects_added', label: 'New prospects researched or added', value: r.prospects_added, goal: goals.prospects_added, pct: pct(r.prospects_added, goals.prospects_added) },
      { key: 'initial_contacts', label: 'Personalized initial contacts', value: r.initial_contacts, goal: goals.initial_contacts, pct: pct(r.initial_contacts, goals.initial_contacts) },
      { key: 'followups', label: 'Outstanding follow-ups completed', value: r.followups_done, goal: r.followups_done + r.followups_due, pct: pct(r.followups_done, r.followups_done + r.followups_due), note: r.followups_due ? `${r.followups_due} still due` : 'All caught up' },
      { key: 'conversations', label: 'Meaningful sales conversations', value: r.conversations, goal: goals.conversations, pct: pct(r.conversations, goals.conversations) },
      { key: 'gross_profit', label: 'Gross profit (paid today)', value: r.gross_profit_cents, goal: goals.gross_profit_cents, pct: pct(Math.max(0, r.gross_profit_cents), goals.gross_profit_cents), money: true },
    ],
    note: 'Goals never override sending limits, suppression lists or account restrictions.',
  };
}

module.exports = { outreachReport, breakdown, dailyProgress };
