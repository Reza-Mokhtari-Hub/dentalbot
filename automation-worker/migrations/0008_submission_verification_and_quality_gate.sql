-- Migration 0008: Strict Submission Evidence, Remote Verification Lifecycle,
-- and Blocking Quality Threshold Gate.
-- Fully additive and backward-compatible with migrations 0001-0007.

ALTER TABLE article_jobs ADD COLUMN submission_attempt_id TEXT;
ALTER TABLE article_jobs ADD COLUMN submission_endpoint TEXT;
ALTER TABLE article_jobs ADD COLUMN submission_http_status INTEGER;
ALTER TABLE article_jobs ADD COLUMN remote_post_status TEXT;
ALTER TABLE article_jobs ADD COLUMN submitted_at TEXT;
ALTER TABLE article_jobs ADD COLUMN submission_verification_status TEXT;
ALTER TABLE article_jobs ADD COLUMN submission_verified_at TEXT;
ALTER TABLE article_jobs ADD COLUMN submission_error_details TEXT;

CREATE TABLE IF NOT EXISTS submission_attempts (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  attempt_number INTEGER NOT NULL DEFAULT 1,
  idempotency_key TEXT,
  auth_mode TEXT,
  endpoint TEXT,
  final_url TEXT,
  http_status INTEGER,
  async_accepted INTEGER NOT NULL DEFAULT 0,
  remote_post_id TEXT,
  remote_post_status TEXT,
  requested_status TEXT,
  verification_status TEXT NOT NULL,
  verified_via_endpoint TEXT,
  duration_ms INTEGER,
  error_code TEXT,
  error_message TEXT,
  attempted_at TEXT NOT NULL,
  verified_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (job_id) REFERENCES article_jobs(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_submission_attempts_job_time
  ON submission_attempts(job_id, attempted_at DESC);
