'use strict';
// Stripe webhook: records payments made through Stripe Payment Links. Signature-verified & idempotent.
const express = require('express');
const config = require('../config');
const db = require('../db/pool');
const logger = require('../lib/logger');
const stripe = require('../lib/stripe');
const O = require('../lib/orders');
const email = require('../lib/email');
const notify = require('../lib/notify');
const money = require('../lib/money');

const router = express.Router();

router.post('/', express.raw({ type: '*/*', limit: '1mb' }), async (req, res) => {
  if (!config.stripe.webhookSecret) return res.status(404).end();
  let event;
  try {
    event = stripe.verifyWebhook(req.body.toString('utf8'), req.get('stripe-signature'));
  } catch (err) {
    logger.warn('stripe webhook rejected', { reason: err.message });
    return res.status(400).send('Invalid signature');
  }
  try {
    if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
      const s = event.data.object;
      if (s.payment_status !== 'paid') return res.json({ received: true, ignored: 'not paid' });
      let order = null;
      const metaId = s.metadata && s.metadata.order_id;
      if (metaId && /^\d+$/.test(metaId)) order = await db.one('SELECT * FROM orders WHERE id = $1', [metaId]);
      if (!order && s.payment_link) order = await db.one('SELECT * FROM orders WHERE stripe_payment_link_id = $1', [s.payment_link]);
      if (!order) { logger.warn('stripe payment for unknown order', { session: s.id }); return res.json({ received: true, ignored: 'unknown order' }); }
      const amount = Number(s.amount_total);
      const inserted = await db.tx(async (c) => {
        const r = await c.query(`INSERT INTO payments (order_id, kind, amount_cents, method, reference, external_id) VALUES ($1,'payment',$2,'stripe',$3,$4) ON CONFLICT (external_id) DO NOTHING RETURNING id`,
          [order.id, amount, s.payment_intent || s.id, s.id]);
        if (!r.rowCount) return false;
        await O.logActivity(c, order.id, { type: 'payment', actor: 'customer', message: `Payment received via Stripe: ${money.formatCents(amount)}` });
        const fresh = (await c.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [order.id])).rows[0];
        const payments = (await c.query('SELECT * FROM payments WHERE order_id = $1', [order.id])).rows;
        const status = O.autoPaymentStatus(fresh, payments);
        await O.setPaymentStatus(c, fresh, status, null, 'Stripe');
        if (status === 'paid' && ['proof_approved', 'awaiting_payment'].includes(fresh.status)) await O.setStatus(c, fresh, 'paid', null, 'Stripe payment');
        return true;
      });
      if (inserted) {
        if (s.payment_intent) {
          notify.track((async () => {
            const fee = await stripe.feeForPaymentIntent(s.payment_intent);
            if (fee) {
              await db.query(`INSERT INTO order_expenses (order_id, category, description, amount_cents) VALUES ($1,'payment_processing','Stripe processing fee',$2)`, [order.id, fee]);
            }
          })());
        }
        const fresh = await db.one('SELECT * FROM orders WHERE id = $1', [order.id]);
        notify.track(email.sendCustomerTemplate('payment_received', fresh, { dedupeKey: `payment_received:stripe:${s.id}`, extra: { amount_paid: money.formatCents(amount) } }));
      }
    }
    res.json({ received: true });
  } catch (err) {
    logger.error('stripe webhook handling failed', { err });
    res.status(500).send('Webhook handling failed');
  }
});

module.exports = router;
