-- Migration 0016: Stored task plan review status & unified depth word-count defaults (80% of DEPTH_PROFILES)
-- Strictly additive & idempotent for Cloudflare D1

ALTER TABLE ai_task_configs ADD COLUMN plan_status TEXT NOT NULL DEFAULT 'active';
ALTER TABLE ai_task_configs ADD COLUMN plan_review_reason TEXT;
ALTER TABLE ai_task_configs ADD COLUMN plan_review_at TEXT;

CREATE INDEX IF NOT EXISTS idx_ai_task_configs_plan_status
  ON ai_task_configs(plan_status);

-- Ensure untouched automation_settings match DEPTH_PROFILES single source of truth:
-- standard: 80% of 2000 = 1600, comprehensive (deep): 80% of 3500 = 2800
UPDATE automation_settings
SET min_word_count_standard = 1600
WHERE min_word_count_standard IS NULL OR min_word_count_standard = 1200;

UPDATE automation_settings
SET min_word_count_deep = 2800
WHERE min_word_count_deep IS NULL OR min_word_count_deep IN (2200, 2560);
