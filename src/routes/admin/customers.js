'use strict';
const express = require('express');
const db = require('../../db/pool');
const v = require('../../lib/validate');
const C = require('../../lib/constants');
const { mergeCustomers, possibleDuplicates } = require('../../lib/customers');

const router = express.Router();
const PAGE = 50;

router.get('/', async (req, res, next) => {
  try {
    const where = ['c.merged_into_id IS NULL']; const params = [];
    const term = v.oneLine(req.query.q, 100);
    if (term) {
      params.push(`%${term.replace(/[\\%_]/g, (m) => '\\' + m)}%`);
      const p = `$${params.length}`;
      const digits = v.phoneDigits(term);
      let extra = '';
      if (digits.length >= 4) { params.push(`%${digits}%`); extra = ` OR c.phone_norm LIKE $${params.length}`; }
      where.push(`(c.business_name ILIKE ${p} OR c.contact_name ILIKE ${p} OR c.email ILIKE ${p} OR c.phone ILIKE ${p}${extra})`);
    }
    const filter = String(req.query.filter || '');
    if (filter === 'review') where.push('c.needs_review');
    if (filter === 'repeat') where.push(`(SELECT count(*) FROM orders o WHERE o.customer_id = c.id AND o.status <> 'cancelled') > 1`);
    if (filter === 'archived') where[0] = 'c.merged_into_id IS NULL AND c.archived_at IS NOT NULL';
    else where.push('c.archived_at IS NULL');
    const page = Math.max(1, v.intOr(req.query.page, 1));
    const w = where.join(' AND ');
    const total = (await db.one(`SELECT count(*)::int AS n FROM customers c WHERE ${w}`, params)).n;
    const customers = await db.many(`
      SELECT c.*, 
        (SELECT count(*) FROM orders o WHERE o.customer_id = c.id)::int AS order_count,
        (SELECT max(o.created_at) FROM orders o WHERE o.customer_id = c.id) AS last_order_at,
        (SELECT COALESCE(SUM(CASE WHEN p.kind = 'refund' THEN -p.amount_cents ELSE p.amount_cents END), 0) FROM payments p JOIN orders o ON o.id = p.order_id WHERE o.customer_id = c.id)::bigint AS collected
      FROM customers c WHERE ${w}
      ORDER BY last_order_at DESC NULLS LAST, c.id DESC LIMIT ${PAGE} OFFSET ${(page - 1) * PAGE}`, params);
    const qs = new URLSearchParams(Object.fromEntries(Object.entries(req.query).filter(([k, val]) => k !== 'page' && typeof val === 'string' && val))).toString();
    res.render('admin/customers/list', { title: 'Customers', customers, q: req.query, total, page, pages: Math.max(1, Math.ceil(total / PAGE)), qs });
  } catch (e) { next(e); }
});

async function loadCustomer(id) {
  if (!/^\d{1,12}$/.test(String(id))) return null;
  return db.one('SELECT * FROM customers WHERE id = $1', [id]);
}

router.get('/:id', async (req, res, next) => {
  try {
    const cust = await loadCustomer(req.params.id);
    if (!cust) return next();
    if (cust.merged_into_id) {
      req.flash('warn', `Customer #${cust.id} was merged into #${cust.merged_into_id}.`);
      return res.redirect(`/admin/customers/${cust.merged_into_id}`);
    }
    const [orders, addresses, files, dupes, stats] = await Promise.all([
      db.many('SELECT id, request_number, status, payment_status, package_snapshot, quoted_price_cents, selling_price_cents, created_at, archived_at FROM orders WHERE customer_id = $1 ORDER BY created_at DESC', [cust.id]),
      db.many('SELECT * FROM customer_addresses WHERE customer_id = $1 ORDER BY updated_at DESC', [cust.id]),
      db.many(`SELECT * FROM files WHERE customer_id = $1 AND kind = 'customer_upload' ORDER BY created_at DESC`, [cust.id]),
      possibleDuplicates(db.pool, cust),
      db.one(`SELECT COALESCE(SUM(CASE WHEN p.kind = 'refund' THEN -p.amount_cents ELSE p.amount_cents END), 0)::bigint AS collected,
                     (SELECT max(created_at) FROM orders WHERE customer_id = $1) AS last_order_at
              FROM payments p JOIN orders o ON o.id = p.order_id WHERE o.customer_id = $1`, [cust.id]),
    ]);
    const [threads, prospects] = await Promise.all([
      db.many(`SELECT t.*, (SELECT snippet FROM email_messages m WHERE m.thread_id = t.id AND m.status IN ('sent','received') ORDER BY COALESCE(m.sent_at, m.received_at) DESC LIMIT 1) AS snippet
               FROM email_threads t WHERE t.customer_id = $1 AND t.message_count > 0 ORDER BY t.last_message_at DESC LIMIT 30`, [cust.id]),
      db.many(`SELECT id, business_name, stage, lead_source, created_at, converted_at FROM prospects WHERE customer_id = $1 ORDER BY id`, [cust.id]),
    ]);
    res.render('admin/customers/show', { title: cust.business_name, cust, orders, addresses, files, dupes, stats, states: C.US_STATES, threads, prospects });
  } catch (e) { next(e); }
});

router.post('/:id', async (req, res, next) => {
  try {
    const cust = await loadCustomer(req.params.id);
    if (!cust) return next();
    const b = req.body;
    const upd = {
      business_name: v.oneLine(b.business_name, 120), contact_name: v.oneLine(b.contact_name, 100), email: v.normalizeEmail(b.email),
      phone: v.oneLine(b.phone, 40), website: v.oneLine(b.website, 300), notes: v.str(b.notes, 10000),
    };
    const err = (m) => { req.flash('error', m); res.redirect(303, `/admin/customers/${cust.id}`); };
    if (!upd.business_name) return err('Business name is required.');
    if (upd.email && !v.isEmail(upd.email)) return err('Email is not valid.');
    if (upd.phone && !v.isPhone(upd.phone)) return err('Phone must be a 10-digit US number.');
    if (upd.website) { const w = v.normalizeUrl(upd.website); if (w === null) return err('Website is not valid.'); upd.website = w; }
    await db.query(`UPDATE customers SET business_name=$2, contact_name=$3, email=$4, phone=$5, phone_norm=$6, website=$7, notes=$8, business_norm=$9,
        needs_review = CASE WHEN $10 THEN FALSE ELSE needs_review END, review_reason = CASE WHEN $10 THEN '' ELSE review_reason END, updated_at=now() WHERE id=$1`,
    [cust.id, upd.business_name, upd.contact_name, upd.email, upd.phone ? v.formatPhone(upd.phone) : '', v.phoneDigits(upd.phone), upd.website, upd.notes, v.businessNorm(upd.business_name), v.bool(b.clear_review)]);
    req.flash('ok', 'Customer saved.');
    res.redirect(303, `/admin/customers/${cust.id}`);
  } catch (e) { next(e); }
});

router.post('/:id/review', async (req, res, next) => {
  try {
    await db.query(`UPDATE customers SET needs_review = FALSE, review_reason = '', updated_at = now() WHERE id = $1`, [req.params.id]);
    req.flash('ok', 'Marked as reviewed.');
    res.redirect(303, `/admin/customers/${req.params.id}`);
  } catch (e) { next(e); }
});

router.post('/:id/merge', async (req, res, next) => {
  try {
    const source = await loadCustomer(req.params.id);
    const targetId = v.intOr(req.body.target_id, 0);
    if (!source) return next();
    try {
      await db.tx((c) => mergeCustomers(c, source.id, targetId));
    } catch (err) {
      req.flash('error', err.message);
      return res.redirect(303, `/admin/customers/${source.id}`);
    }
    req.flash('ok', `Customer #${source.id} merged into #${targetId}. Orders, addresses and files were moved.`);
    res.redirect(303, `/admin/customers/${targetId}`);
  } catch (e) { next(e); }
});

router.post('/:id/archive', async (req, res, next) => {
  try {
    const archive = req.body.archive !== '0';
    await db.query(`UPDATE customers SET archived_at = ${archive ? 'now()' : 'NULL'}, updated_at = now() WHERE id = $1 AND merged_into_id IS NULL`, [req.params.id]);
    req.flash('ok', archive ? 'Customer archived.' : 'Customer restored.');
    res.redirect(303, `/admin/customers/${req.params.id}`);
  } catch (e) { next(e); }
});

router.post('/:id/addresses', async (req, res, next) => {
  try {
    const cust = await loadCustomer(req.params.id);
    if (!cust) return next();
    const b = req.body;
    const a = { label: v.oneLine(b.label, 60), recipient: v.oneLine(b.recipient, 120), line1: v.oneLine(b.line1, 200), line2: v.oneLine(b.line2, 200), city: v.oneLine(b.city, 100), state: v.oneLine(b.state, 2).toUpperCase(), zip: v.normalizeZip(b.zip) };
    const bad = !a.line1 || !a.city || !C.US_STATES.includes(a.state) || !v.isZip(a.zip);
    if (bad) { req.flash('error', 'Address needs line 1, city, a 2-letter state and a valid ZIP.'); return res.redirect(303, `/admin/customers/${cust.id}#addresses`); }
    if (/^\d+$/.test(b.address_id || '')) {
      await db.query('UPDATE customer_addresses SET label=$3, recipient=$4, line1=$5, line2=$6, city=$7, state=$8, zip=$9, updated_at=now() WHERE id=$1 AND customer_id=$2', [b.address_id, cust.id, a.label, a.recipient, a.line1, a.line2, a.city, a.state, a.zip]);
    } else {
      await db.query('INSERT INTO customer_addresses (customer_id, label, recipient, line1, line2, city, state, zip) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [cust.id, a.label, a.recipient, a.line1, a.line2, a.city, a.state, a.zip]);
    }
    req.flash('ok', 'Address saved.');
    res.redirect(303, `/admin/customers/${cust.id}#addresses`);
  } catch (e) { next(e); }
});

router.post('/:id/addresses/:aid/delete', async (req, res, next) => {
  try {
    await db.query('DELETE FROM customer_addresses WHERE id = $1 AND customer_id = $2', [req.params.aid, req.params.id]);
    req.flash('ok', 'Address removed.');
    res.redirect(303, `/admin/customers/${req.params.id}#addresses`);
  } catch (e) { next(e); }
});

module.exports = router;
