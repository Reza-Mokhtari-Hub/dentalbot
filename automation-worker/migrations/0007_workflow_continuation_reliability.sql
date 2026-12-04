-- Migration 0007: Durable Workflow Continuation Queue, Pause Reason Separation,
-- Pre-Stage Budget Tracking, and Rich Revision Checkpoint Metadata.
-- Fully additive and backward-compatible with migrations 0001-0006.

CREATE TABLE IF NOT EXISTS job_continuation_queue (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  step_name TEXT NOT NULL,
  trigger_source TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 6,
  hop INTEGER NOT NULL DEFAULT 0,
  claim_token TEXT,
  claimed_by TEXT,
  claimed_at TEXT,
  available_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (job_id) REFERENCES article_jobs(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_job_cont_queue_status_avail
  ON job_continuation_queue(status, available_at, created_at);

CREATE INDEX IF NOT EXISTS idx_job_cont_queue_job_status
  ON job_continuation_queue(job_id, status);

ALTER TABLE article_jobs ADD COLUMN pause_reason TEXT;
ALTER TABLE article_jobs ADD COLUMN continuation_hop INTEGER NOT NULL DEFAULT 0;
ALTER TABLE article_jobs ADD COLUMN last_error_code TEXT;

-- Note: job_steps.input_json is already defined in 0001_init.sql.
ALTER TABLE job_steps ADD COLUMN recovery_metadata_json TEXT;
