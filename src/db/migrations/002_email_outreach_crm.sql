-- Email accounts, unified inbox, prospects/CRM, outreach campaigns, suppression & audit.

-- Email attachments are stored through the same private storage layer as other files.
ALTER TABLE files DROP CONSTRAINT IF EXISTS files_kind_check;
ALTER TABLE files ADD CONSTRAINT files_kind_check
  CHECK (kind IN ('customer_upload','proof','site_asset','admin_upload','email_attachment'));

-- ---------------------------------------------------------------------------
-- Connected email accounts
-- ---------------------------------------------------------------------------
CREATE TABLE email_accounts (
  id                   BIGSERIAL PRIMARY KEY,
  provider             TEXT NOT NULL CHECK (provider IN ('gmail','microsoft','smtp','mock')),
  auth_type            TEXT NOT NULL CHECK (auth_type IN ('oauth','password','none')),
  email                TEXT NOT NULL,
  email_norm           TEXT GENERATED ALWAYS AS (lower(btrim(email))) STORED,
  from_name            TEXT NOT NULL DEFAULT '',
  signature            TEXT NOT NULL DEFAULT '',
  purpose              TEXT NOT NULL CHECK (purpose IN ('transactional','outreach','general')),
  status               TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','error')),
  daily_limit          INTEGER NOT NULL DEFAULT 30 CHECK (daily_limit >= 0),
  min_interval_seconds INTEGER NOT NULL DEFAULT 90 CHECK (min_interval_seconds >= 0),
  send_days            INTEGER[] NOT NULL DEFAULT '{1,2,3,4,5}',
  send_start_hour      INTEGER NOT NULL DEFAULT 8 CHECK (send_start_hour BETWEEN 0 AND 23),
  send_end_hour        INTEGER NOT NULL DEFAULT 17 CHECK (send_end_hour BETWEEN 1 AND 24),
  smtp_host            TEXT NOT NULL DEFAULT '',
  smtp_port            INTEGER NOT NULL DEFAULT 587,
  smtp_secure          BOOLEAN NOT NULL DEFAULT FALSE,
  imap_host            TEXT NOT NULL DEFAULT '',
  imap_port            INTEGER NOT NULL DEFAULT 993,
  imap_secure          BOOLEAN NOT NULL DEFAULT TRUE,
  username             TEXT NOT NULL DEFAULT '',
  credentials_enc      TEXT NOT NULL DEFAULT '',   -- AES-256-GCM encrypted JSON (password / OAuth tokens)
  sync_enabled         BOOLEAN NOT NULL DEFAULT TRUE,
  imap_mailbox         TEXT NOT NULL DEFAULT 'INBOX',
  imap_uidvalidity     BIGINT,
  imap_last_uid        BIGINT NOT NULL DEFAULT 0,
  last_sync_at         TIMESTAMPTZ,
  last_sync_status     TEXT NOT NULL DEFAULT 'never' CHECK (last_sync_status IN ('never','ok','error','running')),
  last_sync_error      TEXT NOT NULL DEFAULT '',
  last_test_at         TIMESTAMPTZ,
  last_test_ok         BOOLEAN,
  last_test_message    TEXT NOT NULL DEFAULT '',
  last_error           TEXT NOT NULL DEFAULT '',
  last_sent_at         TIMESTAMPTZ,
  created_by           BIGINT REFERENCES admins(id) ON DELETE SET NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX email_accounts_email_uq ON email_accounts (email_norm);

-- ---------------------------------------------------------------------------
-- Prospects (separate from customers)
-- ---------------------------------------------------------------------------
CREATE TABLE prospect_imports (
  id               BIGSERIAL PRIMARY KEY,
  filename         TEXT NOT NULL DEFAULT '',
  status           TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','completed','cancelled')),
  headers          JSONB NOT NULL DEFAULT '[]',
  rows             JSONB NOT NULL DEFAULT '[]',
  mapping          JSONB NOT NULL DEFAULT '{}',
  default_industry TEXT NOT NULL DEFAULT '',
  tags             TEXT[] NOT NULL DEFAULT '{}',
  lead_source      TEXT NOT NULL DEFAULT '',
  duplicate_mode   TEXT NOT NULL DEFAULT 'skip' CHECK (duplicate_mode IN ('skip','fill')),
  total_rows       INTEGER NOT NULL DEFAULT 0,
  imported_count   INTEGER NOT NULL DEFAULT 0,
  updated_count    INTEGER NOT NULL DEFAULT 0,
  duplicate_count  INTEGER NOT NULL DEFAULT 0,
  invalid_count    INTEGER NOT NULL DEFAULT 0,
  suppressed_count INTEGER NOT NULL DEFAULT 0,
  report           JSONB NOT NULL DEFAULT '[]',
  created_by       BIGINT REFERENCES admins(id) ON DELETE SET NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at     TIMESTAMPTZ
);

CREATE TABLE prospects (
  id                  BIGSERIAL PRIMARY KEY,
  business_name       TEXT NOT NULL,
  contact_name        TEXT NOT NULL DEFAULT '',
  email               TEXT NOT NULL DEFAULT '',
  email_norm          TEXT GENERATED ALWAYS AS (lower(btrim(email))) STORED,
  phone               TEXT NOT NULL DEFAULT '',
  phone_norm          TEXT NOT NULL DEFAULT '',
  business_norm       TEXT NOT NULL DEFAULT '',
  website             TEXT NOT NULL DEFAULT '',
  facebook            TEXT NOT NULL DEFAULT '',
  industry            TEXT NOT NULL DEFAULT '',
  city                TEXT NOT NULL DEFAULT '',
  state               TEXT NOT NULL DEFAULT '',
  zip                 TEXT NOT NULL DEFAULT '',
  lead_source         TEXT NOT NULL DEFAULT '',
  stage               TEXT NOT NULL DEFAULT 'new' CHECK (stage IN
                        ('new','ready','contacted','replied','interested','quote_requested','order_requested','customer','not_interested','do_not_contact')),
  stage_changed_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  tags                TEXT[] NOT NULL DEFAULT '{}',
  custom_fields       JSONB NOT NULL DEFAULT '{}',
  notes               TEXT NOT NULL DEFAULT '',
  last_contacted_at   TIMESTAMPTZ,
  next_follow_up_at   DATE,
  replied_at          TIMESTAMPTZ,
  interested_at       TIMESTAMPTZ,
  quote_requested_at  TIMESTAMPTZ,
  converted_at        TIMESTAMPTZ,
  customer_id         BIGINT REFERENCES customers(id) ON DELETE SET NULL,
  outreach_paused     BOOLEAN NOT NULL DEFAULT FALSE,
  import_id           BIGINT REFERENCES prospect_imports(id) ON DELETE SET NULL,
  archived_at         TIMESTAMPTZ,
  created_by          BIGINT REFERENCES admins(id) ON DELETE SET NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX prospects_email_norm_idx ON prospects (email_norm) WHERE email_norm <> '';
CREATE INDEX prospects_phone_norm_idx ON prospects (phone_norm) WHERE phone_norm <> '';
CREATE INDEX prospects_business_norm_idx ON prospects (business_norm);
CREATE INDEX prospects_stage_idx ON prospects (stage) WHERE archived_at IS NULL;
CREATE INDEX prospects_industry_idx ON prospects (industry);
CREATE INDEX prospects_state_idx ON prospects (state, city);
CREATE INDEX prospects_tags_idx ON prospects USING gin (tags);
CREATE INDEX prospects_followup_idx ON prospects (next_follow_up_at) WHERE next_follow_up_at IS NOT NULL;
CREATE INDEX prospects_customer_idx ON prospects (customer_id);
CREATE INDEX prospects_business_trgm_idx ON prospects USING gin (business_name gin_trgm_ops);
CREATE INDEX prospects_created_idx ON prospects (created_at);

CREATE TABLE prospect_activity (
  id           BIGSERIAL PRIMARY KEY,
  prospect_id  BIGINT NOT NULL REFERENCES prospects(id) ON DELETE CASCADE,
  admin_id     BIGINT REFERENCES admins(id) ON DELETE SET NULL,
  type         TEXT NOT NULL,   -- note | stage | call | text | conversation | follow_up | email | sequence | import | system
  message      TEXT NOT NULL,
  data         JSONB NOT NULL DEFAULT '{}',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX prospect_activity_prospect_idx ON prospect_activity (prospect_id, created_at DESC);
CREATE INDEX prospect_activity_type_idx ON prospect_activity (type, created_at);

ALTER TABLE orders ADD COLUMN prospect_id BIGINT REFERENCES prospects(id) ON DELETE SET NULL;
ALTER TABLE orders ADD COLUMN campaign_id BIGINT;
CREATE INDEX orders_prospect_idx ON orders (prospect_id) WHERE prospect_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Outreach templates & campaigns
-- ---------------------------------------------------------------------------
CREATE TABLE outreach_templates (
  id           BIGSERIAL PRIMARY KEY,
  name         TEXT NOT NULL,
  subject      TEXT NOT NULL,
  body         TEXT NOT NULL,
  category     TEXT NOT NULL DEFAULT 'introduction' CHECK (category IN ('introduction','follow_up','other')),
  archived_at  TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE campaigns (
  id               BIGSERIAL PRIMARY KEY,
  name             TEXT NOT NULL,
  target_industry  TEXT NOT NULL DEFAULT '',
  target_state     TEXT NOT NULL DEFAULT '',
  target_city      TEXT NOT NULL DEFAULT '',
  account_id       BIGINT REFERENCES email_accounts(id) ON DELETE SET NULL,
  send_days        INTEGER[] NOT NULL DEFAULT '{1,2,3,4,5}',
  send_start_hour  INTEGER NOT NULL DEFAULT 9 CHECK (send_start_hour BETWEEN 0 AND 23),
  send_end_hour    INTEGER NOT NULL DEFAULT 16 CHECK (send_end_hour BETWEEN 1 AND 24),
  daily_limit      INTEGER NOT NULL DEFAULT 25 CHECK (daily_limit >= 0),
  start_date       DATE,
  status           TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','paused','completed','archived')),
  activated_at     TIMESTAMPTZ,
  activated_by     BIGINT REFERENCES admins(id) ON DELETE SET NULL,
  paused_at        TIMESTAMPTZ,
  notes            TEXT NOT NULL DEFAULT '',
  created_by       BIGINT REFERENCES admins(id) ON DELETE SET NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE orders ADD CONSTRAINT orders_campaign_fk FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE SET NULL;

CREATE TABLE campaign_steps (
  id            BIGSERIAL PRIMARY KEY,
  campaign_id   BIGINT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  step_no       INTEGER NOT NULL CHECK (step_no >= 1),
  day_offset    INTEGER NOT NULL CHECK (day_offset >= 1),
  template_id   BIGINT REFERENCES outreach_templates(id) ON DELETE SET NULL,
  subject       TEXT NOT NULL,
  body          TEXT NOT NULL,
  thread_reply  BOOLEAN NOT NULL DEFAULT TRUE,
  UNIQUE (campaign_id, step_no)
);

CREATE TABLE campaign_enrollments (
  id                  BIGSERIAL PRIMARY KEY,
  campaign_id         BIGINT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  prospect_id         BIGINT NOT NULL REFERENCES prospects(id) ON DELETE CASCADE,
  status              TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','stopped','completed')),
  stop_reason         TEXT NOT NULL DEFAULT '',
  current_step        INTEGER NOT NULL DEFAULT 0,
  next_step_due_at    TIMESTAMPTZ,
  pending_message_id  BIGINT,
  thread_id           BIGINT,
  first_sent_at       TIMESTAMPTZ,
  last_sent_at        TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (campaign_id, prospect_id)
);
CREATE INDEX campaign_enrollments_due_idx ON campaign_enrollments (next_step_due_at) WHERE status = 'active';
CREATE INDEX campaign_enrollments_prospect_idx ON campaign_enrollments (prospect_id);

-- ---------------------------------------------------------------------------
-- Unified inbox
-- ---------------------------------------------------------------------------
CREATE TABLE email_threads (
  id               BIGSERIAL PRIMARY KEY,
  account_id       BIGINT REFERENCES email_accounts(id) ON DELETE SET NULL,
  subject          TEXT NOT NULL DEFAULT '',
  subject_norm     TEXT NOT NULL DEFAULT '',
  participants     TEXT[] NOT NULL DEFAULT '{}',   -- normalized external addresses
  prospect_id      BIGINT REFERENCES prospects(id) ON DELETE SET NULL,
  customer_id      BIGINT REFERENCES customers(id) ON DELETE SET NULL,
  order_id         BIGINT REFERENCES orders(id) ON DELETE SET NULL,
  message_count    INTEGER NOT NULL DEFAULT 0,
  unread_count     INTEGER NOT NULL DEFAULT 0,
  has_inbound      BOOLEAN NOT NULL DEFAULT FALSE,
  last_message_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_inbound_at  TIMESTAMPTZ,
  archived_at      TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX email_threads_last_idx ON email_threads (last_message_at DESC);
CREATE INDEX email_threads_prospect_idx ON email_threads (prospect_id);
CREATE INDEX email_threads_customer_idx ON email_threads (customer_id);
CREATE INDEX email_threads_order_idx ON email_threads (order_id);
CREATE INDEX email_threads_participants_idx ON email_threads USING gin (participants);
ALTER TABLE campaign_enrollments ADD CONSTRAINT campaign_enrollments_thread_fk FOREIGN KEY (thread_id) REFERENCES email_threads(id) ON DELETE SET NULL;

CREATE TABLE email_messages (
  id                BIGSERIAL PRIMARY KEY,
  thread_id         BIGINT REFERENCES email_threads(id) ON DELETE CASCADE,
  account_id        BIGINT REFERENCES email_accounts(id) ON DELETE SET NULL,
  direction         TEXT NOT NULL CHECK (direction IN ('in','out')),
  status            TEXT NOT NULL CHECK (status IN ('draft','scheduled','queued','sending','sent','failed','cancelled','received')),
  kind              TEXT NOT NULL DEFAULT 'normal' CHECK (kind IN ('normal','outreach','transactional','bounce','complaint','auto_reply')),
  message_id_header TEXT NOT NULL DEFAULT '',
  in_reply_to       TEXT NOT NULL DEFAULT '',
  references_header TEXT NOT NULL DEFAULT '',
  from_address      TEXT NOT NULL DEFAULT '',
  from_name         TEXT NOT NULL DEFAULT '',
  to_addresses      TEXT NOT NULL DEFAULT '',     -- as displayed
  cc_addresses      TEXT NOT NULL DEFAULT '',
  recipients        TEXT[] NOT NULL DEFAULT '{}', -- normalized to+cc addresses
  subject           TEXT NOT NULL DEFAULT '',
  body_text         TEXT NOT NULL DEFAULT '',
  snippet           TEXT NOT NULL DEFAULT '',
  scheduled_at      TIMESTAMPTZ,
  sent_at           TIMESTAMPTZ,
  received_at       TIMESTAMPTZ,
  read_at           TIMESTAMPTZ,
  attempts          INTEGER NOT NULL DEFAULT 0,
  locked_at         TIMESTAMPTZ,
  send_started_at   TIMESTAMPTZ,
  last_error        TEXT NOT NULL DEFAULT '',
  dedupe_key        TEXT UNIQUE,
  prospect_id       BIGINT REFERENCES prospects(id) ON DELETE SET NULL,
  customer_id       BIGINT REFERENCES customers(id) ON DELETE SET NULL,
  order_id          BIGINT REFERENCES orders(id) ON DELETE SET NULL,
  campaign_id       BIGINT REFERENCES campaigns(id) ON DELETE SET NULL,
  enrollment_id     BIGINT REFERENCES campaign_enrollments(id) ON DELETE SET NULL,
  step_no           INTEGER,
  forward_of_id     BIGINT REFERENCES email_messages(id) ON DELETE SET NULL,
  tracking_token    TEXT UNIQUE,
  opened_at         TIMESTAMPTZ,
  clicked_at        TIMESTAMPTZ,
  bounced_at        TIMESTAMPTZ,
  imap_uid          BIGINT,
  auto_flags        TEXT[] NOT NULL DEFAULT '{}',  -- e.g. opt_out_detected
  extra_headers     JSONB NOT NULL DEFAULT '{}',   -- e.g. List-Unsubscribe for outreach
  created_by        BIGINT REFERENCES admins(id) ON DELETE SET NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX email_messages_thread_idx ON email_messages (thread_id, created_at);
CREATE INDEX email_messages_queue_idx ON email_messages (account_id, scheduled_at) WHERE status IN ('queued','scheduled');
CREATE INDEX email_messages_sending_idx ON email_messages (locked_at) WHERE status = 'sending';
CREATE INDEX email_messages_msgid_idx ON email_messages (message_id_header) WHERE message_id_header <> '';
CREATE UNIQUE INDEX email_messages_inbound_uq ON email_messages (account_id, message_id_header) WHERE direction = 'in' AND message_id_header <> '';
CREATE INDEX email_messages_prospect_idx ON email_messages (prospect_id, created_at);
CREATE INDEX email_messages_campaign_idx ON email_messages (campaign_id, sent_at);
CREATE INDEX email_messages_sent_idx ON email_messages (account_id, sent_at) WHERE direction = 'out';
CREATE INDEX email_messages_recipients_idx ON email_messages USING gin (recipients);
CREATE INDEX email_messages_search_idx ON email_messages USING gin ((subject || ' ' || from_address || ' ' || to_addresses || ' ' || body_text) gin_trgm_ops);
ALTER TABLE campaign_enrollments ADD CONSTRAINT campaign_enrollments_pending_fk FOREIGN KEY (pending_message_id) REFERENCES email_messages(id) ON DELETE SET NULL;

CREATE TABLE email_attachments (
  id          BIGSERIAL PRIMARY KEY,
  message_id  BIGINT NOT NULL REFERENCES email_messages(id) ON DELETE CASCADE,
  file_id     BIGINT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  UNIQUE (message_id, file_id)
);

-- Audit log of every send attempt and decision.
CREATE TABLE email_send_log (
  id          BIGSERIAL PRIMARY KEY,
  message_id  BIGINT REFERENCES email_messages(id) ON DELETE SET NULL,
  account_id  BIGINT REFERENCES email_accounts(id) ON DELETE SET NULL,
  campaign_id BIGINT REFERENCES campaigns(id) ON DELETE SET NULL,
  recipient   TEXT NOT NULL DEFAULT '',
  event       TEXT NOT NULL,  -- queued | sent | failed | retry | blocked | cancelled | interrupted | bounce | complaint | unsubscribe | suppressed | activated | paused
  detail      TEXT NOT NULL DEFAULT '',
  admin_id    BIGINT REFERENCES admins(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX email_send_log_created_idx ON email_send_log (created_at DESC);
CREATE INDEX email_send_log_message_idx ON email_send_log (message_id);

-- ---------------------------------------------------------------------------
-- Compliance: global suppression list & unsubscribe tokens
-- ---------------------------------------------------------------------------
CREATE TABLE suppressions (
  id           BIGSERIAL PRIMARY KEY,
  address      TEXT NOT NULL,     -- normalized email, or "@domain.com" for a whole domain
  reason       TEXT NOT NULL CHECK (reason IN ('unsubscribe','bounce','complaint','manual','do_not_contact','reply_opt_out')),
  source       TEXT NOT NULL DEFAULT '',
  note         TEXT NOT NULL DEFAULT '',
  created_by   BIGINT REFERENCES admins(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (address)
);

CREATE TABLE unsubscribe_tokens (
  token_hash   TEXT PRIMARY KEY,
  address      TEXT NOT NULL,
  message_id   BIGINT REFERENCES email_messages(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  used_at      TIMESTAMPTZ
);
CREATE INDEX unsubscribe_tokens_address_idx ON unsubscribe_tokens (address);

-- Development / test mail transport (never used in production unless explicitly allowed).
CREATE TABLE mock_mailbox (
  id          BIGSERIAL PRIMARY KEY,
  account_id  BIGINT REFERENCES email_accounts(id) ON DELETE CASCADE,
  direction   TEXT NOT NULL CHECK (direction IN ('in','out')),
  raw         TEXT NOT NULL,
  envelope_to TEXT[] NOT NULL DEFAULT '{}',
  fetched     BOOLEAN NOT NULL DEFAULT FALSE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
