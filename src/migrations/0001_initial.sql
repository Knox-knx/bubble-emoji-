-- BUBBLE Emoji Cloud - D1 schema (migration 0001_initial)
-- Apply with: wrangler d1 migrations apply bubble-emoji-cloud --local

-- =======================================================================
-- Plans
-- =======================================================================
CREATE TABLE plans (
  id           TEXT PRIMARY KEY, -- free | pro | business
  name         TEXT NOT NULL,
  slug         TEXT NOT NULL UNIQUE,
  daily_emoji_limit   INTEGER NOT NULL,
  daily_search_limit  INTEGER NOT NULL,
  max_api_keys        INTEGER NOT NULL,
  download_allowed    INTEGER NOT NULL DEFAULT 0,
  save_allowed        INTEGER NOT NULL DEFAULT 0,
  catalog_access      TEXT NOT NULL DEFAULT 'limited', -- limited | premium | all
  support_level       TEXT NOT NULL DEFAULT 'basic',   -- basic | high | enterprise
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);

-- =======================================================================
-- Users (developer accounts)
-- =======================================================================
CREATE TABLE users (
  id                    TEXT PRIMARY KEY,
  email                 TEXT NOT NULL UNIQUE,
  password_hash         TEXT NOT NULL,
  name                  TEXT,
  plan                  TEXT NOT NULL DEFAULT 'free' REFERENCES plans(id),
  status                TEXT NOT NULL DEFAULT 'active', -- active | suspended
  email_verified        INTEGER NOT NULL DEFAULT 0,
  email_verification_token   TEXT,
  email_verification_expires TEXT,
  password_reset_token        TEXT,
  password_reset_expires      TEXT,
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL
);

CREATE INDEX idx_users_email ON users(email);
CREATE INDEX idx_users_plan ON users(plan);
CREATE INDEX idx_users_status ON users(status);

-- =======================================================================
-- Sessions (cookie-based dashboard sessions)
-- =======================================================================
CREATE TABLE sessions (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash    TEXT NOT NULL,
  expires_at    TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  ip            TEXT,
  user_agent    TEXT
);

CREATE INDEX idx_sessions_user_id ON sessions(user_id);
CREATE INDEX idx_sessions_expires_at ON sessions(expires_at);

-- =======================================================================
-- Applications (owned by a user)
-- =======================================================================
CREATE TABLE applications (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  slug        TEXT NOT NULL UNIQUE,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

CREATE INDEX idx_applications_user_id ON applications(user_id);

-- =======================================================================
-- API keys
-- =======================================================================
CREATE TABLE api_keys (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  application_id  TEXT REFERENCES applications(id) ON DELETE SET NULL,
  name            TEXT NOT NULL,
  key_prefix      TEXT NOT NULL,
  key_hash        TEXT NOT NULL,
  per_key_limit   INTEGER, -- optional allocation cap (business)
  last_used_at    TEXT,
  revoked         INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);

CREATE INDEX idx_api_keys_user_id ON api_keys(user_id);
CREATE INDEX idx_api_keys_hash ON api_keys(key_hash);
CREATE INDEX idx_api_keys_revoked ON api_keys(revoked);

-- =======================================================================
-- Subscriptions
-- =======================================================================
CREATE TABLE subscriptions (
  id                   TEXT PRIMARY KEY,
  user_id              TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan_id              TEXT NOT NULL REFERENCES plans(id),
  status               TEXT NOT NULL DEFAULT 'incomplete', -- incomplete | active | past_due | canceled
  current_period_start TEXT,
  current_period_end   TEXT,
  canceled_at          TEXT,
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL
);

CREATE INDEX idx_subscriptions_user_id ON subscriptions(user_id);

-- =======================================================================
-- Billing events (stripe / razorpay webhook records)
-- =======================================================================
CREATE TABLE billing_events (
  id             TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider       TEXT NOT NULL, -- stripe | razorpay
  event_type     TEXT NOT NULL,
  provider_event TEXT NOT NULL UNIQUE,
  processed      INTEGER NOT NULL DEFAULT 0,
  created_at     TEXT NOT NULL
);

CREATE INDEX idx_billing_events_user_id ON billing_events(user_id);
CREATE INDEX idx_billing_events_processed ON billing_events(processed);

-- =======================================================================
-- Emoji categories
-- =======================================================================
CREATE TABLE emoji_categories (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  slug        TEXT NOT NULL UNIQUE,
  description TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

-- =======================================================================
-- Emoji tags
-- =======================================================================
CREATE TABLE emoji_tags (
  id   TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  slug TEXT NOT NULL UNIQUE
);

-- =======================================================================
-- Emoji packs
-- =======================================================================
CREATE TABLE emoji_packs (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  slug        TEXT NOT NULL UNIQUE,
  description TEXT,
  category_id TEXT REFERENCES emoji_categories(id),
  source      TEXT,        -- where the pack came from (telegram, custom, etc.)
  attribution TEXT,        -- creator / licensing attribution when supplied
  status      TEXT NOT NULL DEFAULT 'pending', -- pending | published | archived
  file_count  INTEGER NOT NULL DEFAULT 0,
  total_size  INTEGER NOT NULL DEFAULT 0,
  created_by  TEXT REFERENCES users(id),
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

CREATE INDEX idx_emoji_packs_status ON emoji_packs(status);
CREATE INDEX idx_emoji_packs_category ON emoji_packs(category_id);

-- =======================================================================
-- Emojis (metadata only; binaries live in R2)
-- =======================================================================
CREATE TABLE emojis (
  id            TEXT PRIMARY KEY,
  pack_id       TEXT REFERENCES emoji_packs(id) ON DELETE SET NULL,
  name          TEXT NOT NULL,
  slug          TEXT NOT NULL,
  category      TEXT,
  format        TEXT NOT NULL,
  storage_key   TEXT NOT NULL,
  file_size     INTEGER NOT NULL,
  width         INTEGER,
  height        INTEGER,
  animated      INTEGER NOT NULL DEFAULT 0,
  duration_ms   INTEGER,
  sha256        TEXT NOT NULL UNIQUE,
  status        TEXT NOT NULL DEFAULT 'pending', -- pending | published | archived
  tags          TEXT, -- JSON array of tag slugs
  metadata      TEXT, -- JSON object of extra metadata
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

CREATE INDEX idx_emojis_pack_id ON emojis(pack_id);
CREATE INDEX idx_emojis_status ON emojis(status);
CREATE INDEX idx_emojis_category ON emojis(category);
CREATE INDEX idx_emojis_format ON emojis(format);
CREATE INDEX idx_emojis_sha256 ON emojis(sha256);
CREATE INDEX idx_emojis_created_at ON emojis(created_at);

-- =======================================================================
-- Emoji <-> tag relations
-- =======================================================================
CREATE TABLE emoji_tag_relations (
  emoji_id TEXT NOT NULL REFERENCES emojis(id) ON DELETE CASCADE,
  tag_id   TEXT NOT NULL REFERENCES emoji_tags(id) ON DELETE CASCADE,
  PRIMARY KEY (emoji_id, tag_id)
);

-- =======================================================================
-- Usage periods (one row per account per quota period)
-- =======================================================================
CREATE TABLE usage_periods (
  id          TEXT PRIMARY KEY, -- userId:periodId
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  period_id   TEXT NOT NULL, -- e.g. 2026-12-22 (IST date of 04:00 boundary)
  emoji_used  INTEGER NOT NULL DEFAULT 0,
  search_used INTEGER NOT NULL DEFAULT 0,
  reset_at    TEXT NOT NULL, -- ISO of next 04:00 IST
  updated_at  TEXT NOT NULL
);

CREATE INDEX idx_usage_periods_user_period ON usage_periods(user_id, period_id);
CREATE INDEX idx_usage_periods_user ON usage_periods(user_id);

-- =======================================================================
-- Downloads (audit of official downloads)
-- =======================================================================
CREATE TABLE downloads (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  emoji_id   TEXT REFERENCES emojis(id) ON DELETE SET NULL,
  api_key_id TEXT REFERENCES api_keys(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_downloads_user_id ON downloads(user_id);
CREATE INDEX idx_downloads_created_at ON downloads(created_at);

-- =======================================================================
-- Admin users (separate from developer accounts)
-- =======================================================================
CREATE TABLE admin_users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'admin', -- admin | super_admin
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

-- =======================================================================
-- Admin audit logs
-- =======================================================================
CREATE TABLE admin_audit_logs (
  id          TEXT PRIMARY KEY,
  admin_id    TEXT REFERENCES admin_users(id) ON DELETE SET NULL,
  action      TEXT NOT NULL,
  target_type TEXT,
  target_id   TEXT,
  details     TEXT,
  ip          TEXT,
  created_at  TEXT NOT NULL
);

CREATE INDEX idx_admin_audit_logs_admin_id ON admin_audit_logs(admin_id);
CREATE INDEX idx_admin_audit_logs_created_at ON admin_audit_logs(created_at);

-- =======================================================================
-- Import jobs (Telegram pack import pipeline)
-- =======================================================================
CREATE TABLE import_jobs (
  id             TEXT PRIMARY KEY,
  status         TEXT NOT NULL DEFAULT 'pending', -- pending | processing | completed | failed
  pack_name      TEXT,
  pack_id        TEXT REFERENCES emoji_packs(id) ON DELETE SET NULL,
  total_files    INTEGER NOT NULL DEFAULT 0,
  processed_files INTEGER NOT NULL DEFAULT 0,
  failed_files   INTEGER NOT NULL DEFAULT 0,
  summary        TEXT, -- JSON
  created_by     TEXT REFERENCES users(id),
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);

-- =======================================================================
-- Import files
-- =======================================================================
CREATE TABLE import_files (
  id          TEXT PRIMARY KEY,
  job_id      TEXT NOT NULL REFERENCES import_jobs(id) ON DELETE CASCADE,
  filename    TEXT NOT NULL,
  status      TEXT NOT NULL, -- pending | imported | failed | duplicate
  error       TEXT,
  storage_key TEXT,
  sha256      TEXT,
  created_at  TEXT NOT NULL
);

CREATE INDEX idx_import_files_job_id ON import_files(job_id);
