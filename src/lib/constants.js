'use strict';

const ORDER_STATUSES = [
  { key: 'new', label: 'New Request' },
  { key: 'contacted', label: 'Contacted' },
  { key: 'awaiting_info', label: 'Awaiting Information' },
  { key: 'designing', label: 'Designing' },
  { key: 'proof_sent', label: 'Proof Sent' },
  { key: 'revision_requested', label: 'Revision Requested' },
  { key: 'proof_approved', label: 'Proof Approved' },
  { key: 'awaiting_payment', label: 'Awaiting Payment' },
  { key: 'paid', label: 'Paid' },
  { key: 'in_production', label: 'In Production' },
  { key: 'shipped', label: 'Shipped' },
  { key: 'completed', label: 'Completed' },
  { key: 'cancelled', label: 'Cancelled' },
];
const STATUS_LABELS = Object.fromEntries(ORDER_STATUSES.map((s) => [s.key, s.label]));

const PAYMENT_STATUSES = [
  { key: 'unpaid', label: 'Unpaid' },
  { key: 'partially_paid', label: 'Partially Paid' },
  { key: 'paid', label: 'Paid' },
  { key: 'refunded', label: 'Refunded' },
];
const PAYMENT_LABELS = Object.fromEntries(PAYMENT_STATUSES.map((s) => [s.key, s.label]));

const EXPENSE_CATEGORIES = [
  { key: 'supplier_printing', label: 'Supplier printing cost' },
  { key: 'supplier_shipping', label: 'Supplier / additional shipping cost' },
  { key: 'design', label: 'Design expense' },
  { key: 'payment_processing', label: 'Payment processing fee' },
  { key: 'other', label: 'Other direct order expense' },
];
const EXPENSE_LABELS = Object.fromEntries(EXPENSE_CATEGORIES.map((s) => [s.key, s.label]));

const PAYMENT_METHODS = [
  { key: 'card', label: 'Card (payment link / invoice)' },
  { key: 'stripe', label: 'Stripe' },
  { key: 'ach', label: 'ACH / bank transfer' },
  { key: 'check', label: 'Check' },
  { key: 'cash', label: 'Cash' },
  { key: 'zelle', label: 'Zelle / Venmo / other app' },
  { key: 'other', label: 'Other' },
];
const PAYMENT_METHOD_LABELS = Object.fromEntries(PAYMENT_METHODS.map((s) => [s.key, s.label]));

// Statuses that are "closed" for the purpose of active order counts.
const CLOSED_STATUSES = ['completed', 'cancelled'];

const US_STATES = ['AL', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'DC', 'FL', 'GA', 'ID', 'IL', 'IN', 'IA', 'KS', 'KY', 'LA', 'ME', 'MD', 'MA', 'MI', 'MN', 'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ', 'NM', 'NY', 'NC', 'ND', 'OH', 'OK', 'OR', 'PA', 'RI', 'SC', 'SD', 'TN', 'TX', 'UT', 'VT', 'VA', 'WA', 'WV', 'WI', 'WY', 'AK', 'HI'];

module.exports = {
  ORDER_STATUSES, STATUS_LABELS, PAYMENT_STATUSES, PAYMENT_LABELS,
  EXPENSE_CATEGORIES, EXPENSE_LABELS, PAYMENT_METHODS, PAYMENT_METHOD_LABELS,
  CLOSED_STATUSES, US_STATES,
};
