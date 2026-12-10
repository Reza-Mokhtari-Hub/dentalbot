-- Migration 0011: Long-Form Detailed Article Pipeline & Configurable Length Policies
-- Strictly additive and backward-compatible with migrations 0001-0010.

ALTER TABLE automation_settings ADD COLUMN min_word_count_standard INTEGER NOT NULL DEFAULT 1200;
ALTER TABLE automation_settings ADD COLUMN min_word_count_deep INTEGER NOT NULL DEFAULT 2200;
ALTER TABLE article_jobs ADD COLUMN word_count INTEGER;
ALTER TABLE article_jobs ADD COLUMN section_progress_json TEXT;
