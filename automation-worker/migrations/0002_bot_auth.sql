-- Standalone Bot Operator Authentication, Sessions & Generation Defaults
-- Cloudflare D1 Migration 0002

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS bot_users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL DEFAULT 'اپراتور ربات تحریریه',
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'admin',
  is_active INTEGER NOT NULL DEFAULT 1,
  last_login_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS bot_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES bot_users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  user_agent TEXT DEFAULT '',
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_bot_sessions_token ON bot_sessions(token_hash, expires_at);
CREATE INDEX IF NOT EXISTS idx_bot_sessions_user ON bot_sessions(user_id, expires_at);

CREATE TABLE IF NOT EXISTS bot_kv_settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
