'use strict';
// Design proofs: versioned uploads, revocable customer approval links, recorded decisions.
const db = require('../db/pool');
const security = require('./security');
const { logActivity } = require('./orders');

const ATTESTATION = 'I have reviewed the artwork and approve the spelling, contact information, layout, and design for printing.';

async function activeLink(c, orderId) {
  return (await c.query('SELECT * FROM proof_links WHERE order_id = $1 AND revoked_at IS NULL ORDER BY id DESC LIMIT 1', [orderId])).rows[0] || null;
}

async function createLink(c, orderId, adminId) {
  const token = security.randomToken(32);
  const link = (await c.query(
    'INSERT INTO proof_links (order_id, token_hash, token, created_by) VALUES ($1,$2,$3,$4) RETURNING *',
    [orderId, security.sha256(token), token, adminId || null]
  )).rows[0];
  await logActivity(c, orderId, { type: 'proof_link', adminId, message: 'Proof approval link created' });
  return link;
}

async function ensureLink(c, orderId, adminId) {
  return (await activeLink(c, orderId)) || createLink(c, orderId, adminId);
}

async function revokeLinks(c, orderId, adminId) {
  const r = await c.query('UPDATE proof_links SET revoked_at = now() WHERE order_id = $1 AND revoked_at IS NULL', [orderId]);
  if (r.rowCount) await logActivity(c, orderId, { type: 'proof_link', adminId, message: 'Proof approval link revoked' });
  return r.rowCount;
}

async function createProof(c, order, { label, note, fileIds, adminId }) {
  const ver = (await c.query('SELECT COALESCE(MAX(version), 0) + 1 AS v FROM design_proofs WHERE order_id = $1', [order.id])).rows[0].v;
  const superseded = await c.query(
    `UPDATE design_proofs SET status = 'superseded' WHERE order_id = $1 AND status = 'pending' RETURNING version`, [order.id]
  );
  const proof = (await c.query(
    'INSERT INTO design_proofs (order_id, version, label, note, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING *',
    [order.id, ver, label, note || '', adminId]
  )).rows[0];
  let i = 0;
  for (const fid of fileIds) {
    await c.query('INSERT INTO design_proof_files (proof_id, file_id, sort_order) VALUES ($1,$2,$3)', [proof.id, fid, i++]);
  }
  await logActivity(c, order.id, {
    type: 'proof', adminId,
    message: `Design proof v${ver} uploaded (${label}, ${fileIds.length} file${fileIds.length === 1 ? '' : 's'})${superseded.rowCount ? ` — replaces pending v${superseded.rows.map((r) => r.version).join(', v')}` : ''}`,
    data: { proof_id: proof.id, version: ver },
  });
  return proof;
}

async function findByToken(token) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{30,64}$/.test(token)) return null;
  const link = await db.one('SELECT * FROM proof_links WHERE token_hash = $1', [security.sha256(token)]);
  if (!link || link.revoked_at) return null;
  return link;
}

async function proofsForOrder(orderId) {
  const proofs = await db.many('SELECT * FROM design_proofs WHERE order_id = $1 ORDER BY version DESC', [orderId]);
  if (!proofs.length) return [];
  const ids = proofs.map((p) => p.id);
  const files = await db.many(
    `SELECT pf.proof_id, f.* FROM design_proof_files pf JOIN files f ON f.id = pf.file_id WHERE pf.proof_id = ANY($1) ORDER BY pf.sort_order`, [ids]
  );
  const approvals = await db.many('SELECT * FROM proof_approvals WHERE proof_id = ANY($1)', [ids]);
  for (const p of proofs) {
    p.files = files.filter((f) => f.proof_id === p.id);
    p.decision = approvals.find((a) => a.proof_id === p.id) || null;
  }
  return proofs;
}

module.exports = { ATTESTATION, activeLink, createLink, ensureLink, revokeLinks, createProof, findByToken, proofsForOrder };
