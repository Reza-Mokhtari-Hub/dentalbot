-- Dentalfy AI Infrastructure Phase 2
-- Migration 0012: Per-Task Ranked Model Preferences, Pinned/Fallback/Excluded Modes, and Auto-Assignment Metadata.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS task_model_preferences (
  id TEXT PRIMARY KEY,
  task_key TEXT NOT NULL,
  provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  model_id TEXT NOT NULL,
  preference_mode TEXT NOT NULL DEFAULT 'preferred', -- pinned | preferred | fallback | excluded
  priority_rank INTEGER NOT NULL DEFAULT 1,
  suitability_score REAL NOT NULL DEFAULT 0,
  rationale_fa TEXT NOT NULL DEFAULT '',
  assigned_by TEXT NOT NULL DEFAULT 'auto', -- auto | manual
  is_enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(task_key, provider_id, model_id)
);

CREATE INDEX IF NOT EXISTS idx_task_model_prefs_task
  ON task_model_preferences(task_key, is_enabled, preference_mode, priority_rank ASC);
