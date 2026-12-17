'use strict';
// INTERNAL supplier management. Nothing here is ever rendered on public pages.
const express = require('express');
const db = require('../../db/pool');
const v = require('../../lib/validate');

const router = express.Router();

router.get('/', async (req, res, next) => {
  try {
    const suppliers = await db.many(`SELECT s.*,
      (SELECT count(DISTINCT order_id) FROM order_expenses e WHERE e.supplier_id = s.id)::int AS order_count,
      (SELECT COALESCE(SUM(amount_cents),0) FROM order_expenses e WHERE e.supplier_id = s.id)::bigint AS spend
      FROM suppliers s ORDER BY s.active DESC, s.name`);
    res.render('admin/suppliers/list', { title: 'Suppliers', suppliers });
  } catch (e) { next(e); }
});

async function renderEdit(res, s, error = null, status = 200) {
  const costs = s.id ? await db.many(`SELECT ci.*, p.name AS product_name, p.id AS product_id FROM product_cost_items ci JOIN products p ON p.id = ci.product_id WHERE ci.supplier_id = $1 ORDER BY p.sort_order, ci.sort_order`, [s.id]) : [];
  const recent = s.id ? await db.many(`SELECT e.*, o.request_number, o.id AS oid FROM order_expenses e JOIN orders o ON o.id = e.order_id WHERE e.supplier_id = $1 ORDER BY e.incurred_on DESC, e.id DESC LIMIT 25`, [s.id]) : [];
  res.status(status).render('admin/suppliers/edit', { title: s.id ? s.name : 'New supplier', s, costs, recent, error });
}

router.get('/new', (req, res, next) => renderEdit(res, { name: '', website: '', contact_name: '', email: '', phone: '', account_number: '', products_supplied: '', notes: '', active: true }).catch(next));
router.get('/:id', async (req, res, next) => {
  try {
    if (!/^\d+$/.test(req.params.id)) return next();
    const s = await db.one('SELECT * FROM suppliers WHERE id = $1', [req.params.id]);
    if (!s) return next();
    await renderEdit(res, s);
  } catch (e) { next(e); }
});

async function save(req, res, next) {
  try {
    const id = req.params.id && /^\d+$/.test(req.params.id) ? parseInt(req.params.id, 10) : null;
    const b = req.body;
    const s = { id, name: v.oneLine(b.name, 120), website: v.oneLine(b.website, 300), contact_name: v.oneLine(b.contact_name, 120), email: v.normalizeEmail(b.email), phone: v.oneLine(b.phone, 40), account_number: v.oneLine(b.account_number, 100), products_supplied: v.str(b.products_supplied, 2000), notes: v.str(b.notes, 10000), active: v.bool(b.active) };
    if (!s.name) return renderEdit(res, s, 'Name is required.', 422);
    if (s.email && !v.isEmail(s.email)) return renderEdit(res, s, 'Email is not valid.', 422);
    if (s.website) { const w = v.normalizeUrl(s.website); if (w === null) return renderEdit(res, s, 'Website is not valid.', 422); s.website = w; }
    const vals = [s.name, s.website, s.contact_name, s.email, s.phone, s.account_number, s.products_supplied, s.notes, s.active];
    const row = id
      ? await db.one('UPDATE suppliers SET name=$1, website=$2, contact_name=$3, email=$4, phone=$5, account_number=$6, products_supplied=$7, notes=$8, active=$9, updated_at=now() WHERE id=$10 RETURNING id', [...vals, id])
      : await db.one('INSERT INTO suppliers (name, website, contact_name, email, phone, account_number, products_supplied, notes, active) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id', vals);
    if (!row) return next();
    req.flash('ok', 'Supplier saved.');
    res.redirect(303, `/admin/suppliers/${row.id}`);
  } catch (e) { next(e); }
}
router.post('/', save);
router.post('/:id', save);

module.exports = router;
