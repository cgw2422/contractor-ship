'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
process.env.NODE_ENV = 'test';
process.env.SESSION_SECRET = 'unit-test-secret-0123456789abcdef0123456789';
const money = require('../src/lib/money');
const v = require('../src/lib/validate');
const files = require('../src/lib/files');
const { toCsv } = require('../src/lib/csv');
const { computeFinancials, autoPaymentStatus } = require('../src/lib/orders');
const security = require('../src/lib/security');
const reports = require('../src/lib/reports');
const crypto = require('crypto');

test('money: parse dollars to integer cents without floating point', () => {
  assert.equal(money.parseCents('249'), 24900);
  assert.equal(money.parseCents('$1,234.5'), 123450);
  assert.equal(money.parseCents('0.10'), 10);
  assert.equal(money.parseCents('.99'), 99);
  assert.equal(money.parseCents('0.1') + money.parseCents('0.2'), 30); // no 0.30000000000000004
  assert.equal(money.parseCents(''), null);
  assert.ok(Number.isNaN(money.parseCents('12.345')));
  assert.ok(Number.isNaN(money.parseCents('abc')));
  assert.equal(money.parseCents('-5'), -500);
});

test('money: formatting', () => {
  assert.equal(money.formatCents(24900), '$249.00');
  assert.equal(money.formatCents(24900, { trim: true }), '$249');
  assert.equal(money.formatCents(123456789), '$1,234,567.89');
  assert.equal(money.formatCents(-1550), '-$15.50');
  assert.equal(money.formatCents(null), '—');
  assert.equal(money.centsToInput(5), '0.05');
  assert.equal(money.percent(25600, 69900), 36.6);
});

test('validation helpers', () => {
  assert.ok(v.isEmail('pat@acme-roofing.com'));
  assert.ok(!v.isEmail('pat@acme'));
  assert.ok(v.isPhone('(555) 234-5678'));
  assert.ok(v.isPhone('+1 555 234 5678'));
  assert.ok(!v.isPhone('123'));
  assert.equal(v.formatPhone('5552345678'), '(555) 234-5678');
  assert.ok(v.isZip('12345') && v.isZip('12345-6789') && !v.isZip('1234'));
  assert.equal(v.normalizeUrl('facebook.com/acme'), 'https://facebook.com/acme');
  assert.equal(v.normalizeUrl('javascript:alert(1)'), null);
  assert.equal(v.safeHttpUrl('javascript:alert(1)'), null);
  assert.equal(v.businessNorm('The Acme Roofing, LLC'), 'acme roofing');
  assert.equal(v.firstName('  Pat  Smith '), 'Pat');
});

test('file signature detection ignores names and declared types', () => {
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  assert.equal(files.detectType(png), 'png');
  assert.equal(files.detectType(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0])), 'jpg');
  assert.equal(files.detectType(Buffer.from('RIFF\x00\x00\x00\x00WEBPVP8 ', 'latin1')), 'webp');
  assert.equal(files.detectType(Buffer.from('%PDF-1.7\n')), 'pdf');
  assert.equal(files.detectType(Buffer.from('<?xml version="1.0"?>\n<!-- x --><svg xmlns="http://www.w3.org/2000/svg"></svg>')), 'svg');
  assert.equal(files.detectType(Buffer.from('MZ\x90\x00 executable', 'latin1')), null);
  assert.equal(files.detectType(Buffer.from('<html><script>alert(1)</script></html>')), null);
  const r = files.validateFile({ buffer: Buffer.from('MZ fake.png'), size: 10, originalname: 'logo.png' }, files.CUSTOMER_EXTS);
  assert.equal(r.ok, false);
  assert.equal(files.validateFile({ buffer: Buffer.from('%PDF-1.4'), size: 8, originalname: 'x.pdf' }, files.PROOF_EXTS).ok, true);
  assert.equal(files.validateFile({ buffer: Buffer.from('<svg></svg>'), size: 11, originalname: 'x.svg' }, files.PROOF_EXTS).ok, false);
  assert.equal(files.cleanName('../../etc/passwd'), 'passwd');
});

test('CSV escapes quotes and neutralizes spreadsheet formulas', () => {
  const out = toCsv([['a', 'b,c', 'say "hi"', '=HYPERLINK("x")', '-12.50', '+cmd']]);
  assert.equal(out, 'a,"b,c","say ""hi""","\'=HYPERLINK(""x"")",-12.50,\'+cmd\r\n');
});

test('gross profit formula', () => {
  const order = { selling_price_cents: 69900, quoted_price_cents: 69900, shipping_charge_cents: 2500, sales_tax_cents: 4200, est_supplier_cost_cents: 44300 };
  // Using estimate (no actual supplier costs)
  let f = computeFinancials(order, [], []);
  assert.equal(f.netSales, 72400);
  assert.equal(f.supplierCost, 44300);
  assert.equal(f.usingEstimate, true);
  assert.equal(f.grossProfit, 72400 - 44300);
  // With actual costs
  const expenses = [
    { category: 'supplier_printing', amount_cents: 44000 }, { category: 'supplier_shipping', amount_cents: 1500 },
    { category: 'design', amount_cents: 2000 }, { category: 'payment_processing', amount_cents: 2130 }, { category: 'other', amount_cents: 500 },
  ];
  f = computeFinancials(order, expenses, [{ kind: 'payment', amount_cents: 76600 }]);
  assert.equal(f.usingEstimate, false);
  assert.equal(f.grossProfit, 72400 - 44000 - 1500 - 2000 - 2130 - 500);
  assert.equal(f.margin, Math.round((f.grossProfit * 1000) / 72400) / 10);
  assert.equal(f.totalDue, 76600);
  assert.equal(f.balance, 0);
  assert.equal(autoPaymentStatus(order, [{ kind: 'payment', amount_cents: 76600 }]), 'paid');
  assert.equal(autoPaymentStatus(order, [{ kind: 'payment', amount_cents: 1000 }]), 'partially_paid');
  assert.equal(autoPaymentStatus(order, []), 'unpaid');
  assert.equal(autoPaymentStatus(order, [{ kind: 'payment', amount_cents: 76600 }, { kind: 'refund', amount_cents: 76600 }]), 'refunded');
});

test('password hashing and form tokens', async () => {
  const h = await security.hashPassword('a long enough password');
  assert.ok(h.startsWith('scrypt$'));
  assert.equal(await security.verifyPassword('a long enough password', h), true);
  assert.equal(await security.verifyPassword('wrong password here', h), false);
  assert.ok(security.passwordProblems('short').length);
  const t = security.issueFormToken('order');
  assert.equal(security.verifyFormToken(t, 'order').ok, true);
  assert.equal(security.verifyFormToken(t, 'proof-1').ok, false);
  assert.equal(security.verifyFormToken(t.replace(/.$/, (c) => (c === 'a' ? 'b' : 'a')), 'order').ok, false);
  assert.equal(security.verifyFormToken(t, 'order', { minAgeMs: 60000 }).reason, 'too_fast');
});

test('Stripe webhook signature verification', () => {
  const { verifyWebhook } = require('../src/lib/stripe');
  const secret = 'whsec_test';
  const body = JSON.stringify({ type: 'checkout.session.completed' });
  const t = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  assert.equal(verifyWebhook(body, `t=${t},v1=${sig}`, secret).type, 'checkout.session.completed');
  assert.throws(() => verifyWebhook(body, `t=${t},v1=${'0'.repeat(64)}`, secret));
  assert.throws(() => verifyWebhook(body, `t=${t - 3600},v1=${crypto.createHmac('sha256', secret).update(`${t - 3600}.${body}`).digest('hex')}`, secret));
});

test('reporting periods and working days', () => {
  const now = new Date('2026-12-17T15:00:00Z'); // Thursday
  assert.deepEqual(reports.resolvePeriod('month', null, null, now), { key: 'month', label: 'This month', from: '2026-12-01', to: '2026-12-31' });
  assert.equal(reports.resolvePeriod('week', null, null, now).from, '2026-12-14');
  assert.equal(reports.resolvePeriod('quarter', null, null, now).from, '2026-10-01');
  assert.equal(reports.resolvePeriod('year', null, null, now).to, '2026-12-31');
  assert.deepEqual(reports.resolvePeriod('custom', '2026-03-10', '2026-02-01', now).from, '2026-02-01');
  assert.equal(reports.workingDaysRemaining('2026-12-17'), 11); // Dec 17,18,21-25,28-31
});
