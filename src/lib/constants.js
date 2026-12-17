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

const PROSPECT_STAGES = [
  { key: 'new', label: 'New Prospect' },
  { key: 'ready', label: 'Ready for Outreach' },
  { key: 'contacted', label: 'Contacted' },
  { key: 'replied', label: 'Replied' },
  { key: 'interested', label: 'Interested' },
  { key: 'quote_requested', label: 'Quote Requested' },
  { key: 'order_requested', label: 'Order Requested' },
  { key: 'customer', label: 'Customer' },
  { key: 'not_interested', label: 'Not Interested' },
  { key: 'do_not_contact', label: 'Do Not Contact' },
];
const STAGE_LABELS = Object.fromEntries(PROSPECT_STAGES.map((s) => [s.key, s.label]));
const STAGE_ORDER = Object.fromEntries(PROSPECT_STAGES.map((s, i) => [s.key, i]));
// Stages after which automated outreach must never be sent.
const NO_OUTREACH_STAGES = ['replied', 'interested', 'quote_requested', 'order_requested', 'customer', 'not_interested', 'do_not_contact'];

const DEFAULT_INDUSTRIES = [
  'Tree services', 'Roofing', 'Landscaping', 'Lawn care', 'Excavation', 'Pressure washing', 'Concrete', 'Fencing',
  'Plumbing', 'Electrical', 'HVAC', 'Painting', 'General contractors', 'Garage door services', 'Other',
];

const SUPPRESSION_REASONS = {
  unsubscribe: 'Unsubscribed', bounce: 'Hard bounce', complaint: 'Spam complaint', manual: 'Added manually',
  do_not_contact: 'Do not contact', reply_opt_out: 'Asked not to be contacted (reply)',
};

const ACCOUNT_PURPOSES = {
  transactional: 'Transactional (order & customer emails)',
  outreach: 'Outreach (prospecting campaigns)',
  general: 'General (everyday correspondence)',
};

const CAMPAIGN_STATUS_LABELS = { draft: 'Draft', active: 'Active', paused: 'Paused', completed: 'Completed', archived: 'Archived' };

module.exports = {
  PROSPECT_STAGES, STAGE_LABELS, STAGE_ORDER, NO_OUTREACH_STAGES, DEFAULT_INDUSTRIES, SUPPRESSION_REASONS,
  ACCOUNT_PURPOSES, CAMPAIGN_STATUS_LABELS,
  ORDER_STATUSES, STATUS_LABELS, PAYMENT_STATUSES, PAYMENT_LABELS,
  EXPENSE_CATEGORIES, EXPENSE_LABELS, PAYMENT_METHODS, PAYMENT_METHOD_LABELS,
  CLOSED_STATUSES, US_STATES,
};
