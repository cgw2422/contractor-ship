'use strict';
// Prospects (sales leads), pipeline stages, prospect → customer conversion, order attribution and CSV import.
const db = require('../db/pool');
const v = require('./validate');
const { STAGE_LABELS, STAGE_ORDER, US_STATES } = require('./constants');
const compliance = require('./mail/compliance');

function cleanTags(input) {
  const arr = Array.isArray(input) ? input : String(input || '').split(/[,;\n]+/);
  return [...new Set(arr.map((t) => v.oneLine(t, 40).toLowerCase()).filter(Boolean))].slice(0, 20);
}

// "Key: value" lines <-> object
function parseCustomFields(text) {
  const out = {};
  for (const line of String(text || '').split('\n')) {
    const i = line.indexOf(':');
    if (i <= 0) continue;
    const k = v.oneLine(line.slice(0, i), 60); const val = v.oneLine(line.slice(i + 1), 500);
    if (k) out[k] = val;
  }
  return out;
}
function customFieldsText(obj) {
  return Object.entries(obj || {}).map(([k, val]) => `${k}: ${val}`).join('\n');
}

function normalizeInput(b) {
  const email = v.normalizeEmail(b.email || '');
  const state = v.oneLine(b.state, 30).toUpperCase();
  return {
    business_name: v.oneLine(b.business_name, 200),
    contact_name: v.oneLine(b.contact_name, 120),
    email,
    phone: v.isPhone(b.phone || '') ? v.formatPhone(b.phone) : v.oneLine(b.phone, 40),
    phone_norm: v.phoneDigits(b.phone || '').length === 10 ? v.phoneDigits(b.phone) : '',
    website: v.normalizeUrl(b.website || '') || v.oneLine(b.website, 300),
    facebook: v.normalizeUrl(b.facebook || '') || v.oneLine(b.facebook, 300),
    industry: v.oneLine(b.industry, 80),
    city: v.oneLine(b.city, 80),
    state: US_STATES.includes(state) ? state : state.slice(0, 30),
    zip: v.normalizeZip(b.zip || '') || v.oneLine(b.zip, 10),
    lead_source: v.oneLine(b.lead_source, 80),
    notes: v.str(b.notes, 5000),
    tags: cleanTags(b.tags),
    next_follow_up_at: v.isoDate(b.next_follow_up_at) || null,
  };
}

function validateInput(d) {
  const errors = {};
  if (!d.business_name) errors.business_name = 'Business name is required.';
  if (d.email && !v.isEmail(d.email)) errors.email = 'Enter a valid email address.';
  return errors;
}

/** Possible duplicates among prospects and customers (email, phone, or same business + ZIP/city). */
async function findDuplicates(c, d, excludeId = null) {
  const out = [];
  if (d.email) {
    for (const r of (await c.query('SELECT id, business_name FROM prospects WHERE email_norm = $1 AND id IS DISTINCT FROM $2 AND archived_at IS NULL', [d.email, excludeId])).rows) out.push({ type: 'prospect', id: r.id, name: r.business_name, by: 'email' });
  }
  if (d.phone_norm) {
    for (const r of (await c.query('SELECT id, business_name FROM prospects WHERE phone_norm = $1 AND id IS DISTINCT FROM $2 AND archived_at IS NULL', [d.phone_norm, excludeId])).rows) if (!out.some((x) => x.type === 'prospect' && x.id === r.id)) out.push({ type: 'prospect', id: r.id, name: r.business_name, by: 'phone' });
  }
  const bn = v.businessNorm(d.business_name);
  if (bn && (d.zip || d.city)) {
    for (const r of (await c.query(`SELECT id, business_name FROM prospects WHERE business_norm = $1 AND id IS DISTINCT FROM $2 AND archived_at IS NULL AND ((zip <> '' AND zip = $3) OR (city <> '' AND lower(city) = lower($4)))`, [bn, excludeId, d.zip || '-', d.city || '-'])).rows) {
      if (!out.some((x) => x.type === 'prospect' && x.id === r.id)) out.push({ type: 'prospect', id: r.id, name: r.business_name, by: 'business name' });
    }
  }
  if (d.email) for (const r of (await c.query('SELECT id, business_name FROM customers WHERE email_norm = $1 AND merged_into_id IS NULL', [d.email])).rows) out.push({ type: 'customer', id: r.id, name: r.business_name, by: 'email' });
  if (d.phone_norm) for (const r of (await c.query('SELECT id, business_name FROM customers WHERE phone_norm = $1 AND merged_into_id IS NULL', [d.phone_norm])).rows) if (!out.some((x) => x.type === 'customer' && x.id === r.id)) out.push({ type: 'customer', id: r.id, name: r.business_name, by: 'phone' });
  return out;
}

async function create(c, d, { adminId = null, importId = null, stage = 'new', customFields = {} } = {}) {
  const r = await c.query(
    `INSERT INTO prospects (business_name, contact_name, email, phone, phone_norm, business_norm, website, facebook, industry, city, state, zip,
       lead_source, notes, tags, next_follow_up_at, custom_fields, stage, import_id, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) RETURNING *`,
    [d.business_name, d.contact_name, d.email, d.phone, d.phone_norm, v.businessNorm(d.business_name), d.website, d.facebook, d.industry,
      d.city, d.state, d.zip, d.lead_source, d.notes, d.tags, d.next_follow_up_at, JSON.stringify(customFields), stage, importId, adminId]
  );
  const p = r.rows[0];
  await compliance.logProspect(c, p.id, importId ? 'import' : 'system', importId ? `Imported from CSV (import #${importId}).` : 'Prospect added.', { adminId });
  return p;
}

async function update(c, id, d, { adminId = null, customFields } = {}) {
  const r = await c.query(
    `UPDATE prospects SET business_name = $2, contact_name = $3, email = $4, phone = $5, phone_norm = $6, business_norm = $7, website = $8,
       facebook = $9, industry = $10, city = $11, state = $12, zip = $13, lead_source = $14, notes = $15, tags = $16, next_follow_up_at = $17,
       custom_fields = COALESCE($18, custom_fields), updated_at = now()
     WHERE id = $1 RETURNING *`,
    [id, d.business_name, d.contact_name, d.email, d.phone, d.phone_norm, v.businessNorm(d.business_name), d.website, d.facebook,
      d.industry, d.city, d.state, d.zip, d.lead_source, d.notes, d.tags, d.next_follow_up_at, customFields === undefined ? null : JSON.stringify(customFields)]
  );
  if (r.rows[0]) await compliance.logProspect(c, id, 'system', 'Details updated.', { adminId });
  return r.rows[0];
}

const STAGE_STOP_REASON = { replied: 'replied', interested: 'replied', quote_requested: 'order_requested', order_requested: 'order_requested', customer: 'customer', not_interested: 'not_interested', do_not_contact: 'do_not_contact' };

/** Change pipeline stage with side effects (stop outreach, suppress Do Not Contact, convert customers). */
async function setStage(c, prospectId, stage, { adminId = null, note = '' } = {}) {
  if (!STAGE_LABELS[stage]) throw new Error('Invalid stage');
  const p = (await c.query('SELECT * FROM prospects WHERE id = $1 FOR UPDATE', [prospectId])).rows[0];
  if (!p) throw new Error('Prospect not found');
  if (stage === 'customer') return convertToCustomer(c, p, { adminId });
  if (p.stage === stage) return p;
  await c.query(
    `UPDATE prospects SET stage = $2, stage_changed_at = now(), updated_at = now(),
       replied_at = CASE WHEN $2 IN ('replied','interested') THEN COALESCE(replied_at, now()) ELSE replied_at END,
       interested_at = CASE WHEN $2 IN ('interested','quote_requested','order_requested') THEN COALESCE(interested_at, now()) ELSE interested_at END,
       quote_requested_at = CASE WHEN $2 = 'quote_requested' THEN COALESCE(quote_requested_at, now()) ELSE quote_requested_at END
     WHERE id = $1`, [p.id, stage]
  );
  await compliance.logProspect(c, p.id, 'stage', `Stage changed from ${STAGE_LABELS[p.stage]} to ${STAGE_LABELS[stage]}${note ? ` — ${note}` : ''}`, { adminId, data: { from: p.stage, to: stage } });
  if (STAGE_STOP_REASON[stage]) await compliance.stopProspectOutreach(c, p.id, STAGE_STOP_REASON[stage], { adminId });
  if (stage === 'do_not_contact' && p.email && v.isEmail(p.email_norm)) {
    await compliance.suppress(c, { address: p.email_norm, reason: 'do_not_contact', source: 'pipeline', adminId });
  }
  return (await c.query('SELECT * FROM prospects WHERE id = $1', [p.id])).rows[0];
}

/** Link (or create) a customer record and move all communication history to it. */
async function convertToCustomer(c, p, { adminId = null, customerId = null } = {}) {
  let custId = customerId || p.customer_id;
  if (!custId) {
    const { findOrCreateCustomer } = require('./customers');
    const m = await findOrCreateCustomer(c, { business_name: p.business_name, contact_name: p.contact_name, email: p.email, phone: p.phone, website: p.website || p.facebook });
    custId = m.customerId;
  }
  await c.query(
    `UPDATE prospects SET customer_id = $2, stage = 'customer', stage_changed_at = CASE WHEN stage <> 'customer' THEN now() ELSE stage_changed_at END,
       converted_at = COALESCE(converted_at, now()), updated_at = now() WHERE id = $1`, [p.id, custId]
  );
  await linkHistoryToCustomer(c, p.id, custId);
  if (p.stage !== 'customer') await compliance.logProspect(c, p.id, 'stage', `Converted to customer #${custId}. Communication history is now on the customer profile.`, { adminId, data: { customer_id: custId } });
  await compliance.stopProspectOutreach(c, p.id, 'customer', { adminId });
  return (await c.query('SELECT * FROM prospects WHERE id = $1', [p.id])).rows[0];
}

async function linkHistoryToCustomer(c, prospectId, customerId) {
  await c.query('UPDATE email_threads SET customer_id = $2 WHERE prospect_id = $1 AND customer_id IS NULL', [prospectId, customerId]);
  await c.query('UPDATE email_messages SET customer_id = $2 WHERE prospect_id = $1 AND customer_id IS NULL', [prospectId, customerId]);
}

/**
 * Called when an order is created: if the buyer matches a prospect (email, then phone), attribute the
 * order (and the campaign that reached them) to that prospect, stop outreach and link history.
 */
async function attributeOrder(c, order) {
  const email = v.normalizeEmail(order.email || '');
  const phone = v.phoneDigits(order.phone || '');
  let p = null;
  if (email) p = (await c.query('SELECT * FROM prospects WHERE email_norm = $1 AND archived_at IS NULL ORDER BY id LIMIT 1 FOR UPDATE', [email])).rows[0];
  if (!p && phone.length === 10) p = (await c.query('SELECT * FROM prospects WHERE phone_norm = $1 AND archived_at IS NULL ORDER BY id LIMIT 1 FOR UPDATE', [phone])).rows[0];
  if (!p && order.customer_id) p = (await c.query('SELECT * FROM prospects WHERE customer_id = $1 AND archived_at IS NULL ORDER BY id LIMIT 1 FOR UPDATE', [order.customer_id])).rows[0];
  if (!p) return null;
  const camp = (await c.query(`SELECT campaign_id FROM campaign_enrollments WHERE prospect_id = $1 AND first_sent_at IS NOT NULL ORDER BY first_sent_at DESC LIMIT 1`, [p.id])).rows[0];
  await c.query('UPDATE orders SET prospect_id = $2, campaign_id = $3 WHERE id = $1', [order.id, p.id, camp ? camp.campaign_id : null]);
  const isQuote = Boolean(order.package_snapshot && order.package_snapshot.is_quote);
  const target = isQuote ? 'quote_requested' : 'order_requested';
  const fields = [p.id, order.customer_id || p.customer_id];
  await c.query(`UPDATE prospects SET customer_id = COALESCE(customer_id, $2), updated_at = now() WHERE id = $1`, fields);
  if (STAGE_ORDER[p.stage] < STAGE_ORDER[target] && p.stage !== 'customer') {
    await c.query(
      `UPDATE prospects SET stage = $2, stage_changed_at = now(), interested_at = COALESCE(interested_at, now()),
         quote_requested_at = CASE WHEN $2 = 'quote_requested' THEN COALESCE(quote_requested_at, now()) ELSE quote_requested_at END WHERE id = $1`, [p.id, target]
    );
  }
  if (order.customer_id || p.customer_id) await linkHistoryToCustomer(c, p.id, order.customer_id || p.customer_id);
  await compliance.logProspect(c, p.id, 'stage', `${isQuote ? 'Quote' : 'Order'} request ${order.request_number} received${camp ? ` (attributed to campaign #${camp.campaign_id})` : ''}.`, { data: { order_id: order.id } });
  await compliance.stopProspectOutreach(c, p.id, 'order_requested');
  return p.id;
}

/** Called when an order becomes fully paid: the prospect is now a customer. */
async function onOrderPaid(c, order) {
  const pid = order.prospect_id || (await c.query('SELECT prospect_id FROM orders WHERE id = $1', [order.id])).rows[0]?.prospect_id;
  if (!pid) return;
  const p = (await c.query('SELECT * FROM prospects WHERE id = $1 FOR UPDATE', [pid])).rows[0];
  if (p && p.stage !== 'customer') await convertToCustomer(c, p, { customerId: order.customer_id });
}

// ---------------------------------------------------------------------------
// CSV import
// ---------------------------------------------------------------------------
const IMPORT_FIELDS = [
  { key: 'business_name', label: 'Business name', guess: /^(business|company|business name|company name|name of business|organization|account)$/i },
  { key: 'contact_name', label: 'Owner / contact name', guess: /^(contact|owner|contact name|owner name|full name|name|person)$/i },
  { key: 'first_name', label: 'First name', guess: /^(first|first name|firstname|given name)$/i },
  { key: 'last_name', label: 'Last name', guess: /^(last|last name|lastname|surname|family name)$/i },
  { key: 'email', label: 'Email', guess: /^(e-?mail|email address|e-?mail 1|work email)$/i },
  { key: 'phone', label: 'Phone', guess: /^(phone|phone number|telephone|tel|mobile|cell|business phone)$/i },
  { key: 'website', label: 'Website', guess: /^(website|web|url|site|web site|domain)$/i },
  { key: 'facebook', label: 'Facebook page', guess: /^(facebook|fb|facebook page|facebook url)$/i },
  { key: 'industry', label: 'Industry', guess: /^(industry|category|trade|type|business type|niche)$/i },
  { key: 'city', label: 'City', guess: /^(city|town|locality)$/i },
  { key: 'state', label: 'State', guess: /^(state|st|province|region)$/i },
  { key: 'zip', label: 'ZIP code', guess: /^(zip|zip code|zipcode|postal|postal code|postcode)$/i },
  { key: 'lead_source', label: 'Lead source', guess: /^(source|lead source)$/i },
  { key: 'tags', label: 'Tags', guess: /^(tags?|labels?)$/i },
  { key: 'notes', label: 'Notes', guess: /^(notes?|comments?|description)$/i },
];
const MAX_IMPORT_ROWS = 5000;

function parseCsv(buffer) {
  const { parse } = require('csv-parse/sync');
  const text = buffer.toString('utf8');
  const records = parse(text, { bom: true, relax_column_count: true, skip_empty_lines: true, trim: true, relax_quotes: true });
  if (!records.length) throw new Error('The file is empty.');
  const headers = records[0].map((h, i) => v.oneLine(h, 80) || `Column ${i + 1}`);
  const rows = records.slice(1).filter((r) => r.some((x) => String(x || '').trim()));
  if (rows.length > MAX_IMPORT_ROWS) throw new Error(`Please import at most ${MAX_IMPORT_ROWS} rows at a time (this file has ${rows.length}).`);
  return { headers, rows: rows.map((r) => headers.map((_, i) => v.str(r[i] || '', 2000))) };
}

function guessMapping(headers) {
  const mapping = {};
  for (const f of IMPORT_FIELDS) {
    const idx = headers.findIndex((h) => f.guess.test(h.trim()));
    if (idx >= 0 && !Object.values(mapping).includes(idx)) mapping[f.key] = idx;
  }
  return mapping;
}

function rowToData(row, mapping, defaults) {
  const get = (k) => (mapping[k] !== undefined && mapping[k] !== null && mapping[k] !== '' ? row[Number(mapping[k])] || '' : '');
  let contact = get('contact_name');
  if (!contact) contact = [get('first_name'), get('last_name')].filter(Boolean).join(' ');
  let industry = get('industry') || defaults.industry || '';
  if (industry && defaults.industries) {
    const match = defaults.industries.find((x) => x.toLowerCase() === industry.toLowerCase());
    if (match) industry = match;
  }
  const d = normalizeInput({
    business_name: get('business_name'), contact_name: contact, email: get('email'), phone: get('phone'), website: get('website'),
    facebook: get('facebook'), industry, city: get('city'), state: get('state'), zip: get('zip'),
    lead_source: get('lead_source') || defaults.lead_source || 'CSV import', notes: get('notes'),
    tags: [...cleanTags(get('tags')), ...(defaults.tags || [])],
  });
  return { d, rawEmail: get('email') };
}

/** Validate every row: invalid, duplicate (in file / existing), suppressed, or valid. */
async function analyzeImport(c, imp, mapping, defaults) {
  const seenEmails = new Map(); const seenPhones = new Map();
  const results = [];
  for (let i = 0; i < imp.rows.length; i++) {
    const { d, rawEmail } = rowToData(imp.rows[i], mapping, defaults);
    const reasons = [];
    let status = 'valid'; let existing = null;
    if (!d.business_name) { status = 'invalid'; reasons.push('Missing business name'); }
    if (rawEmail && !v.isEmail(d.email)) { status = 'invalid'; reasons.push(`Invalid email format: "${rawEmail.slice(0, 80)}"`); }
    if (status === 'valid') {
      if (d.email && seenEmails.has(d.email)) { status = 'duplicate_file'; reasons.push(`Same email as row ${seenEmails.get(d.email) + 2}`); }
      else if (d.phone_norm && seenPhones.has(d.phone_norm)) { status = 'duplicate_file'; reasons.push(`Same phone as row ${seenPhones.get(d.phone_norm) + 2}`); }
    }
    if (status === 'valid' && d.email) {
      const s = await compliance.findSuppression(d.email, c);
      if (s) { status = 'suppressed'; reasons.push(`On the do-not-contact list (${s.reason.replace(/_/g, ' ')})`); }
    }
    if (status === 'valid') {
      const dups = await findDuplicates(c, d);
      const pDup = dups.find((x) => x.type === 'prospect');
      const cDup = dups.find((x) => x.type === 'customer');
      if (pDup) { status = 'duplicate'; existing = pDup.id; reasons.push(`Matches prospect #${pDup.id} (${pDup.name}) by ${pDup.by}`); }
      else if (cDup) { status = 'duplicate'; reasons.push(`Already a customer: #${cDup.id} (${cDup.name}) by ${cDup.by}`); }
    }
    if (d.email) seenEmails.set(d.email, seenEmails.has(d.email) ? seenEmails.get(d.email) : i);
    if (d.phone_norm) seenPhones.set(d.phone_norm, seenPhones.has(d.phone_norm) ? seenPhones.get(d.phone_norm) : i);
    if (status === 'valid' && !d.email) reasons.push('No email — can be called or texted, but not emailed');
    results.push({ row: i + 2, status, reasons, data: d, existing });
  }
  const counts = { valid: 0, invalid: 0, duplicate: 0, duplicate_file: 0, suppressed: 0 };
  for (const r of results) counts[r.status]++;
  return { results, counts };
}

/**
 * Commit an import. Never sends email. Suppressed contacts are imported as "Do Not Contact" only for
 * record-keeping when requested; by default they are skipped and reported.
 */
async function commitImport(impId, adminId) {
  return db.tx(async (c) => {
    const imp = (await c.query('SELECT * FROM prospect_imports WHERE id = $1 FOR UPDATE', [impId])).rows[0];
    if (!imp || imp.status !== 'pending') throw new Error('This import has already been completed or cancelled.');
    const defaults = { industry: imp.default_industry, tags: imp.tags, lead_source: imp.lead_source, industries: (await require('./settings').getSettings()).prospect_industries };
    const { results, counts } = await analyzeImport(c, imp, imp.mapping, defaults);
    let imported = 0; let updated = 0;
    const report = [];
    for (const r of results) {
      if (r.status === 'valid') { await create(c, r.data, { adminId, importId: imp.id }); imported++; continue; }
      if (r.status === 'duplicate' && imp.duplicate_mode === 'fill' && r.existing) {
        await c.query(
          `UPDATE prospects SET contact_name = CASE WHEN contact_name = '' THEN $2 ELSE contact_name END,
             email = CASE WHEN email = '' THEN $3 ELSE email END, phone = CASE WHEN phone = '' THEN $4 ELSE phone END,
             phone_norm = CASE WHEN phone_norm = '' THEN $5 ELSE phone_norm END, website = CASE WHEN website = '' THEN $6 ELSE website END,
             facebook = CASE WHEN facebook = '' THEN $7 ELSE facebook END, industry = CASE WHEN industry = '' THEN $8 ELSE industry END,
             city = CASE WHEN city = '' THEN $9 ELSE city END, state = CASE WHEN state = '' THEN $10 ELSE state END,
             zip = CASE WHEN zip = '' THEN $11 ELSE zip END, tags = (SELECT ARRAY(SELECT DISTINCT unnest(tags || $12::text[]))), updated_at = now()
           WHERE id = $1`,
          [r.existing, r.data.contact_name, r.data.email, r.data.phone, r.data.phone_norm, r.data.website, r.data.facebook, r.data.industry, r.data.city, r.data.state, r.data.zip, r.data.tags]
        );
        await compliance.logProspect(c, r.existing, 'import', `Blank fields filled from CSV import #${imp.id}.`, { adminId });
        updated++;
      }
      report.push({ row: r.row, status: r.status, reasons: r.reasons, business_name: r.data.business_name, email: r.data.email });
    }
    await c.query(
      `UPDATE prospect_imports SET status = 'completed', completed_at = now(), imported_count = $2, updated_count = $3, duplicate_count = $4,
         invalid_count = $5, suppressed_count = $6, report = $7, rows = '[]' WHERE id = $1`,
      [imp.id, imported, updated, counts.duplicate + counts.duplicate_file, counts.invalid, counts.suppressed, JSON.stringify(report)]
    );
    return { imported, updated, counts };
  });
}

module.exports = {
  cleanTags, parseCustomFields, customFieldsText, normalizeInput, validateInput, findDuplicates, create, update, setStage,
  convertToCustomer, linkHistoryToCustomer, attributeOrder, onOrderPaid, IMPORT_FIELDS, parseCsv, guessMapping, rowToData, analyzeImport, commitImport,
};
