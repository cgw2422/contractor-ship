'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

let app;
before(async () => { app = await h.setup(); });
after(h.teardown);

const count = async (sql, p) => (await h.db.one(sql, p)).n;

test('homepage renders order form, SEO, and hides internal data', async () => {
  const res = await h.request(app).get('/');
  assert.equal(res.status, 200);
  const html = res.text;
  assert.match(html, /<title>Contractor Print Supply \| Custom Printing for Contractors<\/title>/);
  assert.match(html, /Custom door hangers, yard signs, business cards and more for contractors\./);
  assert.match(html, /What can we print for you\?/);
  assert.match(html, /The Door Hanger Pack/);
  assert.match(html, /\$249/);
  assert.match(html, /The Jobsite Pack/);
  assert.match(html, /\$699/);
  assert.match(html, /Something Else/);
  assert.match(html, /Get My Print Order Started/);
  assert.match(html, /No payment required today\. We'll confirm your order and send you a design proof\./);
  // Reassurance under the packages
  assert.match(html, /Professional design included/);
  assert.match(html, /Standard shipping included for eligible addresses/);
  assert.match(html, /No payment until you approve your design/);
  assert.match(html, /Custom orders are subject to their confirmed quote\./);
  // The customer must choose a package on purpose
  assert.doesNotMatch(html, /name="package"[^>]*checked/);
  // Logo, website and notes live in a collapsed section
  assert.match(html, /<details class="optional" data-optional>\s*<summary><span>Add logo or design instructions <span class="opt">\(optional\)<\/span>/);
  assert.match(html, /src="\/img\/pkg-door-hangers\.webp"/);
  assert.match(html, /src="\/img\/pkg-jobsite\.webp"/);
  assert.match(html, /YOU RUN YOUR BUSINESS\.|You run your business\./i);
  assert.match(html, /Printing for contractors\./i);
  assert.match(html, /property="og:image"/);
  assert.match(html, /application\/ld\+json/);
  assert.match(html, /rel="canonical"/);
  // Internal information never appears publicly
  assert.doesNotMatch(html, /Printing4SuperCheap|Elite/i);
  assert.doesNotMatch(html, /\$155|\$443|\$250\.00|\$38/);
  // No contact info configured -> header contact link hidden, no fake numbers
  assert.doesNotMatch(html, /Questions\?/);
  assert.doesNotMatch(html, /tel:/);
  assert.equal(res.headers['set-cookie'], undefined, 'public pages set no cookies');
  assert.match(res.headers['content-security-policy'], /default-src 'self'/);
});

test('robots, sitemap and health check', async () => {
  const robots = await h.request(app).get('/robots.txt');
  assert.match(robots.text, /Disallow: \/admin/);
  assert.match(robots.text, /Disallow: \/proof\//);
  const sm = await h.request(app).get('/sitemap.xml');
  assert.match(sm.text, /<urlset/);
  assert.doesNotMatch(sm.text, /admin|proof/);
  const hz = await h.request(app).get('/healthz');
  assert.equal(hz.status, 200);
  assert.deepEqual(hz.body, { status: 'ok' });
  assert.equal((await h.request(app).get('/privacy')).status, 200);
  assert.equal((await h.request(app).get('/terms')).status, 200);
});

test('door hanger pack request with phone only is saved and confirmed', async () => {
  const { res } = await h.submitOrder({ package: 'door-hanger-pack', email: '' });
  assert.equal(res.status, 303);
  assert.match(res.headers.location, /^\/order\/received\/[A-Za-z0-9_-]+$/);
  const conf = await h.request(app).get(res.headers.location);
  assert.equal(conf.status, 200);
  assert.match(conf.text, /We've got your request!/);
  assert.match(conf.text, /CPS-\d+/);
  assert.match(conf.text, /Acme Roofing LLC/);
  assert.match(conf.text, /The Door Hanger Pack/);
  assert.match(conf.text, /\$249/);
  assert.match(conf.text, /excludes applicable taxes or exceptional shipping charges/);
  assert.match(conf.text, /noindex/);
  const o = await h.db.one(`SELECT * FROM orders ORDER BY id DESC LIMIT 1`);
  assert.equal(o.phone, '(555) 234-5678');
  assert.equal(o.email, '');
  assert.equal(o.quoted_price_cents, 24900);
  assert.equal(o.est_supplier_cost_cents, 15500);
  assert.equal(o.status, 'new');
  assert.equal(o.package_snapshot.name, 'The Door Hanger Pack');
  const items = await h.db.many('SELECT * FROM order_items WHERE order_id = $1', [o.id]);
  assert.equal(items.length, 1);
  assert.equal(items[0].quantity, 1000);
  assert.ok(o.customer_id);
});

test('jobsite pack with email only', async () => {
  const { res } = await h.submitOrder({ package: 'jobsite-pack', phone: '', email: 'Owner@BuildRight.com', business_name: 'BuildRight Excavation', shipping_zip: '30301-1234' });
  assert.equal(res.status, 303);
  const o = await h.db.one(`SELECT * FROM orders ORDER BY id DESC LIMIT 1`);
  assert.equal(o.email, 'owner@buildright.com');
  assert.equal(o.quoted_price_cents, 69900);
  assert.equal(o.est_supplier_cost_cents, 44300);
  const items = await h.db.many('SELECT name, quantity FROM order_items WHERE order_id = $1 ORDER BY sort_order', [o.id]);
  assert.deepEqual(items.map((i) => i.quantity), [25, 25, 1000, 1000]);
  // Customer notification was attempted and logged as skipped (email not configured)
  await require('../src/lib/notify').flush();
  const n = await h.db.one(`SELECT * FROM email_notifications WHERE order_id = $1 AND template = 'order_received'`, [o.id]);
  assert.equal(n.status, 'skipped');
});

test('custom quote requires a description', async () => {
  let { res } = await h.submitOrder({ package: 'custom-quote', custom_request: '' });
  assert.equal(res.status, 422);
  assert.match(res.text, /Tell us briefly what you need printed/);
  ({ res } = await h.submitOrder({ package: 'custom-quote', custom_request: '2 vinyl banners 3x6 for my trailer' }));
  assert.equal(res.status, 303);
  const o = await h.db.one(`SELECT * FROM orders ORDER BY id DESC LIMIT 1`);
  assert.equal(o.quoted_price_cents, null);
  assert.equal(o.custom_request, '2 vinyl banners 3x6 for my trailer');
  const conf = await h.request(app).get(res.headers.location);
  assert.match(conf.text, /We'll send you a quote/);
});

test('required fields and invalid values are rejected with helpful errors', async () => {
  const before = await count('SELECT count(*)::int AS n FROM orders');
  let { res } = await h.submitOrder({ business_name: '', contact_name: '', phone: '', email: '', shipping_zip: '' });
  assert.equal(res.status, 422);
  assert.match(res.text, /Enter your business name/);
  assert.match(res.text, /Enter your name/);
  assert.match(res.text, /Enter a phone number or email address/);
  assert.match(res.text, /Enter the ZIP code/);
  assert.match(res.text, /aria-invalid="true"/);
  ({ res } = await h.submitOrder({ phone: '123', email: 'not-an-email', shipping_zip: '1234', website: 'javascript:alert(1)' }));
  assert.equal(res.status, 422);
  assert.match(res.text, /10-digit US phone number/);
  assert.match(res.text, /valid email address/);
  assert.match(res.text, /5-digit ZIP/);
  assert.match(res.text, /website or Facebook page address/);
  ({ res } = await h.submitOrder({ package: 'no-such-package' }));
  assert.equal(res.status, 422);
  // Entered values are preserved
  assert.match(res.text, /value="Acme Roofing LLC"/);
  assert.equal(await count('SELECT count(*)::int AS n FROM orders'), before);
});

test('logo upload: valid PNG stored privately; disguised files rejected', async () => {
  let { res } = await h.submitOrder({ business_name: 'Logo Test Co' }, [{ buffer: h.PNG, name: 'logo.png', type: 'image/png' }]);
  assert.equal(res.status, 303);
  const o = await h.db.one(`SELECT * FROM orders ORDER BY id DESC LIMIT 1`);
  const f = await h.db.one('SELECT * FROM files WHERE order_id = $1', [o.id]);
  assert.equal(f.ext, 'png');
  assert.equal(f.kind, 'customer_upload');
  assert.equal(f.storage_driver, 'database');
  const blob = await h.db.one('SELECT data FROM file_blobs WHERE storage_key = $1', [f.storage_key]);
  assert.ok(blob.data.equals(h.PNG));
  // Not reachable publicly
  assert.notEqual((await h.request(app).get(`/admin/files/${f.id}`)).status, 200);
  // Disguised executable
  const before = await count('SELECT count(*)::int AS n FROM orders');
  ({ res } = await h.submitOrder({}, [{ buffer: Buffer.from('MZ\x90\x00 not really a png'), name: 'logo.png', type: 'image/png' }]));
  assert.equal(res.status, 422);
  assert.match(res.text, /not a supported file type/);
  // HTML disguised as svg
  ({ res } = await h.submitOrder({}, [{ buffer: Buffer.from('<html><script>alert(1)</script>'), name: 'logo.svg', type: 'image/svg+xml' }]));
  assert.equal(res.status, 422);
  assert.equal(await count('SELECT count(*)::int AS n FROM orders'), before);
  // PDF and SVG artwork accepted
  ({ res } = await h.submitOrder({ business_name: 'Vector Co' }, [
    { buffer: h.PDF, name: 'art.pdf', type: 'application/pdf' },
    { buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), name: 'logo.svg', type: 'image/svg+xml' },
  ]));
  assert.equal(res.status, 303);
});

test('oversized uploads are rejected gracefully', async () => {
  const big = Buffer.concat([h.PNG, Buffer.alloc(16 * 1024 * 1024)]);
  const { res } = await h.submitOrder({}, [{ buffer: big, name: 'huge.png', type: 'image/png' }]);
  assert.equal(res.status, 422);
  assert.match(res.text, /MB or smaller/);
});

test('duplicate submissions (double-click / refresh / back) create only one order', async () => {
  const home = await h.request(app).get('/');
  const token = h.formTokenFrom(home.text);
  const send = () => h.request(app).post('/order').type('form').send({ form_token: token, package: 'door-hanger-pack', business_name: 'Double Click Fencing', contact_name: 'Sam', phone: '5559876543', shipping_zip: '45678' });
  const results = await Promise.all([send(), send(), send()]);
  for (const r of results) assert.equal(r.status, 303);
  const locations = new Set(results.map((r) => r.headers.location));
  assert.equal(locations.size, 1);
  assert.equal(await count(`SELECT count(*)::int AS n FROM orders WHERE business_name = 'Double Click Fencing'`), 1);
  const again = await send();
  assert.equal(again.headers.location, results[0].headers.location);
  assert.equal(await count(`SELECT count(*)::int AS n FROM orders WHERE business_name = 'Double Click Fencing'`), 1);
});

test('spam protection: honeypot and forged/expired tokens', async () => {
  const before = await count('SELECT count(*)::int AS n FROM orders');
  let { res } = await h.submitOrder({ cps_hp: 'http://spam.example' });
  assert.equal(res.status, 400);
  res = await h.request(app).post('/order').type('form').send({ form_token: 'order.1.abc.forged', package: 'door-hanger-pack', business_name: 'X', contact_name: 'Y', phone: '5552345678', shipping_zip: '12345' });
  assert.equal(res.status, 400);
  assert.match(res.text, /form expired/);
  res = await h.request(app).post('/order').type('form').send({ package: 'door-hanger-pack' });
  assert.equal(res.status, 400);
  assert.equal(await count('SELECT count(*)::int AS n FROM orders'), before);
});

test('repeat customers are matched instead of duplicated', async () => {
  await h.submitOrder({ business_name: 'Green Lawn Care', contact_name: 'Jo', phone: '555-777-1234', email: 'jo@greenlawn.com' });
  await h.submitOrder({ business_name: 'Green Lawn Care LLC', contact_name: 'Jo', phone: '', email: 'JO@greenlawn.com' });
  await h.submitOrder({ business_name: 'Green Lawn Care', contact_name: 'Jo', phone: '(555) 777-1234', email: '' });
  const custs = await h.db.many(`SELECT * FROM customers WHERE email_norm = 'jo@greenlawn.com' OR phone_norm = '5557771234'`);
  assert.equal(custs.length, 1);
  assert.equal((await h.db.one('SELECT count(*)::int AS n FROM orders WHERE customer_id = $1', [custs[0].id])).n, 3);
  // Same business name but different contact -> new record flagged for review
  await h.submitOrder({ business_name: 'Green Lawn Care', contact_name: 'Other', phone: '5552221111', email: '' });
  const flagged = await h.db.one(`SELECT * FROM customers WHERE phone_norm = '5552221111'`);
  assert.equal(flagged.needs_review, true);
  assert.match(flagged.review_reason, /Possible duplicate/);
});

test('package deep link preselects a package', async () => {
  const res = await h.request(app).get('/?package=jobsite-pack');
  assert.match(res.text, /id="pkg-jobsite-pack" value="jobsite-pack" checked/);
});

test('unknown confirmation tokens 404', async () => {
  assert.equal((await h.request(app).get('/order/received/notarealtokenvalue12345')).status, 404);
});
