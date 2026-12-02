-- Dentalfy Automation Bot Upgrade
-- Author Connection, Comprehensive Activity & Error Logs, and Weekly Performance Reports

PRAGMA foreign_keys = ON;

-- 1. Dentalfy Author Account Connection (AES-256-GCM Encrypted Credentials & Session)
CREATE TABLE IF NOT EXISTS author_connections (
  id TEXT PRIMARY KEY DEFAULT 'default',
  email TEXT NOT NULL DEFAULT '',
  dentalfy_base_url TEXT NOT NULL DEFAULT 'https://dentalfy.ir',
  encrypted_password TEXT,
  password_iv TEXT,
  auth_mode TEXT NOT NULL DEFAULT 'author_session', -- author_session | automation_token
  encrypted_session_json TEXT,
  session_iv TEXT,
  author_id TEXT,
  author_name TEXT,
  author_role TEXT,
  author_permissions_json TEXT NOT NULL DEFAULT '[]',
  connection_status TEXT NOT NULL DEFAULT 'disconnected', -- connected | disconnected | expired | failed | unavailable
  last_login_at TEXT,
  last_verified_at TEXT,
  session_expires_at TEXT,
  last_error_code TEXT,
  last_error_message TEXT,
  login_attempt_count INTEGER NOT NULL DEFAULT 0,
  failed_attempt_count INTEGER NOT NULL DEFAULT 0,
  last_attempt_at TEXT,
  rate_limited_until TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 2. Comprehensive Activity Logs (Sanitized, Timezone-Aware Lifecycle Audit)
CREATE TABLE IF NOT EXISTS activity_logs (
  id TEXT PRIMARY KEY,
  timestamp_utc TEXT NOT NULL,
  display_timestamp TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'Asia/Tehran',
  severity TEXT NOT NULL DEFAULT 'INFO', -- INFO | SUCCESS | WARNING | ERROR | CRITICAL
  category TEXT NOT NULL DEFAULT 'system',
  action TEXT NOT NULL,
  description TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'info', -- success | failed | info | warning
  job_id TEXT,
  article_id TEXT,
  provider_id TEXT,
  model_id TEXT,
  duration_ms INTEGER,
  error_code TEXT,
  details_json TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_activity_logs_ts ON activity_logs(timestamp_utc DESC);
CREATE INDEX IF NOT EXISTS idx_activity_logs_sev_cat ON activity_logs(severity, category, status);
CREATE INDEX IF NOT EXISTS idx_activity_logs_job ON activity_logs(job_id);

-- 3. Dedicated Structured Error Logs
CREATE TABLE IF NOT EXISTS error_logs (
  id TEXT PRIMARY KEY,
  activity_log_id TEXT,
  timestamp_utc TEXT NOT NULL,
  display_timestamp TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'Asia/Tehran',
  severity TEXT NOT NULL DEFAULT 'ERROR', -- WARNING | ERROR | CRITICAL
  category TEXT NOT NULL,
  action TEXT NOT NULL,
  message TEXT NOT NULL,
  error_code TEXT,
  stack_or_details TEXT,
  job_id TEXT,
  article_id TEXT,
  is_resolved INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_error_logs_ts ON error_logs(timestamp_utc DESC);
CREATE INDEX IF NOT EXISTS idx_error_logs_cat_sev ON error_logs(category, severity);
CREATE INDEX IF NOT EXISTS idx_error_logs_job ON error_logs(job_id);

-- 4. Automated & Manual Weekly Performance Reports (Preserved Independently of Log Cleanup)
CREATE TABLE IF NOT EXISTS weekly_reports (
  id TEXT PRIMARY KEY,
  period_start_utc TEXT NOT NULL,
  period_end_utc TEXT NOT NULL,
  period_label TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'Asia/Tehran',
  generated_at_utc TEXT NOT NULL,
  trigger_type TEXT NOT NULL DEFAULT 'scheduled', -- scheduled | manual
  status TEXT NOT NULL DEFAULT 'completed',
  summary_json TEXT NOT NULL,
  markdown_report TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(period_start_utc, period_end_utc)
);
CREATE INDEX IF NOT EXISTS idx_weekly_reports_period ON weekly_reports(period_end_utc DESC);

-- 5. Weekly Report Schedule & Log Retention Configuration
CREATE TABLE IF NOT EXISTS weekly_report_settings (
  id TEXT PRIMARY KEY DEFAULT 'default',
  enabled INTEGER NOT NULL DEFAULT 1,
  report_day INTEGER NOT NULL DEFAULT 5, -- 0=Sun..6=Sat (5=Friday)
  report_time TEXT NOT NULL DEFAULT '09:00',
  timezone TEXT NOT NULL DEFAULT 'Asia/Tehran',
  retention_days INTEGER NOT NULL DEFAULT 90,
  last_generated_at TEXT,
  next_run_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
