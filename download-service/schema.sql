CREATE TABLE IF NOT EXISTS beta_accounts (
  username TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','suspended')),
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS beta_keys (
  id TEXT PRIMARY KEY,
  key_hash TEXT UNIQUE NOT NULL,
  username TEXT NOT NULL REFERENCES beta_accounts(username),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS beta_keys_account ON beta_keys(username);
CREATE TABLE IF NOT EXISTS removed_beta_keys (
  key_id TEXT PRIMARY KEY REFERENCES beta_keys(id)
);
CREATE TABLE IF NOT EXISTS injection_events (
  event_id TEXT PRIMARY KEY,
  key_id TEXT NOT NULL REFERENCES beta_keys(id),
  reported_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS injection_events_time ON injection_events(reported_at);
CREATE INDEX IF NOT EXISTS injection_events_key ON injection_events(key_id);
CREATE TABLE IF NOT EXISTS client_reports (
  event_id TEXT PRIMARY KEY,
  channel TEXT NOT NULL CHECK(channel IN ('alpha','beta')),
  reported_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS client_reports_time ON client_reports(reported_at);
CREATE TABLE IF NOT EXISTS beta_devices (
  key_id TEXT PRIMARY KEY REFERENCES beta_keys(id),
  device_hash TEXT NOT NULL,
  bound_at INTEGER NOT NULL
);
-- Patreon sign-in (patreon.mjs): which Patreon account owns which Beta key.
CREATE TABLE IF NOT EXISTS patreon_links (
  patreon_id TEXT PRIMARY KEY,
  key_id TEXT UNIQUE NOT NULL REFERENCES beta_keys(id),
  created_at INTEGER NOT NULL
);
-- One-use Patreon sign-in states, kept for 10 minutes.
CREATE TABLE IF NOT EXISTS oauth_states (
  state TEXT PRIMARY KEY,
  new_key INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL
);
-- Shared Schematics (shared_schematics.mjs): a placed schematic other Beta players join by code.
CREATE TABLE IF NOT EXISTS shared_schematics (
  code TEXT PRIMARY KEY,
  owner_key TEXT NOT NULL REFERENCES beta_keys(id),
  owner_name TEXT NOT NULL,
  name TEXT NOT NULL,
  file_ext TEXT NOT NULL,
  file BLOB NOT NULL,
  file_rev INTEGER NOT NULL,
  placement TEXT NOT NULL,
  world TEXT NOT NULL,
  rev INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS shared_schematics_owner ON shared_schematics(owner_key);
CREATE INDEX IF NOT EXISTS shared_schematics_updated ON shared_schematics(updated_at);
CREATE TABLE IF NOT EXISTS shared_schematic_members (
  code TEXT NOT NULL,
  key_id TEXT NOT NULL,
  player TEXT NOT NULL,
  seen_at INTEGER NOT NULL,
  PRIMARY KEY(code, key_id)
);
-- Rush Chat (rush_chat.mjs): cross-server chat between Rush players. Kept 24 h, at most
-- 300 per channel. key_id: Beta key id, or "guest:" + hash of the Alpha per-load session.
-- rate_key: what the rate limit counts (key id, or "ip:" + hash of the guest's IP).
-- (Databases created before rate_key: ALTER TABLE rush_chat_messages ADD COLUMN rate_key TEXT NOT NULL DEFAULT '';)
CREATE TABLE IF NOT EXISTS rush_chat_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel TEXT NOT NULL,
  key_id TEXT NOT NULL,
  rate_key TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS rush_chat_channel ON rush_chat_messages(channel, id);
CREATE INDEX IF NOT EXISTS rush_chat_rate ON rush_chat_messages(rate_key, created_at);
CREATE INDEX IF NOT EXISTS rush_chat_time ON rush_chat_messages(created_at);
