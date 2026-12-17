'use strict';
const express = require('express');
const config = require('../../config');
const db = require('../../db/pool');
const logger = require('../../lib/logger');
const money = require('../../lib/money');
const v = require('../../lib/validate');
const files = require('../../lib/files');
const C = require('../../lib/constants');
const O = require('../../lib/orders');
const proofs = require('../../lib/proofs');
const email = require('../../lib/email');
const stripe = require('../../lib/stripe');
const { toCsv } = require('../../lib/csv');
const { findOrCreateCustomer } = require('../../lib/customers');

const router = express.Router();
const PAGE_SIZE = 50;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function publicBase(req, settings) {
  return (settings.website_url || config.baseUrl || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
}

async function loadOrder(id) {
  if (!/^\d{1,12}$/.test(String(id))) return null;
  return db.one('SELECT * FROM orders WHERE id = $1', [id]);
}

function back(res, order, anchor = '') {
  return res.redirect(303, `/admin/orders/${order.id}${anchor ? '#' + anchor : ''}`);
}

// Wrap a POST action that operates on an order: loads it, catches errors into flash.
function action(fn) {
  return async (req, res, next) => {
    try {
      const order = await loadOrder(req.params.id);
      if (!order) return next();
      await fn(req, res, order);
    } catch (err) {
      if (err.userMessage) {
        req.flash('error', err.userMessage);
        return res.redirect(303, `/admin/orders/${req.params.id}`);
      }
      next(err);
    }
  };
}

function userError(msg) { const e = new Error(msg); e.userMessage = msg; return e; }

function centsField(body, key, label, { allowEmpty = true } = {}) {
  const c = money.parseCents(body[key]);
  if (c === null) { if (allowEmpty) return null; throw userError(`${label} is required.`); }
  if (Number.isNaN(c) || c < 0) throw userError(`${label} must be a dollar amount like 249 or 249.00.`);
  return c;
}

function buildFilters(q) {
  const where = []; const params = [];
  const add = (sql, val) => { params.push(val); where.push(sql.replace('?', `$${params.length}`)); };
  const status = String(q.status || '');
  if (status === 'archived') where.push('o.archived_at IS NOT NULL');
  else {
    if (q.include_archived !== '1') where.push('o.archived_at IS NULL');
    if (status === 'active') where.push(`o.status NOT IN ('completed','cancelled')`);
    else if (status === 'awaiting_payment') where.push(`(o.status = 'awaiting_payment' OR (o.status = 'proof_approved' AND o.payment_status <> 'paid'))`);
    else if (C.STATUS_LABELS[status]) add('o.status = ?', status);
  }
  if (C.PAYMENT_LABELS[q.payment]) add('o.payment_status = ?', q.payment);
  if (/^\d+$/.test(q.product || '')) add('o.product_id = ?', parseInt(q.product, 10));
  if (/^\d+$/.test(q.customer || '')) add('o.customer_id = ?', parseInt(q.customer, 10));
  const from = v.isoDate(q.from); const to = v.isoDate(q.to);
  if (from) add(`(o.created_at AT TIME ZONE '${require('../../lib/reports').TZ}')::date >= ?::date`, from);
  if (to) add(`(o.created_at AT TIME ZONE '${require('../../lib/reports').TZ}')::date <= ?::date`, to);
  const term = v.oneLine(q.q, 100);
  if (term) {
    params.push(`%${term.replace(/[\\%_]/g, (m) => '\\' + m)}%`);
    const p = `$${params.length}`;
    const digits = v.phoneDigits(term);
    let phoneSql = '';
    if (digits.length >= 4) { params.push(`%${digits}%`); phoneSql = ` OR regexp_replace(o.phone, '\\D', '', 'g') LIKE $${params.length}`; }
    where.push(`(o.request_number ILIKE ${p} OR o.business_name ILIKE ${p} OR o.contact_name ILIKE ${p} OR o.email ILIKE ${p} OR o.phone ILIKE ${p} OR o.shipping_zip ILIKE ${p} OR o.tracking_number ILIKE ${p}${phoneSql})`);
  }
  return { where: where.length ? where.join(' AND ') : 'TRUE', params, term, status };
}

// ---------------------------------------------------------------------------
// List / export
// ---------------------------------------------------------------------------
router.get('/', async (req, res, next) => {
  try {
    const f = buildFilters(req.query);
    const page = Math.max(1, v.intOr(req.query.page, 1));
    const total = (await db.one(`SELECT count(*)::int AS n FROM orders o WHERE ${f.where}`, f.params)).n;
    const orders = await db.many(
      `SELECT o.id, o.request_number, o.business_name, o.contact_name, o.phone, o.email, o.shipping_zip, o.status, o.payment_status,
              o.package_snapshot->>'name' AS package_name, o.quoted_price_cents, o.selling_price_cents, o.created_at, o.archived_at, o.source
       FROM orders o WHERE ${f.where} ORDER BY o.created_at DESC LIMIT ${PAGE_SIZE} OFFSET ${(page - 1) * PAGE_SIZE}`, f.params
    );
    const products = await db.many('SELECT id, name FROM products ORDER BY sort_order, id');
    const qs = new URLSearchParams(Object.fromEntries(Object.entries(req.query).filter(([k, val]) => k !== 'page' && typeof val === 'string' && val))).toString();
    res.render('admin/orders/list', { title: 'Orders', orders, products, q: req.query, total, page, pages: Math.max(1, Math.ceil(total / PAGE_SIZE)), qs });
  } catch (e) { next(e); }
});

router.get('/export.csv', async (req, res, next) => {
  try {
    const f = buildFilters(req.query);
    const rows = await db.many(`SELECT o.* FROM orders o WHERE ${f.where} ORDER BY o.created_at DESC LIMIT 20000`, f.params);
    const ids = rows.map((r) => r.id);
    const expenses = ids.length ? await db.many('SELECT order_id, category, amount_cents FROM order_expenses WHERE order_id = ANY($1)', [ids]) : [];
    const payments = ids.length ? await db.many('SELECT order_id, kind, amount_cents FROM payments WHERE order_id = ANY($1)', [ids]) : [];
    const d = (c) => (c === null || c === undefined ? '' : money.centsToInput(c));
    const header = ['Request number', 'Submitted', 'Status', 'Payment status', 'Business', 'Contact', 'Email', 'Phone', 'Website', 'Shipping ZIP',
      'Ship to', 'Address 1', 'Address 2', 'City', 'State', 'Package', 'Quoted price', 'Selling price', 'Shipping charge', 'Sales tax', 'Total due',
      'Collected (net)', 'Supplier cost', 'Supplier cost is estimate', 'Design cost', 'Processing fees', 'Other cost', 'Gross profit', 'Margin %',
      'Tracking carrier', 'Tracking number', 'Source', 'Archived', 'Custom request', 'Customer notes'];
    const out = [header];
    for (const o of rows) {
      const fin = O.computeFinancials(o, expenses.filter((e) => e.order_id === o.id), payments.filter((p) => p.order_id === o.id));
      out.push([o.request_number, new Date(o.created_at).toISOString(), C.STATUS_LABELS[o.status], C.PAYMENT_LABELS[o.payment_status],
        o.business_name, o.contact_name, o.email, o.phone, o.website, o.shipping_zip, o.ship_recipient, o.ship_line1, o.ship_line2, o.ship_city, o.ship_state,
        o.package_snapshot.name, d(o.quoted_price_cents), d(o.selling_price_cents), d(o.shipping_charge_cents), d(o.sales_tax_cents), d(fin.totalDue),
        d(fin.netPaid), d(fin.supplierCost), fin.usingEstimate ? 'yes' : 'no', d(fin.byCat.design), d(fin.byCat.payment_processing), d(fin.byCat.other),
        d(fin.grossProfit), fin.margin === null ? '' : fin.margin, o.tracking_carrier, o.tracking_number, o.source, o.archived_at ? 'yes' : 'no',
        o.custom_request, o.customer_notes]);
    }
    const stamp = new Date().toISOString().slice(0, 10);
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="cps-orders-${stamp}.csv"`);
    res.send('\uFEFF' + toCsv(out));
  } catch (e) { next(e); }
});

// ---------------------------------------------------------------------------
// Manual order
// ---------------------------------------------------------------------------
router.get('/new', async (req, res, next) => {
  try {
    const products = await db.many('SELECT * FROM products ORDER BY active DESC, sort_order, id');
    let values = {};
    if (/^\d+$/.test(req.query.customer || '')) {
      const cust = await db.one('SELECT * FROM customers WHERE id = $1', [req.query.customer]);
      if (cust) values = { customer_id: cust.id, business_name: cust.business_name, contact_name: cust.contact_name, email: cust.email, phone: cust.phone, website: cust.website };
    }
    res.render('admin/orders/new', { title: 'New manual order', products, values, error: null });
  } catch (e) { next(e); }
});

router.post('/', async (req, res, next) => {
  const b = req.body;
  const values = {
    product_id: v.oneLine(b.product_id, 12), customer_id: v.oneLine(b.customer_id, 12),
    business_name: v.oneLine(b.business_name, 120), contact_name: v.oneLine(b.contact_name, 100),
    email: v.normalizeEmail(b.email), phone: v.oneLine(b.phone, 40), website: v.oneLine(b.website, 300),
    shipping_zip: v.normalizeZip(b.shipping_zip), ship_recipient: v.oneLine(b.ship_recipient, 120), ship_line1: v.oneLine(b.ship_line1, 200),
    ship_line2: v.oneLine(b.ship_line2, 200), ship_city: v.oneLine(b.ship_city, 100), ship_state: v.oneLine(b.ship_state, 2).toUpperCase(),
    custom_request: v.str(b.custom_request, 2000), customer_notes: v.str(b.customer_notes, 3000), quoted_price: v.oneLine(b.quoted_price, 20),
    status: C.STATUS_LABELS[b.status] ? b.status : 'new', note: v.str(b.note, 3000),
  };
  try {
    const products = await db.many('SELECT * FROM products ORDER BY active DESC, sort_order, id');
    const product = products.find((p) => String(p.id) === values.product_id);
    const errors = [];
    if (!product) errors.push('Choose a package.');
    if (!values.business_name) errors.push('Business name is required.');
    if (values.email && !v.isEmail(values.email)) errors.push('Email address is not valid.');
    if (values.phone && !v.isPhone(values.phone)) errors.push('Phone must be a 10-digit US number.');
    if (values.shipping_zip && !v.isZip(values.shipping_zip)) errors.push('ZIP code is not valid.');
    let website = '';
    if (values.website) { website = v.normalizeUrl(values.website); if (website === null) errors.push('Website is not a valid address.'); }
    let quoted;
    if (values.quoted_price) { quoted = money.parseCents(values.quoted_price); if (Number.isNaN(quoted) || quoted < 0) errors.push('Quoted price is not a valid amount.'); }
    let customerId = null;
    if (/^\d+$/.test(values.customer_id)) {
      const cust = await db.one('SELECT id FROM customers WHERE id = $1 AND merged_into_id IS NULL', [values.customer_id]);
      if (!cust) errors.push('Selected customer was not found.'); else customerId = cust.id;
    }
    if (errors.length) return res.status(422).render('admin/orders/new', { title: 'New manual order', products, values, error: errors.join(' ') });
    const order = await db.tx(async (c) => {
      const { product: full, costs } = await O.loadProductWithCosts(c, product.id);
      const o = await O.createOrder(c, {
        product: full, costs, customerId, business_name: values.business_name, contact_name: values.contact_name, email: values.email,
        phone: values.phone, website, shipping_zip: values.shipping_zip, customer_notes: values.customer_notes, custom_request: values.custom_request,
        ship_recipient: values.ship_recipient, ship_line1: values.ship_line1, ship_line2: values.ship_line2, ship_city: values.ship_city, ship_state: values.ship_state,
        source: 'manual', adminId: req.admin.id, quoted_price_cents: quoted === undefined ? undefined : quoted,
      });
      if (values.status !== 'new') await O.setStatus(c, o, values.status, req.admin.id);
      if (values.note) await O.logActivity(c, o.id, { type: 'note', adminId: req.admin.id, message: values.note });
      return o;
    });
    req.flash('ok', `Order ${order.request_number} created.`);
    res.redirect(303, `/admin/orders/${order.id}`);
  } catch (e) { next(e); }
});

// ---------------------------------------------------------------------------
// Detail
// ---------------------------------------------------------------------------
router.get('/:id', async (req, res, next) => {
  try {
    const order = await loadOrder(req.params.id);
    if (!order) return next();
    const [customer, items, orderFiles, proofList, link, expenses, payments, activity, notifications, suppliers] = await Promise.all([
      order.customer_id ? db.one('SELECT * FROM customers WHERE id = $1', [order.customer_id]) : null,
      db.many('SELECT * FROM order_items WHERE order_id = $1 ORDER BY sort_order, id', [order.id]),
      db.many(`SELECT * FROM files WHERE (order_id = $1 AND kind <> 'proof') OR (customer_id = $2 AND kind = 'customer_upload' AND order_id IS DISTINCT FROM $1) ORDER BY created_at DESC`, [order.id, order.customer_id || -1]),
      proofs.proofsForOrder(order.id),
      proofs.activeLink(db.pool, order.id),
      db.many('SELECT e.*, s.name AS supplier_name FROM order_expenses e LEFT JOIN suppliers s ON s.id = e.supplier_id WHERE e.order_id = $1 ORDER BY e.incurred_on, e.id', [order.id]),
      db.many('SELECT * FROM payments WHERE order_id = $1 ORDER BY received_at, id', [order.id]),
      db.many('SELECT a.*, ad.name AS admin_name, ad.email AS admin_email FROM order_activity a LEFT JOIN admins ad ON ad.id = a.admin_id WHERE a.order_id = $1 ORDER BY a.created_at DESC, a.id DESC', [order.id]),
      db.many('SELECT * FROM email_notifications WHERE order_id = $1 ORDER BY created_at DESC', [order.id]),
      db.many('SELECT id, name FROM suppliers WHERE active ORDER BY name'),
    ]);
    const fin = O.computeFinancials(order, expenses, payments);
    const base = publicBase(req, res.locals.settings);
    const proofUrl = link ? `${base}/proof/${link.token}` : '';
    const vars = { first_name: v.firstName(order.contact_name), proof_link: proofUrl || '[create proof link first]', payment_link: order.payment_url || '[add payment link first]', tracking_link: order.tracking_url || order.tracking_number || '[add tracking first]', business_name: order.business_name, request_number: order.request_number };
    const sms = Object.entries(res.locals.settings.sms_templates).map(([key, t]) => ({ key, label: t.label, text: email.fill(t.body, vars) }));
    const phoneDigits = v.phoneDigits(order.phone);
    const customerOrders = order.customer_id ? await db.many('SELECT id, request_number, status, created_at FROM orders WHERE customer_id = $1 AND id <> $2 ORDER BY created_at DESC LIMIT 10', [order.customer_id, order.id]) : [];
    const addresses = order.customer_id ? await db.many('SELECT * FROM customer_addresses WHERE customer_id = $1 ORDER BY updated_at DESC', [order.customer_id]) : [];
    res.render('admin/orders/show', {
      title: `${order.request_number} · ${order.business_name}`, order, customer, items, orderFiles, proofs: proofList, link, proofUrl,
      expenses, payments, activity, notifications, suppliers, fin, sms, phoneDigits, customerOrders, addresses,
      emailTemplates: res.locals.settings.email_templates, proofAccept: files.PROOF_ACCEPT_ATTR, accept: files.ACCEPT_ATTR,
      today: require('../../lib/reports').todayInTz(),
    });
  } catch (e) { next(e); }
});

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------
router.post('/:id/status', action(async (req, res, order) => {
  const status = String(req.body.status || '');
  if (!C.STATUS_LABELS[status]) throw userError('Choose a valid status.');
  const note = v.oneLine(req.body.note, 500);
  const changed = await db.tx((c) => O.setStatus(c, order, status, req.admin.id, note));
  req.flash(changed ? 'ok' : 'warn', changed ? `Status set to ${C.STATUS_LABELS[status]}.` : 'Status unchanged.');
  back(res, order, 'status');
}));

router.post('/:id/payment-status', action(async (req, res, order) => {
  const status = String(req.body.payment_status || '');
  if (!C.PAYMENT_LABELS[status]) throw userError('Choose a valid payment status.');
  const changed = await db.tx((c) => O.setPaymentStatus(c, order, status, req.admin.id, v.oneLine(req.body.note, 300)));
  req.flash(changed ? 'ok' : 'warn', changed ? `Payment status set to ${C.PAYMENT_LABELS[status]}.` : 'Payment status unchanged.');
  back(res, order, 'payment');
}));

router.post('/:id/contact', action(async (req, res, order) => {
  const b = req.body;
  const upd = {
    business_name: v.oneLine(b.business_name, 120), contact_name: v.oneLine(b.contact_name, 100), email: v.normalizeEmail(b.email),
    phone: v.oneLine(b.phone, 40), website: v.oneLine(b.website, 300), shipping_zip: v.normalizeZip(b.shipping_zip),
    ship_recipient: v.oneLine(b.ship_recipient, 120), ship_line1: v.oneLine(b.ship_line1, 200), ship_line2: v.oneLine(b.ship_line2, 200),
    ship_city: v.oneLine(b.ship_city, 100), ship_state: v.oneLine(b.ship_state, 2).toUpperCase(),
  };
  if (!upd.business_name) throw userError('Business name is required.');
  if (upd.email && !v.isEmail(upd.email)) throw userError('Email address is not valid.');
  if (upd.phone && !v.isPhone(upd.phone)) throw userError('Phone must be a 10-digit US number.');
  if (upd.shipping_zip && !v.isZip(upd.shipping_zip)) throw userError('ZIP code is not valid.');
  if (upd.ship_state && !C.US_STATES.includes(upd.ship_state)) throw userError('State must be a 2-letter US state code.');
  if (upd.website) { const w = v.normalizeUrl(upd.website); if (w === null) throw userError('Website is not valid.'); upd.website = w; }
  if (upd.phone) upd.phone = v.formatPhone(upd.phone);
  await db.tx(async (c) => {
    const changes = Object.keys(upd).filter((k) => String(order[k] || '') !== String(upd[k] || ''));
    if (!changes.length) return;
    const cols = Object.keys(upd);
    await c.query(`UPDATE orders SET ${cols.map((k, i) => `${k} = $${i + 2}`).join(', ')}, updated_at = now() WHERE id = $1`, [order.id, ...cols.map((k) => upd[k])]);
    await O.logActivity(c, order.id, { type: 'edit', adminId: req.admin.id, message: `Customer/shipping details updated (${changes.join(', ')})` });
    if (order.customer_id && v.bool(b.save_address) && upd.ship_line1) {
      const exists = (await c.query('SELECT id FROM customer_addresses WHERE customer_id = $1 AND lower(line1) = lower($2) AND zip = $3', [order.customer_id, upd.ship_line1, upd.shipping_zip])).rows[0];
      if (!exists) {
        await c.query('INSERT INTO customer_addresses (customer_id, recipient, line1, line2, city, state, zip) VALUES ($1,$2,$3,$4,$5,$6,$7)',
          [order.customer_id, upd.ship_recipient, upd.ship_line1, upd.ship_line2, upd.ship_city, upd.ship_state, upd.shipping_zip]);
      }
    }
    if (order.customer_id && v.bool(b.update_customer)) {
      await c.query(`UPDATE customers SET business_name = $2, contact_name = $3, email = $4, phone = $5, phone_norm = $6, website = $7, business_norm = $8, updated_at = now() WHERE id = $1`,
        [order.customer_id, upd.business_name, upd.contact_name, upd.email, upd.phone, v.phoneDigits(upd.phone), upd.website, v.businessNorm(upd.business_name)]);
    }
  });
  req.flash('ok', 'Details saved.');
  back(res, order, 'contact');
}));

router.post('/:id/use-address', action(async (req, res, order) => {
  const a = await db.one('SELECT * FROM customer_addresses WHERE id = $1 AND customer_id = $2', [req.body.address_id, order.customer_id || -1]);
  if (!a) throw userError('Address not found.');
  await db.tx(async (c) => {
    await c.query('UPDATE orders SET ship_recipient=$2, ship_line1=$3, ship_line2=$4, ship_city=$5, ship_state=$6, shipping_zip=$7, updated_at=now() WHERE id=$1',
      [order.id, a.recipient, a.line1, a.line2, a.city, a.state, a.zip]);
    await O.logActivity(c, order.id, { type: 'edit', adminId: req.admin.id, message: 'Shipping address set from customer address book' });
  });
  req.flash('ok', 'Shipping address applied.');
  back(res, order, 'contact');
}));

router.post('/:id/pricing', action(async (req, res, order) => {
  const quoted = centsField(req.body, 'quoted_price', 'Quoted price');
  const selling = centsField(req.body, 'selling_price', 'Selling price');
  const ship = centsField(req.body, 'shipping_charge', 'Shipping charge') || 0;
  const tax = centsField(req.body, 'sales_tax', 'Sales tax') || 0;
  const est = centsField(req.body, 'est_supplier_cost', 'Estimated supplier cost') || 0;
  const changes = [];
  const f = (c) => money.formatCents(c, { empty: '—' });
  if (quoted !== order.quoted_price_cents) changes.push(`quoted ${f(order.quoted_price_cents)} → ${f(quoted)}`);
  if (selling !== order.selling_price_cents) changes.push(`selling ${f(order.selling_price_cents)} → ${f(selling)}`);
  if (ship !== Number(order.shipping_charge_cents)) changes.push(`shipping charge ${f(order.shipping_charge_cents)} → ${f(ship)}`);
  if (tax !== Number(order.sales_tax_cents)) changes.push(`sales tax ${f(order.sales_tax_cents)} → ${f(tax)}`);
  if (est !== Number(order.est_supplier_cost_cents)) changes.push(`est. supplier cost ${f(order.est_supplier_cost_cents)} → ${f(est)}`);
  if (!changes.length) { req.flash('warn', 'No pricing changes.'); return back(res, order, 'pricing'); }
  await db.tx(async (c) => {
    await c.query('UPDATE orders SET quoted_price_cents=$2, selling_price_cents=$3, shipping_charge_cents=$4, sales_tax_cents=$5, est_supplier_cost_cents=$6, updated_at=now() WHERE id=$1',
      [order.id, quoted, selling, ship, tax, est]);
    await O.logActivity(c, order.id, { type: 'pricing', adminId: req.admin.id, message: `Pricing updated: ${changes.join('; ')}` });
    // Keep payment status in sync with the new total
    const payments = (await c.query('SELECT * FROM payments WHERE order_id = $1', [order.id])).rows;
    if (payments.length) {
      const fresh = (await c.query('SELECT * FROM orders WHERE id = $1', [order.id])).rows[0];
      const auto = O.autoPaymentStatus(fresh, payments);
      if (auto !== fresh.payment_status) await O.setPaymentStatus(c, fresh, auto, req.admin.id, 'recalculated after price change');
    }
  });
  req.flash('ok', 'Pricing saved.');
  back(res, order, 'pricing');
}));

router.post('/:id/items', action(async (req, res, order) => {
  const name = v.oneLine(req.body.name, 150);
  const qty = v.intOr(req.body.quantity, 1);
  if (!name || qty < 0 || qty > 10000000) throw userError('Enter an item name and a valid quantity.');
  await db.tx(async (c) => {
    const sort = (await c.query('SELECT COALESCE(MAX(sort_order), 0) + 1 AS s FROM order_items WHERE order_id = $1', [order.id])).rows[0].s;
    await c.query('INSERT INTO order_items (order_id, name, quantity, specs, sort_order) VALUES ($1,$2,$3,$4,$5)', [order.id, name, qty, v.oneLine(req.body.specs, 300), sort]);
    await O.logActivity(c, order.id, { type: 'items', adminId: req.admin.id, message: `Item added: ${qty} × ${name}` });
  });
  req.flash('ok', 'Item added.');
  back(res, order, 'items');
}));

router.post('/:id/items/:itemId/delete', action(async (req, res, order) => {
  await db.tx(async (c) => {
    const it = (await c.query('DELETE FROM order_items WHERE id = $1 AND order_id = $2 RETURNING *', [req.params.itemId, order.id])).rows[0];
    if (it) await O.logActivity(c, order.id, { type: 'items', adminId: req.admin.id, message: `Item removed: ${it.quantity} × ${it.name}` });
  });
  req.flash('ok', 'Item removed.');
  back(res, order, 'items');
}));

router.post('/:id/notes', action(async (req, res, order) => {
  const note = v.str(req.body.note, 5000);
  if (!note) throw userError('Write a note first.');
  await db.tx((c) => O.logActivity(c, order.id, { type: 'note', adminId: req.admin.id, message: note }));
  req.flash('ok', 'Note added.');
  back(res, order, 'activity');
}));

router.post('/:id/expenses', action(async (req, res, order) => {
  const category = String(req.body.category || '');
  if (!C.EXPENSE_LABELS[category]) throw userError('Choose an expense category.');
  const amount = centsField(req.body, 'amount', 'Amount', { allowEmpty: false });
  const supplierId = /^\d+$/.test(req.body.supplier_id || '') ? parseInt(req.body.supplier_id, 10) : null;
  const date = v.isoDate(req.body.incurred_on) || null;
  await db.tx(async (c) => {
    await c.query('INSERT INTO order_expenses (order_id, category, description, amount_cents, supplier_id, incurred_on, created_by) VALUES ($1,$2,$3,$4,$5,COALESCE($6::date, CURRENT_DATE),$7)',
      [order.id, category, v.oneLine(req.body.description, 300), amount, supplierId, date, req.admin.id]);
    await O.logActivity(c, order.id, { type: 'expense', adminId: req.admin.id, message: `Expense recorded: ${C.EXPENSE_LABELS[category]} ${money.formatCents(amount)}${req.body.description ? ` — ${v.oneLine(req.body.description, 300)}` : ''}` });
  });
  req.flash('ok', 'Expense recorded.');
  back(res, order, 'profit');
}));

router.post('/:id/expenses/:eid/delete', action(async (req, res, order) => {
  await db.tx(async (c) => {
    const e = (await c.query('DELETE FROM order_expenses WHERE id = $1 AND order_id = $2 RETURNING *', [req.params.eid, order.id])).rows[0];
    if (e) await O.logActivity(c, order.id, { type: 'expense', adminId: req.admin.id, message: `Expense removed: ${C.EXPENSE_LABELS[e.category]} ${money.formatCents(e.amount_cents)}${e.description ? ` — ${e.description}` : ''}` });
  });
  req.flash('ok', 'Expense removed.');
  back(res, order, 'profit');
}));

router.post('/:id/payments', action(async (req, res, order) => {
  const kind = req.body.kind === 'refund' ? 'refund' : 'payment';
  const amount = centsField(req.body, 'amount', 'Amount', { allowEmpty: false });
  if (amount <= 0) throw userError('Amount must be greater than zero.');
  const method = C.PAYMENT_METHOD_LABELS[req.body.method] ? req.body.method : 'other';
  const date = v.isoDate(req.body.received_on);
  const fee = centsField(req.body, 'fee', 'Processing fee');
  let newStatus;
  await db.tx(async (c) => {
    await c.query(`INSERT INTO payments (order_id, kind, amount_cents, method, reference, notes, received_at, created_by)
      VALUES ($1,$2,$3,$4,$5,$6, CASE WHEN $7::date IS NULL THEN now() ELSE ($7::date + time '12:00') AT TIME ZONE '${require('../../lib/reports').TZ}' END, $8)`,
    [order.id, kind, amount, method, v.oneLine(req.body.reference, 200), v.oneLine(req.body.notes, 500), date, req.admin.id]);
    await O.logActivity(c, order.id, { type: 'payment', adminId: req.admin.id, message: `${kind === 'refund' ? 'Refund issued' : 'Payment received'}: ${money.formatCents(amount)} via ${C.PAYMENT_METHOD_LABELS[method]}${req.body.reference ? ` (ref ${v.oneLine(req.body.reference, 200)})` : ''}` });
    if (fee) {
      await c.query(`INSERT INTO order_expenses (order_id, category, description, amount_cents, created_by) VALUES ($1,'payment_processing',$2,$3,$4)`, [order.id, `Processing fee (${C.PAYMENT_METHOD_LABELS[method]})`, fee, req.admin.id]);
      await O.logActivity(c, order.id, { type: 'expense', adminId: req.admin.id, message: `Expense recorded: Payment processing fee ${money.formatCents(fee)}` });
    }
    const fresh = (await c.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [order.id])).rows[0];
    const payments = (await c.query('SELECT * FROM payments WHERE order_id = $1', [order.id])).rows;
    newStatus = O.autoPaymentStatus(fresh, payments);
    await O.setPaymentStatus(c, fresh, newStatus, req.admin.id, 'from recorded payments');
    if (kind === 'payment' && newStatus === 'paid' && v.bool(req.body.advance_status) && ['new', 'contacted', 'awaiting_info', 'designing', 'proof_sent', 'revision_requested', 'proof_approved', 'awaiting_payment'].includes(fresh.status)) {
      await O.setStatus(c, fresh, 'paid', req.admin.id);
    }
  });
  let msg = `${kind === 'refund' ? 'Refund' : 'Payment'} recorded. Payment status: ${C.PAYMENT_LABELS[newStatus]}.`;
  if (kind === 'payment' && v.bool(req.body.send_receipt)) {
    const fresh = await loadOrder(order.id);
    const r = await email.sendCustomerTemplate('payment_received', fresh, { dedupeKey: `payment_received:${order.id}:${Date.now()}`, extra: { amount_paid: money.formatCents(amount) }, adminId: req.admin.id });
    msg += emailResultText(r);
  }
  req.flash('ok', msg);
  back(res, order, 'payment');
}));

router.post('/:id/payment-link', action(async (req, res, order) => {
  const url = v.safeHttpUrl(req.body.payment_url);
  if (url === null) throw userError('Payment link must start with https://');
  const instructions = v.str(req.body.payment_instructions, 2000);
  await db.tx(async (c) => {
    await c.query('UPDATE orders SET payment_url = $2, payment_instructions = $3, updated_at = now() WHERE id = $1', [order.id, url, instructions]);
    if (url !== order.payment_url) await O.logActivity(c, order.id, { type: 'payment_link', adminId: req.admin.id, message: url ? `Payment/invoice link set: ${url}` : 'Payment link removed' });
    if (url && v.bool(req.body.mark_awaiting) && ['proof_approved', 'new', 'contacted', 'designing', 'proof_sent'].includes(order.status)) {
      await O.setStatus(c, order, 'awaiting_payment', req.admin.id);
    }
  });
  req.flash('ok', 'Payment details saved.');
  back(res, order, 'payment');
}));

router.post('/:id/stripe-link', action(async (req, res, order) => {
  if (!config.stripeConfigured()) throw userError('Stripe is not configured (set STRIPE_SECRET_KEY).');
  const fin = O.computeFinancials(order, [], []);
  if (!fin.totalDue) throw userError('Set the selling (or quoted) price before creating a Stripe link.');
  const base = order.selling_price_cents ?? order.quoted_price_cents;
  const lines = [{ name: `${order.package_snapshot.name} — ${order.request_number}`, amount_cents: Number(base) }];
  if (Number(order.shipping_charge_cents) > 0) lines.push({ name: 'Shipping', amount_cents: Number(order.shipping_charge_cents) });
  if (Number(order.sales_tax_cents) > 0) lines.push({ name: 'Sales tax', amount_cents: Number(order.sales_tax_cents) });
  let link;
  try {
    link = await stripe.createPaymentLink(order, lines);
  } catch (err) {
    logger.error('stripe payment link failed', { err, order: order.id });
    throw userError(`Stripe could not create the link: ${err.message}`);
  }
  if (order.stripe_payment_link_id) stripe.deactivatePaymentLink(order.stripe_payment_link_id).catch((err) => logger.warn('could not deactivate old stripe link', { err }));
  await db.tx(async (c) => {
    await c.query('UPDATE orders SET payment_url = $2, stripe_payment_link_id = $3, updated_at = now() WHERE id = $1', [order.id, link.url, link.id]);
    await O.logActivity(c, order.id, { type: 'payment_link', adminId: req.admin.id, message: `Stripe payment link created for ${money.formatCents(fin.totalDue)}: ${link.url}` });
  });
  req.flash('ok', `Stripe payment link created for ${money.formatCents(fin.totalDue)}.`);
  back(res, order, 'payment');
}));

router.post('/:id/tracking', action(async (req, res, order) => {
  const url = v.safeHttpUrl(req.body.tracking_url);
  if (url === null) throw userError('Tracking link must start with https://');
  const carrier = v.oneLine(req.body.tracking_carrier, 60);
  const number = v.oneLine(req.body.tracking_number, 100);
  await db.tx(async (c) => {
    await c.query('UPDATE orders SET tracking_carrier=$2, tracking_number=$3, tracking_url=$4, updated_at=now() WHERE id=$1', [order.id, carrier, number, url]);
    await O.logActivity(c, order.id, { type: 'tracking', adminId: req.admin.id, message: `Tracking updated: ${[carrier, number].filter(Boolean).join(' ') || '—'}${url ? ` ${url}` : ''}` });
    if (v.bool(req.body.mark_shipped) && (number || url)) await O.setStatus(c, order, 'shipped', req.admin.id);
  });
  let msg = 'Tracking saved.';
  if (v.bool(req.body.notify) && (number || url)) {
    const fresh = await loadOrder(order.id);
    const r = await email.sendCustomerTemplate('order_shipped', fresh, { dedupeKey: `order_shipped:${order.id}:${number || url}`, adminId: req.admin.id });
    msg += emailResultText(r);
  }
  req.flash('ok', msg);
  back(res, order, 'shipping');
}));

const proofUpload = files.handleUpload(files.uploadMiddleware({ field: 'files', maxFiles: 10, maxMb: config.uploads.proofMaxMb }));
router.post('/:id/proofs', (req, res, next) => { req.uploadMaxMb = config.uploads.proofMaxMb; next(); }, proofUpload, action(async (req, res, order) => {
  if (req.uploadError) throw userError(req.uploadError);
  const label = v.oneLine(req.body.label, 150) || order.package_snapshot.name;
  const list = (req.files || []).filter((f) => f.size);
  if (!list.length) throw userError('Choose at least one proof file (PNG, JPG, WEBP or PDF).');
  const validated = [];
  for (const f of list) {
    const r = files.validateFile(f, files.PROOF_EXTS);
    if (!r.ok) throw userError(r.error);
    validated.push({ file: f, ...r });
  }
  let link;
  await db.tx(async (c) => {
    const ids = [];
    for (const vf of validated) ids.push((await files.saveFile(c, { ...vf, kind: 'proof', orderId: order.id, customerId: order.customer_id, adminId: req.admin.id })).id);
    await proofs.createProof(c, order, { label, note: v.str(req.body.note, 2000), fileIds: ids, adminId: req.admin.id });
    link = await proofs.ensureLink(c, order.id, req.admin.id);
    if (v.bool(req.body.mark_sent)) await O.setStatus(c, order, 'proof_sent', req.admin.id);
  });
  let msg = 'Proof uploaded. Share the approval link with the customer.';
  if (v.bool(req.body.send_email)) {
    const fresh = await loadOrder(order.id);
    const latest = await db.one('SELECT id FROM design_proofs WHERE order_id = $1 ORDER BY version DESC LIMIT 1', [order.id]);
    const r = await email.sendCustomerTemplate('proof_ready', fresh, { dedupeKey: `proof_ready:${latest.id}`, extra: { proof_link: `${publicBase(req, res.locals.settings)}/proof/${link.token}` }, adminId: req.admin.id });
    msg += emailResultText(r);
  }
  req.flash('ok', msg);
  back(res, order, 'proofs');
}));

router.post('/:id/proof-link', action(async (req, res, order) => {
  await db.tx(async (c) => {
    await proofs.revokeLinks(c, order.id, req.admin.id);
    await proofs.createLink(c, order.id, req.admin.id);
  });
  req.flash('ok', 'New proof link created. Any previous link no longer works.');
  back(res, order, 'proofs');
}));

router.post('/:id/proof-link/revoke', action(async (req, res, order) => {
  const n = await db.tx((c) => proofs.revokeLinks(c, order.id, req.admin.id));
  req.flash('ok', n ? 'Proof link revoked.' : 'There was no active link.');
  back(res, order, 'proofs');
}));

router.post('/:id/files', (req, res, next) => { req.uploadMaxMb = config.uploads.maxFileMb; next(); },
  files.handleUpload(files.uploadMiddleware({ field: 'files', maxFiles: 10, maxMb: config.uploads.maxFileMb })),
  action(async (req, res, order) => {
    if (req.uploadError) throw userError(req.uploadError);
    const list = (req.files || []).filter((f) => f.size);
    if (!list.length) throw userError('Choose a file to upload.');
    const validated = list.map((f) => { const r = files.validateFile(f, files.CUSTOMER_EXTS); if (!r.ok) throw userError(r.error); return { file: f, ...r }; });
    await db.tx(async (c) => {
      for (const vf of validated) await files.saveFile(c, { ...vf, kind: 'customer_upload', orderId: order.id, customerId: order.customer_id, adminId: req.admin.id });
      await O.logActivity(c, order.id, { type: 'files', adminId: req.admin.id, message: `${validated.length} customer file${validated.length === 1 ? '' : 's'} uploaded by staff` });
    });
    req.flash('ok', 'File uploaded.');
    back(res, order, 'files');
  }));

function emailResultText(r) {
  if (!r) return '';
  if (r.skipped === 'no_email') return ' No email sent: the order has no valid email address.';
  if (r.duplicate) return ` This email was already sent earlier (${r.row.status}); not sent again.`;
  if (r.row.status === 'sent') return ` Email sent to ${r.row.to_address}.`;
  if (r.row.status === 'skipped') return ' Email NOT sent: email delivery is not configured. Copy the message and text it instead.';
  return ` Email FAILED: ${r.row.error}`;
}

router.post('/:id/email', action(async (req, res, order) => {
  const key = String(req.body.template || '');
  const tpl = res.locals.settings.email_templates[key];
  if (!tpl) throw userError('Unknown email template.');
  const link = await proofs.activeLink(db.pool, order.id);
  const base = publicBase(req, res.locals.settings);
  const fin = O.computeFinancials(order, [], await db.many('SELECT * FROM payments WHERE order_id = $1', [order.id]));
  const extra = {
    proof_link: link ? `${base}/proof/${link.token}` : '',
    amount_due: fin.balance !== null ? money.formatCents(fin.balance) : '',
    amount_paid: money.formatCents(fin.netPaid),
  };
  if (key === 'proof_ready' && !link) throw userError('Upload a proof (which creates the approval link) before sending this email.');
  if (key === 'payment_requested' && !order.payment_url) throw userError('Add a payment link before requesting payment.');
  if (key === 'order_shipped' && !order.tracking_number && !order.tracking_url) throw userError('Add tracking information first.');
  // Context-aware dedupe: same template + same content is never sent twice unless "send again" is confirmed.
  const contextKey = { proof_ready: link ? link.id + ':' + ((await db.one('SELECT max(version) AS v FROM design_proofs WHERE order_id = $1', [order.id])).v || 0) : '', payment_requested: order.payment_url, order_shipped: order.tracking_number || order.tracking_url, payment_received: fin.netPaid }[key] ?? '';
  let dedupeKey = `${key}:${order.id}:${contextKey}`;
  if (v.bool(req.body.force)) dedupeKey += `:resend:${Date.now()}`;
  const r = await email.sendCustomerTemplate(key, order, { dedupeKey, extra, adminId: req.admin.id });
  if (r && r.duplicate) {
    req.flash('warn', `“${tpl.label}” was already sent for this order (${r.row.status}, ${new Date(r.row.created_at).toLocaleString('en-US')}). Use “Send again” if you really want to resend.`);
  } else {
    await db.tx((c) => O.logActivity(c, order.id, { type: 'email', adminId: req.admin.id, message: `Email “${tpl.label}”:${emailResultText(r)}` }));
    req.flash(r && r.row && r.row.status === 'sent' ? 'ok' : 'warn', `“${tpl.label}”.${emailResultText(r)}`);
  }
  back(res, order, 'messages');
}));

router.post('/:id/duplicate', action(async (req, res, order) => {
  const items = await db.many('SELECT name, quantity, specs FROM order_items WHERE order_id = $1 ORDER BY sort_order, id', [order.id]);
  const copy = await db.tx(async (c) => {
    const snapshot = { ...order.package_snapshot, captured_at: new Date().toISOString(), duplicated_from: order.request_number };
    const o = await O.createOrder(c, {
      snapshot, items, customerId: order.customer_id, business_name: order.business_name, contact_name: order.contact_name, email: order.email,
      phone: order.phone, website: order.website, shipping_zip: order.shipping_zip, custom_request: order.custom_request,
      ship_recipient: order.ship_recipient, ship_line1: order.ship_line1, ship_line2: order.ship_line2, ship_city: order.ship_city, ship_state: order.ship_state,
      quoted_price_cents: order.selling_price_cents ?? order.quoted_price_cents, source: 'duplicate', duplicated_from_id: order.id, adminId: req.admin.id,
    });
    await c.query('UPDATE orders SET est_supplier_cost_cents = $2 WHERE id = $1', [o.id, order.est_supplier_cost_cents]);
    await O.logActivity(c, order.id, { type: 'duplicate', adminId: req.admin.id, message: `Duplicated as ${o.request_number}` });
    return o;
  });
  req.flash('ok', `Created ${copy.request_number} as a copy of ${order.request_number}. Review the price before confirming.`);
  res.redirect(303, `/admin/orders/${copy.id}`);
}));

router.post('/:id/archive', action(async (req, res, order) => {
  const archive = req.body.archive !== '0';
  await db.tx(async (c) => {
    await c.query(`UPDATE orders SET archived_at = ${archive ? 'now()' : 'NULL'}, updated_at = now() WHERE id = $1`, [order.id]);
    await O.logActivity(c, order.id, { type: 'archive', adminId: req.admin.id, message: archive ? 'Order archived' : 'Order restored from archive' });
  });
  req.flash('ok', archive ? 'Order archived. It is hidden from lists but kept with its full history.' : 'Order restored.');
  back(res, order);
}));

router.post('/:id/customer', action(async (req, res, order) => {
  let targetId;
  if (req.body.mode === 'new') {
    targetId = await db.tx(async (c) => {
      const r = await c.query(`INSERT INTO customers (business_name, contact_name, email, phone, phone_norm, business_norm, website) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [order.business_name, order.contact_name, order.email, order.phone, v.phoneDigits(order.phone), v.businessNorm(order.business_name), order.website]);
      return r.rows[0].id;
    });
  } else if (req.body.mode === 'match') {
    targetId = await db.tx(async (c) => (await findOrCreateCustomer(c, order)).customerId);
  } else {
    const id = v.intOr(req.body.customer_id, 0);
    const cust = await db.one('SELECT id FROM customers WHERE id = $1 AND merged_into_id IS NULL', [id]);
    if (!cust) throw userError('Customer not found.');
    targetId = cust.id;
  }
  await db.tx(async (c) => {
    await c.query(`UPDATE orders SET customer_id = $2, customer_match = 'manual', updated_at = now() WHERE id = $1`, [order.id, targetId]);
    await c.query(`UPDATE files SET customer_id = $2 WHERE order_id = $1`, [order.id, targetId]);
    await O.logActivity(c, order.id, { type: 'customer', adminId: req.admin.id, message: `Linked to customer #${targetId}` });
  });
  req.flash('ok', `Order linked to customer #${targetId}.`);
  back(res, order, 'contact');
}));

module.exports = router;
