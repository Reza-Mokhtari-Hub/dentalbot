-- Dentalfy AI Infrastructure Overhaul
-- Migration 0004: Central AI Orchestration, Per-Model Health, Task Compatibility,
-- Global Audit & Cleanup, 3-Level Test Center, Failure History, and Job Recovery State.

PRAGMA foreign_keys = ON;

-- 1. Per-Model Health, Circuit Breaker, Quota State & Audit Classification
CREATE TABLE IF NOT EXISTS model_health (
  provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  model_id TEXT NOT NULL,
  audit_classification TEXT NOT NULL DEFAULT 'UNKNOWN',
  health_status TEXT NOT NULL DEFAULT 'unknown', -- healthy | degraded | rate_limited | quota_exhausted | unavailable | auth_failed | deprecated | incompatible | duplicate | invalid_config | unknown
  circuit_state TEXT NOT NULL DEFAULT 'closed', -- closed | open | half_open
  health_score REAL NOT NULL DEFAULT 50,
  quota_state TEXT NOT NULL DEFAULT 'UNKNOWN', -- AVAILABLE | RATE_LIMITED | QUOTA_EXHAUSTED | UNKNOWN | RESET_PENDING
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  success_count INTEGER NOT NULL DEFAULT 0,
  failure_count INTEGER NOT NULL DEFAULT 0,
  avg_latency_ms REAL,
  cooldown_until TEXT,
  retry_after_seconds INTEGER,
  reset_at TEXT,
  priority_override INTEGER NOT NULL DEFAULT 100,
  is_preferred INTEGER NOT NULL DEFAULT 0,
  is_archived INTEGER NOT NULL DEFAULT 0,
  is_deprecated INTEGER NOT NULL DEFAULT 0,
  duplicate_of TEXT,
  recommended_action TEXT DEFAULT '',
  last_tested_at TEXT,
  last_success_at TEXT,
  last_failure_at TEXT,
  last_error_code INTEGER,
  last_error_category TEXT,
  last_error_message TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (provider_id, model_id)
);
CREATE INDEX IF NOT EXISTS idx_model_health_lookup ON model_health(health_status, circuit_state, quota_state, is_archived);

-- 2. Per-(Provider, Model, Canonical Task) Compatibility Matrix
CREATE TABLE IF NOT EXISTS model_task_compatibility (
  id TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  model_id TEXT NOT NULL,
  task_key TEXT NOT NULL,
  compatibility_status TEXT NOT NULL DEFAULT 'NOT_TESTED', -- PASSED | FAILED | PARTIALLY_PASSED | UNSUPPORTED | SKIPPED | RATE_LIMITED | QUOTA_EXHAUSTED | NOT_TESTED
  compatibility_score REAL NOT NULL DEFAULT 50,
  quality_score REAL NOT NULL DEFAULT 70,
  last_tested_at TEXT,
  last_duration_ms INTEGER,
  last_error_code INTEGER,
  last_error_message TEXT,
  recommended_action TEXT DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(provider_id, model_id, task_key)
);
CREATE INDEX IF NOT EXISTS idx_model_task_compat_task ON model_task_compatibility(task_key, compatibility_status, compatibility_score DESC);

-- 3. Global AI Test Center History (Level 1 / Level 2 / Level 3)
CREATE TABLE IF NOT EXISTS model_test_runs (
  id TEXT PRIMARY KEY,
  batch_id TEXT,
  level INTEGER NOT NULL, -- 1 = Provider Connectivity, 2 = Individual Model Health, 3 = Task Compatibility
  provider_id TEXT NOT NULL,
  model_id TEXT,
  task_key TEXT,
  status TEXT NOT NULL, -- PASSED | FAILED | PARTIALLY_PASSED | UNSUPPORTED | SKIPPED | RATE_LIMITED | QUOTA_EXHAUSTED | NOT_TESTED
  http_status INTEGER,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  error_category TEXT,
  failure_reason TEXT,
  compatibility_score REAL,
  health_score REAL,
  recommended_action TEXT,
  details_json TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_model_test_runs_date ON model_test_runs(created_at DESC, level, provider_id);

-- 4. Global Model Audit Runs & Per-Model Audit Findings
CREATE TABLE IF NOT EXISTS model_audit_runs (
  id TEXT PRIMARY KEY,
  trigger_type TEXT NOT NULL DEFAULT 'manual', -- manual | scheduled
  status TEXT NOT NULL DEFAULT 'completed', -- running | completed | failed
  total_providers INTEGER NOT NULL DEFAULT 0,
  total_models INTEGER NOT NULL DEFAULT 0,
  healthy_count INTEGER NOT NULL DEFAULT 0,
  degraded_count INTEGER NOT NULL DEFAULT 0,
  unavailable_count INTEGER NOT NULL DEFAULT 0,
  deprecated_count INTEGER NOT NULL DEFAULT 0,
  duplicate_count INTEGER NOT NULL DEFAULT 0,
  incompatible_count INTEGER NOT NULL DEFAULT 0,
  invalid_config_count INTEGER NOT NULL DEFAULT 0,
  rate_limited_count INTEGER NOT NULL DEFAULT 0,
  quota_exhausted_count INTEGER NOT NULL DEFAULT 0,
  auth_failed_count INTEGER NOT NULL DEFAULT 0,
  unknown_count INTEGER NOT NULL DEFAULT 0,
  recommended_removals_count INTEGER NOT NULL DEFAULT 0,
  summary_json TEXT NOT NULL DEFAULT '{}',
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_model_audit_runs_date ON model_audit_runs(started_at DESC);

CREATE TABLE IF NOT EXISTS model_audit_results (
  id TEXT PRIMARY KEY,
  audit_run_id TEXT NOT NULL REFERENCES model_audit_runs(id) ON DELETE CASCADE,
  provider_id TEXT NOT NULL,
  provider_name TEXT NOT NULL DEFAULT '',
  model_id TEXT NOT NULL,
  classification TEXT NOT NULL,
  previous_status TEXT DEFAULT 'unknown',
  health_score REAL NOT NULL DEFAULT 50,
  compatibility_summary TEXT DEFAULT '',
  issues_json TEXT NOT NULL DEFAULT '[]',
  recommended_action TEXT NOT NULL DEFAULT 'keep', -- keep | disable | delete | archive | retry_later | check_key | inspect
  cleanup_applied INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_model_audit_results_run ON model_audit_results(audit_run_id, classification);

-- 5. Detailed AI Execution, Failure & Fallback Trace History
CREATE TABLE IF NOT EXISTS model_failure_history (
  id TEXT PRIMARY KEY,
  job_id TEXT,
  task_key TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  attempt_number INTEGER NOT NULL DEFAULT 1,
  fallback_number INTEGER NOT NULL DEFAULT 0,
  health_status TEXT,
  compatibility_status TEXT,
  selection_score REAL,
  failure_category TEXT,
  error_code INTEGER,
  error_message TEXT,
  response_duration_ms INTEGER NOT NULL DEFAULT 0,
  retry_after_seconds INTEGER,
  next_retry_at TEXT,
  selected_fallback_provider_id TEXT,
  selected_fallback_model_id TEXT,
  rejected_candidates_json TEXT NOT NULL DEFAULT '[]',
  succeeded INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_model_failure_history_job ON model_failure_history(job_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_model_failure_history_model ON model_failure_history(provider_id, model_id, created_at DESC);

-- 6. Canonical Task Routing Policies
CREATE TABLE IF NOT EXISTS ai_task_configs (
  task_key TEXT PRIMARY KEY,
  preferred_provider_id TEXT,
  preferred_model_id TEXT,
  min_quality_threshold INTEGER NOT NULL DEFAULT 70,
  fallback_policy TEXT NOT NULL DEFAULT 'auto_multi_provider', -- auto_multi_provider | same_provider_first | strict_chain_only
  max_retries INTEGER NOT NULL DEFAULT 2,
  allow_auto_selection INTEGER NOT NULL DEFAULT 1,
  is_enabled INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 7. Live Job Orchestration & Recovery State
CREATE TABLE IF NOT EXISTS job_orchestration_state (
  job_id TEXT PRIMARY KEY REFERENCES article_jobs(id) ON DELETE CASCADE,
  current_task_key TEXT,
  current_provider_id TEXT,
  current_model_id TEXT,
  attempt_number INTEGER NOT NULL DEFAULT 0,
  fallback_number INTEGER NOT NULL DEFAULT 0,
  next_retry_at TEXT,
  failed_models_json TEXT NOT NULL DEFAULT '[]',
  selected_models_json TEXT NOT NULL DEFAULT '[]',
  rejected_candidates_json TEXT NOT NULL DEFAULT '[]',
  attempt_history_json TEXT NOT NULL DEFAULT '[]',
  recovery_metadata_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_job_orch_retry ON job_orchestration_state(next_retry_at);
