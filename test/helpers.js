'use strict';
// Test harness: real PostgreSQL database (TEST_DATABASE_URL), fresh schema per test file.
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgres://postgres@localhost:5432/cps_test';
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-session-secret-0123456789abcdef0123456789';
process.env.LOG_LEVEL = process.env.LOG_LEVEL || 'silent';

const request = require('supertest');
const db = require('../src/db/pool');
const { migrate } = require('../src/db/migrate');
const { seed } = require('../src/db/seed');
const security = require('../src/lib/security');
const settings = require('../src/lib/settings');

let app;
async function setup() {
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate();
  await seed();
  settings.clearCache();
  const { createApp } = require('../src/app');
  app = createApp();
  return app;
}

async function teardown() {
  await require('../src/lib/notify').flush();
  await db.pool.end();
}

function csrfFrom(html) {
  const m = /name="_csrf" value="([^"]+)"/.exec(html);
  return m ? m[1] : null;
}
function formTokenFrom(html) {
  const m = /name="form_token" value="([^"]+)"/.exec(html);
  return m ? m[1] : null;
}

async function createAdmin(email = 'owner@example.com', password = 'correct horse battery staple') {
  const hash = await security.hashPassword(password);
  const r = await db.one('INSERT INTO admins (email, name, password_hash) VALUES ($1,$2,$3) RETURNING id', [email, 'Owner', hash]);
  return { id: r.id, email, password };
}

async function loginAgent(creds) {
  const agent = request.agent(app);
  const page = await agent.get('/admin/login');
  const csrf = csrfFrom(page.text);
  const res = await agent.post('/admin/login').type('form').send({ _csrf: csrf, email: creds.email, password: creds.password });
  if (res.status !== 303) throw new Error(`login failed: ${res.status}`);
  const dash = await agent.get('/admin');
  agent.csrf = csrfFrom(dash.text);
  return agent;
}

// Minimal valid PNG (1x1)
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cfc0f01f0005fe02fea7d4a3e80000000049454e44ae426082', 'hex');
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n');

async function submitOrder(fields = {}, files = []) {
  const home = await request(app).get('/');
  const token = formTokenFrom(home.text);
  const req = request(app).post('/order');
  const data = { form_token: token, package: 'door-hanger-pack', business_name: 'Acme Roofing LLC', contact_name: 'Pat Smith', phone: '(555) 234-5678', email: '', shipping_zip: '12345', ...fields };
  for (const [k, v] of Object.entries(data)) req.field(k, v);
  for (const f of files) req.attach('files', f.buffer, { filename: f.name, contentType: f.type || 'application/octet-stream' });
  const res = await req;
  return { res, token };
}

module.exports = { setup, teardown, csrfFrom, formTokenFrom, createAdmin, loginAgent, submitOrder, PNG, PDF, db, request, getApp: () => app };
