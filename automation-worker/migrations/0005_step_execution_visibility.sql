-- Migration 0005: Step Execution Visibility, Heartbeats, Leases, Error Codes & Stale Recovery
-- Non-destructive migration: adds diagnostic and recovery columns to job_steps and article_jobs.

ALTER TABLE job_steps ADD COLUMN execution_type TEXT NOT NULL DEFAULT 'pending';
ALTER TABLE job_steps ADD COLUMN execution_state TEXT NOT NULL DEFAULT 'waiting';
ALTER TABLE job_steps ADD COLUMN last_heartbeat_at TEXT;
ALTER TABLE job_steps ADD COLUMN last_progress_at TEXT;
ALTER TABLE job_steps ADD COLUMN updated_at TEXT;
ALTER TABLE job_steps ADD COLUMN attempt_number INTEGER NOT NULL DEFAULT 0;
ALTER TABLE job_steps ADD COLUMN execution_id TEXT;
ALTER TABLE job_steps ADD COLUMN worker_id TEXT;
ALTER TABLE job_steps ADD COLUMN lease_expires_at TEXT;
ALTER TABLE job_steps ADD COLUMN error_code TEXT;
ALTER TABLE job_steps ADD COLUMN next_retry_at TEXT;
ALTER TABLE job_steps ADD COLUMN waiting_reason TEXT;

ALTER TABLE article_jobs ADD COLUMN last_heartbeat_at TEXT;
ALTER TABLE article_jobs ADD COLUMN last_progress_at TEXT;
ALTER TABLE article_jobs ADD COLUMN execution_id TEXT;
ALTER TABLE article_jobs ADD COLUMN worker_id TEXT;
ALTER TABLE article_jobs ADD COLUMN next_retry_at TEXT;
ALTER TABLE article_jobs ADD COLUMN stalled_count INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_job_steps_running_heartbeat
  ON job_steps(status, last_heartbeat_at, started_at);

CREATE INDEX IF NOT EXISTS idx_article_jobs_active_lease
  ON article_jobs(status, lease_expires_at, updated_at);
