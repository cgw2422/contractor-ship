'use strict';
const express = require('express');
const { rateLimit } = require('express-rate-limit');
const config = require('../config');
const db = require('../db/pool');
const logger = require('../lib/logger');
const security = require('../lib/security');
const files = require('../lib/files');
const v = require('../lib/validate');
const { createOrder, loadProductWithCosts } = require('../lib/orders');
const notify = require('../lib/notify');

const router = express.Router();

async function activeProducts() {
  return db.many('SELECT id, slug, name, summary, description, is_quote, price_cents, includes FROM products WHERE active ORDER BY sort_order, id');
}

function noStore(res) {
  res.set('Cache-Control', 'no-store');
}

async function renderHome(req, res, { values = {}, errors = {}, status = 200 } = {}) {
  const products = await activeProducts();
  let selected = values.package || req.query.package || '';
  // No default: the customer picks a package on purpose (a ?package= link may preselect one).
  if (!products.some((p) => p.slug === selected)) selected = '';
  noStore(res);
  res.status(status).render('public/home', {
    title: 'Contractor Print Supply | Custom Printing for Contractors',
    description: 'Custom door hangers, yard signs, business cards and more for contractors. Professional design, printing, and direct delivery made simple.',
    canonical: res.locals.baseUrl + '/',
    products,
    selected,
    values,
    errors,
    errorCount: Object.keys(errors).length,
    formToken: security.issueFormToken('order'),
    accept: files.ACCEPT_ATTR,
    maxMb: config.uploads.maxFileMb,
    maxFiles: config.uploads.maxFiles,
  });
}

router.get('/', async (req, res, next) => {
  try { await renderHome(req, res); } catch (e) { next(e); }
});

const orderLimiter = rateLimit({
  windowMs: config.rateLimit.orderWindowMin * 60 * 1000,
  limit: config.rateLimit.orderPerWindow,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  skip: () => config.isTest && !process.env.TEST_RATE_LIMIT,
  handler: (req, res) => {
    res.status(429);
    res.locals.noindex = true;
    res.render('public/error', { title: 'Too many requests', status: 429, message: 'You have sent several requests in a short time. Please wait a few minutes and try again, or contact us directly.' });
  },
});

const upload = files.handleUpload(files.uploadMiddleware({ field: 'files', maxFiles: config.uploads.maxFiles, maxMb: config.uploads.maxFileMb }));

router.post('/order', orderLimiter, upload, async (req, res, next) => {
  try {
    const b = req.body || {};
    const products = await activeProducts();
    const values = {
      package: v.oneLine(b.package, 80),
      business_name: v.oneLine(b.business_name, 120),
      contact_name: v.oneLine(b.contact_name, 100),
      email: v.normalizeEmail(b.email),
      phone: v.oneLine(b.phone, 40),
      shipping_zip: v.normalizeZip(b.shipping_zip),
      website: v.oneLine(b.website, 300),
      custom_request: v.str(b.custom_request, 2000),
      notes: v.str(b.notes, 3000),
    };
    const errors = {};

    // --- spam / replay protection ---
    if (v.str(b.cps_hp, 200)) {
      logger.warn('honeypot triggered on order form', { ip: req.ip });
      res.status(400);
      res.locals.noindex = true;
      return res.render('public/error', { title: 'Request not sent', status: 400, message: 'Your request could not be submitted. Please try again or contact us directly.' });
    }
    const tok = security.verifyFormToken(b.form_token, 'order', { minAgeMs: config.minFormSeconds * 1000 });
    if (!tok.ok) {
      if (tok.reason === 'too_fast') errors.form = 'That was quick! Please review your details and tap Get My Print Order Started again.';
      else errors.form = 'Your form expired. Please review your details and submit again.';
      return renderHome(req, res, { values, errors, status: 400 });
    }
    // Idempotency: the token nonce is unique per rendered form. A repeat (double-click, refresh, back+resubmit)
    // returns the existing request instead of creating a duplicate.
    const submissionKey = tok.nonce;
    const existing = await db.one('SELECT confirmation_token FROM orders WHERE submission_key = $1', [submissionKey]);
    if (existing) return res.redirect(303, `/order/received/${existing.confirmation_token}`);

    // --- validation ---
    const product = products.find((p) => p.slug === values.package);
    if (!product) errors.package = 'Choose a package or Something Else.';
    if (!values.business_name) errors.business_name = 'Enter your business name.';
    if (!values.contact_name) errors.contact_name = 'Enter your name.';
    if (!values.email && !values.phone) {
      errors.contact = 'Enter a phone number or email address so we can reach you.';
    }
    if (values.email && !v.isEmail(values.email)) errors.email = 'Enter a valid email address (like name@example.com).';
    if (values.phone && !v.isPhone(values.phone)) errors.phone = 'Enter a 10-digit US phone number.';
    if (!values.shipping_zip) errors.shipping_zip = 'Enter the ZIP code where your order will ship.';
    else if (!v.isZip(values.shipping_zip)) errors.shipping_zip = 'Enter a 5-digit ZIP code.';
    let website = '';
    if (values.website) {
      website = v.normalizeUrl(values.website);
      if (website === null) errors.website = 'Enter a website or Facebook page address, or leave it blank.';
    }
    if (product && product.is_quote && values.custom_request.length < 3) {
      errors.custom_request = 'Tell us briefly what you need printed.';
    }
    if (req.uploadError) errors.files = req.uploadError;
    const validated = [];
    for (const f of req.files || []) {
      if (!f.size) continue; // empty file input
      const r = files.validateFile(f, files.CUSTOMER_EXTS);
      if (!r.ok) { errors.files = r.error; break; }
      validated.push({ file: f, ...r });
    }
    if (Object.keys(errors).length) return renderHome(req, res, { values, errors, status: 422 });

    // --- persist ---
    let order;
    try {
      order = await db.tx(async (c) => {
        const { product: full, costs } = await loadProductWithCosts(c, product.id);
        const o = await createOrder(c, {
          product: full, costs, business_name: values.business_name, contact_name: values.contact_name,
          email: values.email, phone: values.phone, website, shipping_zip: values.shipping_zip,
          customer_notes: values.notes, custom_request: product.is_quote ? values.custom_request : values.custom_request,
          source: 'website', submission_key: submissionKey, ip: req.ip,
        });
        for (const vf of validated) {
          await files.saveFile(c, { ...vf, kind: 'customer_upload', orderId: o.id, customerId: o.customer_id });
        }
        o.file_count = validated.length;
        return o;
      });
    } catch (err) {
      if (err.code === '23505' && String(err.constraint || '').includes('submission_key')) {
        const dup = await db.one('SELECT confirmation_token FROM orders WHERE submission_key = $1', [submissionKey]);
        if (dup) return res.redirect(303, `/order/received/${dup.confirmation_token}`);
      }
      throw err;
    }
    logger.info('order request created', { order: order.request_number, files: validated.length });
    notify.newOrder(order); // async; failures are logged, the request is already saved
    return res.redirect(303, `/order/received/${order.confirmation_token}`);
  } catch (err) {
    next(err);
  }
});

router.get('/order/received/:token', async (req, res, next) => {
  try {
    const token = String(req.params.token || '');
    if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) return next();
    const order = await db.one(
      `SELECT request_number, business_name, package_snapshot, quoted_price_cents, email, phone, created_at
       FROM orders WHERE confirmation_token = $1`, [token]
    );
    if (!order) return next();
    noStore(res);
    res.set('Referrer-Policy', 'no-referrer');
    res.locals.noindex = true;
    res.render('public/confirmation', { title: "We've got your request! | Contractor Print Supply", order });
  } catch (err) { next(err); }
});

router.get('/privacy', (req, res) => {
  res.render('public/privacy', { title: 'Privacy Policy | Contractor Print Supply', canonical: res.locals.baseUrl + '/privacy', description: 'How Contractor Print Supply collects and uses information submitted through this website.' });
});
router.get('/terms', (req, res) => {
  res.render('public/terms', { title: 'Terms & Order Policy | Contractor Print Supply', canonical: res.locals.baseUrl + '/terms', description: 'Terms and order policy for Contractor Print Supply print orders.' });
});

// Optional custom site logo uploaded in Settings (raster only; served with hardened headers)
router.get('/site-logo/:id', async (req, res, next) => {
  try {
    const id = String(req.params.id);
    if (!/^\d{1,12}$/.test(id) || String(res.locals.settings.site_logo_file_id) !== id) return next();
    const f = await db.one(`SELECT * FROM files WHERE id = $1 AND kind = 'site_asset'`, [id]);
    if (!f) return next();
    await files.sendFile(res, f, { inline: true });
  } catch (e) { next(e); }
});

router.get('/robots.txt', (req, res) => {
  res.type('text/plain').set('Cache-Control', 'public, max-age=3600').send(
    `User-agent: *\nDisallow: /admin\nDisallow: /proof/\nDisallow: /order/\nDisallow: /webhooks/\n\nSitemap: ${res.locals.baseUrl}/sitemap.xml\n`
  );
});

router.get('/sitemap.xml', (req, res) => {
  const base = res.locals.baseUrl;
  const urls = ['/', '/privacy', '/terms'];
  res.type('application/xml').set('Cache-Control', 'public, max-age=3600').send(
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.map((u) => `  <url><loc>${base}${u}</loc></url>`).join('\n')}\n</urlset>\n`
  );
});

module.exports = router;
