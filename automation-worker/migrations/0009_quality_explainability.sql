-- Migration 0009: Explainable 8-Dimension Quality Evaluation Breakdown & Normalization Auditability
-- Additive only; backward-compatible with all existing quality_reports rows.

ALTER TABLE quality_reports ADD COLUMN dimension_breakdown_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE quality_reports ADD COLUMN categorized_issues_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE quality_reports ADD COLUMN gate_failure_reasons_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE quality_reports ADD COLUMN normalization_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE quality_reports ADD COLUMN evaluator_mode TEXT NOT NULL DEFAULT 'ai_plus_deterministic';
ALTER TABLE quality_reports ADD COLUMN word_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE quality_reports ADD COLUMN persian_ratio REAL NOT NULL DEFAULT 0;
