-- Migration 0014: Per-Provider Image Diagnostics, Media Preflight, Inline Image Counts, and Section Word Counts
-- Strictly additive and idempotent with migrations 0001-0013.

ALTER TABLE article_jobs ADD COLUMN image_diagnostics_json TEXT;
ALTER TABLE article_jobs ADD COLUMN section_word_counts_json TEXT;
ALTER TABLE article_jobs ADD COLUMN media_preflight_json TEXT;
ALTER TABLE article_jobs ADD COLUMN inline_images_count INTEGER NOT NULL DEFAULT 0;

INSERT OR IGNORE INTO ai_task_configs (
  task_key, preferred_provider_id, preferred_model_id, min_quality_threshold, fallback_policy, max_retries, allow_auto_selection, is_enabled
) VALUES
  ('image_query_generation', NULL, NULL, 70, 'auto_multi_provider', 2, 1, 1),
  ('image_relevance_check', NULL, NULL, 70, 'auto_multi_provider', 2, 1, 1);
