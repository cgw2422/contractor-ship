'use strict';
// Admin UI for email, inbox, prospects, pipeline, CSV import, campaigns, today and reports (HTTP level).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

let app; let agent; let settingsLib; let outbox; let accounts;
before(async () => {
  app = await h.setup();
  const admin = await h.createAdmin();
  agent = await h.loginAgent(admin);
  settingsLib = require('../src/lib/settings');
  outbox = require('../src/lib/mail/outbox');
  accounts = require('../src/lib/mail/accounts');
});
after(h.teardown);

const post = (url, data = {}) => agent.post(url).type('form').send({ _csrf: agent.csrf, ...data });
const flashOf = async () => (await agent.get('/admin/today')).text;

async function drainAll() {
  const settings = await settingsLib.getSettings({ fresh: true });
  let sent = 0;
  for (let i = 0; i < 10; i++) {
    let round = 0;
    for (const a of await h.db.many(`SELECT * FROM email_accounts WHERE status = 'active'`)) {
      const r = await outbox.processAccount(a, settings);
      round += r.filter((x) => x.status === 'sent').length;
    }
    sent += round;
    if (!round) break;
  }
  return sent;
}

test('CRM pages require login', async () => {
  for (const url of ['/admin/today', '/admin/inbox', '/admin/prospects', '/admin/prospects/board', '/admin/campaigns', '/admin/reports', '/admin/settings/email-accounts', '/admin/settings/outreach']) {
    const res = await h.request(app).get(url);
    assert.equal(res.status, 303, url);
  }
});

test('every new page renders (empty state)', async () => {
  const urls = ['/admin', '/admin/today', '/admin/inbox', '/admin/inbox?folder=unread', '/admin/inbox?folder=sent', '/admin/inbox?folder=drafts', '/admin/inbox?folder=scheduled',
    '/admin/inbox?folder=archive', '/admin/inbox/compose', '/admin/prospects', '/admin/prospects/board', '/admin/prospects/new', '/admin/prospects/import',
    '/admin/campaigns', '/admin/campaigns/new', '/admin/campaigns/templates', '/admin/campaigns/templates/new', '/admin/reports', '/admin/reports?by=industry',
    '/admin/reports?by=state', '/admin/financials', '/admin/settings', '/admin/settings/email-accounts', '/admin/settings/email-accounts/new?provider=mock',
    '/admin/settings/email-accounts/new?provider=smtp', '/admin/settings/email-accounts/new?provider=gmail', '/admin/settings/email-accounts/new?provider=microsoft',
    '/admin/settings/outreach', '/admin/settings/suppressions', '/admin/settings/email-log', '/admin/today/work/new', '/admin/today/work/followups'];
  for (const url of urls) {
    const res = await agent.get(url);
    assert.equal(res.status, 200, `${url} → ${res.status}`);
    assert.doesNotMatch(res.text, /style="/, `${url} has an inline style attribute (blocked by CSP)`);
  }
  const nav = (await agent.get('/admin')).text;
  for (const label of ['Dashboard', 'Today', 'Inbox', 'Prospects', 'Campaigns', 'Orders', 'Customers', 'Products', 'Suppliers', 'Financials', 'Reports', 'Settings']) assert.match(nav, new RegExp(`>${label}<`), label);
  assert.match(nav, /Today's goals/);
});

test('connect accounts, configure compliance, suppression list', async () => {
  let res = await post('/admin/settings/email-accounts', { provider: 'mock', email: 'cody@outreach.test', from_name: '', purpose: 'outreach', daily_limit: '40', send_days: ['1'], send_start_hour: '8', send_end_hour: '17' });
  assert.equal(res.status, 422);
  assert.match(res.text, /accurate sender name/);
  res = await post('/admin/settings/email-accounts', {
    provider: 'mock', email: 'cody@outreach.test', from_name: 'Cody at Contractor Print Supply', purpose: 'outreach', daily_limit: '40', min_interval_seconds: '0',
    send_days: ['0', '1', '2', '3', '4', '5', '6'], send_start_hour: '0', send_end_hour: '24', sync_enabled: '1', signature: 'Cody',
  });
  assert.equal(res.status, 303);
  const acct = await h.db.one(`SELECT * FROM email_accounts WHERE email_norm = 'cody@outreach.test'`);
  assert.equal(acct.purpose, 'outreach');
  assert.equal(acct.last_test_ok, true);
  res = await post('/admin/settings/email-accounts', { provider: 'mock', email: 'orders@print.test', from_name: 'Contractor Print Supply', purpose: 'transactional', daily_limit: '200', send_days: ['0', '1', '2', '3', '4', '5', '6'], send_start_hour: '0', send_end_hour: '24', sync_enabled: '1' });
  assert.equal(res.status, 303);
  // Duplicate address refused
  res = await post('/admin/settings/email-accounts', { provider: 'mock', email: 'cody@outreach.test', from_name: 'X', purpose: 'general', send_days: ['1'], send_start_hour: '8', send_end_hour: '17' });
  assert.equal(res.status, 422);
  // Password-based SMTP account stores an encrypted secret, never the plain password
  res = await post('/admin/settings/email-accounts', { provider: 'smtp', email: 'hello@smtp.test', from_name: 'Cody', purpose: 'general', send_days: ['1'], send_start_hour: '8', send_end_hour: '17', smtp_host: '127.0.0.1', smtp_port: '1', password: 'super-secret-app-pass' });
  assert.equal(res.status, 303);
  const smtp = await h.db.one(`SELECT * FROM email_accounts WHERE email_norm = 'hello@smtp.test'`);
  assert.ok(smtp.credentials_enc && !smtp.credentials_enc.includes('super-secret'));
  const page = await agent.get(`/admin/settings/email-accounts/${smtp.id}`);
  assert.doesNotMatch(page.text, /super-secret-app-pass/);
  assert.equal(smtp.last_test_ok, false);
  await post(`/admin/settings/email-accounts/${smtp.id}/delete`);
  assert.equal(await h.db.one('SELECT id FROM email_accounts WHERE id = $1', [smtp.id]), null);

  // Compliance settings: an incomplete address is refused
  res = await post('/admin/settings/outreach', { outreach_legal_name: 'Contractor Print Supply LLC', outreach_identification: 'This is a commercial message from Contractor Print Supply.', mailing_address: 'Nashville', goal_prospects_added: '50', goal_initial_contacts: '25', goal_conversations: '5', goal_gross_profit: '400', outreach_detect_opt_out: '1' });
  assert.equal(res.status, 303);
  assert.equal((await settingsLib.getSettings({ fresh: true })).mailing_address, '');
  res = await post('/admin/settings/outreach', { outreach_legal_name: 'Contractor Print Supply LLC', outreach_identification: 'This is a commercial message from Contractor Print Supply.', mailing_address: '123 Main Street\nNashville, TN 37201', goal_prospects_added: '40', goal_initial_contacts: '20', goal_conversations: '5', goal_gross_profit: '400.00', outreach_detect_opt_out: '1' });
  assert.equal(res.status, 303);
  await settingsLib.saveSettings({ website_url: 'https://print.example' });
  const s = await settingsLib.getSettings({ fresh: true });
  assert.equal(s.daily_goals.prospects_added, 40);
  assert.equal(s.daily_goals.gross_profit_cents, 40000);
  assert.equal(s.outreach_track_opens, false);

  res = await post('/admin/settings/suppressions', { addresses: 'blocked@nope.test, @spammy.test, not-an-email', reason: 'manual' });
  assert.equal(res.status, 303);
  const sup = await h.db.many('SELECT address FROM suppressions ORDER BY address');
  assert.deepEqual(sup.map((r) => r.address), ['@spammy.test', 'blocked@nope.test']);
  const csv = await agent.get('/admin/settings/suppressions?format=csv');
  assert.match(csv.text, /blocked@nope\.test/);
});

let prospectId;
test('prospects: create, duplicate warning, activity, follow-up, stage API, board', async () => {
  let res = await post('/admin/prospects/new', { business_name: '', email: 'bad' });
  assert.equal(res.status, 422);
  res = await post('/admin/prospects/new', { business_name: 'Smith Tree Service LLC', contact_name: 'Mike Smith', email: 'Mike@SmithTree.test', phone: '615-555-0101', industry: 'Tree services', city: 'Nashville', state: 'tn', tags: 'Spring, Big Trucks', custom_fields: 'Trucks: 4' });
  assert.equal(res.status, 303);
  const p = await h.db.one(`SELECT * FROM prospects WHERE business_name = 'Smith Tree Service LLC'`);
  prospectId = p.id;
  assert.equal(p.email, 'mike@smithtree.test');
  assert.equal(p.state, 'TN');
  assert.deepEqual(p.tags, ['spring', 'big trucks']);
  assert.equal(p.custom_fields.Trucks, '4');
  // Same email → duplicate warning (409), then save anyway
  res = await post('/admin/prospects/new', { business_name: 'Smith Trees', email: 'mike@smithtree.test' });
  assert.equal(res.status, 409);
  assert.match(res.text, /Possible duplicate/);
  // Suppressed email → saved as Do Not Contact
  res = await post('/admin/prospects/new', { business_name: 'Blocked Roofing', email: 'blocked@nope.test' });
  assert.equal(res.status, 303);
  assert.equal((await h.db.one(`SELECT stage FROM prospects WHERE business_name = 'Blocked Roofing'`)).stage, 'do_not_contact');

  const detail = await agent.get(`/admin/prospects/${p.id}`);
  assert.equal(detail.status, 200);
  assert.match(detail.text, /tel:6155550101|tel:\+?6155550101/);
  assert.match(detail.text, /sms:\+16155550101/);
  assert.match(detail.text, /<option value="do_not_contact"/);

  res = await post(`/admin/prospects/${p.id}/log`, { type: 'call', outcome: 'Talked — interested', message: 'Wants pricing on door hangers', meaningful: '1' });
  assert.equal(res.status, 303);
  let row = await h.db.one('SELECT * FROM prospects WHERE id = $1', [p.id]);
  assert.equal(row.stage, 'contacted');
  assert.ok(row.last_contacted_at);
  res = await post(`/admin/prospects/${p.id}/follow-up`, { in_days: '3', note: 'send quote' });
  row = await h.db.one('SELECT * FROM prospects WHERE id = $1', [p.id]);
  assert.match(row.next_follow_up_at, /^\d{4}-\d{2}-\d{2}$/);
  res = await post(`/admin/prospects/${p.id}/follow-up`, { done: '1' });
  assert.equal((await h.db.one('SELECT next_follow_up_at FROM prospects WHERE id = $1', [p.id])).next_follow_up_at, null);
  const acts = await h.db.many('SELECT type, data FROM prospect_activity WHERE prospect_id = $1', [p.id]);
  assert.ok(acts.some((a) => a.type === 'call' && a.data.meaningful === true));
  assert.ok(acts.some((a) => a.type === 'follow_up_done'));

  // Drag-and-drop endpoint (JSON + header CSRF)
  res = await agent.post(`/admin/prospects/${p.id}/stage`).set('Accept', 'application/json').set('x-csrf-token', agent.csrf).type('form').send({ stage: 'ready' });
  assert.equal(res.status, 200);
  assert.deepEqual([res.body.ok, res.body.stage], [true, 'ready']);
  res = await agent.post(`/admin/prospects/${p.id}/stage`).set('Accept', 'application/json').type('form').send({ stage: 'interested' });
  assert.equal(res.status, 403, 'stage change without CSRF must be refused');
  res = await agent.post(`/admin/prospects/${p.id}/stage`).set('Accept', 'application/json').set('x-csrf-token', agent.csrf).type('form').send({ stage: 'bogus' });
  assert.equal(res.status, 422);
  const board = await agent.get('/admin/prospects/board?industry=Tree%20services');
  assert.match(board.text, /data-stage="ready"[\s\S]*Smith Tree Service LLC/);
  const list = await agent.get('/admin/prospects?tag=spring');
  assert.match(list.text, /Smith Tree Service LLC/);
  const csv = await agent.get('/admin/prospects?format=csv');
  assert.match(csv.text, /Smith Tree Service LLC/);
  // Bulk actions: tag + stage
  const blocked = await h.db.one(`SELECT id FROM prospects WHERE business_name = 'Blocked Roofing'`);
  res = await post('/admin/prospects/bulk', { ids: [String(blocked.id)], bulk: 'tag', tag: 'Storm list' });
  assert.deepEqual((await h.db.one('SELECT tags FROM prospects WHERE id = $1', [blocked.id])).tags, ['storm list']);
  res = await post('/admin/prospects/bulk', { ids: [String(blocked.id)], bulk: 'archive' });
  assert.ok((await h.db.one('SELECT archived_at FROM prospects WHERE id = $1', [blocked.id])).archived_at);
  const work = await agent.get('/admin/today/work/new');
  assert.equal(work.status, 200);
});

test('CSV import: mapping, validation, duplicates, suppression, never sends', async () => {
  const csv = [
    'Company,Owner,E-mail,Phone,Town,ST,Category',
    'Green Lawn Co,Ana Diaz,ana@greenlawn.test,615-555-0102,Franklin,TN,Lawn care',
    'Bad Email Fencing,Bo,not-an-email,,Franklin,TN,Fencing',
    'Green Lawn Again,Ana,ana@greenlawn.test,,Franklin,TN,Lawn care',
    'Smith Trees Dup,Mike,mike@smithtree.test,,Nashville,TN,Tree services',
    'Spam Co,Sam,sam@spammy.test,,Memphis,TN,Roofing',
    ',No Business,nobiz@x.test,,,,',
    'Phone Only Paving,Pat,,615-555-0199,Murfreesboro,TN,Concrete',
  ].join('\n');
  const before = (await h.db.one('SELECT count(*)::int AS n FROM email_messages')).n;
  let res = await agent.post(`/admin/prospects/import?_csrf=${encodeURIComponent(agent.csrf)}`).attach('file', Buffer.from(csv), { filename: 'leads.csv', contentType: 'text/csv' });
  assert.equal(res.status, 303);
  const impUrl = res.headers.location;
  const imp = await h.db.one('SELECT * FROM prospect_imports ORDER BY id DESC LIMIT 1');
  assert.equal(imp.total_rows, 7);
  // Guessed mapping
  assert.equal(imp.mapping.business_name, 0);
  assert.equal(imp.mapping.email, 2);
  res = await post(`${impUrl}/map`, { map_business_name: '0', map_contact_name: '1', map_email: '2', map_phone: '3', map_city: '4', map_state: '5', map_industry: '6', tags: 'tn-list', lead_source: 'Google Maps', duplicate_mode: 'skip' });
  assert.equal(res.status, 303);
  const review = await agent.get(impUrl);
  assert.match(review.text, /Invalid email format/);
  assert.match(review.text, /Same email as row 2/);
  assert.match(review.text, /Matches prospect/);
  assert.match(review.text, /do-not-contact list/);
  assert.match(review.text, /Missing business name/);
  res = await post(`${impUrl}/commit`);
  assert.equal(res.status, 303);
  const done = await h.db.one('SELECT * FROM prospect_imports WHERE id = $1', [imp.id]);
  assert.equal(done.status, 'completed');
  assert.equal(done.imported_count, 2); // Green Lawn Co + Phone Only Paving
  assert.equal(done.invalid_count, 2);
  assert.equal(done.duplicate_count, 2);
  assert.equal(done.suppressed_count, 1);
  const green = await h.db.one(`SELECT * FROM prospects WHERE business_name = 'Green Lawn Co'`);
  assert.deepEqual(green.tags, ['tn-list']);
  assert.equal(green.lead_source, 'Google Maps');
  assert.equal(green.stage, 'new');
  assert.equal((await h.db.one('SELECT count(*)::int AS n FROM email_messages')).n, before, 'importing must not send or queue email');
  const report = await agent.get(`${impUrl}/report.csv`);
  assert.match(report.text, /Bad Email Fencing/);
  // Re-committing is refused
  await post(`${impUrl}/commit`);
  assert.equal((await h.db.one(`SELECT count(*)::int AS n FROM prospects WHERE business_name = 'Green Lawn Co'`)).n, 1);
  // Non-CSV upload refused
  res = await agent.post(`/admin/prospects/import?_csrf=${encodeURIComponent(agent.csrf)}`).attach('file', h.PNG, { filename: 'x.png', contentType: 'image/png' });
  assert.equal(res.headers.location, '/admin/prospects/import');
});

test('one-to-one outreach email: preview, send, reply sync, threaded reply from the inbox', async () => {
  let res = await post(`/admin/prospects/${prospectId}/email`, { action: 'preview', subject: 'Door hangers for {{business_name}}', body: 'Hey {{first_name}},\n\nQuick question about {{bogus}}.' });
  assert.equal(res.status, 200);
  assert.match(res.text, /Door hangers for Smith Tree Service LLC/);
  assert.match(res.text, /Unknown variables/);
  res = await post(`/admin/prospects/${prospectId}/email`, { action: 'send', subject: 'Door hangers', body: 'Hey {{bogus}}' });
  assert.equal(res.status, 422);
  const tpl = await h.db.one(`SELECT * FROM outreach_templates WHERE name = 'Door hanger outreach'`);
  res = await post(`/admin/prospects/${prospectId}/email`, { action: 'send', template_id: String(tpl.id), subject: tpl.subject, body: tpl.body });
  assert.equal(res.status, 303);
  const msg = await h.db.one(`SELECT * FROM email_messages WHERE prospect_id = $1 AND kind = 'outreach' ORDER BY id DESC LIMIT 1`, [prospectId]);
  assert.equal(msg.subject, 'Door hangers for Smith Tree Service LLC');
  assert.match(msg.body_text, /^Hey Mike,/);
  assert.match(msg.body_text, /123 Main Street/);
  assert.match(msg.body_text, /\/u\//);
  assert.deepEqual(msg.recipients, ['mike@smithtree.test']);
  assert.equal(await drainAll(), 1);
  const sent = await h.db.one('SELECT status FROM email_messages WHERE id = $1', [msg.id]);
  assert.equal(sent.status, 'sent');
  assert.equal((await h.db.one('SELECT stage FROM prospects WHERE id = $1', [prospectId])).stage, 'contacted');

  // Simulated reply arrives on the test mailbox and threads onto the conversation
  res = await post('/admin/inbox/simulate', { account_id: String(msg.account_id), from: 'mike@smithtree.test', subject: `Re: ${msg.subject}`, body: 'Yes — what would 1,000 cost?', thread_id: String(msg.thread_id), return_to: `/admin/inbox/${msg.thread_id}` });
  assert.equal(res.status, 303);
  const inbound = await h.db.one(`SELECT * FROM email_messages WHERE direction = 'in' ORDER BY id DESC LIMIT 1`);
  assert.equal(inbound.thread_id, msg.thread_id);
  assert.equal((await h.db.one('SELECT stage FROM prospects WHERE id = $1', [prospectId])).stage, 'replied');
  let inbox = await agent.get('/admin/inbox?folder=unread');
  assert.match(inbox.text, /Smith Tree Service LLC/);
  const thread = await agent.get(`/admin/inbox/${msg.thread_id}`);
  assert.match(thread.text, /what would 1,000 cost/);
  assert.equal((await h.db.one('SELECT unread_count FROM email_threads WHERE id = $1', [msg.thread_id])).unread_count, 0, 'opening marks read');

  res = await agent.post(`/admin/inbox/${msg.thread_id}/reply?_csrf=${encodeURIComponent(agent.csrf)}`)
    .field('_csrf', agent.csrf).field('message_id', String(inbound.id)).field('mode', 'reply').field('account_id', String(msg.account_id))
    .field('body', 'Hi Mike — 1,000 door hangers are $249 including design.').field('include_quote', '1').field('action', 'send')
    .attach('attachments', h.PDF, { filename: 'price-sheet.pdf', contentType: 'application/pdf' });
  assert.equal(res.status, 303);
  const reply = await h.db.one(`SELECT * FROM email_messages WHERE direction = 'out' ORDER BY id DESC LIMIT 1`);
  assert.equal(reply.thread_id, msg.thread_id);
  assert.equal(reply.in_reply_to, inbound.message_id_header);
  assert.equal(reply.subject, `Re: ${msg.subject}`);
  assert.equal(reply.kind, 'normal');
  assert.match(reply.body_text, /> Yes — what would 1,000 cost\?/);
  assert.equal((await h.db.one('SELECT count(*)::int AS n FROM email_attachments WHERE message_id = $1', [reply.id])).n, 1);
  assert.equal(await drainAll(), 1);
  const mock = await h.db.one(`SELECT raw FROM mock_mailbox WHERE direction = 'out' ORDER BY id DESC LIMIT 1`);
  assert.match(mock.raw, /In-Reply-To: <[^>]+>/);
  assert.match(mock.raw, /price-sheet\.pdf/);

  // Archive / unarchive / link to an order number that doesn't exist
  await post(`/admin/inbox/${msg.thread_id}/archive`, { archive: '1' });
  inbox = await agent.get('/admin/inbox?folder=archive');
  assert.match(inbox.text, new RegExp(`/admin/inbox/${msg.thread_id}"`));
  await post(`/admin/inbox/${msg.thread_id}/archive`, { archive: '0' });
  res = await post(`/admin/inbox/${msg.thread_id}/link`, { order: 'CPS-9999' });
  assert.equal(res.status, 303);
  const search = await agent.get('/admin/inbox?q=1%2C000');
  assert.match(search.text, /Door hangers for Smith Tree/);
});

test('compose: validation, drafts, scheduling, cancel, bounced recipients blocked', async () => {
  const acct = await h.db.one(`SELECT * FROM email_accounts WHERE purpose = 'transactional'`);
  let res = await agent.post(`/admin/inbox/compose?_csrf=${encodeURIComponent(agent.csrf)}`).field('_csrf', agent.csrf).field('action', 'send').field('to', 'nope').field('subject', '').field('body', '');
  assert.equal(res.status, 422);
  res = await agent.post(`/admin/inbox/compose?_csrf=${encodeURIComponent(agent.csrf)}`).field('_csrf', agent.csrf).field('action', 'draft').field('to', 'friend@example.test').field('subject', 'Draft subject').field('body', 'later');
  assert.equal(res.status, 303);
  const draft = await h.db.one(`SELECT * FROM email_messages WHERE status = 'draft' ORDER BY id DESC LIMIT 1`);
  assert.equal(draft.subject, 'Draft subject');
  const drafts = await agent.get('/admin/inbox?folder=drafts');
  assert.match(drafts.text, /Draft subject/);
  const future = new Date(Date.now() + 3 * 86400000);
  const tz = require('../src/lib/tz');
  const p = tz.zonedParts(future);
  const local = `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}T10:30`;
  res = await agent.post(`/admin/inbox/compose?_csrf=${encodeURIComponent(agent.csrf)}`).field('_csrf', agent.csrf).field('action', 'schedule').field('draft_id', String(draft.id))
    .field('account_id', String(acct.id)).field('to', 'friend@example.test').field('subject', 'Scheduled hello').field('body', 'Hi there').field('send_at', local)
    .attach('attachments', h.PNG, { filename: 'logo.png', contentType: 'image/png' });
  assert.equal(res.status, 303);
  const sched = await h.db.one(`SELECT * FROM email_messages WHERE subject = 'Scheduled hello'`);
  assert.equal(sched.status, 'scheduled');
  assert.ok(new Date(sched.scheduled_at) > new Date());
  assert.equal(await h.db.one('SELECT id FROM email_messages WHERE id = $1', [draft.id]), null, 'draft replaced');
  assert.equal(await drainAll(), 0, 'scheduled email is not sent early');
  const outq = await agent.get('/admin/inbox?folder=scheduled');
  assert.match(outq.text, /Scheduled hello/);
  await post(`/admin/inbox/messages/${sched.id}/cancel`);
  assert.equal((await h.db.one('SELECT status FROM email_messages WHERE id = $1', [sched.id])).status, 'cancelled');
  // Address that hard-bounced can't be emailed
  await h.db.query(`INSERT INTO suppressions (address, reason, source) VALUES ('gone@bounce.test','bounce','test')`);
  res = await agent.post(`/admin/inbox/compose?_csrf=${encodeURIComponent(agent.csrf)}`).field('_csrf', agent.csrf).field('action', 'send').field('account_id', String(acct.id)).field('to', 'gone@bounce.test').field('subject', 'Hi').field('body', 'Hi');
  assert.equal(res.status, 422);
  assert.match(res.text, /suppressed/);
});

test('campaigns: default sequence, enrollment, explicit activation, pause, templates', async () => {
  const acct = await h.db.one(`SELECT * FROM email_accounts WHERE purpose = 'outreach'`);
  let res = await post('/admin/campaigns/new', { name: 'Lawn care — Franklin', target_industry: 'Lawn care', target_city: 'Franklin', target_state: 'TN', account_id: String(acct.id), daily_limit: '20', send_days: ['0', '1', '2', '3', '4', '5', '6'], send_start_hour: '0', send_end_hour: '24' });
  assert.equal(res.status, 303);
  const camp = await h.db.one(`SELECT * FROM campaigns WHERE name = 'Lawn care — Franklin'`);
  assert.equal(camp.status, 'draft');
  const steps = await h.db.many('SELECT * FROM campaign_steps WHERE campaign_id = $1 ORDER BY step_no', [camp.id]);
  assert.deepEqual(steps.map((s) => s.day_offset), [1, 4, 10]);
  assert.deepEqual(steps.map((s) => s.thread_reply), [false, true, true]);

  let show = await agent.get(`/admin/campaigns/${camp.id}`);
  assert.match(show.text, /Add at least one prospect/);
  // Activation blocked with problems; nothing queued
  res = await post(`/admin/campaigns/${camp.id}/activate`, { confirm: '1' });
  assert.equal((await h.db.one('SELECT status FROM campaigns WHERE id = $1', [camp.id])).status, 'draft');

  const add = await agent.get(`/admin/campaigns/${camp.id}/add`);
  assert.match(add.text, /Green Lawn Co/);
  assert.doesNotMatch(add.text, /Smith Tree Service/, 'replied prospects are not eligible');
  const green = await h.db.one(`SELECT id FROM prospects WHERE business_name = 'Green Lawn Co'`);
  const smith = await h.db.one(`SELECT id FROM prospects WHERE business_name = 'Smith Tree Service LLC'`);
  res = await post(`/admin/campaigns/${camp.id}/add`, { ids: [String(green.id), String(smith.id)], mark_ready: '1' });
  const enr = await h.db.many('SELECT * FROM campaign_enrollments WHERE campaign_id = $1', [camp.id]);
  assert.deepEqual(enr.map((e) => e.prospect_id), [green.id]);
  assert.equal((await h.db.one('SELECT stage FROM prospects WHERE id = $1', [green.id])).stage, 'ready');

  // Edit steps: reject unknown variables; accept a valid change
  res = await post(`/admin/campaigns/${camp.id}/steps`, { step_day: ['1', '4', '10'], step_subject: steps.map((s) => s.subject), step_body: ['Hi {{nope}}', steps[1].body, steps[2].body], step_template: steps.map((s) => String(s.template_id)), step_thread: ['1', '2'] });
  assert.match((await agent.get(`/admin/campaigns/${camp.id}`)).text, /unknown variables/i);
  res = await post(`/admin/campaigns/${camp.id}/steps`, { step_day: ['1', '5', '12'], step_subject: steps.map((s) => s.subject), step_body: steps.map((s) => s.body), step_template: steps.map((s) => String(s.template_id)), step_thread: ['1', '2'] });
  assert.deepEqual((await h.db.many('SELECT day_offset FROM campaign_steps WHERE campaign_id = $1 ORDER BY step_no', [camp.id])).map((r) => r.day_offset), [1, 5, 12]);

  const review = await agent.get(`/admin/campaigns/${camp.id}/activate`);
  assert.equal(review.status, 200);
  assert.match(review.text, /Exactly what Green Lawn Co will receive/);
  assert.match(review.text, /Hey Ana,/);
  assert.match(review.text, /123 Main Street/);
  // Confirmation required
  res = await post(`/admin/campaigns/${camp.id}/activate`, {});
  assert.equal((await h.db.one('SELECT status FROM campaigns WHERE id = $1', [camp.id])).status, 'draft');
  assert.equal((await h.db.one(`SELECT count(*)::int AS n FROM email_messages WHERE campaign_id = $1`, [camp.id])).n, 0, 'nothing is queued before activation');
  res = await post(`/admin/campaigns/${camp.id}/activate`, { confirm: '1' });
  assert.equal((await h.db.one('SELECT status FROM campaigns WHERE id = $1', [camp.id])).status, 'active');
  await require('../src/lib/outreach').materialize();
  assert.equal(await drainAll(), 1);
  show = await agent.get(`/admin/campaigns/${camp.id}`);
  assert.match(show.text, /1 of 3 sent/);
  // Pause pulls the campaign back
  await post(`/admin/campaigns/${camp.id}/pause`);
  assert.equal((await h.db.one('SELECT status FROM campaigns WHERE id = $1', [camp.id])).status, 'paused');
  // Global pause and resume
  res = await post('/admin/settings/outreach/pause-all', { return_to: 'campaigns' });
  assert.equal(res.headers.location, '/admin/campaigns');
  assert.equal((await settingsLib.getSettings({ fresh: true })).outreach_global_pause, true);
  await post('/admin/settings/outreach/resume');
  assert.equal((await settingsLib.getSettings({ fresh: true })).outreach_global_pause, false);

  // Templates: create with an unknown variable fails, valid saves; preview uses fallbacks
  res = await post('/admin/campaigns/templates/new', { name: 'Yard signs', category: 'introduction', subject: 'Yard signs for {{business_name}}', body: 'Hi {{nope}}' });
  assert.equal(res.status, 422);
  res = await post('/admin/campaigns/templates/new', { name: 'Yard signs', category: 'introduction', subject: 'Yard signs for {{business_name}}', body: 'Hey {{first_name}}, signs for {{city|your town}}?' });
  assert.equal(res.status, 303);
  const t = await h.db.one(`SELECT * FROM outreach_templates WHERE name = 'Yard signs'`);
  const tp = await agent.get(`/admin/campaigns/templates/${t.id}`);
  assert.match(tp.text, /Yard signs for Smith Tree Service LLC/);

  // Enrollment stop
  const e = await h.db.one('SELECT * FROM campaign_enrollments WHERE campaign_id = $1', [camp.id]);
  await post(`/admin/campaigns/${camp.id}/enrollments/${e.id}`, { act: 'stop' });
  assert.equal((await h.db.one('SELECT status FROM campaign_enrollments WHERE id = $1', [e.id])).status, 'stopped');
  const log = await agent.get('/admin/settings/email-log?event=activated');
  assert.match(log.text, /Lawn care — Franklin/);
});

test('today, dashboard goals, reports and conversion', async () => {
  const today = await agent.get('/admin/today');
  assert.equal(today.status, 200);
  assert.match(today.text, /Personalized initial contacts/);
  assert.match(today.text, /Meaningful sales conversations/);
  const smith = await h.db.one(`SELECT * FROM prospects WHERE business_name = 'Smith Tree Service LLC'`);
  let res = await post(`/admin/prospects/${smith.id}/convert`, { return_to: `/admin/prospects/${smith.id}` });
  assert.equal(res.status, 303);
  const p = await h.db.one('SELECT * FROM prospects WHERE id = $1', [smith.id]);
  assert.equal(p.stage, 'customer');
  assert.ok(p.customer_id);
  const cust = await agent.get(`/admin/customers/${p.customer_id}`);
  assert.match(cust.text, /Communications/);
  assert.match(cust.text, /Door hangers for Smith Tree/);
  const rep = await agent.get('/admin/reports?period=month');
  assert.equal(rep.status, 200);
  assert.match(rep.text, /Reply rate/);
  const csv = await agent.get('/admin/reports?period=month&by=industry&format=csv');
  assert.match(csv.text, /Tree services/);
  // Skip moves to the next prospect in the queue
  res = await post('/admin/today/work/new/skip', { id: '999999' });
  assert.equal(res.status, 303);
  assert.ok(await flashOf());
});
