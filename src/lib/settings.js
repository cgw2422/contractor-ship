'use strict';
// Business settings: defaults merged with values stored in the `settings` table.
// Nothing fake is published: contact details default to empty and are hidden until configured.
const db = require('../db/pool');

const DEFAULT_FAQ = [
  { q: 'Do I need to have a design ready?', a: "No. Basic professional design is included with our print packages. You can provide your logo, business information, and any preferences, and we'll take care of the rest." },
  { q: 'Can I see my design before it\'s printed?', a: "Yes. You'll receive a digital proof to approve before your order goes into production." },
  { q: 'When do I pay?', a: 'After your order details are confirmed and your design proof is approved. Payment is required before production begins.' },
  { q: "What if I don't have a logo?", a: "You can still submit an order request. We'll discuss your options with you." },
  { q: 'How long does delivery take?', a: "Production and shipping times depend on the products ordered and when the artwork is approved. We'll provide an estimated timeline when confirming your order." },
  { q: 'Do you ship nationwide?', a: 'We offer shipping to the contiguous United States. Contact us for other destinations.' },
  { q: "Can I order something that isn't listed?", a: 'Absolutely. Select Something Else on the order form and tell us what you need.' },
  { q: 'Do you distribute door hangers?', a: 'Our standard packages include design, printing, and delivery to you. Physical distribution is not included.' },
];

// Customer-facing email templates. Placeholders: {{first_name}} {{contact_name}} {{business_name}}
// {{request_number}} {{package_name}} {{proof_link}} {{payment_link}} {{tracking_link}}
// {{tracking_number}} {{carrier}} {{amount_due}} {{amount_paid}} {{business_phone}} {{business_email}}
// {{payment_instructions}} {{order_total_lines}}
const DEFAULT_EMAIL_TEMPLATES = {
  order_received: {
    label: 'Order request received',
    subject: 'We received your print request — {{request_number}}',
    body: "Hi {{first_name}},\n\nThanks for choosing Contractor Print Supply. We received your request for {{package_name}} (request {{request_number}}).\n\nWe'll review your information and get in touch to confirm your order and discuss your design. Your artwork will be sent to you for approval before anything is printed.\n\nNo payment is needed yet.",
  },
  proof_ready: {
    label: 'Design proof ready',
    subject: 'Your design proof is ready — {{request_number}}',
    body: 'Hi {{first_name}},\n\nYour design is ready! Please review it and either approve it or request changes here:\n\n{{proof_link}}\n\nPlease check spelling, phone numbers, and other contact details carefully.',
  },
  order_confirmed: {
    label: 'Order confirmed',
    subject: 'Your order is confirmed — {{request_number}}',
    body: "Hi {{first_name}},\n\nYour order for {{package_name}} is confirmed.\n\n{{order_total_lines}}\n\nWe'll keep you posted as your design comes together.",
  },
  payment_requested: {
    label: 'Payment requested',
    subject: 'Payment for your print order — {{request_number}}',
    body: "Hi {{first_name}},\n\nYour design is approved and we're ready to move your order into production.\n\n{{order_total_lines}}\n\nYou can pay here: {{payment_link}}\n\n{{payment_instructions}}",
  },
  payment_received: {
    label: 'Payment received',
    subject: 'Payment received — thank you! ({{request_number}})',
    body: "Hi {{first_name}},\n\nWe received your payment of {{amount_paid}}. Thank you! Your order is moving into production and we'll send tracking information when it ships.",
  },
  order_shipped: {
    label: 'Order shipped',
    subject: 'Your print order has shipped — {{request_number}}',
    body: 'Hi {{first_name}},\n\nYour print order is on its way!\n\nCarrier: {{carrier}}\nTracking number: {{tracking_number}}\nTrack it here: {{tracking_link}}\n\nThanks for your business.',
  },
};

// Prepared text messages (copied by staff; never sent automatically).
const DEFAULT_SMS_TEMPLATES = {
  follow_up: { label: 'Order follow-up', body: "Hey {{first_name}}, thanks for submitting your print request with Contractor Print Supply. I'm reviewing everything now and will be in touch shortly with the next steps." },
  proof_ready: { label: 'Proof ready', body: 'Hey {{first_name}}, your design is ready! You can review and approve it here: {{proof_link}}' },
  payment: { label: 'Payment', body: "Your design is approved and we're ready to move your order into production. Here's your payment link: {{payment_link}}" },
  shipped: { label: 'Shipped', body: 'Your print order is on its way! You can track it here: {{tracking_link}}' },
};

const DEFAULTS = {
  business_name: 'Contractor Print Supply',
  tagline: 'Built for the trades. Printed for your business.',
  business_email: '',        // internal/business email
  business_phone: '',        // internal/business phone
  public_email: '',          // shown publicly when set
  public_phone: '',          // shown publicly when set
  public_phone_texts: true,  // phone accepts text messages
  website_url: '',           // canonical URL (overrides BASE_URL env when set)
  mailing_address: '',
  show_mailing_address: false,
  notification_recipients: [], // admin notification emails
  social: { facebook: '', instagram: '', google: '', linkedin: '', youtube: '' },
  shipping_info: 'Standard shipping to eligible addresses in the contiguous United States is included with our print packages. Any exceptional shipping costs are confirmed with you before payment.',
  faq: DEFAULT_FAQ,
  annual_profit_goal_cents: 10000000, // $100,000
  default_payment_instructions: 'Payment is due before your order goes into production. Reply to this message with any questions.',
  email_templates: DEFAULT_EMAIL_TEMPLATES,
  sms_templates: DEFAULT_SMS_TEMPLATES,
  site_logo_file_id: null,
  legal_reviewed: false,     // owner confirmed the draft privacy policy & terms were reviewed
  email_signature: 'Contractor Print Supply',

  // ---- Outreach & compliance ----
  outreach_legal_name: '',            // legal sender name for commercial email (defaults to business_name)
  outreach_identification: 'This is a commercial message from Contractor Print Supply.',
  outreach_global_pause: false,       // emergency stop for all automated outreach
  outreach_track_opens: false,        // optional; disabled by default
  outreach_track_clicks: false,       // optional; disabled by default
  outreach_detect_opt_out: true,      // replies like "remove me" add the sender to the suppression list
  prospect_industries: require('./constants').DEFAULT_INDUSTRIES,
  lead_sources: ['Google Maps', 'Facebook', 'Referral', 'Jobsite sign', 'Website', 'Trade show', 'CSV import', 'Other'],
  daily_goals: { prospects_added: 50, initial_contacts: 25, conversations: 5, gross_profit_cents: 40000 },
};

let cache = null;
let cacheAt = 0;
const TTL_MS = 30 * 1000;

function mergeDefaults(stored) {
  const out = JSON.parse(JSON.stringify(DEFAULTS));
  for (const [k, v] of Object.entries(stored)) {
    if (!(k in DEFAULTS)) continue;
    if (k === 'email_templates' || k === 'sms_templates') {
      for (const [tk, tv] of Object.entries(v || {})) {
        if (out[k][tk]) out[k][tk] = { ...out[k][tk], ...tv };
      }
    } else if (k === 'daily_goals') {
      out.daily_goals = { ...out.daily_goals, ...(v || {}) };
    } else if (k === 'social') {
      out.social = { ...out.social, ...(v || {}) };
    } else {
      out[k] = v;
    }
  }
  return out;
}

async function getSettings({ fresh = false } = {}) {
  if (!fresh && cache && Date.now() - cacheAt < TTL_MS) return cache;
  const rows = await db.many('SELECT key, value FROM settings');
  const stored = {};
  for (const r of rows) stored[r.key] = r.value;
  cache = mergeDefaults(stored);
  cacheAt = Date.now();
  return cache;
}

async function saveSettings(patch, adminId) {
  await db.tx(async (c) => {
    for (const [k, v] of Object.entries(patch)) {
      if (!(k in DEFAULTS)) throw new Error(`Unknown setting ${k}`);
      await c.query(
        `INSERT INTO settings (key, value, updated_at, updated_by) VALUES ($1, $2, now(), $3)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = EXCLUDED.updated_by`,
        [k, JSON.stringify(v), adminId || null]
      );
    }
  });
  cache = null;
}

function clearCache() { cache = null; }

module.exports = { getSettings, saveSettings, clearCache, DEFAULTS, DEFAULT_FAQ, DEFAULT_EMAIL_TEMPLATES, DEFAULT_SMS_TEMPLATES };
