'use strict';
// Fire-and-forget notifications that run AFTER the order is safely committed.
// Failures are logged in email_notifications and never affect the saved request.
const logger = require('./logger');
const email = require('./email');

const pending = new Set();

function track(promise) {
  const p = promise.catch((err) => logger.error('notification error', { err })).finally(() => pending.delete(p));
  pending.add(p);
  return p;
}

function newOrder(order) {
  return track((async () => {
    await email.adminNewOrderEmail(order);
    if (order.email) await email.sendCustomerTemplate('order_received', order);
  })());
}

// Used by tests and graceful shutdown.
async function flush() {
  while (pending.size) await Promise.all([...pending]);
}

module.exports = { newOrder, track, flush };
