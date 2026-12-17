'use strict';
// Outreach campaigns (sequences), enrollment, explicit activation, and email templates.
const express = require('express');
const db = require('../../db/pool');
const v = require('../../lib/validate');
const C = require('../../lib/constants');
const outreach = require('../../lib/outreach');
const accounts = require('../../lib/mail/accounts');
const personalize = require('../../lib/mail/personalize');
const compliance = require('../../lib/mail/compliance');
const { getSettings } = require('../../lib/settings');
const tz = require('../../lib/tz');
const H = require('./_crm');

const router = express.Router();

// Sample prospect used for template previews when no real prospect is chosen.
const SAMPLE = { id: 0, business_name: 'Smith Tree Service LLC', contact_name: 'Mike Smith', email: 'mike@example.com', industry: 'Tree services', city: 'Raleigh', state: 'NC', website: 'smithtree.example.com' };

// ---------------------------------------------------------------------------
// Templates (mounted before /:id routes)
// ---------------------------------------------------------------------------
router.get('/templates', async (req, res, next) => {
  try {
    const showArchived = req.query.archived === '1';
    const rows = await db.many(`SELECT t.*, (SELECT count(*) FROM campaign_steps s WHERE s.template_id = t.id)::int AS used
      FROM outreach_templates t WHERE ${showArchived ? 'archived_at IS NOT NULL' : 'archived_at IS NULL'} ORDER BY category, id`);
    res.render('admin/campaigns/templates', { title: 'Email templates', rows, showArchived });
  } catch (e) { next(e); }
});

async function renderTemplate(res, t, { errors = {}, status = 200 } = {}) {
  const settings = await getSettings();
  const account = (await accounts.list()).find((a) => a.purpose === 'outreach') || null;
  const sample = H.isId(t.preview_prospect) ? (await db.one('SELECT * FROM prospects WHERE id = $1', [t.preview_prospect])) || SAMPLE : SAMPLE;
  const preview = (t.subject || t.body) ? outreach.preview(sample, { subject: t.subject, body: t.body }, { account, settings }) : null;
  const unknown = personalize.unknownVariables(t.subject, t.body);
  res.status(status).render('admin/campaigns/template', { title: t.id ? `Template — ${t.name}` : 'New template', t, errors, preview, unknown, sample, variables: personalize.VARIABLES });
}

router.get('/templates/new', (req, res, next) => renderTemplate(res, { id: null, name: '', subject: '', body: '', category: 'introduction' }).catch(next));

router.get('/templates/:id', async (req, res, next) => {
  try {
    const t = H.isId(req.params.id) ? await db.one('SELECT * FROM outreach_templates WHERE id = $1', [req.params.id]) : null;
    if (!t) return next();
    await renderTemplate(res, { ...t, preview_prospect: req.query.prospect });
  } catch (e) { next(e); }
});

router.post('/templates/:id', async (req, res, next) => {
  try {
    const isNew = req.params.id === 'new';
    const existing = !isNew && H.isId(req.params.id) ? await db.one('SELECT * FROM outreach_templates WHERE id = $1', [req.params.id]) : null;
    if (!isNew && !existing) return next();
    const t = {
      id: existing ? existing.id : null, name: v.oneLine(req.body.name, 120), subject: v.oneLine(req.body.subject, 300), body: v.str(req.body.body, 20000),
      category: ['introduction', 'follow_up', 'other'].includes(req.body.category) ? req.body.category : 'other', preview_prospect: req.body.preview_prospect,
    };
    const errors = {};
    if (!t.name) errors.name = 'Name the template.';
    if (!t.subject) errors.subject = 'Add a subject.';
    if (!t.body.trim()) errors.body = 'Write the message.';
    const unknown = personalize.unknownVariables(t.subject, t.body);
    if (unknown.length) errors.body = `Unknown variables: ${unknown.map((u) => `{{${u}}}`).join(', ')}`;
    if (/\bunsubscribe\b/i.test(t.body) && !/\{\{\s*unsubscribe_url/.test(t.body)) { /* fine: footer adds the link */ }
    if (req.body.action === 'preview' || Object.keys(errors).length) return renderTemplate(res, t, { errors: req.body.action === 'preview' ? {} : errors, status: req.body.action === 'preview' ? 200 : 422 });
    let id = t.id;
    if (existing) await db.query('UPDATE outreach_templates SET name = $2, subject = $3, body = $4, category = $5, updated_at = now() WHERE id = $1', [t.id, t.name, t.subject, t.body, t.category]);
    else id = (await db.one('INSERT INTO outreach_templates (name, subject, body, category) VALUES ($1,$2,$3,$4) RETURNING id', [t.name, t.subject, t.body, t.category])).id;
    req.flash('ok', 'Template saved. Campaign steps already created from it keep their own copy — edit those on the campaign.');
    res.redirect(303, `/admin/campaigns/templates/${id}`);
  } catch (e) { next(e); }
});

router.post('/templates/:id/archive', async (req, res, next) => {
  try {
    if (!H.isId(req.params.id)) return next();
    const archive = req.body.archive !== '0';
    await db.query(`UPDATE outreach_templates SET archived_at = ${archive ? 'now()' : 'NULL'} WHERE id = $1`, [req.params.id]);
    req.flash('ok', archive ? 'Template archived.' : 'Template restored.');
    res.redirect(303, '/admin/campaigns/templates');
  } catch (e) { next(e); }
});

router.post('/templates/:id/duplicate', async (req, res, next) => {
  try {
    const t = H.isId(req.params.id) ? await db.one('SELECT * FROM outreach_templates WHERE id = $1', [req.params.id]) : null;
    if (!t) return next();
    const r = await db.one('INSERT INTO outreach_templates (name, subject, body, category) VALUES ($1,$2,$3,$4) RETURNING id', [`${t.name} (copy)`, t.subject, t.body, t.category]);
    res.redirect(303, `/admin/campaigns/templates/${r.id}`);
  } catch (e) { next(e); }
});

// ---------------------------------------------------------------------------
// Campaign list
// ---------------------------------------------------------------------------
router.get('/', async (req, res, next) => {
  try {
    const status = ['active', 'paused', 'draft', 'completed', 'archived'].includes(req.query.status) ? req.query.status : '';
    const rows = await db.many(`
      SELECT c.*, a.email AS account_email,
        (SELECT count(*) FROM campaign_enrollments e WHERE e.campaign_id = c.id)::int AS enrolled,
        (SELECT count(*) FROM campaign_enrollments e WHERE e.campaign_id = c.id AND e.status = 'active')::int AS active_n,
        (SELECT count(*) FROM email_messages m WHERE m.campaign_id = c.id AND m.status = 'sent')::int AS sent,
        (SELECT count(*) FROM campaign_enrollments e WHERE e.campaign_id = c.id AND e.stop_reason = 'replied')::int AS replied,
        (SELECT count(*) FROM orders o WHERE o.campaign_id = c.id)::int AS orders
      FROM campaigns c LEFT JOIN email_accounts a ON a.id = c.account_id
      WHERE ${status ? 'c.status = $1' : `c.status <> 'archived'`} ORDER BY CASE c.status WHEN 'active' THEN 0 WHEN 'paused' THEN 1 WHEN 'draft' THEN 2 ELSE 3 END, c.created_at DESC`, status ? [status] : []);
    const settings = await getSettings();
    const readiness = await compliance.outreachReadiness();
    const queued = (await db.one(`SELECT count(*)::int AS n FROM email_messages WHERE kind = 'outreach' AND status IN ('queued','scheduled','sending')`)).n;
    res.render('admin/campaigns/list', { title: 'Campaigns', rows, status, paused: settings.outreach_global_pause, readiness, queued });
  } catch (e) { next(e); }
});

// ---------------------------------------------------------------------------
// Create / edit settings
// ---------------------------------------------------------------------------
function blankCampaign() {
  return { id: null, name: '', target_industry: '', target_state: '', target_city: '', account_id: null, send_days: [1, 2, 3, 4, 5], send_start_hour: 9, send_end_hour: 16, daily_limit: 25, start_date: null, notes: '', status: 'draft' };
}

async function renderCampaignForm(res, camp, { errors = {}, status = 200 } = {}) {
  const settings = await getSettings();
  const accts = (await accounts.list()).filter((a) => a.purpose === 'outreach');
  res.status(status).render('admin/campaigns/edit', { title: camp.id ? `Edit ${camp.name}` : 'New campaign', camp, errors, accts, industries: settings.prospect_industries, weekdays: tz.WEEKDAYS, tzName: tz.TZ });
}

function readCampaign(b, existing) {
  const days = [].concat(b.send_days || []).map((d) => parseInt(d, 10)).filter((d) => d >= 0 && d <= 6);
  return {
    ...(existing || blankCampaign()),
    name: v.oneLine(b.name, 150), target_industry: v.oneLine(b.target_industry, 80), target_state: v.oneLine(b.target_state, 30).toUpperCase(), target_city: v.oneLine(b.target_city, 80),
    account_id: H.isId(b.account_id) ? Number(b.account_id) : null, send_days: [...new Set(days)].sort(),
    send_start_hour: Math.max(0, Math.min(23, v.intOr(b.send_start_hour, 9))), send_end_hour: Math.max(1, Math.min(24, v.intOr(b.send_end_hour, 16))),
    daily_limit: Math.max(0, Math.min(accounts.OUTREACH_DAILY_CAP, v.intOr(b.daily_limit, 25))), start_date: v.isoDate(b.start_date) || null, notes: v.str(b.notes, 2000),
  };
}

function validateCampaign(camp) {
  const errors = {};
  if (!camp.name) errors.name = 'Name the campaign.';
  if (!camp.send_days.length) errors.send_days = 'Choose at least one sending day.';
  if (camp.send_end_hour <= camp.send_start_hour) errors.send_end_hour = 'The end hour must be after the start hour.';
  return errors;
}

router.get('/new', (req, res, next) => renderCampaignForm(res, blankCampaign()).catch(next));

router.post('/new', async (req, res, next) => {
  try {
    const camp = readCampaign(req.body);
    const errors = validateCampaign(camp);
    if (camp.account_id) {
      const a = await accounts.get(camp.account_id);
      if (!a || a.purpose !== 'outreach') errors.account_id = 'Choose an outreach account.';
    }
    if (Object.keys(errors).length) return renderCampaignForm(res, camp, { errors, status: 422 });
    const id = await db.tx(async (c) => {
      const r = (await c.query(
        `INSERT INTO campaigns (name, target_industry, target_state, target_city, account_id, send_days, send_start_hour, send_end_hour, daily_limit, start_date, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
        [camp.name, camp.target_industry, camp.target_state, camp.target_city, camp.account_id, camp.send_days, camp.send_start_hour, camp.send_end_hour, camp.daily_limit, camp.start_date, camp.notes, req.admin.id])).rows[0].id;
      // Default sequence: Day 1 introduction, Day 4 first follow-up, Day 10 final follow-up.
      let n = 0;
      for (const s of outreach.DEFAULT_SEQUENCE) {
        const t = (await c.query('SELECT * FROM outreach_templates WHERE name = $1 AND archived_at IS NULL ORDER BY id LIMIT 1', [s.template])).rows[0];
        if (!t) continue;
        n++;
        await c.query('INSERT INTO campaign_steps (campaign_id, step_no, day_offset, template_id, subject, body, thread_reply) VALUES ($1,$2,$3,$4,$5,$6,$7)', [r, n, s.day_offset, t.id, t.subject, t.body, n > 1 && s.thread_reply]);
      }
      await compliance.logEvent(c, { campaignId: r, event: 'created', detail: `Campaign "${camp.name}" created (draft)`, adminId: req.admin.id });
      return r;
    });
    req.flash('ok', 'Campaign created as a draft with the default 3-step sequence. Add prospects, review the emails, then activate it.');
    res.redirect(303, `/admin/campaigns/${id}`);
  } catch (e) { next(e); }
});

async function loadCampaign(id) {
  return H.isId(id) ? db.one('SELECT * FROM campaigns WHERE id = $1', [id]) : null;
}

router.get('/:id/edit', async (req, res, next) => {
  try {
    const camp = await loadCampaign(req.params.id);
    if (!camp) return next();
    await renderCampaignForm(res, camp);
  } catch (e) { next(e); }
});

router.post('/:id/edit', async (req, res, next) => {
  try {
    const existing = await loadCampaign(req.params.id);
    if (!existing) return next();
    const camp = readCampaign(req.body, existing);
    const errors = validateCampaign(camp);
    if (camp.account_id) {
      const a = await accounts.get(camp.account_id);
      if (!a || a.purpose !== 'outreach') errors.account_id = 'Choose an outreach account.';
    }
    if (existing.status === 'active' && !camp.account_id) errors.account_id = 'An active campaign needs a sending account. Pause it first to remove the account.';
    if (Object.keys(errors).length) return renderCampaignForm(res, camp, { errors, status: 422 });
    await db.query(
      `UPDATE campaigns SET name = $2, target_industry = $3, target_state = $4, target_city = $5, account_id = $6, send_days = $7, send_start_hour = $8,
         send_end_hour = $9, daily_limit = $10, start_date = $11, notes = $12, updated_at = now() WHERE id = $1`,
      [existing.id, camp.name, camp.target_industry, camp.target_state, camp.target_city, camp.account_id, camp.send_days, camp.send_start_hour, camp.send_end_hour, camp.daily_limit, camp.start_date, camp.notes]);
    if (existing.account_id !== camp.account_id) {
      // Move anything not yet sent to the new account (or pull it back).
      await db.query(`UPDATE email_messages SET status = 'cancelled', last_error = 'Campaign sending account changed' WHERE campaign_id = $1 AND status IN ('queued','scheduled')`, [existing.id]);
      await db.query('UPDATE campaign_enrollments SET pending_message_id = NULL WHERE campaign_id = $1', [existing.id]);
    }
    req.flash('ok', 'Campaign settings saved.');
    res.redirect(303, `/admin/campaigns/${existing.id}`);
  } catch (e) { next(e); }
});

// ---------------------------------------------------------------------------
// Campaign detail
// ---------------------------------------------------------------------------
router.get('/:id', async (req, res, next) => {
  try {
    const camp = await loadCampaign(req.params.id);
    if (!camp) return next();
    const enrFilter = ['active', 'paused', 'stopped', 'completed'].includes(req.query.enr) ? req.query.enr : '';
    const [steps, enrollments, stats, account, templates, settings, attributed] = await Promise.all([
      db.many('SELECT s.*, t.name AS template_name FROM campaign_steps s LEFT JOIN outreach_templates t ON t.id = s.template_id WHERE s.campaign_id = $1 ORDER BY s.step_no', [camp.id]),
      db.many(`SELECT e.*, p.business_name, p.contact_name, p.email, p.stage, p.outreach_paused FROM campaign_enrollments e JOIN prospects p ON p.id = e.prospect_id
        WHERE e.campaign_id = $1 ${enrFilter ? 'AND e.status = $2' : ''} ORDER BY CASE e.status WHEN 'active' THEN 0 WHEN 'paused' THEN 1 ELSE 2 END, e.next_step_due_at NULLS LAST, e.id LIMIT 500`, enrFilter ? [camp.id, enrFilter] : [camp.id]),
      outreach.campaignStats(camp.id),
      camp.account_id ? accounts.get(camp.account_id) : null,
      db.many('SELECT id, name, category FROM outreach_templates WHERE archived_at IS NULL ORDER BY category, id'),
      getSettings(),
      db.one(`SELECT count(*)::int AS orders, COALESCE(sum(CASE WHEN payment_status IN ('paid','partially_paid') THEN 1 ELSE 0 END), 0)::int AS paid FROM orders WHERE campaign_id = $1`, [camp.id]),
    ]);
    const act = await outreach.activationProblems(camp);
    const sampleRow = enrollments.find((e) => e.status === 'active') || null;
    const sample = sampleRow ? await db.one('SELECT * FROM prospects WHERE id = $1', [sampleRow.prospect_id]) : SAMPLE;
    const previews = steps.map((s) => outreach.preview(sample, { subject: s.subject, body: s.body }, { account, settings }));
    const win = outreach.campaignWindow(camp, account);
    res.render('admin/campaigns/show', {
      title: camp.name, camp, steps, enrollments, stats, account, templates, problems: act.problems, previews, sample, windowText: tz.describeWindow(win),
      paused: settings.outreach_global_pause, stopLabels: compliance.STOP_LABELS, enrFilter, attributed, unknownBySteps: steps.map((s) => personalize.unknownVariables(s.subject, s.body)),
      variables: personalize.VARIABLES,
    });
  } catch (e) { next(e); }
});

// ---------------------------------------------------------------------------
// Steps editor
// ---------------------------------------------------------------------------
router.post('/:id/steps', async (req, res, next) => {
  try {
    const camp = await loadCampaign(req.params.id);
    if (!camp) return next();
    if (camp.status === 'active') { req.flash('error', 'Pause the campaign before changing its emails.'); return res.redirect(303, `/admin/campaigns/${camp.id}#steps`); }
    const arr = (k) => [].concat(req.body[k] === undefined ? [] : req.body[k]);
    const days = arr('step_day'); const subjects = arr('step_subject'); const bodies = arr('step_body'); const tpls = arr('step_template'); const removes = arr('step_remove').map(String); const threads = arr('step_thread').map(String);
    const steps = [];
    for (let i = 0; i < days.length; i++) {
      if (removes.includes(String(i))) continue;
      steps.push({ day: Math.max(1, Math.min(365, v.intOr(days[i], 1))), subject: v.oneLine(subjects[i], 300), body: v.str(bodies[i], 20000), template_id: H.isId(tpls[i]) ? tpls[i] : null, thread: threads.includes(String(i)) });
    }
    if (H.isId(req.body.add_template)) {
      const t = await db.one('SELECT * FROM outreach_templates WHERE id = $1', [req.body.add_template]);
      if (t) {
        const lastDay = steps.length ? steps[steps.length - 1].day : 0;
        steps.push({ day: lastDay ? lastDay + Math.max(1, v.intOr(req.body.add_after_days, 4)) : 1, subject: t.subject, body: t.body, template_id: t.id, thread: steps.length > 0 });
      }
    }
    const problems = [];
    steps.sort((a, b) => a.day - b.day);
    steps.forEach((s, i) => {
      if (!s.subject || !s.body.trim()) problems.push(`Step ${i + 1} needs a subject and message.`);
      if (i > 0 && s.day === steps[i - 1].day) problems.push(`Steps ${i} and ${i + 1} are on the same day — space follow-ups at least a day apart.`);
      const bad = personalize.unknownVariables(s.subject, s.body);
      if (bad.length) problems.push(`Step ${i + 1} uses unknown variables: ${bad.join(', ')}.`);
    });
    if (steps.length > 8) problems.push('Use at most 8 steps — long sequences annoy people and hurt deliverability.');
    if (problems.length) { req.flash('error', problems.join(' ')); return res.redirect(303, `/admin/campaigns/${camp.id}#steps`); }
    await db.tx(async (c) => {
      const sentSteps = (await c.query(`SELECT DISTINCT step_no FROM email_messages WHERE campaign_id = $1 AND status IN ('sent','sending')`, [camp.id])).rows.map((r) => r.step_no);
      await c.query('DELETE FROM campaign_steps WHERE campaign_id = $1', [camp.id]);
      for (let i = 0; i < steps.length; i++) {
        const s = steps[i];
        await c.query('INSERT INTO campaign_steps (campaign_id, step_no, day_offset, template_id, subject, body, thread_reply) VALUES ($1,$2,$3,$4,$5,$6,$7)',
          [camp.id, i + 1, s.day, s.template_id, s.subject, s.body, i > 0 && s.thread]);
      }
      await c.query(`UPDATE email_messages SET status = 'cancelled', last_error = 'Campaign emails edited' WHERE campaign_id = $1 AND status IN ('queued','scheduled')`, [camp.id]);
      await c.query('UPDATE campaign_enrollments SET pending_message_id = NULL WHERE campaign_id = $1', [camp.id]);
      // Enrollments that already received every remaining step are complete.
      await c.query(`UPDATE campaign_enrollments SET status = 'completed', next_step_due_at = NULL WHERE campaign_id = $1 AND status IN ('active','paused') AND current_step >= $2 AND current_step > 0`, [camp.id, steps.length]);
      await compliance.logEvent(c, { campaignId: camp.id, event: 'edited', detail: `Sequence updated (${steps.length} step(s))${sentSteps.length ? '; prospects keep their progress' : ''}`, adminId: req.admin.id });
    });
    req.flash('ok', 'Sequence saved.');
    res.redirect(303, `/admin/campaigns/${camp.id}#steps`);
  } catch (e) { next(e); }
});

// ---------------------------------------------------------------------------
// Adding prospects
// ---------------------------------------------------------------------------
router.get('/:id/add', async (req, res, next) => {
  try {
    const camp = await loadCampaign(req.params.id);
    if (!camp) return next();
    const settings = await getSettings();
    const f = {
      industry: req.query.industry !== undefined ? v.oneLine(req.query.industry, 80) : camp.target_industry,
      state: (req.query.state !== undefined ? v.oneLine(req.query.state, 30) : camp.target_state).toUpperCase(),
      city: req.query.city !== undefined ? v.oneLine(req.query.city, 80) : camp.target_city,
      tag: v.oneLine(req.query.tag, 40).toLowerCase(), stage: ['new', 'ready', 'contacted', 'any'].includes(req.query.stage) ? req.query.stage : 'ready_new',
      contacted: req.query.contacted === 'never' ? 'never' : '',
    };
    const params = [camp.id]; const where = [`p.archived_at IS NULL`, `p.email <> ''`, `p.stage NOT IN (${C.NO_OUTREACH_STAGES.map((s) => `'${s}'`).join(',')})`, `NOT p.outreach_paused`,
      `NOT EXISTS (SELECT 1 FROM campaign_enrollments e WHERE e.prospect_id = p.id AND (e.campaign_id = $1 OR e.status IN ('active','paused')))`,
      `NOT EXISTS (SELECT 1 FROM suppressions s WHERE s.address = p.email_norm OR s.address = '@' || split_part(p.email_norm, '@', 2))`];
    const add = (sql, val) => { params.push(val); where.push(sql.replace('$?', `$${params.length}`)); };
    if (f.industry) add('p.industry = $?', f.industry);
    if (f.state) add('upper(p.state) = $?', f.state);
    if (f.city) add('p.city ILIKE $?', f.city);
    if (f.tag) add('$? = ANY(p.tags)', f.tag);
    if (f.stage === 'ready_new') where.push(`p.stage IN ('new','ready')`);
    else if (f.stage !== 'any') add('p.stage = $?', f.stage);
    if (f.contacted === 'never') where.push('p.last_contacted_at IS NULL');
    const rows = await db.many(`SELECT p.* FROM prospects p WHERE ${where.join(' AND ')} ORDER BY p.stage = 'ready' DESC, p.created_at LIMIT 500`, params);
    const tags = await db.many(`SELECT DISTINCT unnest(tags) AS t FROM prospects WHERE archived_at IS NULL ORDER BY 1 LIMIT 200`);
    res.render('admin/campaigns/add', { title: `Add prospects — ${camp.name}`, camp, rows, f, industries: settings.prospect_industries, tags: tags.map((t) => t.t) });
  } catch (e) { next(e); }
});

router.post('/:id/add', async (req, res, next) => {
  try {
    const camp = await loadCampaign(req.params.id);
    if (!camp || ['completed', 'archived'].includes(camp.status)) return next();
    const ids = [].concat(req.body.ids || []).filter(H.isId).slice(0, 1000);
    if (!ids.length) { req.flash('error', 'Select at least one prospect.'); return res.redirect(303, `/admin/campaigns/${camp.id}/add`); }
    const r = await db.tx((c) => outreach.enroll(c, camp.id, ids, req.admin.id));
    if (req.body.mark_ready) await db.query(`UPDATE prospects SET stage = 'ready', stage_changed_at = now() WHERE id = ANY($1) AND stage = 'new'`, [r.added]);
    req.flash('ok', `${r.added.length} prospect(s) added.${r.skipped.length ? ` ${r.skipped.length} skipped (${[...new Set(r.skipped.map((s) => s.reason))].join(', ')}).` : ''}${camp.status === 'active' ? ' They will receive step 1 during the next sending window.' : ' Nothing is sent until you activate the campaign.'}`);
    res.redirect(303, `/admin/campaigns/${camp.id}#prospects`);
  } catch (e) { next(e); }
});

router.post('/:id/enrollments/:eid', async (req, res, next) => {
  try {
    const camp = await loadCampaign(req.params.id);
    if (!camp || !H.isId(req.params.eid)) return next();
    const e = await db.one('SELECT * FROM campaign_enrollments WHERE id = $1 AND campaign_id = $2', [req.params.eid, camp.id]);
    if (!e) return next();
    const act = req.body.act;
    await db.tx(async (c) => {
      if (act === 'stop') await outreach.stopEnrollment(c, e.id, 'manual', req.admin.id);
      else if (act === 'pause') await outreach.setEnrollmentPaused(c, e.id, true, req.admin.id);
      else if (act === 'resume') await outreach.setEnrollmentPaused(c, e.id, false, req.admin.id);
      else if (act === 'remove' && !e.first_sent_at) {
        await c.query(`UPDATE email_messages SET status = 'cancelled', last_error = 'Removed from campaign' WHERE enrollment_id = $1 AND status IN ('queued','scheduled')`, [e.id]);
        await c.query('DELETE FROM campaign_enrollments WHERE id = $1', [e.id]);
        await compliance.logProspect(c, e.prospect_id, 'sequence', `Removed from campaign "${camp.name}".`, { adminId: req.admin.id });
      }
    });
    req.flash('ok', { stop: 'Sequence stopped for this prospect.', pause: 'Paused for this prospect.', resume: 'Resumed for this prospect.', remove: 'Removed from the campaign.' }[act] || 'Updated.');
    res.redirect(303, `/admin/campaigns/${camp.id}#prospects`);
  } catch (e) { next(e); }
});

// ---------------------------------------------------------------------------
// Activation (explicit) / pause / archive
// ---------------------------------------------------------------------------
router.get('/:id/activate', async (req, res, next) => {
  try {
    const camp = await loadCampaign(req.params.id);
    if (!camp) return next();
    const act = await outreach.activationProblems(camp);
    const settings = await getSettings();
    const sampleE = await db.one(`SELECT p.* FROM campaign_enrollments e JOIN prospects p ON p.id = e.prospect_id WHERE e.campaign_id = $1 AND e.status = 'active' ORDER BY e.id LIMIT 1`, [camp.id]);
    const sample = sampleE || SAMPLE;
    const previews = act.steps.map((s) => outreach.preview(sample, { subject: s.subject, body: s.body }, { account: act.account, settings }));
    const perDay = act.account ? Math.min(camp.daily_limit, accounts.effectiveDailyLimit(act.account)) : camp.daily_limit;
    res.render('admin/campaigns/activate', { title: `Activate ${camp.name}`, camp, act, previews, sample, perDay, windowText: tz.describeWindow(act.window), days: Math.ceil(act.enrolled / Math.max(1, perDay)) });
  } catch (e) { next(e); }
});

router.post('/:id/activate', async (req, res, next) => {
  try {
    const camp = await loadCampaign(req.params.id);
    if (!camp) return next();
    if (!req.body.confirm) { req.flash('error', 'Tick the confirmation box to activate the campaign.'); return res.redirect(303, `/admin/campaigns/${camp.id}/activate`); }
    const r = await outreach.activate(camp.id, req.admin.id);
    if (!r.ok) { req.flash('error', `Not activated: ${r.problems.join(' ')}`); return res.redirect(303, `/admin/campaigns/${camp.id}/activate`); }
    H.kick();
    req.flash('ok', 'Campaign activated. Emails go out one at a time during the sending window, within your daily limits.');
    res.redirect(303, `/admin/campaigns/${camp.id}`);
  } catch (e) { next(e); }
});

router.post('/:id/pause', async (req, res, next) => {
  try {
    const camp = await loadCampaign(req.params.id);
    if (!camp) return next();
    await outreach.pause(camp.id, req.admin.id);
    req.flash('ok', 'Campaign paused. Queued emails were pulled back; nothing more is sent until you resume.');
    res.redirect(303, H.backTo(req, `/admin/campaigns/${camp.id}`));
  } catch (e) { next(e); }
});

router.post('/:id/archive', async (req, res, next) => {
  try {
    const camp = await loadCampaign(req.params.id);
    if (!camp) return next();
    const archive = req.body.archive !== '0';
    await db.tx(async (c) => {
      if (archive) {
        await c.query(`UPDATE campaigns SET status = 'archived', updated_at = now() WHERE id = $1`, [camp.id]);
        const enr = (await c.query(`SELECT id FROM campaign_enrollments WHERE campaign_id = $1 AND status IN ('active','paused')`, [camp.id])).rows;
        for (const e of enr) await outreach.stopEnrollment(c, e.id, 'campaign archived', req.admin.id);
        await c.query(`UPDATE email_messages SET status = 'cancelled', last_error = 'Campaign archived' WHERE campaign_id = $1 AND status IN ('queued','scheduled')`, [camp.id]);
      } else {
        await c.query(`UPDATE campaigns SET status = 'paused', updated_at = now() WHERE id = $1 AND status = 'archived'`, [camp.id]);
      }
      await compliance.logEvent(c, { campaignId: camp.id, event: archive ? 'archived' : 'restored', detail: `Campaign "${camp.name}" ${archive ? 'archived' : 'restored (paused)'}`, adminId: req.admin.id });
    });
    req.flash('ok', archive ? 'Campaign archived and all its sequences stopped.' : 'Campaign restored as paused.');
    res.redirect(303, archive ? '/admin/campaigns' : `/admin/campaigns/${camp.id}`);
  } catch (e) { next(e); }
});

router.post('/:id/duplicate', async (req, res, next) => {
  try {
    const camp = await loadCampaign(req.params.id);
    if (!camp) return next();
    const id = await db.tx(async (c) => {
      const r = (await c.query(
        `INSERT INTO campaigns (name, target_industry, target_state, target_city, account_id, send_days, send_start_hour, send_end_hour, daily_limit, notes, created_by)
         SELECT name || ' (copy)', target_industry, target_state, target_city, account_id, send_days, send_start_hour, send_end_hour, daily_limit, notes, $2 FROM campaigns WHERE id = $1 RETURNING id`, [camp.id, req.admin.id])).rows[0].id;
      await c.query('INSERT INTO campaign_steps (campaign_id, step_no, day_offset, template_id, subject, body, thread_reply) SELECT $2, step_no, day_offset, template_id, subject, body, thread_reply FROM campaign_steps WHERE campaign_id = $1', [camp.id, r]);
      return r;
    });
    req.flash('ok', 'Campaign copied as a draft (without prospects).');
    res.redirect(303, `/admin/campaigns/${id}`);
  } catch (e) { next(e); }
});

module.exports = router;
