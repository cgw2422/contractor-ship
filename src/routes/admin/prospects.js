'use strict';
// Prospects (sales leads): list & Kanban pipeline, detail/history, quick actions, one-to-one outreach, CSV import.
const express = require('express');
const db = require('../../db/pool');
const v = require('../../lib/validate');
const C = require('../../lib/constants');
const P = require('../../lib/prospects');
const outreach = require('../../lib/outreach');
const compliance = require('../../lib/mail/compliance');
const accounts = require('../../lib/mail/accounts');
const personalize = require('../../lib/mail/personalize');
const { getSettings } = require('../../lib/settings');
const { toCsv } = require('../../lib/csv');
const tz = require('../../lib/tz');
const files = require('../../lib/files');
const H = require('./_crm');

const router = express.Router();
const PAGE = 50;

function likeTerm(s) { return `%${s.replace(/[\\%_]/g, (m) => '\\' + m)}%`; }

/** Build WHERE clause from list/board filters. */
function buildFilters(q) {
  const where = []; const params = [];
  const add = (sql, val) => { params.push(val); where.push(sql.replace(/\$\?/g, `$${params.length}`)); };
  const f = {
    q: v.oneLine(q.q, 100), stage: C.STAGE_LABELS[q.stage] ? q.stage : '', industry: v.oneLine(q.industry, 80), state: v.oneLine(q.state, 30).toUpperCase(),
    city: v.oneLine(q.city, 80), tag: v.oneLine(q.tag, 40).toLowerCase(), contacted: ['never', '7', '30', 'older30'].includes(q.contacted) ? q.contacted : '',
    follow_up: ['due', 'week', 'none'].includes(q.follow_up) ? q.follow_up : '', archived: q.archived === '1' ? '1' : '', has_email: q.has_email === '1' ? '1' : '',
    source: v.oneLine(q.source, 80), sort: ['recent', 'name', 'follow_up', 'last_contact', 'stage'].includes(q.sort) ? q.sort : 'recent',
  };
  where.push(f.archived ? 'p.archived_at IS NOT NULL' : 'p.archived_at IS NULL');
  if (f.q) {
    params.push(likeTerm(f.q));
    const n = `$${params.length}`;
    const digits = v.phoneDigits(f.q);
    let extra = '';
    if (digits.length >= 4) { params.push(`%${digits}%`); extra = ` OR p.phone_norm LIKE $${params.length}`; }
    where.push(`(p.business_name ILIKE ${n} OR p.contact_name ILIKE ${n} OR p.email ILIKE ${n} OR p.website ILIKE ${n} OR p.notes ILIKE ${n}${extra})`);
  }
  if (f.stage) add('p.stage = $?', f.stage);
  if (f.industry) add('p.industry = $?', f.industry);
  if (f.state) add('upper(p.state) = $?', f.state);
  if (f.city) add('p.city ILIKE $?', likeTerm(f.city));
  if (f.tag) add('$? = ANY(p.tags)', f.tag);
  if (f.source) add('p.lead_source = $?', f.source);
  if (f.has_email) where.push(`p.email <> ''`);
  if (f.contacted === 'never') where.push('p.last_contacted_at IS NULL');
  if (f.contacted === '7') where.push(`p.last_contacted_at >= now() - interval '7 days'`);
  if (f.contacted === '30') where.push(`p.last_contacted_at >= now() - interval '30 days'`);
  if (f.contacted === 'older30') where.push(`p.last_contacted_at < now() - interval '30 days'`);
  if (f.follow_up === 'due') add('p.next_follow_up_at <= $?::date', tz.localYmd(new Date()));
  if (f.follow_up === 'week') add(`p.next_follow_up_at <= ($?::date + 7)`, tz.localYmd(new Date()));
  if (f.follow_up === 'none') where.push('p.next_follow_up_at IS NULL');
  return { where: where.join(' AND '), params, f };
}

const ORDER_BY = {
  recent: 'p.created_at DESC, p.id DESC', name: 'p.business_name ASC', follow_up: 'p.next_follow_up_at ASC NULLS LAST, p.id',
  last_contact: 'p.last_contacted_at DESC NULLS LAST', stage: `array_position(ARRAY['new','ready','contacted','replied','interested','quote_requested','order_requested','customer','not_interested','do_not_contact'], p.stage), p.id`,
};

async function filterOptions() {
  const settings = await getSettings();
  const [tags, states, campaigns] = await Promise.all([
    db.many(`SELECT t, count(*)::int AS n FROM prospects, unnest(tags) t WHERE archived_at IS NULL GROUP BY t ORDER BY n DESC, t LIMIT 100`),
    db.many(`SELECT DISTINCT upper(state) AS s FROM prospects WHERE state <> '' ORDER BY 1`),
    db.many(`SELECT id, name, status FROM campaigns WHERE status IN ('draft','active','paused') ORDER BY created_at DESC`),
  ]);
  const industries = [...new Set([...(settings.prospect_industries || []), ...(await db.many(`SELECT DISTINCT industry FROM prospects WHERE industry <> ''`)).map((r) => r.industry)])];
  return { industries, tags, states: states.map((r) => r.s), campaigns, leadSources: settings.lead_sources || [] };
}

function qsWithout(query, drop) {
  return new URLSearchParams(Object.fromEntries(Object.entries(query).filter(([k, val]) => !drop.includes(k) && typeof val === 'string' && val))).toString();
}

router.get('/', async (req, res, next) => {
  try {
    const { where, params, f } = buildFilters(req.query);
    const page = Math.max(1, v.intOr(req.query.page, 1));
    const total = (await db.one(`SELECT count(*)::int AS n FROM prospects p WHERE ${where}`, params)).n;
    const rows = await db.many(
      `SELECT p.*, (SELECT c.name FROM campaign_enrollments e JOIN campaigns c ON c.id = e.campaign_id WHERE e.prospect_id = p.id AND e.status IN ('active','paused') LIMIT 1) AS campaign_name
       FROM prospects p WHERE ${where} ORDER BY ${ORDER_BY[f.sort]} LIMIT ${PAGE} OFFSET ${(page - 1) * PAGE}`, params);
    const stageCounts = await db.many(`SELECT stage, count(*)::int AS n FROM prospects WHERE archived_at IS NULL GROUP BY stage`);
    if (req.query.format === 'csv') {
      const all = await db.many(`SELECT p.* FROM prospects p WHERE ${where} ORDER BY ${ORDER_BY[f.sort]} LIMIT 20000`, params);
      res.set('Content-Type', 'text/csv; charset=utf-8').set('Content-Disposition', 'attachment; filename="prospects.csv"');
      return res.send('\uFEFF' + toCsv([
        ['ID', 'Business', 'Contact', 'Email', 'Phone', 'Website', 'Facebook', 'Industry', 'City', 'State', 'ZIP', 'Lead source', 'Stage', 'Tags', 'Last contacted', 'Next follow-up', 'Added', 'Notes'],
        ...all.map((p) => [p.id, p.business_name, p.contact_name, p.email, p.phone, p.website, p.facebook, p.industry, p.city, p.state, p.zip, p.lead_source,
          C.STAGE_LABELS[p.stage], p.tags.join(', '), p.last_contacted_at ? new Date(p.last_contacted_at).toISOString().slice(0, 10) : '', p.next_follow_up_at || '',
          new Date(p.created_at).toISOString().slice(0, 10), p.notes]),
      ]));
    }
    res.render('admin/prospects/list', {
      title: 'Prospects', rows, total, f, page, pages: Math.max(1, Math.ceil(total / PAGE)), qs: qsWithout(req.query, ['page']), boardQs: qsWithout(req.query, ['page', 'stage', 'sort']),
      stageCounts: Object.fromEntries(stageCounts.map((r) => [r.stage, r.n])), opts: await filterOptions(), today: tz.localYmd(new Date()),
    });
  } catch (e) { next(e); }
});

router.get('/board', async (req, res, next) => {
  try {
    const { where, params, f } = buildFilters({ ...req.query, stage: '' });
    const rows = await db.many(
      `SELECT * FROM (SELECT p.*, row_number() OVER (PARTITION BY p.stage ORDER BY p.stage_changed_at DESC) AS rn,
         count(*) OVER (PARTITION BY p.stage) AS stage_total FROM prospects p WHERE ${where}) x WHERE rn <= 100`, params);
    const columns = Object.keys(C.STAGE_LABELS).map((s) => ({ stage: s, label: C.STAGE_LABELS[s], items: rows.filter((r) => r.stage === s), total: Number((rows.find((r) => r.stage === s) || {}).stage_total || 0) }));
    res.render('admin/prospects/board', { title: 'Pipeline', columns, f, qs: qsWithout(req.query, ['page', 'stage', 'sort']), opts: await filterOptions(), today: tz.localYmd(new Date()) });
  } catch (e) { next(e); }
});

router.post('/bulk', async (req, res, next) => {
  try {
    const ids = [].concat(req.body.ids || []).filter(H.isId).slice(0, 500);
    const act = String(req.body.bulk || '');
    const back = H.backTo(req, '/admin/prospects');
    if (!ids.length) { req.flash('error', 'Select at least one prospect.'); return res.redirect(303, back); }
    let msg = '';
    if (act === 'stage' && C.STAGE_LABELS[req.body.stage]) {
      await db.tx(async (c) => { for (const id of ids) await P.setStage(c, id, req.body.stage, { adminId: req.admin.id }); });
      msg = `${ids.length} prospect(s) moved to ${C.STAGE_LABELS[req.body.stage]}.`;
    } else if (act === 'tag') {
      const tags = P.cleanTags(req.body.tag);
      if (!tags.length) { req.flash('error', 'Enter a tag.'); return res.redirect(303, back); }
      await db.query(`UPDATE prospects SET tags = (SELECT ARRAY(SELECT DISTINCT unnest(tags || $2::text[]))), updated_at = now() WHERE id = ANY($1)`, [ids, tags]);
      msg = `Tag added to ${ids.length} prospect(s).`;
    } else if (act === 'untag') {
      const tags = P.cleanTags(req.body.tag);
      await db.query(`UPDATE prospects SET tags = (SELECT COALESCE(array_agg(t), '{}') FROM unnest(tags) t WHERE NOT t = ANY($2::text[])), updated_at = now() WHERE id = ANY($1)`, [ids, tags]);
      msg = `Tag removed from ${ids.length} prospect(s).`;
    } else if (act === 'campaign' && H.isId(req.body.campaign_id)) {
      const camp = await db.one(`SELECT * FROM campaigns WHERE id = $1 AND status IN ('draft','active','paused')`, [req.body.campaign_id]);
      if (!camp) { req.flash('error', 'Campaign not found.'); return res.redirect(303, back); }
      const r = await db.tx((c) => outreach.enroll(c, camp.id, ids, req.admin.id));
      msg = `${r.added.length} added to “${camp.name}”.${r.skipped.length ? ` ${r.skipped.length} skipped (${[...new Set(r.skipped.map((s) => s.reason))].join(', ')}).` : ''} Nothing is sent until the campaign is active.`;
    } else if (act === 'pause' || act === 'resume') {
      await db.query('UPDATE prospects SET outreach_paused = $2, updated_at = now() WHERE id = ANY($1)', [ids, act === 'pause']);
      msg = `Outreach ${act === 'pause' ? 'paused' : 'resumed'} for ${ids.length} prospect(s).`;
    } else if (act === 'archive' || act === 'unarchive') {
      await db.tx(async (c) => {
        await c.query(`UPDATE prospects SET archived_at = ${act === 'archive' ? 'now()' : 'NULL'}, updated_at = now() WHERE id = ANY($1)`, [ids]);
        if (act === 'archive') for (const id of ids) await compliance.stopProspectOutreach(c, id, 'manual', { adminId: req.admin.id });
      });
      msg = `${ids.length} prospect(s) ${act === 'archive' ? 'archived' : 'restored'}.`;
    } else { req.flash('error', 'Choose an action.'); return res.redirect(303, back); }
    req.flash('ok', msg);
    res.redirect(303, back);
  } catch (e) { next(e); }
});

// ---------------------------------------------------------------------------
// CSV import
// ---------------------------------------------------------------------------
router.get('/import', async (req, res, next) => {
  try {
    const history = await db.many(`SELECT i.id, i.filename, i.status, i.total_rows, i.imported_count, i.updated_count, i.duplicate_count, i.invalid_count, i.suppressed_count, i.created_at, i.completed_at, a.name AS admin_name
      FROM prospect_imports i LEFT JOIN admins a ON a.id = i.created_by ORDER BY i.id DESC LIMIT 50`);
    res.render('admin/prospects/import', { title: 'Import prospects', history });
  } catch (e) { next(e); }
});

router.post('/import', (req, res, next) => { req.uploadMaxMb = 5; next(); },
  files.handleUpload(files.uploadMiddleware({ field: 'file', maxFiles: 1, maxMb: 5 })),
  async (req, res, next) => {
    try {
      const f = (req.files || [])[0];
      if (req.uploadError || !f || !f.size) { req.flash('error', req.uploadError || 'Choose a CSV file to upload.'); return res.redirect(303, '/admin/prospects/import'); }
      if (!/\.(csv|txt)$/i.test(f.originalname || '') || f.buffer.includes(0)) { req.flash('error', 'Upload a .csv file (export from Excel or Google Sheets as “CSV”).'); return res.redirect(303, '/admin/prospects/import'); }
      let parsed;
      try { parsed = P.parseCsv(f.buffer); } catch (err) { req.flash('error', `Couldn't read that CSV: ${err.message}`); return res.redirect(303, '/admin/prospects/import'); }
      if (!parsed.rows.length) { req.flash('error', 'The file has a header row but no data rows.'); return res.redirect(303, '/admin/prospects/import'); }
      const imp = await db.one(
        `INSERT INTO prospect_imports (filename, headers, rows, mapping, total_rows, created_by, lead_source) VALUES ($1,$2,$3,$4,$5,$6,'CSV import') RETURNING id`,
        [files.cleanName(f.originalname), JSON.stringify(parsed.headers), JSON.stringify(parsed.rows), JSON.stringify(P.guessMapping(parsed.headers)), parsed.rows.length, req.admin.id]);
      res.redirect(303, `/admin/prospects/import/${imp.id}`);
    } catch (e) { next(e); }
  });

async function loadImport(id) {
  return H.isId(id) ? db.one('SELECT * FROM prospect_imports WHERE id = $1', [id]) : null;
}

router.get('/import/:id', async (req, res, next) => {
  try {
    const imp = await loadImport(req.params.id);
    if (!imp) return next();
    const settings = await getSettings();
    let analysis = null;
    if (imp.status === 'pending') {
      const defaults = { industry: imp.default_industry, tags: imp.tags, lead_source: imp.lead_source, industries: settings.prospect_industries };
      analysis = await P.analyzeImport(db.pool, imp, imp.mapping, defaults);
    }
    const filter = ['valid', 'invalid', 'duplicate', 'duplicate_file', 'suppressed'].includes(req.query.show) ? req.query.show : '';
    res.render('admin/prospects/import-review', {
      title: `Import — ${imp.filename}`, imp, analysis, filter, fields: P.IMPORT_FIELDS, industries: settings.prospect_industries, leadSources: settings.lead_sources,
      hasBusiness: imp.mapping && imp.mapping.business_name !== undefined && imp.mapping.business_name !== '',
    });
  } catch (e) { next(e); }
});

router.post('/import/:id/map', async (req, res, next) => {
  try {
    const imp = await loadImport(req.params.id);
    if (!imp || imp.status !== 'pending') return next();
    const mapping = {};
    for (const fld of P.IMPORT_FIELDS) {
      const val = req.body[`map_${fld.key}`];
      if (val !== undefined && val !== '' && /^\d+$/.test(val) && Number(val) < imp.headers.length) mapping[fld.key] = Number(val);
    }
    await db.query(`UPDATE prospect_imports SET mapping = $2, default_industry = $3, tags = $4, lead_source = $5, duplicate_mode = $6 WHERE id = $1`,
      [imp.id, JSON.stringify(mapping), v.oneLine(req.body.default_industry, 80), P.cleanTags(req.body.tags), v.oneLine(req.body.lead_source, 80) || 'CSV import', req.body.duplicate_mode === 'fill' ? 'fill' : 'skip']);
    req.flash('ok', 'Mapping updated — review the preview below.');
    res.redirect(303, `/admin/prospects/import/${imp.id}#preview`);
  } catch (e) { next(e); }
});

router.post('/import/:id/commit', async (req, res, next) => {
  try {
    const imp = await loadImport(req.params.id);
    if (!imp) return next();
    if (imp.mapping.business_name === undefined) { req.flash('error', 'Map the “Business name” column before importing.'); return res.redirect(303, `/admin/prospects/import/${imp.id}`); }
    try {
      const r = await P.commitImport(imp.id, req.admin.id);
      req.flash('ok', `Import complete: ${r.imported} added${r.updated ? `, ${r.updated} existing prospect(s) filled in` : ''}. No emails were sent.`);
    } catch (err) { req.flash('error', err.message); }
    res.redirect(303, `/admin/prospects/import/${imp.id}`);
  } catch (e) { next(e); }
});

router.post('/import/:id/cancel', async (req, res, next) => {
  try {
    const r = await db.query(`UPDATE prospect_imports SET status = 'cancelled', rows = '[]' WHERE id = $1 AND status = 'pending'`, [H.isId(req.params.id) ? req.params.id : 0]);
    req.flash(r.rowCount ? 'ok' : 'error', r.rowCount ? 'Import cancelled. Nothing was added.' : 'That import cannot be cancelled.');
    res.redirect(303, '/admin/prospects/import');
  } catch (e) { next(e); }
});

router.get('/import/:id/report.csv', async (req, res, next) => {
  try {
    const imp = await loadImport(req.params.id);
    if (!imp || imp.status !== 'completed') return next();
    res.set('Content-Type', 'text/csv; charset=utf-8').set('Content-Disposition', `attachment; filename="import-${imp.id}-skipped-rows.csv"`);
    res.send('\uFEFF' + toCsv([['Row', 'Result', 'Business', 'Email', 'Reason'], ...(imp.report || []).map((r) => [r.row, r.status.replace('_', ' '), r.business_name, r.email, (r.reasons || []).join('; ')])]));
  } catch (e) { next(e); }
});

// ---------------------------------------------------------------------------
// Create / edit
// ---------------------------------------------------------------------------
function blank(q = {}) {
  return {
    id: null, business_name: v.oneLine(q.business_name, 200), contact_name: v.oneLine(q.contact_name, 120), email: v.oneLine(q.email, 200), phone: v.oneLine(q.phone, 40),
    website: '', facebook: '', industry: v.oneLine(q.industry, 80), city: '', state: '', zip: '', lead_source: '', notes: '', tags: [], next_follow_up_at: null, custom_fields: {}, stage: 'new',
  };
}

async function renderForm(res, p, { errors = {}, dupes = [], status = 200 } = {}) {
  const opts = await filterOptions();
  res.status(status).render('admin/prospects/edit', { title: p.id ? `Edit ${p.business_name}` : 'New prospect', p, errors, dupes, opts, customText: P.customFieldsText(p.custom_fields) });
}

router.get('/new', (req, res, next) => renderForm(res, blank(req.query)).catch(next));

router.post('/new', async (req, res, next) => {
  try {
    const d = P.normalizeInput(req.body);
    const customFields = P.parseCustomFields(req.body.custom_fields);
    const errors = P.validateInput(d);
    const stage = ['new', 'ready'].includes(req.body.stage) ? req.body.stage : 'new';
    if (Object.keys(errors).length) return renderForm(res, { ...blank(), ...d, custom_fields: customFields, stage }, { errors, status: 422 });
    const dupes = await P.findDuplicates(db.pool, d);
    if (dupes.length && !req.body.confirm_duplicate) return renderForm(res, { ...blank(), ...d, custom_fields: customFields, stage }, { dupes, status: 409 });
    const sup = d.email ? await compliance.findSuppression(d.email) : null;
    const p = await db.tx(async (c) => {
      const row = await P.create(c, d, { adminId: req.admin.id, stage: sup ? 'do_not_contact' : stage, customFields });
      if (sup) await compliance.logProspect(c, row.id, 'system', `Email is on the suppression list (${sup.reason.replace(/_/g, ' ')}); marked Do Not Contact.`, { adminId: req.admin.id });
      return row;
    });
    req.flash(sup ? 'warn' : 'ok', sup ? 'Prospect added, but their email is on the suppression list, so they are marked Do Not Contact.' : 'Prospect added.');
    res.redirect(303, req.body.save_and_new ? '/admin/prospects/new' : `/admin/prospects/${p.id}`);
  } catch (e) { next(e); }
});

async function loadProspect(id) {
  return H.isId(id) ? db.one('SELECT * FROM prospects WHERE id = $1', [id]) : null;
}

router.get('/:id/edit', async (req, res, next) => {
  try {
    const p = await loadProspect(req.params.id);
    if (!p) return next();
    await renderForm(res, p);
  } catch (e) { next(e); }
});

router.post('/:id', async (req, res, next) => {
  try {
    const p = await loadProspect(req.params.id);
    if (!p) return next();
    const d = P.normalizeInput(req.body);
    const customFields = P.parseCustomFields(req.body.custom_fields);
    const errors = P.validateInput(d);
    if (Object.keys(errors).length) return renderForm(res, { ...p, ...d, custom_fields: customFields }, { errors, status: 422 });
    const dupes = (await P.findDuplicates(db.pool, d, p.id)).filter((x) => !(x.type === 'customer' && x.id === p.customer_id));
    if (dupes.length && !req.body.confirm_duplicate) return renderForm(res, { ...p, ...d, custom_fields: customFields }, { dupes, status: 409 });
    await db.tx(async (c) => {
      await P.update(c, p.id, d, { adminId: req.admin.id, customFields });
      if (d.email && d.email !== p.email_norm) {
        const sup = await compliance.findSuppression(d.email, c);
        if (sup && p.stage !== 'do_not_contact') await P.setStage(c, p.id, 'do_not_contact', { adminId: req.admin.id, note: 'new email is on the suppression list' });
      }
    });
    req.flash('ok', 'Prospect saved.');
    res.redirect(303, `/admin/prospects/${p.id}`);
  } catch (e) { next(e); }
});

// ---------------------------------------------------------------------------
// Detail
// ---------------------------------------------------------------------------
router.get('/:id', async (req, res, next) => {
  try {
    const p = await loadProspect(req.params.id);
    if (!p) return next();
    const [activity, threads, enrollments, orders, campaigns, suppression, customer] = await Promise.all([
      db.many(`SELECT pa.*, a.name AS admin_name FROM prospect_activity pa LEFT JOIN admins a ON a.id = pa.admin_id WHERE pa.prospect_id = $1 ORDER BY pa.created_at DESC, pa.id DESC LIMIT 200`, [p.id]),
      db.many(`SELECT t.*, (SELECT snippet FROM email_messages m WHERE m.thread_id = t.id AND m.status IN ('sent','received') ORDER BY COALESCE(m.sent_at, m.received_at) DESC LIMIT 1) AS snippet
        FROM email_threads t WHERE t.prospect_id = $1 ORDER BY t.last_message_at DESC LIMIT 50`, [p.id]),
      db.many(`SELECT e.*, c.name AS campaign_name, c.status AS campaign_status, (SELECT count(*) FROM campaign_steps s WHERE s.campaign_id = c.id)::int AS steps
        FROM campaign_enrollments e JOIN campaigns c ON c.id = e.campaign_id WHERE e.prospect_id = $1 ORDER BY e.created_at DESC`, [p.id]),
      db.many(`SELECT id, request_number, status, payment_status, quoted_price_cents, selling_price_cents, created_at FROM orders WHERE prospect_id = $1 OR (customer_id IS NOT NULL AND customer_id = $2) ORDER BY created_at DESC`, [p.id, p.customer_id]),
      db.many(`SELECT id, name, status FROM campaigns WHERE status IN ('draft','active','paused') ORDER BY created_at DESC`),
      p.email ? compliance.findSuppression(p.email) : null,
      p.customer_id ? db.one('SELECT id, business_name FROM customers WHERE id = $1', [p.customer_id]) : null,
    ]);
    const queue = await db.many(`SELECT id, subject, status, scheduled_at, last_error, thread_id FROM email_messages WHERE prospect_id = $1 AND direction = 'out' AND status IN ('scheduled','queued','sending','failed') ORDER BY scheduled_at`, [p.id]);
    const settings = await getSettings();
    res.render('admin/prospects/show', {
      title: p.business_name, p, activity, threads, enrollments, orders, campaigns, suppression, customer, queue, settings, today: tz.localYmd(new Date()),
      stopLabels: compliance.STOP_LABELS, sms: smsLink(p, settings),
    });
  } catch (e) { next(e); }
});

function smsLink(p, settings) {
  const digits = v.phoneDigits(p.phone || '');
  if (digits.length !== 10) return '';
  return `sms:+1${digits}`;
}

// ---------------------------------------------------------------------------
// Quick actions
// ---------------------------------------------------------------------------
function wantsJson(req) { return (req.get('accept') || '').includes('application/json'); }

router.post('/:id/stage', async (req, res, next) => {
  try {
    const p = await loadProspect(req.params.id);
    if (!p) return wantsJson(req) ? res.status(404).json({ ok: false, error: 'Not found' }) : next();
    const stage = String(req.body.stage || '');
    if (!C.STAGE_LABELS[stage]) {
      if (wantsJson(req)) return res.status(422).json({ ok: false, error: 'Invalid stage' });
      req.flash('error', 'Choose a stage.'); return res.redirect(303, `/admin/prospects/${p.id}`);
    }
    const updated = await db.tx((c) => P.setStage(c, p.id, stage, { adminId: req.admin.id, note: v.oneLine(req.body.note, 300) }));
    if (wantsJson(req)) return res.json({ ok: true, stage: updated.stage, label: C.STAGE_LABELS[updated.stage], customer_id: updated.customer_id });
    req.flash('ok', stage === 'customer' ? 'Converted to customer — their email history is now on the customer profile.' : `Stage changed to ${C.STAGE_LABELS[stage]}.`);
    res.redirect(303, H.backTo(req, `/admin/prospects/${p.id}`));
  } catch (e) { next(e); }
});

router.post('/:id/convert', async (req, res, next) => {
  try {
    const p = await loadProspect(req.params.id);
    if (!p) return next();
    const r = await db.tx((c) => P.convertToCustomer(c, p, { adminId: req.admin.id }));
    req.flash('ok', 'Converted to customer. Outreach stopped and communication history linked to the customer profile.');
    res.redirect(303, H.backTo(req, `/admin/customers/${r.customer_id}`));
  } catch (e) { next(e); }
});

const LOG_TYPES = { note: 'Note', call: 'Call', text: 'Text message', conversation: 'Conversation', email_external: 'Email (outside this system)' };

router.post('/:id/log', async (req, res, next) => {
  try {
    const p = await loadProspect(req.params.id);
    if (!p) return next();
    const type = LOG_TYPES[req.body.type] ? req.body.type : 'note';
    const text = v.str(req.body.message, 5000).trim();
    const outcome = v.oneLine(req.body.outcome, 60);
    if (!text && !outcome && type === 'note') { req.flash('error', 'Write a note first.'); return res.redirect(303, H.backTo(req, `/admin/prospects/${p.id}`)); }
    const meaningful = Boolean(req.body.meaningful) || type === 'conversation';
    await db.tx(async (c) => {
      const label = type === 'note' ? text : `${LOG_TYPES[type]}${outcome ? ` — ${outcome}` : ''}${text ? `: ${text}` : ''}`;
      await compliance.logProspect(c, p.id, type === 'email_external' ? 'email' : type, label, { adminId: req.admin.id, data: { meaningful: type !== 'note' && meaningful, outcome } });
      if (type !== 'note') await c.query(`UPDATE prospects SET last_contacted_at = now(), updated_at = now() WHERE id = $1`, [p.id]);
      if (type !== 'note' && ['new', 'ready'].includes(p.stage)) await P.setStage(c, p.id, 'contacted', { adminId: req.admin.id, note: LOG_TYPES[type].toLowerCase() });
      if (req.body.follow_up_done && p.next_follow_up_at) {
        await c.query('UPDATE prospects SET next_follow_up_at = NULL WHERE id = $1', [p.id]);
        await compliance.logProspect(c, p.id, 'follow_up_done', 'Follow-up completed.', { adminId: req.admin.id });
      }
    });
    req.flash('ok', type === 'note' ? 'Note added.' : `${LOG_TYPES[type]} logged.`);
    res.redirect(303, H.backTo(req, `/admin/prospects/${p.id}`));
  } catch (e) { next(e); }
});

router.post('/:id/follow-up', async (req, res, next) => {
  try {
    const p = await loadProspect(req.params.id);
    if (!p) return next();
    const done = req.body.done === '1';
    let date = v.isoDate(req.body.date) || null;
    const days = v.intOr(req.body.in_days, 0);
    if (!date && days > 0) { const d = new Date(Date.now() + days * 86400000); date = tz.localYmd(d); }
    await db.tx(async (c) => {
      if (done) {
        await c.query('UPDATE prospects SET next_follow_up_at = $2, updated_at = now() WHERE id = $1', [p.id, date]);
        await compliance.logProspect(c, p.id, 'follow_up_done', `Follow-up completed${v.oneLine(req.body.note, 300) ? `: ${v.oneLine(req.body.note, 300)}` : ''}.${date ? ` Next follow-up ${date}.` : ''}`, { adminId: req.admin.id });
      } else {
        await c.query('UPDATE prospects SET next_follow_up_at = $2, updated_at = now() WHERE id = $1', [p.id, date]);
        await compliance.logProspect(c, p.id, 'follow_up', date ? `Follow-up scheduled for ${date}${v.oneLine(req.body.note, 300) ? ` — ${v.oneLine(req.body.note, 300)}` : ''}.` : 'Follow-up cleared.', { adminId: req.admin.id });
      }
    });
    req.flash('ok', done ? 'Follow-up marked done.' : date ? `Follow-up set for ${date}.` : 'Follow-up cleared.');
    res.redirect(303, H.backTo(req, `/admin/prospects/${p.id}`));
  } catch (e) { next(e); }
});

router.post('/:id/outreach', async (req, res, next) => {
  try {
    const p = await loadProspect(req.params.id);
    if (!p) return next();
    const act = req.body.act;
    await db.tx(async (c) => {
      if (act === 'pause' || act === 'resume') {
        await c.query('UPDATE prospects SET outreach_paused = $2, updated_at = now() WHERE id = $1', [p.id, act === 'pause']);
        const enr = (await c.query(`SELECT id FROM campaign_enrollments WHERE prospect_id = $1 AND status IN ('active','paused')`, [p.id])).rows;
        for (const e of enr) await outreach.setEnrollmentPaused(c, e.id, act === 'pause', req.admin.id);
        await compliance.logProspect(c, p.id, 'sequence', `Outreach ${act === 'pause' ? 'paused' : 'resumed'} for this prospect.`, { adminId: req.admin.id });
      } else if (act === 'stop') {
        await compliance.stopProspectOutreach(c, p.id, 'manual', { adminId: req.admin.id });
      } else if (act === 'enroll' && H.isId(req.body.campaign_id)) {
        const r = await outreach.enroll(c, req.body.campaign_id, [p.id], req.admin.id);
        if (!r.added.length) throw Object.assign(new Error(`Not added: ${r.skipped.map((s) => s.reason).join(', ')}`), { user: true });
      }
    }).catch((err) => { if (err.user) { req.flash('error', err.message); return 'handled'; } throw err; }).then((x) => {
      if (x !== 'handled') req.flash('ok', act === 'stop' ? 'All sequences stopped and queued outreach cancelled.' : act === 'enroll' ? 'Added to the campaign. Nothing is sent until the campaign is active and the step is due.' : `Outreach ${act === 'pause' ? 'paused' : 'resumed'}.`);
    });
    res.redirect(303, H.backTo(req, `/admin/prospects/${p.id}`));
  } catch (e) { next(e); }
});

router.post('/:id/suppress', async (req, res, next) => {
  try {
    const p = await loadProspect(req.params.id);
    if (!p) return next();
    await db.tx(async (c) => {
      if (p.email && v.isEmail(p.email_norm)) await compliance.suppress(c, { address: p.email_norm, reason: 'do_not_contact', source: 'admin', note: v.oneLine(req.body.note, 300), adminId: req.admin.id });
      await P.setStage(c, p.id, 'do_not_contact', { adminId: req.admin.id, note: 'requested not to be contacted' });
    });
    req.flash('ok', 'Marked Do Not Contact and added to the suppression list. All outreach stopped.');
    res.redirect(303, `/admin/prospects/${p.id}`);
  } catch (e) { next(e); }
});

router.post('/:id/archive', async (req, res, next) => {
  try {
    const p = await loadProspect(req.params.id);
    if (!p) return next();
    const archive = req.body.archive !== '0';
    await db.tx(async (c) => {
      await c.query(`UPDATE prospects SET archived_at = ${archive ? 'now()' : 'NULL'}, updated_at = now() WHERE id = $1`, [p.id]);
      if (archive) await compliance.stopProspectOutreach(c, p.id, 'manual', { adminId: req.admin.id });
      await compliance.logProspect(c, p.id, 'system', archive ? 'Archived.' : 'Restored from archive.', { adminId: req.admin.id });
    });
    req.flash('ok', archive ? 'Prospect archived.' : 'Prospect restored.');
    res.redirect(303, archive ? '/admin/prospects' : `/admin/prospects/${p.id}`);
  } catch (e) { next(e); }
});

// ---------------------------------------------------------------------------
// One-to-one outreach email (template + preview + send/schedule)
// ---------------------------------------------------------------------------
async function emailContext(p, q) {
  const settings = await getSettings();
  const templates = await db.many(`SELECT * FROM outreach_templates WHERE archived_at IS NULL ORDER BY category, id`);
  const accts = (await accounts.list()).filter((a) => a.purpose !== 'transactional');
  const account = accts.find((a) => String(a.id) === String(q.account_id)) || accts.find((a) => a.purpose === 'outreach' && a.status === 'active') || accts[0] || null;
  const tpl = templates.find((t) => String(t.id) === String(q.template_id)) || null;
  const subject = q.subject !== undefined ? v.oneLine(q.subject, 300) : (tpl ? tpl.subject : '');
  const body = q.body !== undefined ? v.str(q.body, 20000) : (tpl ? tpl.body : '');
  const readiness = await compliance.outreachReadiness({ account });
  return { settings, templates, accts, account, tpl, subject, body, readiness };
}

router.get('/:id/email', async (req, res, next) => {
  try {
    const p = await loadProspect(req.params.id);
    if (!p) return next();
    const ctx = await emailContext(p, req.query);
    const preview = (ctx.subject || ctx.body) ? outreach.preview(p, { subject: ctx.subject, body: ctx.body }, { account: ctx.account, settings: ctx.settings }) : null;
    const unknown = personalize.unknownVariables(ctx.subject, ctx.body);
    const suppression = p.email ? await compliance.findSuppression(p.email) : null;
    res.render('admin/prospects/email', { title: `Email ${p.business_name}`, p, ...ctx, preview, unknown, suppression, variables: personalize.VARIABLES, errors: {} });
  } catch (e) { next(e); }
});

router.post('/:id/email', async (req, res, next) => {
  try {
    const p = await loadProspect(req.params.id);
    if (!p) return next();
    const ctx = await emailContext(p, req.body);
    const errors = {};
    const action = ['send', 'schedule', 'preview'].includes(req.body.action) ? req.body.action : 'preview';
    const unknown = personalize.unknownVariables(ctx.subject, ctx.body);
    if (!ctx.account) errors.account_id = 'Connect an outreach or general mailbox first.';
    if (!ctx.subject) errors.subject = 'Add a subject.';
    if (!ctx.body.trim()) errors.body = 'Write a message.';
    if (unknown.length) errors.body = `Unknown variables: ${unknown.map((u) => `{{${u}}}`).join(', ')}`;
    let sendAt = null;
    if (action === 'schedule') {
      sendAt = H.parseLocalDateTime(req.body.send_at);
      if (!sendAt || sendAt.getTime() < Date.now() - 60000) errors.send_at = 'Choose a future date and time.';
    }
    const ready = ctx.readiness;
    if (action !== 'preview' && !ready.ready) errors.form = 'Outreach requirements are missing (see the checklist).';
    const suppression = p.email ? await compliance.findSuppression(p.email) : null;
    if (action === 'preview' || Object.keys(errors).length) {
      const preview = (ctx.subject || ctx.body) ? outreach.preview(p, { subject: ctx.subject, body: ctx.body }, { account: ctx.account, settings: ctx.settings }) : null;
      return res.status(action === 'preview' ? 200 : 422).render('admin/prospects/email', { title: `Email ${p.business_name}`, p, ...ctx, preview, unknown, suppression, variables: personalize.VARIABLES, errors, sendAt: req.body.send_at });
    }
    try {
      const r = await db.tx(async (c) => {
        const res2 = await outreach.queueOutreach(c, {
          account: ctx.account, prospect: p, subject: ctx.subject, body: ctx.body, settings: ctx.settings,
          scheduledAt: sendAt, status: sendAt ? 'scheduled' : 'queued', adminId: req.admin.id,
        });
        await compliance.logProspect(c, p.id, 'email', `Email ${sendAt ? `scheduled for ${H.localInputValue(sendAt).replace('T', ' ')}` : 'queued'}: "${res2.message.subject}"`, { adminId: req.admin.id, data: { message_id: res2.message.id } });
        if (['new', 'ready'].includes(p.stage) && !sendAt) { /* stage moves to Contacted when actually sent */ }
        return res2;
      });
      H.kick();
      req.flash('ok', sendAt ? 'Email scheduled. It will only be sent if the prospect is still eligible at that time.' : 'Email queued — it will go out individually within the account limits.');
      res.redirect(303, r.message.thread_id ? `/admin/inbox/${r.message.thread_id}` : `/admin/prospects/${p.id}`);
    } catch (err) {
      req.flash('error', err.message);
      res.redirect(303, `/admin/prospects/${p.id}`);
    }
  } catch (e) { next(e); }
});

module.exports = router;
