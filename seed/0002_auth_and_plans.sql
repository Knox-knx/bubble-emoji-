-- BUBBLE Emoji Cloud - Auth, Plans & API Keys Schema (idempotent)
-- Safe to run on both fresh and existing D1 databases.
-- Does NOT modify emoji_categories, emoji_packs, emojis, or emoji_pack_relations.

CREATE TABLE IF NOT EXISTS plans (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  daily_emoji_limit INTEGER NOT NULL,
  daily_search_limit INTEGER NOT NULL,
  max_api_keys INTEGER NOT NULL,
  download_allowed INTEGER NOT NULL DEFAULT 0,
  save_allowed INTEGER NOT NULL DEFAULT 0,
  catalog_access TEXT NOT NULL DEFAULT 'limited',
  support_level TEXT NOT NULL DEFAULT 'basic',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  name TEXT,
  plan TEXT NOT NULL DEFAULT 'free' REFERENCES plans(id),
  status TEXT NOT NULL DEFAULT 'active',
  email_verified INTEGER NOT NULL DEFAULT 0,
  email_verification_token TEXT,
  email_verification_expires TEXT,
  password_reset_token TEXT,
  password_reset_expires TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
CREATE INDEX IF NOT EXISTS idx_users_plan ON users(plan);
CREATE INDEX IF NOT EXISTS idx_users_status ON users(status);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  ip TEXT,
  user_agent TEXT
);

CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_token_hash ON sessions(token_hash);
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS applications (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_applications_user_id ON applications(user_id);

CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  application_id TEXT REFERENCES applications(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  key_prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  per_key_limit INTEGER,
  last_used_at TEXT,
  revoked INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_api_keys_user_id ON api_keys(user_id);
CREATE INDEX IF NOT EXISTS idx_api_keys_prefix ON api_keys(key_prefix);
CREATE INDEX IF NOT EXISTS idx_api_keys_hash ON api_keys(key_hash);
CREATE INDEX IF NOT EXISTS idx_api_keys_revoked ON api_keys(revoked);

CREATE TABLE IF NOT EXISTS subscriptions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan_id TEXT NOT NULL REFERENCES plans(id),
  status TEXT NOT NULL DEFAULT 'incomplete',
  current_period_start TEXT,
  current_period_end TEXT,
  canceled_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_subscriptions_user_id ON subscriptions(user_id);

CREATE TABLE IF NOT EXISTS billing_events (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  event_type TEXT NOT NULL,
  provider_event TEXT NOT NULL UNIQUE,
  processed INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_billing_events_user_id ON billing_events(user_id);

CREATE TABLE IF NOT EXISTS usage_periods (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  period_id TEXT NOT NULL,
  emoji_used INTEGER NOT NULL DEFAULT 0,
  search_used INTEGER NOT NULL DEFAULT 0,
  reset_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(user_id, period_id)
);

CREATE INDEX IF NOT EXISTS idx_usage_periods_user_period ON usage_periods(user_id, period_id);

-- Seed Plans (including permanent 'unlimited' plan: -1 means no daily cap)
INSERT INTO plans (id, name, slug, daily_emoji_limit, daily_search_limit, max_api_keys, download_allowed, save_allowed, catalog_access, support_level, created_at, updated_at)
VALUES ('free', 'Free', 'free', 10000, 1000, 2, 0, 0, 'limited', 'basic', datetime('now'), datetime('now'))
ON CONFLICT(id) DO UPDATE SET name = excluded.name, daily_emoji_limit = excluded.daily_emoji_limit, daily_search_limit = excluded.daily_search_limit, max_api_keys = excluded.max_api_keys, updated_at = datetime('now');

INSERT INTO plans (id, name, slug, daily_emoji_limit, daily_search_limit, max_api_keys, download_allowed, save_allowed, catalog_access, support_level, created_at, updated_at)
VALUES ('pro', 'Pro', 'pro', 250000, 50000, 5, 1, 1, 'premium', 'high', datetime('now'), datetime('now'))
ON CONFLICT(id) DO UPDATE SET name = excluded.name, daily_emoji_limit = excluded.daily_emoji_limit, daily_search_limit = excluded.daily_search_limit, max_api_keys = excluded.max_api_keys, updated_at = datetime('now');

INSERT INTO plans (id, name, slug, daily_emoji_limit, daily_search_limit, max_api_keys, download_allowed, save_allowed, catalog_access, support_level, created_at, updated_at)
VALUES ('business', 'Business', 'business', 10000000, 5000000, 10, 1, 1, 'all', 'enterprise', datetime('now'), datetime('now'))
ON CONFLICT(id) DO UPDATE SET name = excluded.name, daily_emoji_limit = excluded.daily_emoji_limit, daily_search_limit = excluded.daily_search_limit, max_api_keys = excluded.max_api_keys, updated_at = datetime('now');

INSERT INTO plans (id, name, slug, daily_emoji_limit, daily_search_limit, max_api_keys, download_allowed, save_allowed, catalog_access, support_level, created_at, updated_at)
VALUES ('unlimited', 'Unlimited', 'unlimited', -1, -1, 100, 1, 1, 'all', 'enterprise', datetime('now'), datetime('now'))
ON CONFLICT(id) DO UPDATE SET name = excluded.name, daily_emoji_limit = excluded.daily_emoji_limit, daily_search_limit = excluded.daily_search_limit, max_api_keys = excluded.max_api_keys, download_allowed = 1, save_allowed = 1, catalog_access = 'all', support_level = 'enterprise', updated_at = datetime('now');
