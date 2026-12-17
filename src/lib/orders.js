'use strict';
const security = require('./security');
const { findOrCreateCustomer } = require('./customers');
const { STATUS_LABELS, PAYMENT_LABELS } = require('./constants');
const v = require('./validate');

async function logActivity(c, orderId, { type, message, adminId = null, actor, data = {} }) {
  await c.query(
    `INSERT INTO order_activity (order_id, admin_id, actor, type, message, data) VALUES ($1,$2,$3,$4,$5,$6)`,
    [orderId, adminId, actor || (adminId ? 'admin' : 'system'), type, message, JSON.stringify(data)]
  );
}

function productSnapshot(product, costItems) {
  return {
    product_id: product.id,
    slug: product.slug,
    name: product.name,
    summary: product.summary,
    description: product.description,
    is_quote: product.is_quote,
    price_cents: product.price_cents,
    includes: product.includes || [],
    items: product.items || [],
    est_supplier_cost_cents: (costItems || []).reduce((a, x) => a + Number(x.est_cost_cents), 0),
    captured_at: new Date().toISOString(),
  };
}

async function loadProductWithCosts(c, productId) {
  const p = (await c.query('SELECT * FROM products WHERE id = $1', [productId])).rows[0];
  if (!p) return null;
  const costs = (await c.query('SELECT * FROM product_cost_items WHERE product_id = $1 ORDER BY sort_order, id', [productId])).rows;
  return { product: p, costs };
}

/**
 * Create an order inside transaction client `c`.
 * data: { product, costs, business_name, contact_name, email, phone, website, shipping_zip,
 *         customer_notes, custom_request, source, submission_key, ip, adminId, customerId? }
 */
async function createOrder(c, data) {
  let customerId = data.customerId || null;
  let match = data.customerId ? 'manual' : 'new';
  let reviewReason = '';
  if (!customerId) {
    const m = await findOrCreateCustomer(c, data);
    customerId = m.customerId; match = m.match; reviewReason = m.reviewReason;
  }
  const seq = (await c.query("SELECT nextval('order_number_seq') AS n")).rows[0].n;
  const requestNumber = `CPS-${seq}`;
  const snapshot = data.snapshot || productSnapshot(data.product, data.costs);
  const r = await c.query(
    `INSERT INTO orders (request_number, confirmation_token, submission_key, source, customer_id, customer_match, product_id,
       package_snapshot, business_name, contact_name, email, phone, website, shipping_zip, customer_notes, custom_request,
       quoted_price_cents, est_supplier_cost_cents, submitter_ip, duplicated_from_id,
       ship_recipient, ship_line1, ship_line2, ship_city, ship_state)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25)
     RETURNING *`,
    [requestNumber, security.randomToken(24), data.submission_key || null, data.source || 'website', customerId, match,
      snapshot.product_id || null, JSON.stringify(snapshot), data.business_name, data.contact_name || '',
      data.email || '', data.phone ? v.formatPhone(data.phone) : '', data.website || '', data.shipping_zip || '',
      data.customer_notes || '', data.custom_request || '',
      data.quoted_price_cents !== undefined ? data.quoted_price_cents : snapshot.price_cents,
      snapshot.est_supplier_cost_cents || 0, data.ip || '', data.duplicated_from_id || null,
      data.ship_recipient || '', data.ship_line1 || '', data.ship_line2 || '', data.ship_city || '', data.ship_state || '']
  );
  const order = r.rows[0];
  const items = data.items || snapshot.items || [];
  let i = 0;
  for (const it of items) {
    await c.query('INSERT INTO order_items (order_id, name, quantity, specs, sort_order) VALUES ($1,$2,$3,$4,$5)',
      [order.id, it.name, it.quantity || 0, it.specs || '', i++]);
  }
  const how = data.source === 'manual' ? 'Order created manually' : data.source === 'duplicate' ? 'Order duplicated' : 'Order request submitted on website';
  await logActivity(c, order.id, {
    type: 'created', message: `${how} — ${snapshot.name}`, adminId: data.adminId || null,
    actor: data.adminId ? 'admin' : 'customer', data: { customer_id: customerId, match },
  });
  if (reviewReason) {
    await logActivity(c, order.id, { type: 'customer_review', message: `Customer record needs review: ${reviewReason}` });
  }
  // Prospect attribution (outreach → order). Lazy require avoids a module cycle.
  const prospectId = await require('./prospects').attributeOrder(c, order);
  if (prospectId) {
    order.prospect_id = prospectId;
    await logActivity(c, order.id, { type: 'prospect', message: `Matched to prospect #${prospectId}; any scheduled outreach to them was stopped.` });
  }
  return order;
}

// ---------------------------------------------------------------------------
// Financials (integer cents)
// ---------------------------------------------------------------------------
function computeFinancials(order, expenses = [], payments = []) {
  const byCat = { supplier_printing: 0, supplier_shipping: 0, design: 0, payment_processing: 0, other: 0 };
  for (const e of expenses) byCat[e.category] = (byCat[e.category] || 0) + Number(e.amount_cents);
  const actualCosts = Object.values(byCat).reduce((a, b) => a + b, 0);
  const actualSupplier = byCat.supplier_printing + byCat.supplier_shipping;
  const basePrice = order.selling_price_cents ?? order.quoted_price_cents ?? null;
  const priceIsFinal = order.selling_price_cents !== null && order.selling_price_cents !== undefined;
  const netSales = basePrice === null ? null : Number(basePrice) + Number(order.shipping_charge_cents || 0);
  const tax = Number(order.sales_tax_cents || 0);
  const totalDue = netSales === null ? null : netSales + tax;
  let paid = 0; let refunded = 0;
  for (const p of payments) {
    if (p.kind === 'refund') refunded += Number(p.amount_cents); else paid += Number(p.amount_cents);
  }
  const netPaid = paid - refunded;
  // Until actual supplier costs are recorded, use the estimated supplier cost captured at request time.
  const usingEstimate = actualSupplier === 0 && Number(order.est_supplier_cost_cents || 0) > 0;
  const supplierCost = usingEstimate ? Number(order.est_supplier_cost_cents) : actualSupplier;
  const totalCosts = supplierCost + byCat.design + byCat.payment_processing + byCat.other;
  const grossProfit = netSales === null ? null : netSales - totalCosts;
  const margin = netSales ? Math.round((grossProfit * 1000) / netSales) / 10 : null;
  return {
    byCat, actualCosts, actualSupplier, supplierCost, usingEstimate, totalCosts,
    basePrice, priceIsFinal, netSales, tax, totalDue, paid, refunded, netPaid,
    balance: totalDue === null ? null : totalDue - netPaid,
    grossProfit, margin,
  };
}

function autoPaymentStatus(order, payments) {
  const f = computeFinancials(order, [], payments);
  if (f.refunded > 0 && f.netPaid <= 0) return 'refunded';
  if (f.netPaid <= 0) return 'unpaid';
  if (f.totalDue !== null && f.netPaid >= f.totalDue) return 'paid';
  return 'partially_paid';
}

async function setStatus(c, order, status, adminId, note) {
  if (!STATUS_LABELS[status]) throw new Error('Invalid status');
  if (order.status === status) return false;
  const stamps = {
    contacted: 'contacted_at', proof_approved: 'proof_approved_at', shipped: 'shipped_at',
    completed: 'completed_at', cancelled: 'cancelled_at',
  };
  const col = stamps[status];
  await c.query(
    `UPDATE orders SET status = $2, updated_at = now() ${col ? `, ${col} = COALESCE(${col}, now())` : ''} WHERE id = $1`,
    [order.id, status]
  );
  await logActivity(c, order.id, {
    type: 'status', adminId, actor: adminId ? 'admin' : 'system',
    message: `Status changed from ${STATUS_LABELS[order.status]} to ${STATUS_LABELS[status]}${note ? ` — ${note}` : ''}`,
    data: { from: order.status, to: status },
  });
  return true;
}

async function setPaymentStatus(c, order, status, adminId, note) {
  if (!PAYMENT_LABELS[status]) throw new Error('Invalid payment status');
  if (order.payment_status === status) return false;
  await c.query(
    `UPDATE orders SET payment_status = $2, updated_at = now(),
       paid_at = CASE WHEN $2 = 'paid' THEN COALESCE(paid_at, now()) WHEN $2 IN ('unpaid','refunded') THEN NULL ELSE paid_at END
     WHERE id = $1`,
    [order.id, status]
  );
  await logActivity(c, order.id, {
    type: 'payment_status', adminId,
    message: `Payment status changed from ${PAYMENT_LABELS[order.payment_status]} to ${PAYMENT_LABELS[status]}${note ? ` — ${note}` : ''}`,
    data: { from: order.payment_status, to: status },
  });
  if (status === 'paid') await require('./prospects').onOrderPaid(c, order);
  return true;
}

module.exports = {
  logActivity, productSnapshot, loadProductWithCosts, createOrder, computeFinancials,
  autoPaymentStatus, setStatus, setPaymentStatus,
};
