-- Migration 0010: Database Storage, Retention & Cleanup Management System
-- Strictly additive and backward-compatible with migrations 0001-0009.
-- Preserves all existing tables, rows, jobs, articles, checkpoints, credentials, and settings.

-- 1. Persistent Retention, Schedule, Quota Threshold & Notification Settings
CREATE TABLE IF NOT EXISTS cleanup_settings (
  id TEXT PRIMARY KEY, -- singleton: 'default'
  auto_cleanup_enabled INTEGER NOT NULL DEFAULT 0, -- disabled by default until explicitly enabled & configured
  schedule_frequency TEXT NOT NULL DEFAULT 'daily', -- daily | weekly | every_12_hours | every_6_hours
  preferred_window_start TEXT NOT NULL DEFAULT '03:00', -- HH:MM in configured timezone
  preferred_window_end TEXT NOT NULL DEFAULT '05:00', -- HH:MM in configured timezone
  timezone TEXT NOT NULL DEFAULT 'Asia/Tehran',
  default_batch_size INTEGER NOT NULL DEFAULT 50,
  max_records_per_run INTEGER NOT NULL DEFAULT 500,
  max_batches_per_run INTEGER NOT NULL DEFAULT 10,
  execution_timeout_ms INTEGER NOT NULL DEFAULT 20000,
  lock_ttl_seconds INTEGER NOT NULL DEFAULT 180,
  notify_on_started INTEGER NOT NULL DEFAULT 1,
  notify_on_completed INTEGER NOT NULL DEFAULT 1,
  notify_on_partial INTEGER NOT NULL DEFAULT 1,
  notify_on_failed INTEGER NOT NULL DEFAULT 1,
  notify_on_paused INTEGER NOT NULL DEFAULT 1,
  notify_on_resumed INTEGER NOT NULL DEFAULT 1,
  notify_on_lock_expired INTEGER NOT NULL DEFAULT 1,
  notify_on_storage_warning INTEGER NOT NULL DEFAULT 1,
  notify_on_high_growth INTEGER NOT NULL DEFAULT 1,
  storage_warning_percent INTEGER NOT NULL DEFAULT 70,
  storage_critical_percent INTEGER NOT NULL DEFAULT 85,
  storage_quota_bytes INTEGER, -- nullable: physical D1 quota only displayed if configured/known
  high_growth_threshold_records INTEGER NOT NULL DEFAULT 1000,
  cleanup_history_retention_days INTEGER NOT NULL DEFAULT 180,
  next_scheduled_cleanup_at TEXT,
  last_cleanup_at TEXT,
  last_cleanup_status TEXT,
  last_cleanup_summary TEXT,
  categories_config_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 2. Distributed Persistent Lock / Lease for Concurrent Execution Prevention
CREATE TABLE IF NOT EXISTS cleanup_locks (
  lock_name TEXT PRIMARY KEY, -- e.g. 'global_cleanup'
  execution_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  started_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active', -- active | expired | released
  last_heartbeat_at TEXT NOT NULL,
  last_progress_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cleanup_locks_status_exp
  ON cleanup_locks(status, expires_at);

-- 3. Persistent Cleanup Execution History & Pause/Resume Checkpoints
CREATE TABLE IF NOT EXISTS cleanup_executions (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT UNIQUE,
  execution_type TEXT NOT NULL DEFAULT 'manual', -- manual | automatic
  triggered_by_user_id TEXT,
  triggered_by_username TEXT NOT NULL DEFAULT 'admin',
  started_at TEXT NOT NULL,
  ended_at TEXT,
  status TEXT NOT NULL DEFAULT 'running', -- running | paused | completed | partially_completed | failed | cancelled
  selected_categories_json TEXT NOT NULL DEFAULT '[]',
  retention_policies_json TEXT NOT NULL DEFAULT '{}',
  checkpoint_json TEXT NOT NULL DEFAULT '{}',
  category_results_json TEXT NOT NULL DEFAULT '{}',
  records_examined INTEGER NOT NULL DEFAULT 0,
  records_deleted INTEGER NOT NULL DEFAULT 0,
  records_skipped INTEGER NOT NULL DEFAULT 0,
  records_protected INTEGER NOT NULL DEFAULT 0,
  batches_executed INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  error_code TEXT,
  error_details TEXT,
  completion_summary TEXT,
  heartbeat_at TEXT,
  pause_requested INTEGER NOT NULL DEFAULT 0,
  cancel_requested INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_cleanup_executions_started
  ON cleanup_executions(started_at DESC);

CREATE INDEX IF NOT EXISTS idx_cleanup_executions_status_started
  ON cleanup_executions(status, started_at DESC);

-- 4. Historical Storage Size & Record Growth Snapshots
CREATE TABLE IF NOT EXISTS storage_snapshots (
  id TEXT PRIMARY KEY,
  snapshot_date TEXT NOT NULL, -- YYYY-MM-DD
  captured_at TEXT NOT NULL,
  total_records INTEGER NOT NULL DEFAULT 0,
  estimated_logical_bytes INTEGER NOT NULL DEFAULT 0,
  jobs_count INTEGER NOT NULL DEFAULT 0,
  logs_count INTEGER NOT NULL DEFAULT 0,
  quality_reports_count INTEGER NOT NULL DEFAULT 0,
  audit_events_count INTEGER NOT NULL DEFAULT 0,
  cleanup_deleted_records INTEGER NOT NULL DEFAULT 0,
  table_counts_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_storage_snapshots_date
  ON storage_snapshots(snapshot_date DESC, captured_at DESC);
