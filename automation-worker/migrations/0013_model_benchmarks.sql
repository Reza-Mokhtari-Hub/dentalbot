-- Dentalfy AI Infrastructure Phase 2 Benchmark Cache
-- Migration 0013: Cached Measured Persian Output Quality & Long-Output JSON Ability Benchmarks per Model.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS model_benchmarks (
  provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  model_id TEXT NOT NULL,
  persian_ratio REAL,
  persian_sample_words INTEGER NOT NULL DEFAULT 0,
  persian_passed INTEGER NOT NULL DEFAULT 0,
  long_output_ok INTEGER NOT NULL DEFAULT 0,
  long_output_words INTEGER NOT NULL DEFAULT 0,
  long_output_max_words INTEGER NOT NULL DEFAULT 0,
  long_output_max_tokens INTEGER NOT NULL DEFAULT 0,
  long_output_json_valid INTEGER NOT NULL DEFAULT 0,
  benchmark_status TEXT NOT NULL DEFAULT 'NOT_RUN', -- PASSED | PARTIAL | FAILED | ERROR | NOT_RUN
  error_summary TEXT DEFAULT '',
  benchmarked_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (provider_id, model_id)
);

CREATE INDEX IF NOT EXISTS idx_model_benchmarks_expires
  ON model_benchmarks(expires_at, benchmark_status);
