'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

let app; let admin; let agent;
before(async () => {
  app = await h.setup();
  admin = await h.createAdmin();
  agent = await h.loginAgent(admin);
});
after(h.teardown);

async function lastOrder() { return h.db.one('SELECT * FROM orders ORDER BY id DESC LIMIT 1'); }
const post = (url, data = {}) => agent.post(url).type('form').send({ _csrf: agent.csrf, ...data });

test('admin pages require authentication', async () => {
  for (const url of ['/admin', '/admin/orders', '/admin/customers', '/admin/products', '/admin/suppliers', '/admin/financials', '/admin/settings', '/admin/orders/export.csv', '/admin/files/1']) {
    const res = await h.request(app).get(url);
    assert.equal(res.status, 303, url);
    assert.equal(res.headers.location, '/admin/login');
  }
  const res = await h.request(app).post('/admin/orders/1/status').type('form').send({ status: 'paid' });
  assert.ok([303, 403].includes(res.status));
});

test('login rejects bad credentials and requires CSRF', async () => {
  const a = h.request.agent(app);
  const page = await a.get('/admin/login');
  assert.match(page.headers['cache-control'], /no-store/);
  assert.match(page.text, /noindex/);
  const csrf = h.csrfFrom(page.text);
  let res = await a.post('/admin/login').type('form').send({ _csrf: csrf, email: admin.email, password: 'wrong password!!' });
  assert.equal(res.status, 401);
  assert.match(res.text, /Incorrect email or password/);
  res = await a.post('/admin/login').type('form').send({ _csrf: csrf, email: 'nobody@example.com', password: 'whatever password' });
  assert.equal(res.status, 401);
  res = await a.post('/admin/login').type('form').send({ email: admin.email, password: admin.password });
  assert.equal(res.status, 403);
  // Session cookie flags
  res = await a.post('/admin/login').type('form').send({ _csrf: csrf, email: admin.email, password: admin.password });
  assert.equal(res.status, 303);
  const cookie = res.headers['set-cookie'].join(';');
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
});

test('account lockout after repeated failures', async () => {
  const locked = await h.createAdmin('lock@example.com', 'another strong password');
  const a = h.request.agent(app);
  const csrf = h.csrfFrom((await a.get('/admin/login')).text);
  for (let i = 0; i < 8; i++) await a.post('/admin/login').type('form').send({ _csrf: csrf, email: locked.email, password: 'bad password guess' });
  const res = await a.post('/admin/login').type('form').send({ _csrf: csrf, email: locked.email, password: locked.password });
  assert.equal(res.status, 401);
  assert.match(res.text, /temporarily locked/);
});

test('state-changing admin requests without CSRF token are refused', async () => {
  await h.submitOrder({ business_name: 'CSRF Test Co' });
  const o = await lastOrder();
  const res = await agent.post(`/admin/orders/${o.id}/status`).type('form').send({ status: 'completed' });
  assert.equal(res.status, 403);
  assert.equal((await lastOrder()).status, 'new');
});

test('web setup only works with token and when no admin exists', async () => {
  const res = await h.request(app).get('/admin/setup');
  assert.equal(res.status, 302); // admin exists -> redirect to login
});

test('dashboard shows real counts', async () => {
  const res = await agent.get('/admin');
  assert.equal(res.status, 200);
  assert.match(res.text, /New requests/);
  const n = (await h.db.one(`SELECT count(*)::int AS n FROM orders WHERE status = 'new' AND archived_at IS NULL`)).n;
  assert.match(res.text, new RegExp(`New requests</div><div class="stat__value">${n}<`));
  assert.match(res.text, /Launch checklist/);
});

test('order list, search, filters and CSV export', async () => {
  await h.submitOrder({ business_name: 'Searchable Tree Service', phone: '555-321-9876', shipping_zip: '99501' });
  let res = await agent.get('/admin/orders?q=Searchable');
  assert.match(res.text, /Searchable Tree Service/);
  assert.doesNotMatch(res.text, /CSRF Test Co/);
  res = await agent.get('/admin/orders?q=3219876');
  assert.match(res.text, /Searchable Tree Service/);
  res = await agent.get('/admin/orders?status=completed');
  assert.doesNotMatch(res.text, /Searchable Tree Service/);
  res = await agent.get('/admin/orders/export.csv?q=Searchable');
  assert.equal(res.status, 200);
  assert.match(res.headers['content-type'], /text\/csv/);
  assert.match(res.text, /Request number,Submitted,Status/);
  assert.match(res.text, /Searchable Tree Service/);
  assert.match(res.text, /249\.00/);
});

test('order detail, status changes and activity history', async () => {
  const o = await lastOrder();
  let res = await agent.get(`/admin/orders/${o.id}`);
  assert.equal(res.status, 200);
  assert.match(res.text, new RegExp(o.request_number));
  assert.match(res.text, /Prepared messages/);
  assert.match(res.text, /tel:\+15553219876/);
  assert.match(res.text, /sms:\+15553219876/);
  res = await post(`/admin/orders/${o.id}/status`, { status: 'contacted', note: 'Called, left voicemail' });
  assert.equal(res.status, 303);
  const updated = await h.db.one('SELECT * FROM orders WHERE id = $1', [o.id]);
  assert.equal(updated.status, 'contacted');
  assert.ok(updated.contacted_at);
  const act = await h.db.many(`SELECT * FROM order_activity WHERE order_id = $1 AND type = 'status'`, [o.id]);
  assert.match(act[0].message, /New Request to Contacted — Called, left voicemail/);
  res = await post(`/admin/orders/${o.id}/status`, { status: 'bogus' });
  assert.equal((await h.db.one('SELECT status FROM orders WHERE id = $1', [o.id])).status, 'contacted');
  res = await post(`/admin/orders/${o.id}/notes`, { note: 'Wants navy and orange' });
  assert.ok((await h.db.one(`SELECT count(*)::int AS n FROM order_activity WHERE order_id = $1 AND type = 'note'`, [o.id])).n === 1);
});

test('edit customer details and save shipping address', async () => {
  const o = await lastOrder();
  const res = await post(`/admin/orders/${o.id}/contact`, {
    business_name: 'Searchable Tree Service', contact_name: 'Dana Lee', phone: '5553219876', email: 'dana@trees.com', website: 'trees.com',
    ship_recipient: 'Dana Lee', ship_line1: '1 Main St', ship_line2: '', ship_city: 'Anchorage', ship_state: 'AK', shipping_zip: '99501', save_address: '1', update_customer: '1',
  });
  assert.equal(res.status, 303);
  const u = await h.db.one('SELECT * FROM orders WHERE id = $1', [o.id]);
  assert.equal(u.ship_line1, '1 Main St');
  assert.equal(u.website, 'https://trees.com/');
  const addr = await h.db.many('SELECT * FROM customer_addresses WHERE customer_id = $1', [o.customer_id]);
  assert.equal(addr.length, 1);
  const cust = await h.db.one('SELECT * FROM customers WHERE id = $1', [o.customer_id]);
  assert.equal(cust.email, 'dana@trees.com');
});

test('product price change does not alter historical orders', async () => {
  const old = await h.db.one(`SELECT * FROM orders WHERE package_snapshot->>'slug' = 'door-hanger-pack' ORDER BY id LIMIT 1`);
  const p = await h.db.one(`SELECT * FROM products WHERE slug = 'door-hanger-pack'`);
  let res = await post(`/admin/products/${p.id}`, {
    name: p.name, slug: p.slug, price: '279.00', summary: p.summary, description: p.description, includes: p.includes.join('\n'),
    items: '1000 | Custom door hangers | 3.5 × 8.5 in', active: '1', sort_order: '10',
  });
  assert.equal(res.status, 303);
  assert.equal((await h.db.one('SELECT price_cents FROM products WHERE id = $1', [p.id])).price_cents, 27900);
  const after = await h.db.one('SELECT * FROM orders WHERE id = $1', [old.id]);
  assert.equal(after.quoted_price_cents, 24900);
  assert.equal(after.package_snapshot.price_cents, 24900);
  const home = await h.request(app).get('/');
  assert.match(home.text, /\$279/);
  await h.submitOrder({ business_name: 'New Price Painting' });
  assert.equal((await lastOrder()).quoted_price_cents, 27900);
  // Invalid price rejected
  res = await post(`/admin/products/${p.id}`, { name: p.name, slug: p.slug, price: 'abc', items: '', includes: '', active: '1' });
  assert.equal(res.status, 422);
  // Cost estimate update only affects new orders
  const ci = await h.db.one('SELECT * FROM product_cost_items WHERE product_id = $1 LIMIT 1', [p.id]);
  await post(`/admin/products/${p.id}/costs`, { cost_id: ci.id, label: ci.label, est_cost: '160.00', supplier_id: ci.supplier_id });
  assert.equal((await h.db.one('SELECT est_supplier_cost_cents FROM orders WHERE id = $1', [old.id])).est_supplier_cost_cents, 15500);
});

test('manual order creation and duplication', async () => {
  const p = await h.db.one(`SELECT * FROM products WHERE slug = 'jobsite-pack'`);
  let res = await post('/admin/orders', { product_id: p.id, business_name: 'Phone Order Plumbing', contact_name: 'Lou', phone: '555-444-3333', shipping_zip: '10001', quoted_price: '650', status: 'contacted', note: 'Called in' });
  assert.equal(res.status, 303);
  const o = await lastOrder();
  assert.equal(o.source, 'manual');
  assert.equal(o.quoted_price_cents, 65000);
  assert.equal(o.status, 'contacted');
  res = await post(`/admin/orders/${o.id}/duplicate`);
  assert.equal(res.status, 303);
  const copy = await lastOrder();
  assert.equal(copy.source, 'duplicate');
  assert.equal(copy.duplicated_from_id, o.id);
  assert.equal(copy.customer_id, o.customer_id);
  assert.equal(copy.status, 'new');
  assert.equal((await h.db.one('SELECT count(*)::int AS n FROM order_items WHERE order_id = $1', [copy.id])).n, 4);
  res = await post('/admin/orders', { product_id: p.id, business_name: '' });
  assert.equal(res.status, 422);
});

test('proof upload, approval link, revision request, new version, approval', async () => {
  await h.submitOrder({ business_name: 'Proof Flow Concrete', email: 'mia@concrete.com' }, [{ buffer: h.PNG, name: 'logo.png', type: 'image/png' }]);
  const o = await lastOrder();
  // Non-image proof types are rejected
  let res = await agent.post(`/admin/orders/${o.id}/proofs?_csrf=${encodeURIComponent(agent.csrf)}`).field('label', 'Door hangers').attach('files', Buffer.from('<svg></svg>'), 'proof.svg');
  assert.equal(res.status, 303);
  assert.equal((await h.db.one('SELECT count(*)::int AS n FROM design_proofs WHERE order_id = $1', [o.id])).n, 0);
  // Missing CSRF on multipart is refused
  res = await agent.post(`/admin/orders/${o.id}/proofs`).field('label', 'x').attach('files', h.PNG, 'p.png');
  assert.equal(res.status, 403);
  res = await agent.post(`/admin/orders/${o.id}/proofs?_csrf=${encodeURIComponent(agent.csrf)}`).field('label', 'Door hangers').field('note', 'Front and back').field('mark_sent', '1').attach('files', h.PNG, 'front.png').attach('files', h.PDF, 'back.pdf');
  assert.equal(res.status, 303);
  const p1 = await h.db.one('SELECT * FROM design_proofs WHERE order_id = $1', [o.id]);
  assert.equal(p1.version, 1);
  assert.equal((await h.db.one('SELECT status FROM orders WHERE id = $1', [o.id])).status, 'proof_sent');
  const link = await h.db.one('SELECT * FROM proof_links WHERE order_id = $1 AND revoked_at IS NULL', [o.id]);
  assert.ok(link.token.length >= 40);
  assert.notEqual(link.token_hash, link.token);

  // Customer view: no account needed, no internal info
  let page = await h.request(app).get(`/proof/${link.token}`);
  assert.equal(page.status, 200);
  assert.match(page.text, /Proof Flow Concrete/);
  assert.match(page.text, new RegExp(o.request_number));
  assert.match(page.text, /Approve Design/);
  assert.match(page.text, /Request Changes/);
  assert.match(page.text, /I have reviewed the artwork and approve the spelling, contact information, layout, and design for printing\./);
  assert.match(page.text, /noindex/);
  assert.doesNotMatch(page.text, /mia@concrete\.com|555|Printing4SuperCheap|Elite|155\.00|supplier/i);
  assert.match(page.headers['x-robots-tag'], /noindex/);
  // Proof file accessible via token, but not other files
  const pf = await h.db.many('SELECT file_id FROM design_proof_files WHERE proof_id = $1', [p1.id]);
  const fileRes = await h.request(app).get(`/proof/${link.token}/file/${pf[0].file_id}`);
  assert.equal(fileRes.status, 200);
  assert.equal(fileRes.headers['x-content-type-options'], 'nosniff');
  const otherFile = await h.db.one(`SELECT id FROM files WHERE kind = 'customer_upload' LIMIT 1`);
  assert.equal((await h.request(app).get(`/proof/${link.token}/file/${otherFile.id}`)).status, 404);

  // Approval without the confirmation checkbox is refused
  let ft = h.formTokenFrom(page.text);
  res = await h.request(app).post(`/proof/${link.token}/decision`).type('form').send({ form_token: ft, proof_id: p1.id, decision: 'approve' });
  assert.equal(res.status, 422);
  assert.match(res.text, /check the box/);
  // Request changes
  res = await h.request(app).post(`/proof/${link.token}/decision`).type('form').send({ form_token: ft, proof_id: p1.id, decision: 'changes', comments: 'Please make the phone number bigger', signer_name: 'Mia' });
  assert.equal(res.status, 303);
  assert.equal((await h.db.one('SELECT status FROM design_proofs WHERE id = $1', [p1.id])).status, 'changes_requested');
  assert.equal((await h.db.one('SELECT status FROM orders WHERE id = $1', [o.id])).status, 'revision_requested');
  // Cannot decide twice
  res = await h.request(app).post(`/proof/${link.token}/decision`).type('form').send({ form_token: ft, proof_id: p1.id, decision: 'approve', attest: '1' });
  assert.equal((await h.db.one('SELECT count(*)::int AS n FROM proof_approvals WHERE proof_id = $1', [p1.id])).n, 1);

  // Upload v2 — must be approved separately
  res = await agent.post(`/admin/orders/${o.id}/proofs?_csrf=${encodeURIComponent(agent.csrf)}`).field('label', 'Door hangers').field('mark_sent', '1').attach('files', h.PNG, 'front-v2.png');
  const p2 = await h.db.one('SELECT * FROM design_proofs WHERE order_id = $1 AND version = 2', [o.id]);
  assert.equal(p2.status, 'pending');
  page = await h.request(app).get(`/proof/${link.token}`);
  assert.match(page.text, /Version 2/);
  ft = h.formTokenFrom(page.text);
  // A token for v2 cannot be used against v1 and vice versa
  res = await h.request(app).post(`/proof/${link.token}/decision`).type('form').send({ form_token: ft, proof_id: p1.id, decision: 'approve', attest: '1' });
  assert.equal((await h.db.one('SELECT status FROM design_proofs WHERE id = $1', [p1.id])).status, 'changes_requested');
  res = await h.request(app).post(`/proof/${link.token}/decision`).type('form').send({ form_token: ft, proof_id: p2.id, decision: 'approve', attest: '1', signer_name: 'Mia Lopez' });
  assert.equal(res.status, 303);
  const appr = await h.db.one('SELECT * FROM proof_approvals WHERE proof_id = $1', [p2.id]);
  assert.equal(appr.decision, 'approved');
  assert.equal(appr.proof_version, 2);
  assert.equal(appr.signer_name, 'Mia Lopez');
  assert.ok(appr.created_at);
  assert.match(appr.attestation, /approve the spelling/);
  const ord = await h.db.one('SELECT * FROM orders WHERE id = $1', [o.id]);
  assert.equal(ord.status, 'proof_approved');
  assert.ok(ord.proof_approved_at);
  page = await h.request(app).get(`/proof/${link.token}?d=approved`);
  assert.match(page.text, /Your design is approved/);

  // Revoke -> link stops working; regenerate -> new token works
  await post(`/admin/orders/${o.id}/proof-link/revoke`);
  assert.equal((await h.request(app).get(`/proof/${link.token}`)).status, 404);
  await post(`/admin/orders/${o.id}/proof-link`);
  const link2 = await h.db.one('SELECT * FROM proof_links WHERE order_id = $1 AND revoked_at IS NULL', [o.id]);
  assert.notEqual(link2.token, link.token);
  assert.equal((await h.request(app).get(`/proof/${link2.token}`)).status, 200);
});

test('invalid proof links are rejected', async () => {
  for (const t of ['abc', 'x'.repeat(43), '../../etc/passwd', '%00']) {
    const res = await h.request(app).get(`/proof/${encodeURIComponent(t)}`);
    assert.equal(res.status, 404, t);
  }
});

test('payments, payment status, expenses and gross profit', async () => {
  const o = await lastOrder(); // Proof Flow Concrete, door hanger pack
  await post(`/admin/orders/${o.id}/pricing`, { quoted_price: '279.00', selling_price: '279.00', shipping_charge: '0', sales_tax: '19.53', est_supplier_cost: '160.00' });
  let ord = await h.db.one('SELECT * FROM orders WHERE id = $1', [o.id]);
  assert.equal(ord.selling_price_cents, 27900);
  assert.equal(ord.sales_tax_cents, 1953);
  let res = await post(`/admin/orders/${o.id}/payment-link`, { payment_url: 'javascript:alert(1)' });
  assert.equal((await h.db.one('SELECT payment_url FROM orders WHERE id = $1', [o.id])).payment_url, '');
  res = await post(`/admin/orders/${o.id}/payment-link`, { payment_url: 'https://pay.example.com/inv/123', mark_awaiting: '1' });
  ord = await h.db.one('SELECT * FROM orders WHERE id = $1', [o.id]);
  assert.equal(ord.payment_url, 'https://pay.example.com/inv/123');
  assert.equal(ord.status, 'awaiting_payment');
  // Proof page shows totals and pay button after approval
  const link = await h.db.one('SELECT token FROM proof_links WHERE order_id = $1 AND revoked_at IS NULL', [o.id]);
  const page = await h.request(app).get(`/proof/${link.token}`);
  assert.match(page.text, /Pay now/);
  assert.match(page.text, /\$298\.53/);
  // Partial payment
  res = await post(`/admin/orders/${o.id}/payments`, { kind: 'payment', amount: '100', method: 'card', received_on: '2026-12-10' });
  assert.equal((await h.db.one('SELECT payment_status FROM orders WHERE id = $1', [o.id])).payment_status, 'partially_paid');
  // Remaining balance + processing fee -> paid
  res = await post(`/admin/orders/${o.id}/payments`, { kind: 'payment', amount: '198.53', method: 'card', fee: '8.66', advance_status: '1', send_receipt: '1' });
  ord = await h.db.one('SELECT * FROM orders WHERE id = $1', [o.id]);
  assert.equal(ord.payment_status, 'paid');
  assert.equal(ord.status, 'paid');
  assert.ok(ord.paid_at);
  // Actual supplier costs replace the estimate
  await post(`/admin/orders/${o.id}/expenses`, { category: 'supplier_printing', amount: '155.00', description: 'Invoice 991' });
  await post(`/admin/orders/${o.id}/expenses`, { category: 'design', amount: '10.00' });
  const { computeFinancials } = require('../src/lib/orders');
  const fin = computeFinancials(ord, await h.db.many('SELECT * FROM order_expenses WHERE order_id = $1', [o.id]), await h.db.many('SELECT * FROM payments WHERE order_id = $1', [o.id]));
  assert.equal(fin.netSales, 27900);
  assert.equal(fin.usingEstimate, false);
  assert.equal(fin.grossProfit, 27900 - 15500 - 1000 - 866);
  assert.equal(fin.margin, 37.8);
  // Profit report includes this order (paid today)
  res = await agent.get('/admin/financials?period=year');
  assert.equal(res.status, 200);
  assert.match(res.text, /Proof Flow Concrete/);
  assert.match(res.text, /\$105\.34/);
  assert.match(res.text, /not net profit/);
  const csv = await agent.get('/admin/financials?period=year&format=csv');
  assert.match(csv.text, /105\.34/);
  // Refund flips status
  await post(`/admin/orders/${o.id}/payments`, { kind: 'refund', amount: '298.53', method: 'card' });
  assert.equal((await h.db.one('SELECT payment_status FROM orders WHERE id = $1', [o.id])).payment_status, 'refunded');
  res = await agent.get('/admin/financials?period=year');
  assert.doesNotMatch(res.text, /Proof Flow Concrete/);
  // Invalid amounts rejected
  res = await post(`/admin/orders/${o.id}/payments`, { kind: 'payment', amount: 'lots' });
  assert.equal((await h.db.one('SELECT count(*)::int AS n FROM payments WHERE order_id = $1', [o.id])).n, 3);
});

test('tracking, shipping notification and dedupe', async () => {
  const o = await lastOrder();
  await post(`/admin/orders/${o.id}/tracking`, { tracking_carrier: 'UPS', tracking_number: '1Z999', tracking_url: 'https://ups.example/1Z999', mark_shipped: '1', notify: '1' });
  const ord = await h.db.one('SELECT * FROM orders WHERE id = $1', [o.id]);
  assert.equal(ord.status, 'shipped');
  assert.ok(ord.shipped_at);
  const n1 = await h.db.many(`SELECT * FROM email_notifications WHERE order_id = $1 AND template = 'order_shipped'`, [o.id]);
  assert.equal(n1.length, 1);
  assert.equal(n1[0].status, 'skipped'); // email not configured in tests
  // Sending the same template again is de-duplicated
  await post(`/admin/orders/${o.id}/email`, { template: 'order_shipped' });
  await post(`/admin/orders/${o.id}/email`, { template: 'order_shipped' });
  const n2 = await h.db.many(`SELECT * FROM email_notifications WHERE order_id = $1 AND template = 'order_shipped'`, [o.id]);
  assert.equal(n2.length, 1);
  // Explicit resend creates a new notification
  await post(`/admin/orders/${o.id}/email`, { template: 'order_shipped', force: '1' });
  assert.equal((await h.db.many(`SELECT * FROM email_notifications WHERE order_id = $1 AND template = 'order_shipped'`, [o.id])).length, 2);
});

test('email delivery via configured provider is logged as sent', async () => {
  const config = require('../src/config');
  config.email.provider = 'log';
  config.email.from = 'Contractor Print Supply <orders@example.com>';
  try {
    await post('/admin/settings', { section: 'notifications', notification_recipients: 'owner@example.com\nhelper@example.com' });
    await h.submitOrder({ business_name: 'Notify Me Electric', email: 'zed@electric.com' });
    await require('../src/lib/notify').flush();
    const o = await lastOrder();
    const rows = await h.db.many('SELECT * FROM email_notifications WHERE order_id = $1 ORDER BY id', [o.id]);
    const admins = rows.filter((r) => r.template === 'admin_new_order');
    assert.equal(admins.length, 2);
    assert.equal(admins[0].subject, 'New Order Request — Notify Me Electric');
    assert.ok(admins.every((r) => r.status === 'sent'));
    const cust = rows.find((r) => r.template === 'order_received');
    assert.equal(cust.status, 'sent');
    assert.equal(cust.to_address, 'zed@electric.com');
  } finally {
    config.email.provider = ''; config.email.from = '';
  }
});

test('customers: list, search, review, merge', async () => {
  let res = await agent.get('/admin/customers?q=Searchable');
  assert.match(res.text, /Searchable Tree Service/);
  res = await agent.get('/admin/customers?filter=review');
  assert.equal(res.status, 200);
  const a = await h.db.one(`SELECT * FROM customers WHERE business_name = 'Phone Order Plumbing'`);
  const b = await h.db.one(`INSERT INTO customers (business_name, phone, phone_norm, business_norm, needs_review) VALUES ('Phone Order Plumbing Inc', '(555) 444-3334', '5554443334', 'phone order plumbing', true) RETURNING *`);
  await h.submitOrder({ business_name: 'Phone Order Plumbing Inc', phone: '5554443334' });
  const bOrders = (await h.db.one('SELECT count(*)::int AS n FROM orders WHERE customer_id = $1', [b.id])).n;
  assert.equal(bOrders, 1);
  res = await agent.get(`/admin/customers/${b.id}`);
  assert.match(res.text, /Possible duplicates/);
  assert.match(res.text, new RegExp(`#${a.id}`));
  res = await post(`/admin/customers/${b.id}/merge`, { target_id: a.id });
  assert.equal(res.status, 303);
  const merged = await h.db.one('SELECT * FROM customers WHERE id = $1', [b.id]);
  assert.equal(merged.merged_into_id, a.id);
  assert.equal((await h.db.one('SELECT count(*)::int AS n FROM orders WHERE customer_id = $1', [b.id])).n, 0);
  res = await agent.get(`/admin/customers/${a.id}`);
  assert.match(res.text, /Phone Order Plumbing/);
  // Cannot merge into self
  res = await post(`/admin/customers/${a.id}/merge`, { target_id: a.id });
  assert.equal((await h.db.one('SELECT merged_into_id FROM customers WHERE id = $1', [a.id])).merged_into_id, null);
});

test('archive keeps history; files require auth; supplier pages internal', async () => {
  const o = await lastOrder();
  await post(`/admin/orders/${o.id}/archive`, { archive: '1' });
  assert.ok((await h.db.one('SELECT archived_at FROM orders WHERE id = $1', [o.id])).archived_at);
  let res = await agent.get('/admin/orders');
  assert.doesNotMatch(res.text, new RegExp(`>${o.request_number}<`));
  res = await agent.get('/admin/orders?status=archived');
  assert.match(res.text, new RegExp(o.request_number));
  await post(`/admin/orders/${o.id}/archive`, { archive: '0' });
  assert.equal((await h.db.one('SELECT archived_at FROM orders WHERE id = $1', [o.id])).archived_at, null);
  // Uploaded SVGs are served sandboxed as attachments
  await h.submitOrder({ business_name: 'SVG Logo Co' }, [{ buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), name: 'logo.svg', type: 'image/svg+xml' }]);
  const svg = await h.db.one(`SELECT id FROM files WHERE ext = 'svg' LIMIT 1`);
  res = await agent.get(`/admin/files/${svg.id}`);
  assert.equal(res.status, 200);
  assert.match(res.headers['content-disposition'], /^attachment/);
  assert.match(res.headers['content-security-policy'], /sandbox/);
  res = await agent.get(`/admin/files/${svg.id}?inline=1`);
  assert.match(res.headers['content-security-policy'], /sandbox/);
  // Suppliers
  res = await agent.get('/admin/suppliers');
  assert.match(res.text, /Elite \/ Printing4SuperCheap/);
  res = await post('/admin/suppliers', { name: 'Backup Signs Co', website: 'backupsigns.example', active: '1' });
  assert.equal(res.status, 303);
});

test('settings: public contact appears only when configured; FAQ editable', async () => {
  let res = await post('/admin/settings', { section: 'contact', public_phone: '555-212-3434', public_email: 'hello@example.com', public_phone_texts: '1' });
  assert.equal(res.status, 303);
  require('../src/lib/settings').clearCache();
  let home = await h.request(app).get('/');
  assert.match(home.text, /Questions\?/);
  assert.match(home.text, /<a class="header-contact" href="tel:\+15552123434"><span class="header-contact__q">Questions\? Call or Text Us<\/span> <span class="header-contact__a">\(555\) 212-3434<\/span><\/a>/);
  assert.match(home.text, /tel:\+15552123434/);
  assert.match(home.text, /sms:\+15552123434/);
  assert.match(home.text, /hello@example\.com/);
  res = await post('/admin/settings', { section: 'contact', public_phone: 'bad', public_email: '' });
  assert.equal((await require('../src/lib/settings').getSettings({ fresh: true })).public_phone, '(555) 212-3434');
  await post('/admin/settings', { section: 'faq', faq_q: ['Custom Q?', ''], faq_a: ['Custom A.', ''] });
  require('../src/lib/settings').clearCache();
  home = await h.request(app).get('/');
  assert.match(home.text, /Custom Q\?/);
  assert.doesNotMatch(home.text, /Do you distribute door hangers\?/);
  await post('/admin/settings', { section: 'orders', annual_profit_goal: '150,000', shipping_info: 'Ships fast.', default_payment_instructions: 'Pay soon.' });
  assert.equal((await require('../src/lib/settings').getSettings({ fresh: true })).annual_profit_goal_cents, 15000000);
  res = await agent.get('/admin/settings');
  assert.equal(res.status, 200);
  assert.doesNotMatch(res.text, /test-session-secret/);
});

test('admin users and password change invalidates other sessions', async () => {
  let res = await post('/admin/settings/admins', { email: 'helper2@example.com', name: 'Helper', password: 'short' });
  assert.equal((await h.db.one(`SELECT count(*)::int AS n FROM admins WHERE email = 'helper2@example.com'`)).n, 0);
  res = await post('/admin/settings/admins', { email: 'helper2@example.com', name: 'Helper', password: 'helper long password 1' });
  assert.equal((await h.db.one(`SELECT count(*)::int AS n FROM admins WHERE email = 'helper2@example.com'`)).n, 1);
  const other = await h.loginAgent({ email: admin.email, password: admin.password });
  res = await post('/admin/settings/password', { current_password: admin.password, new_password: 'a brand new password 42', confirm_password: 'a brand new password 42' });
  assert.equal(res.status, 303);
  // This session continues; the other session is signed out
  assert.equal((await agent.get('/admin')).status, 200);
  assert.equal((await other.get('/admin')).status, 303);
  admin.password = 'a brand new password 42';
});

test('logout ends the session', async () => {
  const a = await h.loginAgent(admin);
  await a.post('/admin/logout').type('form').send({ _csrf: a.csrf });
  assert.equal((await a.get('/admin')).status, 303);
});

test('stripe webhook: rejected when unsigned, records payment idempotently when signed', async () => {
  const config = require('../src/config');
  const crypto = require('crypto');
  config.stripe.webhookSecret = 'whsec_testsecret';
  try {
    await h.submitOrder({ business_name: 'Stripe Pay Pressure Washing' });
    const o = await lastOrder();
    await h.db.query(`UPDATE orders SET status = 'awaiting_payment', selling_price_cents = 27900 WHERE id = $1`, [o.id]);
    const body = JSON.stringify({ type: 'checkout.session.completed', data: { object: { id: 'cs_test_1', payment_status: 'paid', amount_total: 27900, metadata: { order_id: String(o.id) } } } });
    let res = await h.request(app).post('/webhooks/stripe').set('Content-Type', 'application/json').send(body);
    assert.equal(res.status, 400);
    const t = Math.floor(Date.now() / 1000);
    const sig = crypto.createHmac('sha256', 'whsec_testsecret').update(`${t}.${body}`).digest('hex');
    for (let i = 0; i < 2; i++) {
      res = await h.request(app).post('/webhooks/stripe').set('Content-Type', 'application/json').set('Stripe-Signature', `t=${t},v1=${sig}`).send(body);
      assert.equal(res.status, 200);
    }
    const pays = await h.db.many('SELECT * FROM payments WHERE order_id = $1', [o.id]);
    assert.equal(pays.length, 1);
    const ord = await h.db.one('SELECT * FROM orders WHERE id = $1', [o.id]);
    assert.equal(ord.payment_status, 'paid');
    assert.equal(ord.status, 'paid');
  } finally {
    config.stripe.webhookSecret = '';
  }
});

test('every admin page renders without errors', async () => {
  const o = await lastOrder();
  const cust = await h.db.one('SELECT id FROM customers LIMIT 1');
  const p = await h.db.one('SELECT id FROM products LIMIT 1');
  const s = await h.db.one('SELECT id FROM suppliers LIMIT 1');
  for (const url of ['/admin', '/admin?period=custom&from=2026-01-01&to=2026-12-31', '/admin/orders', '/admin/orders/new', `/admin/orders/${o.id}`, '/admin/customers', `/admin/customers/${cust.id}`,
    '/admin/products', '/admin/products/new', `/admin/products/${p.id}`, '/admin/suppliers', '/admin/suppliers/new', `/admin/suppliers/${s.id}`,
    '/admin/financials', '/admin/financials?period=today', '/admin/financials?period=week', '/admin/financials?period=quarter', '/admin/financials?period=all',
    '/admin/settings', '/admin/settings/notifications', '/admin/settings/admins']) {
    const res = await agent.get(url);
    assert.equal(res.status, 200, url);
    assert.match(res.headers['cache-control'], /no-store/, url);
  }
  assert.equal((await agent.get('/admin/orders/999999')).status, 404);
  assert.equal((await agent.get('/admin/orders/abc')).status, 404);
});
