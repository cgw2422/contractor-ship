'use strict';
// Customer matching & merging. Careful matching avoids duplicates; ambiguous cases are flagged
// for administrator review instead of being auto-merged.
const v = require('./validate');

function differentBusiness(a, b) {
  const na = v.businessNorm(a); const nb = v.businessNorm(b);
  if (!na || !nb) return false;
  return !(na === nb || na.includes(nb) || nb.includes(na));
}

// Returns { customerId, match, reviewReason }
async function findOrCreateCustomer(c, info) {
  const email = v.normalizeEmail(info.email || '');
  const phone = v.phoneDigits(info.phone || '');
  const bnorm = v.businessNorm(info.business_name);

  const byEmail = email
    ? (await c.query(`SELECT * FROM customers WHERE email_norm = $1 AND merged_into_id IS NULL ORDER BY id`, [email])).rows
    : [];
  const byPhone = phone.length >= 10
    ? (await c.query(`SELECT * FROM customers WHERE phone_norm = $1 AND merged_into_id IS NULL ORDER BY id`, [phone])).rows
    : [];

  let chosen = null; let match = 'new'; const reasons = [];
  if (byEmail.length) {
    chosen = byEmail[0]; match = 'email';
    if (byEmail.length > 1) reasons.push(`Email matches ${byEmail.length} customer records (#${byEmail.map((r) => r.id).join(', #')}).`);
    const otherPhone = byPhone.filter((r) => r.id !== chosen.id);
    if (otherPhone.length) reasons.push(`Phone number also matches customer #${otherPhone.map((r) => r.id).join(', #')}.`);
  } else if (byPhone.length) {
    chosen = byPhone[0]; match = 'phone';
    if (byPhone.length > 1) reasons.push(`Phone matches ${byPhone.length} customer records (#${byPhone.map((r) => r.id).join(', #')}).`);
  }

  if (chosen) {
    if (differentBusiness(chosen.business_name, info.business_name)) {
      reasons.push(`New request used business name "${info.business_name}" (record says "${chosen.business_name}").`);
    }
    // Fill in blanks only; never overwrite existing details automatically.
    await c.query(
      `UPDATE customers SET
         contact_name = CASE WHEN contact_name = '' THEN $2 ELSE contact_name END,
         email        = CASE WHEN email = '' THEN $3 ELSE email END,
         phone        = CASE WHEN phone = '' THEN $4 ELSE phone END,
         phone_norm   = CASE WHEN phone_norm = '' THEN $5 ELSE phone_norm END,
         website      = CASE WHEN website = '' THEN $6 ELSE website END,
         needs_review = needs_review OR $7,
         review_reason = CASE WHEN $7 THEN btrim(review_reason || E'\n' || $8) ELSE review_reason END,
         updated_at = now()
       WHERE id = $1`,
      [chosen.id, info.contact_name || '', email, info.phone ? v.formatPhone(info.phone) : '', phone,
        info.website || '', reasons.length > 0, reasons.join(' ')]
    );
    return { customerId: chosen.id, match: reasons.length ? 'review' : match, reviewReason: reasons.join(' ') };
  }

  // No contact match. Same business name? Create a new record but flag as a possible duplicate.
  if (bnorm) {
    const same = (await c.query(`SELECT id FROM customers WHERE business_norm = $1 AND merged_into_id IS NULL ORDER BY id LIMIT 5`, [bnorm])).rows;
    if (same.length) reasons.push(`Possible duplicate: same business name as customer #${same.map((r) => r.id).join(', #')} but different contact details.`);
  }
  const r = await c.query(
    `INSERT INTO customers (business_name, contact_name, email, phone, phone_norm, business_norm, website, needs_review, review_reason)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
    [info.business_name, info.contact_name || '', email, info.phone ? v.formatPhone(info.phone) : '', phone, bnorm,
      info.website || '', reasons.length > 0, reasons.join(' ')]
  );
  return { customerId: r.rows[0].id, match: reasons.length ? 'review' : 'new', reviewReason: reasons.join(' ') };
}

// Merge `sourceId` into `targetId`: moves orders, addresses & files. Source is kept (archived) for history.
async function mergeCustomers(c, sourceId, targetId) {
  if (sourceId === targetId) throw new Error('Cannot merge a customer into itself.');
  const src = (await c.query('SELECT * FROM customers WHERE id = $1 FOR UPDATE', [sourceId])).rows[0];
  const tgt = (await c.query('SELECT * FROM customers WHERE id = $1 FOR UPDATE', [targetId])).rows[0];
  if (!src || !tgt) throw new Error('Customer not found.');
  if (tgt.merged_into_id) throw new Error('Target customer was itself merged into another record.');
  await c.query('UPDATE orders SET customer_id = $2, updated_at = now() WHERE customer_id = $1', [sourceId, targetId]);
  await c.query('UPDATE customer_addresses SET customer_id = $2 WHERE customer_id = $1', [sourceId, targetId]);
  await c.query('UPDATE files SET customer_id = $2 WHERE customer_id = $1', [sourceId, targetId]);
  await c.query(
    `UPDATE customers SET
       contact_name = CASE WHEN contact_name = '' THEN $2 ELSE contact_name END,
       email = CASE WHEN email = '' THEN $3 ELSE email END,
       phone = CASE WHEN phone = '' THEN $4 ELSE phone END,
       phone_norm = CASE WHEN phone_norm = '' THEN $5 ELSE phone_norm END,
       website = CASE WHEN website = '' THEN $6 ELSE website END,
       notes = btrim(notes || CASE WHEN $7 <> '' THEN E'\n\n[Merged from #' || $8 || '] ' || $7 ELSE '' END),
       updated_at = now()
     WHERE id = $1`,
    [targetId, src.contact_name, src.email, src.phone, src.phone_norm, src.website, src.notes, String(sourceId)]
  );
  await c.query(
    `UPDATE customers SET merged_into_id = $2, archived_at = COALESCE(archived_at, now()), needs_review = FALSE, updated_at = now() WHERE id = $1`,
    [sourceId, targetId]
  );
  // Keep alternate contact info from the merged record visible
  const extra = [];
  if (src.email && src.email_norm !== tgt.email_norm && tgt.email) extra.push(`alt email ${src.email}`);
  if (src.phone_norm && src.phone_norm !== tgt.phone_norm && tgt.phone) extra.push(`alt phone ${src.phone}`);
  if (extra.length) {
    await c.query(`UPDATE customers SET notes = btrim(notes || E'\n' || $2) WHERE id = $1`, [targetId, `Merged record #${sourceId}: ${extra.join(', ')}`]);
  }
}

// Find likely duplicates of a customer for the review screen.
async function possibleDuplicates(c, cust) {
  const r = await c.query(
    `SELECT id, business_name, contact_name, email, phone FROM customers
     WHERE id <> $1 AND merged_into_id IS NULL AND (
       (email_norm <> '' AND email_norm = $2) OR
       (phone_norm <> '' AND phone_norm = $3) OR
       (business_norm <> '' AND business_norm = $4) OR
       similarity(business_name, $5) > 0.55)
     ORDER BY id LIMIT 10`,
    [cust.id, cust.email_norm || '', cust.phone_norm || '', cust.business_norm || '', cust.business_name]
  );
  return r.rows;
}

module.exports = { findOrCreateCustomer, mergeCustomers, possibleDuplicates, differentBusiness };
