'use strict';
// Products/packages. Editing never changes existing orders: each order stores a snapshot.
const express = require('express');
const db = require('../../db/pool');
const money = require('../../lib/money');
const v = require('../../lib/validate');

const router = express.Router();

function parseItems(text) {
  // One per line: "quantity | name | specs"
  const items = []; const errors = [];
  String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).forEach((line, i) => {
    const [q, name, ...rest] = line.split('|').map((x) => x.trim());
    const quantity = parseInt(String(q).replace(/,/g, ''), 10);
    if (!Number.isFinite(quantity) || quantity < 0 || !name) errors.push(`Item line ${i + 1} should look like "1000 | Custom door hangers | specs".`);
    else items.push({ quantity, name: name.slice(0, 150), specs: rest.join(' | ').slice(0, 300) });
  });
  return { items, errors };
}
function itemsToText(items) {
  return (items || []).map((it) => [it.quantity, it.name, it.specs].filter((x, i) => i < 2 || x).join(' | ')).join('\n');
}

router.get('/', async (req, res, next) => {
  try {
    const products = await db.many(`SELECT p.*, COALESCE((SELECT SUM(est_cost_cents) FROM product_cost_items WHERE product_id = p.id), 0)::bigint AS est_cost,
      (SELECT count(*) FROM orders o WHERE o.product_id = p.id)::int AS order_count FROM products p ORDER BY p.sort_order, p.id`);
    res.render('admin/products/list', { title: 'Products & packages', products });
  } catch (e) { next(e); }
});

async function renderEdit(res, product, { error = null, status = 200 } = {}) {
  const costs = product.id ? await db.many('SELECT ci.*, s.name AS supplier_name FROM product_cost_items ci LEFT JOIN suppliers s ON s.id = ci.supplier_id WHERE product_id = $1 ORDER BY sort_order, id', [product.id]) : [];
  const suppliers = await db.many('SELECT id, name FROM suppliers ORDER BY name');
  res.status(status).render('admin/products/edit', { title: product.id ? `Edit ${product.name}` : 'New package', product, costs, suppliers, error, itemsText: product.itemsText ?? itemsToText(product.items), includesText: product.includesText ?? (product.includes || []).join('\n') });
}

router.get('/new', async (req, res, next) => {
  try { await renderEdit(res, { name: '', slug: '', summary: '', description: '', price_cents: null, is_quote: false, active: true, sort_order: 50, items: [], includes: [] }); } catch (e) { next(e); }
});

router.get('/:id', async (req, res, next) => {
  try {
    if (!/^\d+$/.test(req.params.id)) return next();
    const p = await db.one('SELECT * FROM products WHERE id = $1', [req.params.id]);
    if (!p) return next();
    await renderEdit(res, p);
  } catch (e) { next(e); }
});

async function save(req, res, next) {
  try {
    const id = req.params.id && /^\d+$/.test(req.params.id) ? parseInt(req.params.id, 10) : null;
    const existing = id ? await db.one('SELECT * FROM products WHERE id = $1', [id]) : null;
    if (id && !existing) return next();
    const b = req.body;
    const p = {
      id, name: v.oneLine(b.name, 120), slug: v.oneLine(b.slug, 60).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, ''),
      summary: v.oneLine(b.summary, 200), description: v.str(b.description, 1000), is_quote: v.bool(b.is_quote), active: v.bool(b.active),
      sort_order: v.intOr(b.sort_order, 0), itemsText: v.str(b.items, 5000), includesText: v.str(b.includes, 5000),
    };
    const errors = [];
    if (!p.name) errors.push('Name is required.');
    if (!p.slug) p.slug = p.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
    const price = money.parseCents(b.price);
    if (!p.is_quote && (price === null || Number.isNaN(price) || price < 0)) errors.push('Enter a price (e.g. 249) or mark the package as a quote request.');
    p.price_cents = p.is_quote ? null : price;
    const { items, errors: itemErrors } = parseItems(p.itemsText);
    errors.push(...itemErrors);
    p.items = items;
    p.includes = p.includesText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l) => l.slice(0, 200));
    const dupe = await db.one('SELECT id FROM products WHERE slug = $1 AND id IS DISTINCT FROM $2', [p.slug, id]);
    if (dupe) errors.push('Another package already uses that URL slug.');
    if (errors.length) return renderEdit(res, { ...(existing || {}), ...p }, { error: errors.join(' '), status: 422 });
    const vals = [p.slug, p.name, p.summary, p.description, p.price_cents, p.is_quote, JSON.stringify(p.items), JSON.stringify(p.includes), p.active, p.sort_order];
    let saved;
    if (id) {
      saved = await db.one(`UPDATE products SET slug=$1, name=$2, summary=$3, description=$4, price_cents=$5, is_quote=$6, items=$7, includes=$8, active=$9, sort_order=$10, updated_at=now() WHERE id=$11 RETURNING *`, [...vals, id]);
    } else {
      saved = await db.one(`INSERT INTO products (slug, name, summary, description, price_cents, is_quote, items, includes, active, sort_order) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`, vals);
    }
    req.flash('ok', `${saved.name} saved. Existing orders keep the price and specs they were requested with.`);
    res.redirect(303, `/admin/products/${saved.id}`);
  } catch (e) { next(e); }
}
router.post('/', save);
router.post('/:id', save);

router.post('/:id/costs', async (req, res, next) => {
  try {
    const p = await db.one('SELECT id FROM products WHERE id = $1', [req.params.id]);
    if (!p) return next();
    const label = v.oneLine(req.body.label, 150);
    const cost = money.parseCents(req.body.est_cost);
    const supplierId = /^\d+$/.test(req.body.supplier_id || '') ? parseInt(req.body.supplier_id, 10) : null;
    if (!label || cost === null || Number.isNaN(cost) || cost < 0) { req.flash('error', 'Enter a label and a valid estimated cost.'); return res.redirect(303, `/admin/products/${p.id}#costs`); }
    if (/^\d+$/.test(req.body.cost_id || '')) {
      await db.query('UPDATE product_cost_items SET label=$3, est_cost_cents=$4, supplier_id=$5, updated_at=now() WHERE id=$1 AND product_id=$2', [req.body.cost_id, p.id, label, cost, supplierId]);
    } else {
      await db.query('INSERT INTO product_cost_items (product_id, supplier_id, label, est_cost_cents, sort_order) VALUES ($1,$2,$3,$4,(SELECT COALESCE(MAX(sort_order),0)+1 FROM product_cost_items WHERE product_id=$1))', [p.id, supplierId, label, cost]);
    }
    req.flash('ok', 'Estimated cost saved. New requests use it; existing orders keep their estimate.');
    res.redirect(303, `/admin/products/${p.id}#costs`);
  } catch (e) { next(e); }
});

router.post('/:id/costs/:cid/delete', async (req, res, next) => {
  try {
    await db.query('DELETE FROM product_cost_items WHERE id = $1 AND product_id = $2', [req.params.cid, req.params.id]);
    req.flash('ok', 'Cost line removed.');
    res.redirect(303, `/admin/products/${req.params.id}#costs`);
  } catch (e) { next(e); }
});

module.exports = router;
