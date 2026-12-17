'use strict';
// Customer-facing proof approval. Access is by an unguessable, revocable token only.
// Shows no internal costs, supplier info, or private contact details.
const express = require('express');
const { rateLimit } = require('express-rate-limit');
const config = require('../config');
const db = require('../db/pool');
const logger = require('../lib/logger');
const security = require('../lib/security');
const files = require('../lib/files');
const proofs = require('../lib/proofs');
const v = require('../lib/validate');
const { logActivity, setStatus } = require('../lib/orders');
const email = require('../lib/email');
const notify = require('../lib/notify');
const { getSettings } = require('../lib/settings');

const router = express.Router();

router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  res.set('X-Robots-Tag', 'noindex, nofollow');
  res.set('Referrer-Policy', 'no-referrer');
  res.locals.noindex = true;
  next();
});

const limiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 60, standardHeaders: 'draft-7', legacyHeaders: false, skip: () => config.isTest && !process.env.TEST_RATE_LIMIT });
router.use(limiter);

function invalid(res) {
  res.status(404).render('public/error', { title: 'Link not available', status: 404, message: 'This proof link is invalid or is no longer active. Please contact us and we will send you a new link.' });
}

async function load(token) {
  const link = await proofs.findByToken(token);
  if (!link) return null;
  const order = await db.one(`SELECT id, request_number, business_name, contact_name, email, status, package_snapshot, quoted_price_cents, selling_price_cents,
      shipping_charge_cents, sales_tax_cents, payment_url, payment_status, payment_instructions FROM orders WHERE id = $1 AND archived_at IS NULL`, [link.order_id]);
  if (!order) return null;
  return { link, order };
}

router.get('/:token', async (req, res, next) => {
  try {
    const ctx = await load(req.params.token);
    if (!ctx) return invalid(res);
    const { link, order } = ctx;
    await db.query('UPDATE proof_links SET view_count = view_count + 1, last_viewed_at = now() WHERE id = $1', [link.id]);
    const all = await proofs.proofsForOrder(order.id);
    const current = all.find((p) => p.status !== 'superseded') || null;
    const price = order.selling_price_cents ?? order.quoted_price_cents;
    const totals = price === null ? null : {
      price, shipping: Number(order.shipping_charge_cents), tax: Number(order.sales_tax_cents),
      total: Number(price) + Number(order.shipping_charge_cents) + Number(order.sales_tax_cents),
    };
    res.render('public/proof', {
      title: `Design proof ${order.request_number} | Contractor Print Supply`,
      order, current, token: req.params.token, totals, attestation: proofs.ATTESTATION,
      formToken: current ? security.issueFormToken(`proof-${current.id}`) : '',
      errors: {}, values: {},
      approvedFlash: req.query.d === 'approved', changesFlash: req.query.d === 'changes',
    });
  } catch (e) { next(e); }
});

router.get('/:token/file/:fileId', async (req, res, next) => {
  try {
    const ctx = await load(req.params.token);
    if (!ctx) return invalid(res);
    if (!/^\d{1,12}$/.test(req.params.fileId)) return invalid(res);
    const f = await db.one(
      `SELECT f.* FROM files f JOIN design_proof_files pf ON pf.file_id = f.id JOIN design_proofs p ON p.id = pf.proof_id
       WHERE f.id = $1 AND p.order_id = $2 AND f.kind = 'proof'`, [req.params.fileId, ctx.order.id]);
    if (!f) return invalid(res);
    await files.sendFile(res, f, { inline: req.query.download !== '1', trustedPdf: true });
  } catch (e) { next(e); }
});

router.post('/:token/decision', async (req, res, next) => {
  try {
    const ctx = await load(req.params.token);
    if (!ctx) return invalid(res);
    const { link, order } = ctx;
    const proofId = v.intOr(req.body.proof_id, 0);
    const proof = await db.one('SELECT * FROM design_proofs WHERE id = $1 AND order_id = $2', [proofId, order.id]);
    if (!proof) return invalid(res);
    const back = () => res.redirect(303, `/proof/${req.params.token}`);
    if (proof.status !== 'pending') return back(); // already decided or superseded by a newer version
    const tok = security.verifyFormToken(req.body.form_token, `proof-${proof.id}`, { maxAgeMs: 7 * 24 * 3600 * 1000 });
    if (!tok.ok) return back();

    const decision = req.body.decision === 'approve' ? 'approved' : req.body.decision === 'changes' ? 'changes_requested' : null;
    const comments = v.str(req.body.comments, 3000);
    const signer = v.oneLine(req.body.signer_name, 100);
    const errors = {};
    if (!decision) errors.form = 'Choose Approve Design or Request Changes.';
    if (decision === 'approved' && !v.bool(req.body.attest)) errors.attest = 'Please check the box to confirm you reviewed the artwork.';
    if (decision === 'changes_requested' && comments.length < 3) errors.comments = 'Tell us what you would like changed.';
    if (Object.keys(errors).length) {
      const all = await proofs.proofsForOrder(order.id);
      const price = order.selling_price_cents ?? order.quoted_price_cents;
      return res.status(422).render('public/proof', {
        title: `Design proof ${order.request_number} | Contractor Print Supply`, order, current: all.find((p) => p.id === proof.id), token: req.params.token,
        totals: price === null ? null : { price, shipping: Number(order.shipping_charge_cents), tax: Number(order.sales_tax_cents), total: Number(price) + Number(order.shipping_charge_cents) + Number(order.sales_tax_cents) },
        attestation: proofs.ATTESTATION, formToken: security.issueFormToken(`proof-${proof.id}`), errors, values: { comments, signer_name: signer, decision: req.body.decision }, approvedFlash: false, changesFlash: false,
      });
    }

    const recorded = await db.tx(async (c) => {
      const locked = (await c.query('SELECT * FROM design_proofs WHERE id = $1 FOR UPDATE', [proof.id])).rows[0];
      if (locked.status !== 'pending') return false;
      await c.query(
        `INSERT INTO proof_approvals (proof_id, order_id, proof_link_id, decision, proof_version, signer_name, comments, attestation, ip_address, user_agent)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [proof.id, order.id, link.id, decision, proof.version, signer, comments, decision === 'approved' ? proofs.ATTESTATION : '', req.ip || '', String(req.get('user-agent') || '').slice(0, 300)]
      );
      await c.query('UPDATE design_proofs SET status = $2, decided_at = now() WHERE id = $1', [proof.id, decision]);
      await logActivity(c, order.id, {
        type: 'proof_decision', actor: 'customer',
        message: decision === 'approved'
          ? `Customer APPROVED proof v${proof.version} (${proof.label})${signer ? ` — signed “${signer}”` : ''}${comments ? `: “${comments}”` : ''}`
          : `Customer requested changes to proof v${proof.version} (${proof.label})${signer ? ` — ${signer}` : ''}: “${comments}”`,
        data: { proof_id: proof.id, version: proof.version, decision },
      });
      const fresh = (await c.query('SELECT * FROM orders WHERE id = $1', [order.id])).rows[0];
      if (decision === 'approved') {
        await c.query('UPDATE orders SET proof_approved_at = now() WHERE id = $1', [order.id]);
        if (['new', 'contacted', 'awaiting_info', 'designing', 'proof_sent', 'revision_requested'].includes(fresh.status)) await setStatus(c, fresh, 'proof_approved', null, 'customer approved the proof');
      } else if (['new', 'contacted', 'awaiting_info', 'designing', 'proof_sent', 'proof_approved'].includes(fresh.status)) {
        await setStatus(c, fresh, 'revision_requested', null, 'customer requested changes');
      }
      return true;
    });
    if (recorded) {
      logger.info('proof decision recorded', { order: order.request_number, version: proof.version, decision });
      notify.track(adminDecisionEmail(order, proof, decision, comments, signer));
    }
    res.redirect(303, `/proof/${req.params.token}?d=${decision === 'approved' ? 'approved' : 'changes'}`);
  } catch (e) { next(e); }
});

async function adminDecisionEmail(order, proof, decision, comments, signer) {
  const settings = await getSettings();
  const recipients = (settings.notification_recipients || []).filter(v.isEmail);
  if (!recipients.length && v.isEmail(settings.business_email || '')) recipients.push(settings.business_email);
  const base = (config.baseUrl || settings.website_url || '').replace(/\/+$/, '');
  const verb = decision === 'approved' ? 'approved' : 'requested changes to';
  const text = `${order.business_name} ${verb} proof v${proof.version} (${proof.label}) for ${order.request_number}.${signer ? `\nName: ${signer}` : ''}${comments ? `\n\nComments:\n${comments}` : ''}\n\nOpen in admin: ${base}/admin/orders/${order.id}`;
  for (const to of recipients) {
    await email.sendLogged({
      orderId: order.id, template: 'admin_proof_decision', dedupeKey: `admin_proof_decision:${proof.id}:${to}`, to,
      subject: `Proof ${decision === 'approved' ? 'approved' : 'changes requested'} — ${order.business_name}`.replace(/[\r\n]+/g, ' '),
      text, html: email.renderHtml(text, settings, base),
    });
  }
}

module.exports = router;
