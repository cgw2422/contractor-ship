# Contractor Print Supply

Order-request website and admin system for **Contractor Print Supply**: *Built for the trades. Printed for your business.*

- **Public site** (`/`): a single-page order form for the Door Hanger Pack, the Jobsite Pack, or a custom quote. It also has How it works and FAQ sections, a confirmation page, a customer design-proof approval page, and Privacy and Terms pages.
- **Admin** (`/admin`): orders, customers, proofs, payments, expenses, shipping, profit reports, packages, suppliers, settings and email templates.

Stack: Node.js 22, Express 5, server-rendered EJS, PostgreSQL. The public pages need no front-end build step and use very little JavaScript; every form also works with JavaScript turned off.

---

## Quick start (local)

```bash
npm ci
cp .env.example .env          # then fill in DATABASE_URL at minimum
createdb cps_dev
DATABASE_URL=postgres://localhost/cps_dev npm run migrate
DATABASE_URL=postgres://localhost/cps_dev npm run create-admin -- --email you@example.com --name "Your Name"
DATABASE_URL=postgres://localhost/cps_dev npm run dev
```

Open http://localhost:3000 for the site and http://localhost:3000/admin for the dashboard.

> The app does not load `.env` by itself. Export the variables in your shell, use `node --env-file=.env server.js`, or let your host set them.

### Tests

```bash
createdb cps_test
TEST_DATABASE_URL=postgres://localhost/cps_test npm test
```

The tests run against a real PostgreSQL database and drop and recreate its schema. **Never point `TEST_DATABASE_URL` at real data.** The suite covers:

- order submission and validation
- uploads, including SVG and spoofed-file handling
- idempotency and duplicate-submission protection
- honeypot and rate limits, CSRF, admin auth, lockout and session invalidation
- the proof approval and revision cycle
- the payment and profit math, Stripe webhook signatures, CSV export and the email outbox

---

## Creating the first administrator

No default username or password exists. Use one of these:

1. **Command line** (recommended). On Railway, run it from the service shell or with `railway run`:
   ```bash
   npm run create-admin -- --email owner@yourdomain.com --name "Owner"
   ```
   It asks for the password without echoing it. You can also pass `ADMIN_PASSWORD` for non-interactive use. Passwords need at least 12 characters.
   To reset a password, add `--reset`. This also signs out every existing session for that admin.
2. **One-time web setup.** Set `ADMIN_SETUP_TOKEN` to a long random value, then visit `/admin/setup` and enter it. The page works only while **no** administrators exist. Delete the variable once you're done.

After that, add more admins under **Settings → Administrators**.

---

## Deploying to Railway

This repository is ready to deploy. **It has not been deployed**, because no Railway project or credentials were available while it was built.

1. Create a Railway project, or open an existing one. **Add a new service; don't reuse one that's already running another site.**
   - **New → GitHub Repo →** this repository.
   - **New → Database → PostgreSQL.**
2. Set the web service's variables (see `.env.example`):
   - `NODE_ENV=production`
   - `DATABASE_URL=${{Postgres.DATABASE_URL}}`
   - `SESSION_SECRET` = the output of `openssl rand -hex 32`
   - `BASE_URL=https://your-domain.com`. If you leave it unset, the app uses `RAILWAY_PUBLIC_DOMAIN`.
   - Email variables, if you're ready (see below).
   - Optionally `ADMIN_SETUP_TOKEN`, for first-admin web setup.
3. `railway.json` already sets these:
   - **Build:** Railpack (Node from `.nvmrc`, `npm ci`).
   - **Pre-deploy:** `npm run migrate`. Migrations run inside an advisory lock and are safe to repeat. The seed inserts default packages and supplier costs only if those tables are empty.
   - **Start:** `npm start`.
   - **Healthcheck:** `GET /healthz`, which checks the database.
4. **Networking → Generate Domain**, or add your custom domain and its CNAME. Railway provides HTTPS. In production the app sends HSTS, uses `__Host-` secure cookies and trusts one proxy hop (`TRUST_PROXY=1`).
5. Create the first admin (see above), sign in, and work through the **Launch checklist** on the dashboard.

**Logs:** the app writes one JSON log line to stdout per request and event; Railway's log viewer shows them. Tokens in proof and confirmation URLs are redacted from the logs.

### File storage (logos and proofs)

Railway's container filesystem is temporary, so uploads are never stored there by default.

| `STORAGE_DRIVER` | Where files live | Notes |
|---|---|---|
| `database` (default) | PostgreSQL `file_blobs` table | Nothing else to set up; backed up with the database. Fine for logos and proofs up to the size limits. |
| `s3` | S3, Cloudflare R2, Backblaze B2, MinIO… | Set `S3_BUCKET`, `S3_ENDPOINT` (for non-AWS), `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`. Keep the bucket **private**. |
| `local` | A Railway **Volume** | Attach a volume (for example at `/data`) and set `STORAGE_LOCAL_DIR=/data/uploads`. |

Every file is served through an authorized route, never as a static file. Uploads are checked by their real content (magic bytes), not by name. SVGs are served with `Content-Disposition: attachment` and a sandbox CSP, so they never execute.

---

## Email

Without an email provider, the app works fully: every message is saved in **Settings → Email log**, and the order page shows ready-to-copy text. Once you set a provider, set `EMAIL_FROM` too, using a sender whose domain you've verified with that provider. Then use **Settings → Send test email**.

| Provider | Variables |
|---|---|
| SMTP (Google Workspace, Microsoft 365, Mailgun, SES…) | `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS` |
| Resend | `RESEND_API_KEY` |
| Postmark | `POSTMARK_SERVER_TOKEN` |
| Development | `EMAIL_PROVIDER=log` (writes emails to the logs only) |

Emails the app sends:

- **To the admin:** *New Order Request — [Business]*, plus notices when a proof is approved or changes are requested.
- **To the customer:** request received, proof ready, order confirmed, payment requested, payment received, and shipped. Edit these in **Settings → Email templates**.

Each email has a de-duplication key, so retries and double-clicks never send it twice. Failures are logged and can be retried from the email log.

New-order notifications go to the recipients in **Settings → Notifications**. If none are set, they go to `ADMIN_NOTIFICATION_EMAIL`.

## Payments

- **Default (no credentials needed):** paste a payment or invoice link from Square, QuickBooks, PayPal, Stripe or similar on the order, or set payment instructions. Then **Record payment** when the money arrives. Recording a payment updates the payment status, and the order status where it applies.
- **Optional Stripe:** set `STRIPE_SECRET_KEY` and a **Create Stripe payment link** button appears on each order. To have payments recorded automatically, add a webhook endpoint at `https://YOUR-DOMAIN/webhooks/stripe` for `checkout.session.completed` and `checkout.session.async_payment_succeeded`. Then set `STRIPE_WEBHOOK_SECRET`.

Card details are never collected or stored by this app. Print orders are never sent to suppliers automatically.

---

## Proof approvals

1. Upload a proof on the order. You can attach several files, such as front and back or several products.
2. Copy the approval link, or email or text it. The link holds a random 256-bit token; only its hash is used for lookups. You can revoke it or make a new one at any time.
3. The customer ticks *"I have reviewed the artwork and approve the spelling, contact information, layout, and design for printing."* and approves the proof, or asks for changes. The time, version, name, IP address and browser are recorded.
4. Uploading a new version replaces the pending proof, and the customer must approve again.

The proof page never shows costs, notes or other private order details, and it's marked `noindex`.

## Profit tracking

**Gross profit** = net sales (selling price + shipping charged, excluding sales tax) − supplier printing − supplier shipping − design − payment processing − other direct costs.

Until you record actual expenses, the supplier cost estimate from the package (for example $155 or $443) stands in. The report marks these orders with `*`.

Realized profit counts paid orders by the date they were paid, and leaves out cancelled and refunded orders.

The annual goal (default $100,000) is under **Settings → Orders & goals**. The dashboard shows progress, the amount remaining, and the gross profit needed per working day (Mon–Fri) for the rest of the year.

Gross profit is **not** net business profit, which also subtracts overhead.

---

## Owner to-do before launch

Each item appears on the dashboard **Launch checklist** until you finish it:

- [ ] **Public contact phone or email** (Settings → Contact). Contact details stay hidden on the site until you enter them. The site never shows placeholder numbers.
- [ ] **Notification recipients** for new orders.
- [ ] **BASE_URL / custom domain.**
- [ ] **Email provider** variables and a sending domain.
- [ ] **Review the draft Privacy Policy and Terms** (`/privacy`, `/terms`). They're starting drafts, not legal advice. Have them reviewed, edit the text in `src/views/public/privacy.ejs` and `terms.ejs`, then tick the box in Settings → Legal.
- [ ] Optional: business address and social links. These are shown, and added to the structured data, only once you enter them.
- [ ] Optional: the logo shown in emails and on the site, and package prices, FAQ and templates. All of these can be edited in the admin.

The product photo on the homepage shows *Riverbend Construction*, a made-up example brand, and the page labels it as an illustrative example. Replace it with photos of real work when you have them (`public/img/print-products-example-*`).

## Security notes

- Passwords are hashed with scrypt. Accounts lock for 15 minutes after 8 failed sign-ins, and sign-in is rate limited.
- Admin sessions are stored in Postgres and expire after 12 hours of inactivity. Changing or resetting a password signs out the admin's other sessions.
- Every admin form has a CSRF token. Public forms use signed, time-limited form tokens, a honeypot field, rate limits and an idempotency key.
- The site sends a strict Content-Security-Policy (no inline scripts or styles), plus HSTS, `X-Content-Type-Options`, `frame-ancestors 'none'` and a Permissions-Policy.
- Admin, confirmation and proof pages are `noindex`, and confirmation and proof pages send `Referrer-Policy: no-referrer`.
- Secrets live only in environment variables; the admin interface never displays them.
- Orders are archived, never hard-deleted.

## Project layout

```
server.js               entry point (graceful shutdown)
src/app.js              Express app, security headers, routes
src/config.js           environment configuration
src/db/                 pool, migrations (SQL), seed
src/lib/                domain logic: orders, customers, proofs, email, reports, storage, stripe…
src/routes/             public, proof, stripe-webhook, admin/*
src/views/              EJS templates (public, admin, partials)
public/                 static assets (CSS, JS, fonts, images)
assets/brand/           vector logo sources
scripts/                migrate, create-admin, build-assets
test/                   node:test + supertest suites
```
