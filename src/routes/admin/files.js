'use strict';
// Authorized access to private files (customer uploads, proofs). Never public.
const express = require('express');
const db = require('../../db/pool');
const files = require('../../lib/files');

const router = express.Router();

router.get('/:id', async (req, res, next) => {
  try {
    if (!/^\d{1,12}$/.test(req.params.id)) return next();
    const f = await db.one('SELECT * FROM files WHERE id = $1', [req.params.id]);
    if (!f) return next();
    // Proofs are created by staff, so PDFs may be shown inline; customer PDFs/SVGs stay sandboxed.
    await files.sendFile(res, f, { inline: req.query.inline === '1', trustedPdf: f.kind === 'proof' });
  } catch (e) { next(e); }
});

module.exports = router;
