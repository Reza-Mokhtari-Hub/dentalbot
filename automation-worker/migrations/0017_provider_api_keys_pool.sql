-- Multi-key API pool per AI provider with automatic quota/rate-limit rotation and per-key health tracking

CREATE TABLE IF NOT EXISTS provider_api_keys (
  id TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  label TEXT NOT NULL DEFAULT '',
  encrypted_api_key TEXT NOT NULL,
  key_iv TEXT NOT NULL,
  key_version INTEGER NOT NULL DEFAULT 1,
  key_mask TEXT NOT NULL DEFAULT '',
  priority_order INTEGER NOT NULL DEFAULT 1,
  is_enabled INTEGER NOT NULL DEFAULT 1,
  health_status TEXT NOT NULL DEFAULT 'unknown',
  cooldown_until TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  daily_failures INTEGER NOT NULL DEFAULT 0,
  rate_limit_events INTEGER NOT NULL DEFAULT 0,
  success_count INTEGER NOT NULL DEFAULT 0,
  failure_count INTEGER NOT NULL DEFAULT 0,
  last_used_at TEXT,
  last_success_at TEXT,
  last_tested_at TEXT,
  last_error_code INTEGER,
  last_error_category TEXT,
  last_error_message TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_provider_api_keys_provider
  ON provider_api_keys(provider_id, is_enabled, priority_order);

-- Backfill existing single-key providers idempotently into provider_api_keys
INSERT OR IGNORE INTO provider_api_keys (
  id,
  provider_id,
  label,
  encrypted_api_key,
  key_iv,
  key_version,
  key_mask,
  priority_order,
  is_enabled,
  health_status
)
SELECT
  'pak-' || p.id || '-1',
  p.id,
  'کلید ۱ (اصلی)',
  p.encrypted_api_key,
  p.key_iv,
  COALESCE(p.key_version, 1),
  COALESCE(p.key_mask, ''),
  1,
  1,
  'unknown'
FROM providers p
WHERE p.encrypted_api_key IS NOT NULL
  AND p.key_iv IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM provider_api_keys k WHERE k.provider_id = p.id
  );
