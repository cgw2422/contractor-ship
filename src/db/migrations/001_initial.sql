-- Contractor Print Supply — initial schema
-- All money is stored as integer cents (BIGINT). Never floating point.

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- ---------------------------------------------------------------------------
-- Administrators & sessions
-- ---------------------------------------------------------------------------
CREATE TABLE admins (
  id              BIGSERIAL PRIMARY KEY,
  email           TEXT NOT NULL,
  name            TEXT NOT NULL DEFAULT '',
  password_hash   TEXT NOT NULL,
  disabled        BOOLEAN NOT NULL DEFAULT FALSE,
  failed_logins   INTEGER NOT NULL DEFAULT 0,
  locked_until    TIMESTAMPTZ,
  last_login_at   TIMESTAMPTZ,
  password_changed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  session_version INTEGER NOT NULL DEFAULT 1,  -- bump to sign out all sessions
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX admins_email_uniq ON admins (lower(email));

-- connect-pg-simple session store
CREATE TABLE user_sessions (
  sid    VARCHAR NOT NULL PRIMARY KEY,
  sess   JSON NOT NULL,
  expire TIMESTAMP(6) NOT NULL
);
CREATE INDEX user_sessions_expire_idx ON user_sessions (expire);

-- ---------------------------------------------------------------------------
-- Business settings (key/value, JSON values)
-- ---------------------------------------------------------------------------
CREATE TABLE settings (
  key        TEXT PRIMARY KEY,
  value      JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by BIGINT REFERENCES admins(id) ON DELETE SET NULL
);

-- ---------------------------------------------------------------------------
-- Suppliers (INTERNAL ONLY — never rendered on public pages)
-- ---------------------------------------------------------------------------
CREATE TABLE suppliers (
  id               BIGSERIAL PRIMARY KEY,
  name             TEXT NOT NULL,
  website          TEXT NOT NULL DEFAULT '',
  contact_name     TEXT NOT NULL DEFAULT '',
  email            TEXT NOT NULL DEFAULT '',
  phone            TEXT NOT NULL DEFAULT '',
  account_number   TEXT NOT NULL DEFAULT '',
  products_supplied TEXT NOT NULL DEFAULT '',
  notes            TEXT NOT NULL DEFAULT '',
  active           BOOLEAN NOT NULL DEFAULT TRUE,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Products / packages
-- ---------------------------------------------------------------------------
CREATE TABLE products (
  id                BIGSERIAL PRIMARY KEY,
  slug              TEXT NOT NULL UNIQUE,
  name              TEXT NOT NULL,
  summary           TEXT NOT NULL DEFAULT '',      -- one line shown on the radio card
  description       TEXT NOT NULL DEFAULT '',      -- marketing description
  is_quote          BOOLEAN NOT NULL DEFAULT FALSE, -- "Something else" custom quote option
  price_cents       BIGINT CHECK (price_cents IS NULL OR price_cents >= 0),
  items             JSONB NOT NULL DEFAULT '[]'::jsonb,  -- [{name, quantity, specs}]
  includes          JSONB NOT NULL DEFAULT '[]'::jsonb,  -- ["1,000 custom door hangers", ...]
  active            BOOLEAN NOT NULL DEFAULT TRUE,
  sort_order        INTEGER NOT NULL DEFAULT 0,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT products_price_required CHECK (is_quote OR price_cents IS NOT NULL)
);

-- Internal estimated wholesale cost lines per product
CREATE TABLE product_cost_items (
  id             BIGSERIAL PRIMARY KEY,
  product_id     BIGINT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  supplier_id    BIGINT REFERENCES suppliers(id) ON DELETE SET NULL,
  label          TEXT NOT NULL,
  est_cost_cents BIGINT NOT NULL DEFAULT 0 CHECK (est_cost_cents >= 0),
  sort_order     INTEGER NOT NULL DEFAULT 0,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX product_cost_items_product_idx ON product_cost_items (product_id);
CREATE INDEX product_cost_items_supplier_idx ON product_cost_items (supplier_id);

-- ---------------------------------------------------------------------------
-- Customers
-- ---------------------------------------------------------------------------
CREATE TABLE customers (
  id              BIGSERIAL PRIMARY KEY,
  business_name   TEXT NOT NULL,
  contact_name    TEXT NOT NULL DEFAULT '',
  email           TEXT NOT NULL DEFAULT '',
  phone           TEXT NOT NULL DEFAULT '',
  email_norm      TEXT GENERATED ALWAYS AS (lower(btrim(email))) STORED,
  phone_norm      TEXT NOT NULL DEFAULT '',
  business_norm   TEXT NOT NULL DEFAULT '',
  website         TEXT NOT NULL DEFAULT '',
  notes           TEXT NOT NULL DEFAULT '',
  needs_review    BOOLEAN NOT NULL DEFAULT FALSE,
  review_reason   TEXT NOT NULL DEFAULT '',
  merged_into_id  BIGINT REFERENCES customers(id) ON DELETE SET NULL,
  archived_at     TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX customers_email_norm_idx ON customers (email_norm) WHERE email_norm <> '';
CREATE INDEX customers_phone_norm_idx ON customers (phone_norm) WHERE phone_norm <> '';
CREATE INDEX customers_business_norm_idx ON customers (business_norm);
CREATE INDEX customers_business_trgm_idx ON customers USING gin (business_name gin_trgm_ops);

CREATE TABLE customer_addresses (
  id           BIGSERIAL PRIMARY KEY,
  customer_id  BIGINT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  label        TEXT NOT NULL DEFAULT '',
  recipient    TEXT NOT NULL DEFAULT '',
  line1        TEXT NOT NULL DEFAULT '',
  line2        TEXT NOT NULL DEFAULT '',
  city         TEXT NOT NULL DEFAULT '',
  state        TEXT NOT NULL DEFAULT '',
  zip          TEXT NOT NULL DEFAULT '',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX customer_addresses_customer_idx ON customer_addresses (customer_id);

-- ---------------------------------------------------------------------------
-- Orders
-- ---------------------------------------------------------------------------
CREATE SEQUENCE order_number_seq START 1001;

CREATE TABLE orders (
  id                    BIGSERIAL PRIMARY KEY,
  request_number        TEXT NOT NULL UNIQUE,
  confirmation_token    TEXT NOT NULL UNIQUE,     -- for the customer's confirmation page
  submission_key        TEXT UNIQUE,              -- idempotency key from the public form
  source                TEXT NOT NULL DEFAULT 'website' CHECK (source IN ('website','manual','duplicate')),
  customer_id           BIGINT REFERENCES customers(id) ON DELETE SET NULL,
  customer_match        TEXT NOT NULL DEFAULT 'new', -- new | email | phone | manual | review
  product_id            BIGINT REFERENCES products(id) ON DELETE SET NULL,
  package_snapshot      JSONB NOT NULL,           -- product name/price/specs at time of request
  -- contact snapshot (editable by admin)
  business_name         TEXT NOT NULL,
  contact_name          TEXT NOT NULL DEFAULT '',
  email                 TEXT NOT NULL DEFAULT '',
  phone                 TEXT NOT NULL DEFAULT '',
  website               TEXT NOT NULL DEFAULT '',
  shipping_zip          TEXT NOT NULL DEFAULT '',
  ship_recipient        TEXT NOT NULL DEFAULT '',
  ship_line1            TEXT NOT NULL DEFAULT '',
  ship_line2            TEXT NOT NULL DEFAULT '',
  ship_city             TEXT NOT NULL DEFAULT '',
  ship_state            TEXT NOT NULL DEFAULT '',
  customer_notes        TEXT NOT NULL DEFAULT '',
  custom_request        TEXT NOT NULL DEFAULT '',
  -- workflow
  status                TEXT NOT NULL DEFAULT 'new',
  payment_status        TEXT NOT NULL DEFAULT 'unpaid',
  -- pricing (customer facing)
  quoted_price_cents    BIGINT CHECK (quoted_price_cents IS NULL OR quoted_price_cents >= 0),
  selling_price_cents   BIGINT CHECK (selling_price_cents IS NULL OR selling_price_cents >= 0),
  shipping_charge_cents BIGINT NOT NULL DEFAULT 0 CHECK (shipping_charge_cents >= 0),
  sales_tax_cents       BIGINT NOT NULL DEFAULT 0 CHECK (sales_tax_cents >= 0),
  est_supplier_cost_cents BIGINT NOT NULL DEFAULT 0,
  -- payment
  payment_url           TEXT NOT NULL DEFAULT '',
  payment_instructions  TEXT NOT NULL DEFAULT '',
  stripe_payment_link_id TEXT,
  -- shipping
  tracking_carrier      TEXT NOT NULL DEFAULT '',
  tracking_number       TEXT NOT NULL DEFAULT '',
  tracking_url          TEXT NOT NULL DEFAULT '',
  -- milestones
  contacted_at          TIMESTAMPTZ,
  proof_approved_at     TIMESTAMPTZ,
  paid_at               TIMESTAMPTZ,
  shipped_at            TIMESTAMPTZ,
  completed_at          TIMESTAMPTZ,
  cancelled_at          TIMESTAMPTZ,
  archived_at           TIMESTAMPTZ,
  duplicated_from_id    BIGINT REFERENCES orders(id) ON DELETE SET NULL,
  submitter_ip          TEXT NOT NULL DEFAULT '',
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT orders_status_chk CHECK (status IN ('new','contacted','awaiting_info','designing','proof_sent','revision_requested','proof_approved','awaiting_payment','paid','in_production','shipped','completed','cancelled')),
  CONSTRAINT orders_payment_status_chk CHECK (payment_status IN ('unpaid','partially_paid','paid','refunded'))
);
CREATE INDEX orders_status_idx ON orders (status) WHERE archived_at IS NULL;
CREATE INDEX orders_payment_status_idx ON orders (payment_status);
CREATE INDEX orders_customer_idx ON orders (customer_id);
CREATE INDEX orders_created_idx ON orders (created_at DESC);
CREATE INDEX orders_paid_at_idx ON orders (paid_at);
CREATE INDEX orders_stripe_link_idx ON orders (stripe_payment_link_id) WHERE stripe_payment_link_id IS NOT NULL;
CREATE INDEX orders_business_trgm_idx ON orders USING gin (business_name gin_trgm_ops);

CREATE TABLE order_items (
  id          BIGSERIAL PRIMARY KEY,
  order_id    BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  quantity    INTEGER NOT NULL DEFAULT 1 CHECK (quantity >= 0),
  specs       TEXT NOT NULL DEFAULT '',
  sort_order  INTEGER NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX order_items_order_idx ON order_items (order_id);

CREATE TABLE order_activity (
  id          BIGSERIAL PRIMARY KEY,
  order_id    BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  admin_id    BIGINT REFERENCES admins(id) ON DELETE SET NULL,
  actor       TEXT NOT NULL DEFAULT 'system', -- system | admin | customer
  type        TEXT NOT NULL,
  message     TEXT NOT NULL,
  data        JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX order_activity_order_idx ON order_activity (order_id, created_at DESC);

CREATE TABLE order_expenses (
  id           BIGSERIAL PRIMARY KEY,
  order_id     BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  category     TEXT NOT NULL CHECK (category IN ('supplier_printing','supplier_shipping','design','payment_processing','other')),
  description  TEXT NOT NULL DEFAULT '',
  amount_cents BIGINT NOT NULL CHECK (amount_cents >= 0),
  supplier_id  BIGINT REFERENCES suppliers(id) ON DELETE SET NULL,
  incurred_on  DATE NOT NULL DEFAULT CURRENT_DATE,
  created_by   BIGINT REFERENCES admins(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX order_expenses_order_idx ON order_expenses (order_id);
CREATE INDEX order_expenses_supplier_idx ON order_expenses (supplier_id);

CREATE TABLE payments (
  id           BIGSERIAL PRIMARY KEY,
  order_id     BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL DEFAULT 'payment' CHECK (kind IN ('payment','refund')),
  amount_cents BIGINT NOT NULL CHECK (amount_cents > 0),
  method       TEXT NOT NULL DEFAULT 'other',
  reference    TEXT NOT NULL DEFAULT '',
  external_id  TEXT UNIQUE,                 -- e.g. Stripe checkout session id (idempotency)
  notes        TEXT NOT NULL DEFAULT '',
  received_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by   BIGINT REFERENCES admins(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX payments_order_idx ON payments (order_id);
CREATE INDEX payments_received_idx ON payments (received_at);

-- ---------------------------------------------------------------------------
-- Files (customer uploads, proofs, site logo). Stored privately.
-- ---------------------------------------------------------------------------
CREATE TABLE files (
  id             BIGSERIAL PRIMARY KEY,
  kind           TEXT NOT NULL CHECK (kind IN ('customer_upload','proof','site_asset','admin_upload')),
  order_id       BIGINT REFERENCES orders(id) ON DELETE SET NULL,
  customer_id    BIGINT REFERENCES customers(id) ON DELETE SET NULL,
  original_name  TEXT NOT NULL,
  mime_type      TEXT NOT NULL,
  ext            TEXT NOT NULL,
  size_bytes     BIGINT NOT NULL,
  sha256         TEXT NOT NULL,
  storage_driver TEXT NOT NULL,
  storage_key    TEXT NOT NULL,
  uploaded_by    BIGINT REFERENCES admins(id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX files_order_idx ON files (order_id);
CREATE INDEX files_customer_idx ON files (customer_id);

-- Blob table used by the "database" storage driver (default; durable, private).
CREATE TABLE file_blobs (
  storage_key TEXT PRIMARY KEY,
  data        BYTEA NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Design proofs & approvals
-- ---------------------------------------------------------------------------
CREATE TABLE design_proofs (
  id           BIGSERIAL PRIMARY KEY,
  order_id     BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  version      INTEGER NOT NULL,
  label        TEXT NOT NULL,                 -- product being approved
  note         TEXT NOT NULL DEFAULT '',      -- note shown to customer
  status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','changes_requested','superseded')),
  created_by   BIGINT REFERENCES admins(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at   TIMESTAMPTZ,
  UNIQUE (order_id, version)
);
CREATE INDEX design_proofs_order_idx ON design_proofs (order_id);

CREATE TABLE design_proof_files (
  proof_id   BIGINT NOT NULL REFERENCES design_proofs(id) ON DELETE CASCADE,
  file_id    BIGINT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (proof_id, file_id)
);

CREATE TABLE proof_links (
  id             BIGSERIAL PRIMARY KEY,
  order_id       BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  token_hash     TEXT NOT NULL UNIQUE,   -- sha256 of the token (lookup)
  token          TEXT NOT NULL,          -- kept so staff can re-copy the link from the dashboard
  created_by     BIGINT REFERENCES admins(id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at     TIMESTAMPTZ,
  last_viewed_at TIMESTAMPTZ,
  view_count     INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX proof_links_order_idx ON proof_links (order_id);

CREATE TABLE proof_approvals (
  id            BIGSERIAL PRIMARY KEY,
  proof_id      BIGINT NOT NULL REFERENCES design_proofs(id) ON DELETE CASCADE,
  order_id      BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  proof_link_id BIGINT REFERENCES proof_links(id) ON DELETE SET NULL,
  decision      TEXT NOT NULL CHECK (decision IN ('approved','changes_requested')),
  proof_version INTEGER NOT NULL,
  signer_name   TEXT NOT NULL DEFAULT '',
  comments      TEXT NOT NULL DEFAULT '',
  attestation   TEXT NOT NULL DEFAULT '',
  ip_address    TEXT NOT NULL DEFAULT '',
  user_agent    TEXT NOT NULL DEFAULT '',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX proof_approvals_order_idx ON proof_approvals (order_id);
-- Only one decision per proof version.
CREATE UNIQUE INDEX proof_approvals_one_per_proof ON proof_approvals (proof_id);

-- ---------------------------------------------------------------------------
-- Email notifications (log + de-duplication)
-- ---------------------------------------------------------------------------
CREATE TABLE email_notifications (
  id          BIGSERIAL PRIMARY KEY,
  order_id    BIGINT REFERENCES orders(id) ON DELETE SET NULL,
  template    TEXT NOT NULL,
  dedupe_key  TEXT NOT NULL UNIQUE,
  to_address  TEXT NOT NULL,
  subject     TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','failed','skipped')),
  provider    TEXT NOT NULL DEFAULT '',
  provider_message_id TEXT NOT NULL DEFAULT '',
  error       TEXT NOT NULL DEFAULT '',
  attempts    INTEGER NOT NULL DEFAULT 0,
  created_by  BIGINT REFERENCES admins(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at     TIMESTAMPTZ
);
CREATE INDEX email_notifications_order_idx ON email_notifications (order_id);
CREATE INDEX email_notifications_status_idx ON email_notifications (status, created_at DESC);
