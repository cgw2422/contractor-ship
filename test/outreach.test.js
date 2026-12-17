'use strict';
// Email, outreach & CRM engine tests — real PostgreSQL, a local mock mailbox and a real local SMTP server.
const test = require('node:test');
const assert = require('node:assert');
const h = require('./helpers');

const { db } = h;
let accounts; let outbox; let outreach; let compliance; let sync; let ingest; let prospects; let personalize; let settingsLib; let worker;

async function raw(opts) {
  const MailComposer = require('nodemailer/lib/mail-composer');
  return (await new MailComposer(opts).compile().build()).toString('utf8');
}

async function deliverInbound(accountId, mail) {
  await db.query(`INSERT INTO mock_mailbox (account_id, direction, raw) VALUES ($1,'in',$2)`, [accountId, await raw(mail)]);
  return sync.syncAccount(accountId);
}

async function makeAccount(fields = {}) {
  const f = {
    provider: 'mock', auth_type: 'none', email: 'cody@outreach.test', from_name: 'Cody Smith', purpose: 'outreach', daily_limit: 50,
    min_interval_seconds: 0, send_days: [0, 1, 2, 3, 4, 5, 6], send_start_hour: 0, send_end_hour: 24, signature: 'Cody\nContractor Print Supply', ...fields,
  };
  return db.one(
    `INSERT INTO email_accounts (provider, auth_type, email, from_name, purpose, daily_limit, min_interval_seconds, send_days, send_start_hour, send_end_hour, signature)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
    [f.provider, f.auth_type, f.email, f.from_name, f.purpose, f.daily_limit, f.min_interval_seconds, f.send_days, f.send_start_hour, f.send_end_hour, f.signature]
  );
}

async function makeProspect(fields = {}) {
  return db.tx((c) => prospects.create(c, prospects.normalizeInput({ business_name: 'Oak Tree Pros', contact_name: 'Jamie Lee', email: 'jamie@oaktree.test', industry: 'Tree services', city: 'Nashville', state: 'TN', ...fields })));
}

async function drain(accountId, max = 20) {
  const settings = await settingsLib.getSettings({ fresh: true });
  let sent = 0;
  for (let i = 0; i < max; i++) {
    const acct = await accounts.get(accountId);
    const r = await outbox.processAccount(acct, settings);
    const s = r.filter((x) => x.status === 'sent').length;
    sent += s;
    if (!r.length || !s) break;
  }
  return sent;
}

async function configureCompliance() {
  await settingsLib.saveSettings({ mailing_address: '123 Main Street, Suite 4\nNashville, TN 37201', website_url: 'https://print.example', outreach_legal_name: 'Contractor Print Supply LLC' });
  settingsLib.clearCache();
}

test.before(async () => {
  await h.setup();
  accounts = require('../src/lib/mail/accounts');
  outbox = require('../src/lib/mail/outbox');
  outreach = require('../src/lib/outreach');
  compliance = require('../src/lib/mail/compliance');
  sync = require('../src/lib/mail/sync');
  ingest = require('../src/lib/mail/ingest');
  prospects = require('../src/lib/prospects');
  personalize = require('../src/lib/mail/personalize');
  settingsLib = require('../src/lib/settings');
  worker = require('../src/lib/worker');
});
test.after(h.teardown);

test('templates are pre-populated and personalization uses natural fallbacks', async () => {
  const tpls = await db.many('SELECT name, subject FROM outreach_templates ORDER BY id');
  assert.deepStrictEqual(tpls.map((t) => t.name), ['Introduction', 'Door hanger outreach', 'First follow-up', 'Final follow-up']);
  const vars = personalize.prospectVars({ business_name: '', contact_name: 'ACME ROOFING LLC', industry: 'Other' }, {});
  const r = personalize.renderTemplate({ subject: 'Door hangers for {{business_name}}', body: 'Hey {{first_name}},\nWe help {{industry}} pros in {{city}}. {{ website | }}' }, vars);
  assert.strictEqual(r.subject, 'Door hangers for your business');
  assert.match(r.body, /^Hey there,/);
  assert.match(r.body, /We help your line of work pros in your area\./);
  assert.doesNotMatch(r.body + r.subject, /\{\{|\}\}/);
  assert.strictEqual(personalize.firstNameFrom('PAT SMITH'), 'Pat');
  assert.strictEqual(personalize.firstNameFrom('Mr. john doe'), 'John');
  assert.deepStrictEqual(personalize.unknownVariables('Hi {{first_name}} {{favorite_color}}'), ['favorite_color']);
});

test('outreach is blocked until sender identification and a mailing address are configured', async () => {
  const before = await compliance.outreachReadiness();
  assert.strictEqual(before.ready, false);
  assert.ok(before.problems.some((p) => p.key === 'address'));
  await configureCompliance();
  const after = await compliance.outreachReadiness();
  assert.strictEqual(after.ready, true, JSON.stringify(after.problems));
});

test('individual outreach email: personalized, single recipient, unsubscribe + footer, no duplicates', async () => {
  const acct = await makeAccount();
  const p = await makeProspect();
  const settings = await settingsLib.getSettings({ fresh: true });
  const tpl = await db.one(`SELECT * FROM outreach_templates WHERE name = 'Door hanger outreach'`);
  const q = await db.tx((c) => outreach.queueOutreach(c, { account: acct, prospect: p, subject: tpl.subject, body: tpl.body, settings, dedupeKey: 'manual:abc' }));
  const again = await db.tx((c) => outreach.queueOutreach(c, { account: acct, prospect: p, subject: tpl.subject, body: tpl.body, settings, dedupeKey: 'manual:abc' }));
  assert.strictEqual(again.duplicate, true);
  assert.strictEqual(again.message.id, q.message.id);
  const r1 = await outbox.deliver(q.message.id);
  const r2 = await outbox.deliver(q.message.id);
  assert.strictEqual(r1.status, 'sent');
  assert.strictEqual(r2.status, 'not_claimed');
  const out = await db.many(`SELECT * FROM mock_mailbox WHERE direction = 'out'`);
  assert.strictEqual(out.length, 1);
  const parsedOut = await require('mailparser').simpleParser(out[0].raw);
  const m = out[0].raw.replace(/\r\n[ \t]+/g, ' ') + '\n' + parsedOut.text;
  assert.deepStrictEqual(out[0].envelope_to, ['jamie@oaktree.test']);
  assert.match(m, /Subject: Door hangers for Oak Tree Pros/);
  assert.match(m, /Hey Jamie,/);
  assert.match(m, /List-Unsubscribe: <https:\/\/print\.example\/u\/[A-Za-z0-9_-]+>/);
  assert.match(m, /List-Unsubscribe-Post: List-Unsubscribe=One-Click/);
  assert.match(m, /123 Main Street, Suite 4, Nashville, TN 37201/);
  assert.match(m, /commercial message/);
  assert.doesNotMatch(m, /^Bcc:/m);
  const pr = await db.one('SELECT * FROM prospects WHERE id = $1', [p.id]);
  assert.strictEqual(pr.stage, 'contacted');
  assert.ok(pr.last_contacted_at);
  const log = await db.many('SELECT event FROM email_send_log WHERE message_id = $1 ORDER BY id', [q.message.id]);
  assert.deepStrictEqual(log.map((x) => x.event), ['queued', 'sent']);
});

test('real SMTP transport delivers to a local SMTP server (custom SMTP account)', async () => {
  const { SMTPServer } = require('smtp-server');
  const received = [];
  const server = new SMTPServer({
    authOptional: false, disabledCommands: ['STARTTLS'],
    onAuth(auth, session, cb) { cb(auth.username === 'u@smtp.test' && auth.password === 'pw123' ? null : new Error('bad'), { user: auth.username }); },
    onData(stream, session, cb) { let d = ''; stream.on('data', (x) => { d += x; }); stream.on('end', () => { received.push({ rcpt: session.envelope.rcptTo.map((r) => r.address), d }); cb(); }); },
  });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const port = server.server.address().port;
  try {
    const secretbox = require('../src/lib/secretbox');
    const acct = await db.one(
      `INSERT INTO email_accounts (provider, auth_type, email, from_name, purpose, smtp_host, smtp_port, smtp_secure, username, credentials_enc, sync_enabled, daily_limit, min_interval_seconds)
       VALUES ('smtp','password','u@smtp.test','Office','general','127.0.0.1',$1,false,'u@smtp.test',$2,false,100,0) RETURNING *`, [port, secretbox.encrypt({ password: 'pw123' })]
    );
    assert.doesNotMatch(acct.credentials_enc, /pw123/);
    const test1 = await accounts.testConnection(acct);
    assert.strictEqual(test1.ok, true, test1.message);
    const q = await db.tx((c) => outbox.queueMessage(c, { account: acct, to: 'someone@customer.test', subject: 'Hello', body: 'Testing 123' }));
    const res = await outbox.deliver(q.message.id);
    assert.strictEqual(res.status, 'sent');
    assert.strictEqual(received.length, 1);
    assert.deepStrictEqual(received[0].rcpt, ['someone@customer.test']);
    assert.match(received[0].d, /Testing 123/);
    // wrong password → account flagged, message kept in queue
    await accounts.saveCredentials(acct.id, { password: 'wrong' });
    const q2 = await db.tx((c) => outbox.queueMessage(c, { account: acct, to: 'b@customer.test', subject: 'Hi', body: 'x' }));
    const res2 = await outbox.deliver(q2.message.id);
    assert.strictEqual(res2.status, 'failed');
    const after = await accounts.get(acct.id);
    assert.strictEqual(after.status, 'error');
    const m2 = await db.one('SELECT status FROM email_messages WHERE id = $1', [q2.message.id]);
    assert.strictEqual(m2.status, 'queued');
  } finally {
    await new Promise((res) => server.close(res));
  }
});

test('campaign: requires activation, sends individually, follow-ups thread, reply stops the sequence', async () => {
  const acct = await accounts.get((await db.one(`SELECT id FROM email_accounts WHERE email = 'cody@outreach.test'`)).id);
  const a = await makeProspect({ business_name: 'Green Lawn Co', contact_name: 'Alex Green', email: 'alex@greenlawn.test', industry: 'Lawn care' });
  const b = await makeProspect({ business_name: 'Bright Roofing', contact_name: '', email: 'info@bright.test', industry: 'Roofing' });
  const camp = await db.one(`INSERT INTO campaigns (name, account_id, send_days, send_start_hour, send_end_hour, daily_limit) VALUES ('Spring', $1, '{0,1,2,3,4,5,6}', 0, 24, 25) RETURNING *`, [acct.id]);
  const tpls = Object.fromEntries((await db.many('SELECT * FROM outreach_templates')).map((t) => [t.name, t]));
  let n = 1;
  for (const s of outreach.DEFAULT_SEQUENCE) {
    const t = tpls[s.template];
    await db.query('INSERT INTO campaign_steps (campaign_id, step_no, day_offset, template_id, subject, body, thread_reply) VALUES ($1,$2,$3,$4,$5,$6,$7)', [camp.id, n++, s.day_offset, t.id, t.subject, t.body, s.thread_reply]);
  }
  const en = await db.tx((c) => outreach.enroll(c, camp.id, [a.id, b.id], null));
  assert.strictEqual(en.added.length, 2);
  // Draft campaign: nothing is scheduled
  assert.strictEqual((await outreach.materialize()).created, 0);
  const act = await outreach.activate(camp.id, null);
  assert.strictEqual(act.ok, true, JSON.stringify(act.problems));
  const mat = await outreach.materialize();
  assert.strictEqual(mat.created, 2);
  assert.strictEqual((await outreach.materialize()).created, 0, 'no duplicate step messages');
  const before = (await db.one(`SELECT count(*)::int AS n FROM mock_mailbox WHERE direction = 'out'`)).n;
  await drain(acct.id);
  const sent = await db.many(`SELECT * FROM mock_mailbox WHERE direction = 'out' ORDER BY id OFFSET $1`, [before]);
  assert.strictEqual(sent.length, 2);
  for (const s of sent) assert.strictEqual(s.envelope_to.length, 1, 'one recipient per email');
  assert.ok(sent.some((s) => /Hey there,/.test(s.raw)), 'fallback first name for info@ address');
  const ea = await db.one('SELECT * FROM campaign_enrollments WHERE campaign_id = $1 AND prospect_id = $2', [camp.id, a.id]);
  assert.strictEqual(ea.current_step, 1);
  assert.ok(new Date(ea.next_step_due_at) > new Date(Date.now() + 2 * 86400000), 'follow-up scheduled ~3 days later');

  // Alex replies → threaded, stage Replied, sequence stopped
  const first = await db.one('SELECT * FROM email_messages WHERE enrollment_id = $1 AND step_no = 1', [ea.id]);
  await deliverInbound(acct.id, { from: 'Alex Green <alex@greenlawn.test>', to: acct.email, subject: `Re: ${first.subject}`, inReplyTo: first.message_id_header, references: first.message_id_header, text: 'Sounds good, call me tomorrow.\n\nOn Mon, Cody wrote:\n> hello' });
  const reply = await db.one(`SELECT * FROM email_messages WHERE direction = 'in' AND from_address = 'alex@greenlawn.test'`);
  assert.strictEqual(reply.thread_id, first.thread_id);
  assert.strictEqual(reply.prospect_id, a.id);
  const pa = await db.one('SELECT * FROM prospects WHERE id = $1', [a.id]);
  assert.strictEqual(pa.stage, 'replied');
  const ea2 = await db.one('SELECT * FROM campaign_enrollments WHERE id = $1', [ea.id]);
  assert.strictEqual(ea2.status, 'stopped');
  assert.strictEqual(ea2.stop_reason, 'replied');
  const thread = await db.one('SELECT * FROM email_threads WHERE id = $1', [first.thread_id]);
  assert.strictEqual(thread.unread_count, 1);

  // Bright: fast-forward → step 2 goes out as a reply in the same thread
  const eb = await db.one('SELECT * FROM campaign_enrollments WHERE campaign_id = $1 AND prospect_id = $2', [camp.id, b.id]);
  await db.query(`UPDATE campaign_enrollments SET next_step_due_at = now() - interval '1 minute' WHERE id = $1`, [eb.id]);
  assert.strictEqual((await outreach.materialize()).created, 1);
  const step2 = await db.one('SELECT * FROM email_messages WHERE enrollment_id = $1 AND step_no = 2', [eb.id]);
  const step1 = await db.one('SELECT * FROM email_messages WHERE enrollment_id = $1 AND step_no = 1', [eb.id]);
  assert.strictEqual(step2.thread_id, step1.thread_id);
  assert.strictEqual(step2.subject, `Re: ${step1.subject}`);
  assert.strictEqual(step2.in_reply_to, step1.message_id_header);
  await drain(acct.id);
  assert.strictEqual((await db.one('SELECT status FROM email_messages WHERE id = $1', [step2.id])).status, 'sent');

  // Out-of-office auto-reply does not count as a reply
  await deliverInbound(acct.id, { from: 'info@bright.test', to: acct.email, subject: 'Out of Office: Following up', headers: { 'Auto-Submitted': 'auto-replied' }, text: 'I am away.' });
  assert.strictEqual((await db.one('SELECT status FROM campaign_enrollments WHERE id = $1', [eb.id])).status, 'active');
  assert.strictEqual((await db.one('SELECT kind FROM email_messages WHERE subject = $1', ['Out of Office: Following up'])).kind, 'auto_reply');
});

test('unsubscribe link and opt-out replies suppress immediately and cancel queued outreach', async () => {
  const acct = await db.one(`SELECT * FROM email_accounts WHERE email = 'cody@outreach.test'`);
  const settings = await settingsLib.getSettings({ fresh: true });
  const p = await makeProspect({ business_name: 'Fence Masters', contact_name: 'Sam', email: 'sam@fence.test' });
  const q = await db.tx((c) => outreach.queueOutreach(c, { account: acct, prospect: p, subject: 'Hi', body: 'Hello {{first_name}}', settings, scheduledAt: new Date(Date.now() + 3600000), status: 'scheduled' }));
  // Visiting the unsubscribe page and confirming
  const tokenUrl = /\/u\/([A-Za-z0-9_-]+)/.exec(q.message.body_text)[1];
  const app = h.getApp();
  const page = await h.request(app).get(`/u/${tokenUrl}`);
  assert.strictEqual(page.status, 200);
  assert.match(page.text, /sa•+@fence\.test/); // masked on the page
  assert.match(page.headers['x-robots-tag'] || '', /noindex/);
  const post = await h.request(app).post(`/u/${tokenUrl}`).type('form').send({ form_token: h.formTokenFrom(page.text) });
  assert.strictEqual(post.status, 200);
  assert.match(post.text, /unsubscribed/i);
  assert.ok(await compliance.findSuppression('SAM@fence.test'));
  assert.strictEqual((await db.one('SELECT status FROM email_messages WHERE id = $1', [q.message.id])).status, 'cancelled');
  assert.strictEqual((await db.one('SELECT stage FROM prospects WHERE id = $1', [p.id])).stage, 'do_not_contact');
  // One-click (RFC 8058) POST without a form token also works
  const p2 = await makeProspect({ business_name: 'Paint Pros', email: 'pat@paint.test' });
  const q2 = await db.tx((c) => outreach.queueOutreach(c, { account: acct, prospect: p2, subject: 'Hi', body: 'Hello', settings }));
  const t2 = /\/u\/([A-Za-z0-9_-]+)/.exec(q2.message.body_text)[1];
  const one = await h.request(app).post(`/u/${t2}`).type('form').send({ 'List-Unsubscribe': 'One-Click' });
  assert.strictEqual(one.status, 200);
  assert.ok(await compliance.findSuppression('pat@paint.test'));
  // Suppressed prospects can't be emailed again
  await assert.rejects(db.tx((c) => outreach.queueOutreach(c, { account: acct, prospect: p2, subject: 'x', body: 'y', settings })), /suppression list/);
  // Reply "please remove me" → suppressed
  const p3 = await makeProspect({ business_name: 'Concrete Kings', email: 'kim@concrete.test' });
  const q3 = await db.tx((c) => outreach.queueOutreach(c, { account: acct, prospect: p3, subject: 'Hello', body: 'Hi', settings }));
  await outbox.deliver(q3.message.id);
  const sentMsg = await db.one('SELECT * FROM email_messages WHERE id = $1', [q3.message.id]);
  await deliverInbound(acct.id, { from: 'kim@concrete.test', to: acct.email, subject: 'Re: Hello', inReplyTo: sentMsg.message_id_header, text: 'Please remove me from your list.\n\n> To stop receiving these emails, unsubscribe here' });
  const s3 = await compliance.findSuppression('kim@concrete.test');
  assert.ok(s3);
  assert.strictEqual(s3.reason, 'reply_opt_out');
  // A normal reply that only quotes our footer is NOT treated as an opt-out
  assert.strictEqual(ingest.detectOptOut('Yes please send pricing\n\nOn Tue, Cody wrote:\n> To stop receiving these emails, unsubscribe here'), false);
});

test('hard bounces and spam complaints suppress the address; soft bounces do not', async () => {
  const acct = await db.one(`SELECT * FROM email_accounts WHERE email = 'cody@outreach.test'`);
  const settings = await settingsLib.getSettings({ fresh: true });
  const p = await makeProspect({ business_name: 'Dig It Excavation', email: 'nobody@dig.test' });
  const q = await db.tx((c) => outreach.queueOutreach(c, { account: acct, prospect: p, subject: 'Hi', body: 'Hello', settings }));
  await outbox.deliver(q.message.id);
  const m = await db.one('SELECT * FROM email_messages WHERE id = $1', [q.message.id]);
  const MailComposer = require('nodemailer/lib/mail-composer');
  const dsn = (await new MailComposer({
    from: 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>', to: acct.email, subject: 'Delivery Status Notification (Failure)',
    headers: { 'Content-Type': 'multipart/report; report-type=delivery-status' },
    text: 'Your message wasn\'t delivered to nobody@dig.test because the address couldn\'t be found.',
    attachments: [
      { contentType: 'message/delivery-status', content: `Reporting-MTA: dns; googlemail.com\n\nFinal-Recipient: rfc822; nobody@dig.test\nAction: failed\nStatus: 5.1.1\n` },
      { contentType: 'text/rfc822-headers', content: `Message-ID: ${m.message_id_header}\nTo: nobody@dig.test\nSubject: Hi\n` },
    ],
  }).compile().build()).toString();
  const parsed = await require('mailparser').simpleParser(dsn);
  const b = ingest.parseBounce(parsed);
  assert.ok(b && b.recipients.length === 1 && b.recipients[0].hard, JSON.stringify(b));
  await db.query(`INSERT INTO mock_mailbox (account_id, direction, raw) VALUES ($1,'in',$2)`, [acct.id, dsn]);
  await sync.syncAccount(acct.id);
  const s = await compliance.findSuppression('nobody@dig.test');
  assert.ok(s);
  assert.strictEqual(s.reason, 'bounce');
  assert.ok((await db.one('SELECT bounced_at FROM email_messages WHERE id = $1', [m.id])).bounced_at);
  // SMTP-time rejection (550 5.1.1) also suppresses
  const p2 = await makeProspect({ business_name: 'Ghost LLC', email: 'ghost@reject.test' });
  const q2 = await db.tx((c) => outreach.queueOutreach(c, { account: acct, prospect: p2, subject: 'Hi', body: 'Hello', settings }));
  const r2 = await outbox.deliver(q2.message.id);
  assert.strictEqual(r2.status, 'failed');
  assert.ok(await compliance.findSuppression('ghost@reject.test'));
  // Temporary failure → retried later, not suppressed
  const p3 = await makeProspect({ business_name: 'Slow Mail Inc', email: 'x@fail.test' });
  const q3 = await db.tx((c) => outreach.queueOutreach(c, { account: acct, prospect: p3, subject: 'Hi', body: 'Hello', settings }));
  const r3 = await outbox.deliver(q3.message.id);
  assert.strictEqual(r3.status, 'retry');
  assert.strictEqual((await db.one('SELECT status FROM email_messages WHERE id = $1', [q3.message.id])).status, 'queued');
  assert.strictEqual(await compliance.findSuppression('x@fail.test'), null);
  // Complaint (ARF)
  const arf = (await new MailComposer({
    from: 'abuse@isp.test', to: acct.email, subject: 'Complaint', headers: { 'Content-Type': 'multipart/report; report-type=feedback-report' },
    text: 'This is an email abuse report', attachments: [{ contentType: 'message/feedback-report', content: 'Feedback-Type: abuse\nOriginal-Rcpt-To: angry@complain.test\n' }],
  }).compile().build()).toString();
  await db.query(`INSERT INTO mock_mailbox (account_id, direction, raw) VALUES ($1,'in',$2)`, [acct.id, arf]);
  await sync.syncAccount(acct.id);
  assert.strictEqual((await compliance.findSuppression('angry@complain.test')).reason, 'complaint');
});

test('restart recovery never re-sends a message that may have gone out', async () => {
  const acct = await db.one(`SELECT * FROM email_accounts WHERE email = 'cody@outreach.test'`);
  const mk = (subject) => db.tx((c) => outbox.queueMessage(c, { account: acct, to: 'r@recover.test', subject, body: 'x' })).then((r) => r.message);
  const a = await mk('claimed only'); const b = await mk('send started');
  await db.query(`UPDATE email_messages SET status = 'sending', locked_at = now() - interval '30 minutes' WHERE id = $1`, [a.id]);
  await db.query(`UPDATE email_messages SET status = 'sending', locked_at = now() - interval '30 minutes', send_started_at = now() - interval '30 minutes' WHERE id = $1`, [b.id]);
  const r = await outbox.recoverStale();
  assert.deepStrictEqual(r, { requeued: 1, interrupted: 1 });
  assert.strictEqual((await db.one('SELECT status FROM email_messages WHERE id = $1', [a.id])).status, 'queued');
  const bb = await db.one('SELECT status, last_error FROM email_messages WHERE id = $1', [b.id]);
  assert.strictEqual(bb.status, 'failed');
  assert.match(bb.last_error, /NOT re-sent/);
  // the background worker run picks up the requeued one exactly once
  await worker.runOnce();
  await worker.runOnce();
  const outs = await db.many(`SELECT * FROM mock_mailbox WHERE direction = 'out' AND raw LIKE '%claimed only%'`);
  assert.strictEqual(outs.length, 1);
});

test('daily limits, sending windows and the global pause are enforced', async () => {
  const acct = await makeAccount({ email: 'limited@outreach.test', daily_limit: 1 });
  const settings = await settingsLib.getSettings({ fresh: true });
  const p1 = await makeProspect({ business_name: 'Lim One', email: 'one@lim.test' });
  const p2 = await makeProspect({ business_name: 'Lim Two', email: 'two@lim.test' });
  const q1 = await db.tx((c) => outreach.queueOutreach(c, { account: acct, prospect: p1, subject: 'Hi', body: 'x', settings }));
  const q2 = await db.tx((c) => outreach.queueOutreach(c, { account: acct, prospect: p2, subject: 'Hi', body: 'x', settings }));
  assert.strictEqual((await outbox.deliver(q1.message.id)).status, 'sent');
  const r2 = await outbox.deliver(q2.message.id);
  assert.strictEqual(r2.status, 'deferred');
  assert.match(r2.reason, /Daily sending limit/);
  // Campaign outside its window: nothing materializes
  const tz = require('../src/lib/tz');
  const hour = tz.zonedParts(new Date()).hour;
  const acct2 = await makeAccount({ email: 'window@outreach.test' });
  const p3 = await makeProspect({ business_name: 'Window Co', email: 'w@window.test' });
  const camp = await db.one(`INSERT INTO campaigns (name, account_id, send_days, send_start_hour, send_end_hour, daily_limit, status) VALUES ('Closed', $1, '{0,1,2,3,4,5,6}', $2, $3, 10, 'active') RETURNING *`, [acct2.id, (hour + 2) % 24, ((hour + 2) % 24) + 1]);
  await db.query(`INSERT INTO campaign_steps (campaign_id, step_no, day_offset, subject, body) VALUES ($1, 1, 1, 'Hi', 'Hello')`, [camp.id]);
  await db.tx((c) => outreach.enroll(c, camp.id, [p3.id], null));
  assert.strictEqual((await outreach.materialize()).created, 0);
  // Global pause
  await outreach.pauseAllOutreach(null);
  const p4 = await makeProspect({ business_name: 'Paused Co', email: 'p@paused.test' });
  const freeAcct = await makeAccount({ email: 'free@outreach.test' });
  const q4 = await db.tx((c) => outreach.queueOutreach(c, { account: freeAcct, prospect: p4, subject: 'Hi', body: 'x', settings }));
  const r4 = await outbox.deliver(q4.message.id);
  assert.strictEqual(r4.status, 'deferred');
  assert.match(r4.reason, /paused/i);
  assert.strictEqual((await db.one('SELECT status FROM campaigns WHERE id = $1', [camp.id])).status, 'paused');
  await settingsLib.saveSettings({ outreach_global_pause: false });
});

test('CSV import: mapping, validation, duplicates, suppression — and never sends email', async () => {
  const csv = Buffer.from([
    'Company,Owner,E-mail,Phone,City,State,Category',
    'Lone Star Fencing,Dana Fox,dana@lonestar.test,(615) 555-0101,Austin,TX,Fencing',
    'Bad Email Co,Ed,not-an-email,,Dallas,TX,',
    'Lone Star Fencing Dup,Dana,dana@lonestar.test,,Austin,TX,Fencing',
    'Green Lawn Co,Alex,alex@greenlawn.test,,Nashville,TN,Lawn care',
    'Unsub LLC,Sam,sam@fence.test,,Nashville,TN,',
    ',No Business,nobiz@x.test,,,,',
    'Phone Only Plumbing,Pat,,615-555-0199,Memphis,TN,plumbing',
  ].join('\n'));
  const parsed = prospects.parseCsv(csv);
  const mapping = prospects.guessMapping(parsed.headers);
  assert.strictEqual(parsed.headers[mapping.email], 'E-mail');
  assert.strictEqual(parsed.headers[mapping.business_name], 'Company');
  assert.strictEqual(parsed.headers[mapping.contact_name], 'Owner');
  const imp = await db.one(`INSERT INTO prospect_imports (filename, headers, rows, mapping, tags, default_industry) VALUES ('t.csv',$1,$2,$3,'{spring}','Other') RETURNING *`, [JSON.stringify(parsed.headers), JSON.stringify(parsed.rows), JSON.stringify(mapping)]);
  const a = await prospects.analyzeImport(db, imp, mapping, { tags: ['spring'], industry: 'Other', industries: settingsLib.DEFAULTS.prospect_industries });
  assert.deepStrictEqual(a.counts, { valid: 2, invalid: 2, duplicate: 1, duplicate_file: 1, suppressed: 1 });
  const outBefore = (await db.one(`SELECT count(*)::int AS n FROM email_messages WHERE direction = 'out'`)).n;
  const res = await prospects.commitImport(imp.id, null);
  assert.strictEqual(res.imported, 2);
  const outAfter = (await db.one(`SELECT count(*)::int AS n FROM email_messages WHERE direction = 'out'`)).n;
  assert.strictEqual(outAfter, outBefore, 'import never queues email');
  const plumbing = await db.one(`SELECT * FROM prospects WHERE business_name = 'Phone Only Plumbing'`);
  assert.strictEqual(plumbing.industry, 'Plumbing');
  assert.deepStrictEqual(plumbing.tags, ['spring']);
  assert.strictEqual(plumbing.stage, 'new');
  const done = await db.one('SELECT * FROM prospect_imports WHERE id = $1', [imp.id]);
  assert.strictEqual(done.status, 'completed');
  assert.strictEqual(done.invalid_count, 2);
  assert.ok(done.report.some((r) => /Invalid email format/.test(r.reasons.join(' '))));
  await assert.rejects(prospects.commitImport(imp.id, null), /already been completed/);
});

test('website order from a prospect: attribution, stop outreach, conversion links history to the customer', async () => {
  const acct = await db.one(`SELECT * FROM email_accounts WHERE email = 'cody@outreach.test'`);
  const settings = await settingsLib.getSettings({ fresh: true });
  const p = await makeProspect({ business_name: 'Rapid Garage Doors', contact_name: 'Riley', email: 'riley@garage.test', phone: '615-555-0142' });
  const camp = await db.one(`INSERT INTO campaigns (name, account_id, status, send_days, send_start_hour, send_end_hour) VALUES ('Garage', $1, 'active', '{0,1,2,3,4,5,6}', 0, 24) RETURNING *`, [acct.id]);
  await db.query(`INSERT INTO campaign_steps (campaign_id, step_no, day_offset, subject, body) VALUES ($1,1,1,'Hi','Hello'),($1,2,4,'Again','Hello again')`, [camp.id]);
  await db.tx((c) => outreach.enroll(c, camp.id, [p.id], null));
  const e = await db.one('SELECT * FROM campaign_enrollments WHERE prospect_id = $1', [p.id]);
  const q = await db.tx((c) => outreach.queueOutreach(c, { account: acct, prospect: p, subject: 'Hi', body: 'Hello', settings, campaignId: camp.id, enrollmentId: e.id, stepNo: 1 }));
  await db.query('UPDATE campaign_enrollments SET pending_message_id = $2 WHERE id = $1', [e.id, q.message.id]);
  await outbox.deliver(q.message.id);
  const { res } = await h.submitOrder({ business_name: 'Rapid Garage Doors', contact_name: 'Riley', email: 'riley@garage.test', phone: '' });
  assert.strictEqual(res.status, 303);
  const order = await db.one(`SELECT * FROM orders WHERE email = 'riley@garage.test'`);
  assert.strictEqual(order.prospect_id, p.id);
  assert.strictEqual(order.campaign_id, camp.id);
  const pp = await db.one('SELECT * FROM prospects WHERE id = $1', [p.id]);
  assert.strictEqual(pp.stage, 'order_requested');
  assert.strictEqual(pp.customer_id, order.customer_id);
  assert.strictEqual((await db.one('SELECT status, stop_reason FROM campaign_enrollments WHERE id = $1', [e.id])).stop_reason, 'order_requested');
  const thread = await db.one('SELECT * FROM email_threads WHERE prospect_id = $1', [p.id]);
  assert.strictEqual(thread.customer_id, order.customer_id);
  // Paid → Customer
  const ordersLib = require('../src/lib/orders');
  await db.tx(async (c) => ordersLib.setPaymentStatus(c, order, 'paid', null));
  const pc = await db.one('SELECT * FROM prospects WHERE id = $1', [p.id]);
  assert.strictEqual(pc.stage, 'customer');
  assert.ok(pc.converted_at);
});
