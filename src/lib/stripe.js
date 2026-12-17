'use strict';
// Optional Stripe integration (no SDK): creates Payment Links for an order's confirmed total and
// records payments from verified webhooks. Card data never touches this application.
const crypto = require('crypto');
const config = require('../config');

const API = 'https://api.stripe.com/v1';

function form(params, prefix = '', out = new URLSearchParams()) {
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === 'object') form(v, key, out);
    else out.append(key, String(v));
  }
  return out;
}

async function call(method, path, params) {
  if (!config.stripeConfigured()) throw new Error('Stripe is not configured');
  const r = await fetch(API + path, {
    method,
    headers: {
      Authorization: `Bearer ${config.stripe.secretKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Stripe-Version': '2024-06-20',
    },
    body: method === 'GET' ? undefined : form(params || {}).toString(),
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Stripe error ${r.status}: ${(body.error && body.error.message) || 'unknown error'}`);
  return body;
}

// lines: [{ name, amount_cents }]
async function createPaymentLink(order, lines) {
  const lineItems = {};
  let i = 0;
  for (const line of lines) {
    if (!line.amount_cents || line.amount_cents <= 0) continue;
    const price = await call('POST', '/prices', {
      currency: 'usd', unit_amount: line.amount_cents,
      product_data: { name: line.name.slice(0, 250) },
      metadata: { order_id: order.id, request_number: order.request_number },
    });
    lineItems[i++] = { price: price.id, quantity: 1 };
  }
  if (!i) throw new Error('Nothing to charge: set the order price first.');
  const link = await call('POST', '/payment_links', {
    line_items: lineItems,
    metadata: { order_id: order.id, request_number: order.request_number },
    payment_intent_data: { metadata: { order_id: order.id, request_number: order.request_number }, description: `Contractor Print Supply ${order.request_number}` },
    after_completion: { type: 'hosted_confirmation', hosted_confirmation: { custom_message: 'Thank you! Your payment was received and your order is moving into production.' } },
  });
  return { id: link.id, url: link.url };
}

async function deactivatePaymentLink(id) {
  return call('POST', `/payment_links/${encodeURIComponent(id)}`, { active: false });
}

// Look up the processing fee for a completed checkout session (best effort).
async function feeForPaymentIntent(paymentIntentId) {
  const pi = await call('GET', `/payment_intents/${encodeURIComponent(paymentIntentId)}?expand[]=latest_charge.balance_transaction`);
  const bt = pi.latest_charge && pi.latest_charge.balance_transaction;
  return bt && typeof bt.fee === 'number' ? bt.fee : null;
}

// Verify the Stripe-Signature header (v1 scheme, 5 minute tolerance).
function verifyWebhook(rawBody, header, secret = config.stripe.webhookSecret, toleranceSec = 300) {
  if (!secret) throw new Error('STRIPE_WEBHOOK_SECRET is not set');
  const parts = String(header || '').split(',').map((p) => p.split('='));
  const t = (parts.find(([k]) => k === 't') || [])[1];
  const sigs = parts.filter(([k]) => k === 'v1').map(([, s]) => s);
  if (!t || !sigs.length) throw new Error('Invalid signature header');
  const expected = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  const ok = sigs.some((s) => s.length === expected.length && crypto.timingSafeEqual(Buffer.from(s), Buffer.from(expected)));
  if (!ok) throw new Error('Signature mismatch');
  if (Math.abs(Date.now() / 1000 - Number(t)) > toleranceSec) throw new Error('Timestamp outside tolerance');
  return JSON.parse(rawBody);
}

module.exports = { createPaymentLink, deactivatePaymentLink, feeForPaymentIntent, verifyWebhook };
