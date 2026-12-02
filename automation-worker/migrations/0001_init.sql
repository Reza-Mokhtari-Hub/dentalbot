-- Dentalfy Phase 3 AI Editorial Automation Platform
-- Cloudflare D1 Schema (22 Core Tables + Indexes)

PRAGMA foreign_keys = ON;

-- 1. Global Automation Settings & Scheduling Configuration
CREATE TABLE IF NOT EXISTS automation_settings (
  id TEXT PRIMARY KEY DEFAULT 'default',
  is_enabled INTEGER NOT NULL DEFAULT 0,
  is_paused INTEGER NOT NULL DEFAULT 0,
  free_only_mode INTEGER NOT NULL DEFAULT 1,
  allow_paid_fallback INTEGER NOT NULL DEFAULT 0,
  monthly_budget_usd REAL NOT NULL DEFAULT 0,
  daily_article_limit INTEGER NOT NULL DEFAULT 2,
  weekly_article_limit INTEGER NOT NULL DEFAULT 10,
  monthly_article_limit INTEGER NOT NULL DEFAULT 40,
  daily_request_limit INTEGER NOT NULL DEFAULT 200,
  daily_token_limit INTEGER NOT NULL DEFAULT 500000,
  max_concurrent_jobs INTEGER NOT NULL DEFAULT 1,
  min_hours_between_articles INTEGER NOT NULL DEFAULT 4,
  schedule_mode TEXT NOT NULL DEFAULT 'daily', -- daily | interval | weekly | custom
  daily_count INTEGER NOT NULL DEFAULT 1,
  interval_value INTEGER NOT NULL DEFAULT 24,
  interval_unit TEXT NOT NULL DEFAULT 'hours', -- hours | days
  weekly_days_json TEXT NOT NULL DEFAULT '[1,3,5]', -- 0=Sun..6=Sat
  posting_times_json TEXT NOT NULL DEFAULT '["09:00"]',
  custom_windows_json TEXT NOT NULL DEFAULT '[]',
  timezone TEXT NOT NULL DEFAULT 'Asia/Tehran',
  quiet_hours_start TEXT DEFAULT '23:00',
  quiet_hours_end TEXT DEFAULT '06:00',
  active_days_json TEXT NOT NULL DEFAULT '[0,1,2,3,4,5,6]',
  missed_job_policy TEXT NOT NULL DEFAULT 'run_once', -- skip | run_once | require_approval
  skip_next_run INTEGER NOT NULL DEFAULT 0,
  next_run_at TEXT,
  last_run_at TEXT,
  default_language TEXT NOT NULL DEFAULT 'fa-IR',
  default_submission_status TEXT NOT NULL DEFAULT 'pending', -- pending | draft
  auto_publish_enabled INTEGER NOT NULL DEFAULT 0, -- MUST remain 0 unless explicit admin override
  quality_threshold INTEGER NOT NULL DEFAULT 85,
  quality_weights_json TEXT NOT NULL DEFAULT '{"scientificAccuracy":25,"practicalUsefulness":20,"originality":15,"completeness":10,"educationalClarity":10,"logicalStructure":10,"persianQuality":5,"seoQuality":5}',
  dedupe_reject_threshold REAL NOT NULL DEFAULT 0.82,
  dedupe_new_angle_threshold REAL NOT NULL DEFAULT 0.68,
  dedupe_review_threshold REAL NOT NULL DEFAULT 0.52,
  max_topic_regen_attempts INTEGER NOT NULL DEFAULT 3,
  max_revision_attempts INTEGER NOT NULL DEFAULT 2,
  fail_closed_on_index_error INTEGER NOT NULL DEFAULT 1,
  prompt_review_interval_days INTEGER NOT NULL DEFAULT 14,
  next_prompt_review_at TEXT,
  auto_adopt_prompt_reviews INTEGER NOT NULL DEFAULT 0,
  dentalfy_base_url TEXT NOT NULL DEFAULT 'https://dentalfy.ir',
  dentalfy_author_name TEXT NOT NULL DEFAULT 'دستیار تحریریه هوشمند دنتالفای',
  dentalfy_token_configured INTEGER NOT NULL DEFAULT 0,
  notifications_config_json TEXT NOT NULL DEFAULT '{"onSuccess":true,"onFailure":true,"onQuotaExhausted":true,"onDuplicateReject":true,"onQualityFail":true,"emailEnabled":false}',
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 2. AI Providers (Encrypted API keys at rest via AES-GCM)
CREATE TABLE IF NOT EXISTS providers (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'built_in', -- built_in | custom
  protocol TEXT NOT NULL, -- gemini | openai_compatible | anthropic_messages | cloudflare_ai
  base_url TEXT NOT NULL,
  docs_url TEXT NOT NULL DEFAULT '',
  api_key_page_url TEXT NOT NULL DEFAULT '',
  pricing_url TEXT NOT NULL DEFAULT '',
  model_catalog_url TEXT NOT NULL DEFAULT '',
  billing_tier TEXT NOT NULL DEFAULT 'unknown', -- free_tier | free_trial | pay_as_you_go | paid_subscription | self_hosted | unknown
  trial_available INTEGER NOT NULL DEFAULT 0,
  requires_payment_warning INTEGER NOT NULL DEFAULT 0,
  limitations TEXT NOT NULL DEFAULT '',
  encrypted_api_key TEXT,
  key_iv TEXT,
  key_version INTEGER NOT NULL DEFAULT 1,
  key_mask TEXT DEFAULT '',
  is_enabled INTEGER NOT NULL DEFAULT 1,
  is_custom INTEGER NOT NULL DEFAULT 0,
  last_synced_at TEXT,
  last_tested_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 3. Discovered Provider Models
CREATE TABLE IF NOT EXISTS provider_models (
  id TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  model_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  context_window INTEGER,
  max_output_tokens INTEGER,
  input_modalities_json TEXT NOT NULL DEFAULT '["text"]',
  output_modalities_json TEXT NOT NULL DEFAULT '["text"]',
  supports_json INTEGER, -- NULL = Unknown, 1 = Yes, 0 = No
  supports_tools INTEGER,
  supports_reasoning INTEGER,
  supports_vision INTEGER,
  supports_embeddings INTEGER,
  is_free_tier INTEGER, -- NULL = Unknown, 1 = Free, 0 = Paid
  pricing_summary TEXT NOT NULL DEFAULT 'Unknown',
  is_enabled INTEGER NOT NULL DEFAULT 1,
  assigned_tasks_json TEXT NOT NULL DEFAULT '[]',
  health_status TEXT NOT NULL DEFAULT 'unknown', -- healthy | rate_limited | quota_exhausted | credits_exhausted | unavailable | invalid_key | disabled | unknown
  last_tested_at TEXT,
  last_test_latency_ms INTEGER,
  last_error TEXT,
  rate_limit_rpm INTEGER,
  rate_limit_tpm INTEGER,
  discovered_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(provider_id, model_id)
);
CREATE INDEX IF NOT EXISTS idx_provider_models_provider ON provider_models(provider_id, is_enabled);

-- 4. Ordered Task-to-Model Priority Chains
CREATE TABLE IF NOT EXISTS task_model_routes (
  id TEXT PRIMARY KEY,
  task_type TEXT NOT NULL, -- topic_planning | research_synthesis | article_outlining | article_writing | article_editing | quality_evaluation | medical_evidence_review | seo_metadata | category_classification | duplicate_detection | reference_validation
  provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  model_id TEXT NOT NULL,
  priority_order INTEGER NOT NULL,
  is_enabled INTEGER NOT NULL DEFAULT 1,
  max_retries INTEGER NOT NULL DEFAULT 2,
  timeout_ms INTEGER NOT NULL DEFAULT 45000,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(task_type, provider_id, model_id)
);
CREATE INDEX IF NOT EXISTS idx_task_routes_order ON task_model_routes(task_type, is_enabled, priority_order);

-- 5. Model Usage & Cost Observations
CREATE TABLE IF NOT EXISTS model_usage (
  id TEXT PRIMARY KEY,
  job_id TEXT,
  task_type TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  estimated_cost_usd REAL NOT NULL DEFAULT 0,
  is_cost_estimated INTEGER NOT NULL DEFAULT 1,
  is_free_tier INTEGER,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  success INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_model_usage_date ON model_usage(created_at, provider_id, model_id);

-- 6. Provider Health & Circuit Breaker State
CREATE TABLE IF NOT EXISTS provider_health (
  provider_id TEXT PRIMARY KEY REFERENCES providers(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'unknown', -- healthy | rate_limited | quota_exhausted | credits_exhausted | temporarily_unavailable | invalid_api_key | model_unavailable | disabled | unknown
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  daily_failures INTEGER NOT NULL DEFAULT 0,
  rate_limit_events INTEGER NOT NULL DEFAULT 0,
  cooldown_until TEXT,
  retry_after_seconds INTEGER,
  observed_remaining_requests INTEGER,
  observed_remaining_tokens INTEGER,
  observed_reset_at TEXT,
  last_error_code INTEGER,
  last_error_message TEXT,
  last_checked_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 7. Master Editorial Prompt Versions
CREATE TABLE IF NOT EXISTS prompt_versions (
  id TEXT PRIMARY KEY,
  version_number INTEGER NOT NULL,
  master_prompt TEXT NOT NULL,
  seo_instructions TEXT NOT NULL DEFAULT '',
  clinical_safety_notes TEXT NOT NULL DEFAULT '',
  style_guidelines TEXT NOT NULL DEFAULT '',
  target_audience TEXT NOT NULL DEFAULT 'دانشجویان و دندانپزشکان عمومی و متخصص',
  language TEXT NOT NULL DEFAULT 'fa-IR',
  change_summary TEXT NOT NULL DEFAULT '',
  editor_name TEXT NOT NULL DEFAULT 'System',
  approval_status TEXT NOT NULL DEFAULT 'approved', -- approved | pending_review | rejected | superseded
  is_active INTEGER NOT NULL DEFAULT 0,
  proposed_by_ai INTEGER NOT NULL DEFAULT 0,
  ai_analysis_notes TEXT DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  approved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_prompt_versions_active ON prompt_versions(is_active, version_number DESC);

-- 8. Synchronized Dentalfy Category Configurations
CREATE TABLE IF NOT EXISTS category_configs (
  id TEXT PRIMARY KEY,
  dentalfy_category_id TEXT NOT NULL UNIQUE,
  dentalfy_name TEXT NOT NULL,
  dentalfy_slug TEXT NOT NULL,
  dentalfy_parent TEXT,
  automation_label TEXT NOT NULL,
  is_enabled INTEGER NOT NULL DEFAULT 1,
  priority INTEGER NOT NULL DEFAULT 50,
  target_weight REAL NOT NULL DEFAULT 10,
  min_coverage_percent REAL NOT NULL DEFAULT 0,
  max_frequency_per_week INTEGER NOT NULL DEFAULT 5,
  cooldown_hours INTEGER NOT NULL DEFAULT 24,
  category_instructions TEXT NOT NULL DEFAULT '',
  subtopics_json TEXT NOT NULL DEFAULT '[]',
  last_generated_at TEXT,
  synced_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 9. Dental Knowledge Taxonomy
CREATE TABLE IF NOT EXISTS topic_taxonomy (
  id TEXT PRIMARY KEY,
  area_name TEXT NOT NULL,
  area_name_fa TEXT NOT NULL,
  mapped_category_id TEXT REFERENCES category_configs(id) ON DELETE SET NULL,
  subtopics_json TEXT NOT NULL DEFAULT '[]',
  risk_level TEXT NOT NULL DEFAULT 'standard', -- standard | elevated | high_clinical_risk
  is_enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 10. Persistent Topic Bank Candidates
CREATE TABLE IF NOT EXISTS topic_candidates (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  category_id TEXT,
  category_name TEXT NOT NULL,
  subcategory TEXT DEFAULT '',
  topic TEXT NOT NULL,
  angle TEXT NOT NULL,
  target_audience TEXT NOT NULL DEFAULT '',
  educational_objective TEXT NOT NULL DEFAULT '',
  content_format TEXT NOT NULL DEFAULT 'comprehensive_guide',
  originality_assessment TEXT DEFAULT '',
  research_availability TEXT DEFAULT '',
  estimated_depth TEXT NOT NULL DEFAULT 'standard',
  expected_usefulness INTEGER NOT NULL DEFAULT 80,
  priority_score REAL NOT NULL DEFAULT 50,
  status TEXT NOT NULL DEFAULT 'proposed', -- proposed | approved | scheduled | in_progress | completed | rejected | deferred
  rejection_reason TEXT DEFAULT '',
  source TEXT NOT NULL DEFAULT 'ai_planner', -- ai_planner | manual_admin
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_topic_candidates_status ON topic_candidates(status, priority_score DESC);

-- 11. Topic Execution & Subtopic History
CREATE TABLE IF NOT EXISTS topic_history (
  id TEXT PRIMARY KEY,
  category_id TEXT,
  category_name TEXT NOT NULL,
  subtopic TEXT NOT NULL DEFAULT '',
  topic_title TEXT NOT NULL,
  article_format TEXT NOT NULL DEFAULT 'comprehensive_guide',
  job_id TEXT,
  dentalfy_post_id TEXT,
  status TEXT NOT NULL DEFAULT 'completed',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_topic_history_cat_date ON topic_history(category_name, created_at DESC);

-- 12. Persistent Article Jobs (21 Lifecycle Statuses)
CREATE TABLE IF NOT EXISTS article_jobs (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  trigger_type TEXT NOT NULL DEFAULT 'manual', -- manual | scheduled | retry
  status TEXT NOT NULL DEFAULT 'queued',
  current_stage TEXT NOT NULL DEFAULT 'queued',
  category_id TEXT,
  category_name TEXT,
  topic_candidate_id TEXT,
  requested_topic TEXT,
  article_format TEXT NOT NULL DEFAULT 'comprehensive_guide',
  content_depth TEXT NOT NULL DEFAULT 'standard',
  target_word_count INTEGER,
  target_audience TEXT,
  additional_instructions TEXT,
  preferred_model_chain_json TEXT,
  enable_images INTEGER NOT NULL DEFAULT 1,
  requested_submission_status TEXT NOT NULL DEFAULT 'pending',
  title TEXT,
  slug TEXT,
  summary TEXT,
  article_payload_json TEXT,
  research_brief_json TEXT,
  outline_json TEXT,
  references_json TEXT,
  models_used_json TEXT NOT NULL DEFAULT '[]',
  quality_score REAL,
  duplicate_score REAL,
  dentalfy_post_id TEXT,
  dentalfy_post_url TEXT,
  retry_count INTEGER NOT NULL DEFAULT 0,
  regen_attempts INTEGER NOT NULL DEFAULT 0,
  revision_attempts INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_expires_at TEXT,
  error_summary TEXT,
  scheduled_for TEXT,
  started_at TEXT,
  completed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_article_jobs_status ON article_jobs(status, created_at DESC);

-- 13. Per-Stage Durable Checkpoints
CREATE TABLE IF NOT EXISTS job_steps (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES article_jobs(id) ON DELETE CASCADE,
  step_name TEXT NOT NULL,
  step_order INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', -- pending | running | completed | failed | skipped
  provider_id TEXT,
  model_id TEXT,
  input_json TEXT,
  output_json TEXT,
  error_message TEXT,
  duration_ms INTEGER,
  started_at TEXT,
  completed_at TEXT,
  UNIQUE(job_id, step_name)
);
CREATE INDEX IF NOT EXISTS idx_job_steps_job ON job_steps(job_id, step_order);

-- 14. Structured Job & System Logs
CREATE TABLE IF NOT EXISTS job_logs (
  id TEXT PRIMARY KEY,
  job_id TEXT,
  level TEXT NOT NULL DEFAULT 'info', -- info | warn | error
  category TEXT NOT NULL DEFAULT 'pipeline', -- pipeline | failover | scheduler | security | dedupe | research | dentalfy
  provider_id TEXT,
  model_id TEXT,
  error_type TEXT,
  message TEXT NOT NULL,
  details_json TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_job_logs_created ON job_logs(created_at DESC, level, category);

-- 15. Content Fingerprints (10-Layer Deduplication)
CREATE TABLE IF NOT EXISTS content_fingerprints (
  id TEXT PRIMARY KEY,
  source_type TEXT NOT NULL, -- dentalfy_post | job_draft | rejected_topic
  source_id TEXT NOT NULL,
  title TEXT NOT NULL,
  normalized_title TEXT NOT NULL,
  slug TEXT,
  category_name TEXT,
  keywords_json TEXT NOT NULL DEFAULT '[]',
  headings_json TEXT NOT NULL DEFAULT '[]',
  summary TEXT DEFAULT '',
  search_intent TEXT DEFAULT '',
  angle TEXT DEFAULT '',
  shingle_hash TEXT NOT NULL,
  embedding_json TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(source_type, source_id)
);
CREATE INDEX IF NOT EXISTS idx_fingerprints_norm_title ON content_fingerprints(normalized_title);

-- 16. Synchronized Dentalfy Article Index
CREATE TABLE IF NOT EXISTS article_index (
  post_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  slug TEXT,
  normalized_title TEXT NOT NULL,
  category TEXT,
  status TEXT NOT NULL,
  summary TEXT DEFAULT '',
  tags_json TEXT NOT NULL DEFAULT '[]',
  headings_json TEXT NOT NULL DEFAULT '[]',
  is_ai_generated INTEGER NOT NULL DEFAULT 0,
  published_at TEXT,
  synced_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_article_index_cat ON article_index(category, status);

-- 17. Editorial Calendar
CREATE TABLE IF NOT EXISTS editorial_calendar (
  id TEXT PRIMARY KEY,
  scheduled_date TEXT NOT NULL, -- YYYY-MM-DD
  scheduled_time TEXT NOT NULL DEFAULT '09:00',
  timezone TEXT NOT NULL DEFAULT 'Asia/Tehran',
  category_name TEXT NOT NULL,
  topic_title TEXT NOT NULL,
  topic_candidate_id TEXT REFERENCES topic_candidates(id) ON DELETE SET NULL,
  job_id TEXT REFERENCES article_jobs(id) ON DELETE SET NULL,
  article_format TEXT NOT NULL DEFAULT 'comprehensive_guide',
  status TEXT NOT NULL DEFAULT 'planned', -- planned | in_progress | pending_review | completed | paused | failed | skipped
  notes TEXT DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_editorial_calendar_date ON editorial_calendar(scheduled_date, status);

-- 18. Structured Quality Evaluation Reports
CREATE TABLE IF NOT EXISTS quality_reports (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES article_jobs(id) ON DELETE CASCADE,
  overall_score REAL NOT NULL,
  passed INTEGER NOT NULL DEFAULT 0,
  threshold_used INTEGER NOT NULL DEFAULT 85,
  dimensions_json TEXT NOT NULL,
  safety_flags_json TEXT NOT NULL DEFAULT '[]',
  verified_references_count INTEGER NOT NULL DEFAULT 0,
  unverified_references_count INTEGER NOT NULL DEFAULT 0,
  reviewer_summary TEXT NOT NULL DEFAULT '',
  revision_notes_json TEXT NOT NULL DEFAULT '[]',
  evaluator_provider_id TEXT,
  evaluator_model_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_quality_reports_job ON quality_reports(job_id);

-- 19. Quota & Failover Events
CREATE TABLE IF NOT EXISTS quota_events (
  id TEXT PRIMARY KEY,
  job_id TEXT,
  task_type TEXT,
  original_provider_id TEXT NOT NULL,
  original_model_id TEXT NOT NULL,
  failure_category TEXT NOT NULL, -- rate_limit | daily_quota | monthly_quota | credits_exhausted | auth_invalid | server_error | timeout | model_unavailable
  http_status INTEGER,
  error_summary TEXT NOT NULL,
  fallback_provider_id TEXT,
  fallback_model_id TEXT,
  eventually_succeeded INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_quota_events_date ON quota_events(created_at DESC, original_provider_id);

-- 20. Security & Administrative Audit Trail
CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL,
  details TEXT DEFAULT '',
  ip_address TEXT DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_audit_events_date ON audit_events(created_at DESC);

-- 21. Service Tokens & Nonce Replay Protection
CREATE TABLE IF NOT EXISTS service_tokens (
  id TEXT PRIMARY KEY,
  token_type TEXT NOT NULL, -- hmac_nonce | dentalfy_author_ref
  value_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_service_tokens_expires ON service_tokens(expires_at);

-- 22. Notification Events
CREATE TABLE IF NOT EXISTS notification_events (
  id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'info', -- info | warning | error | success
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  job_id TEXT,
  is_read INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_notifications_unread ON notification_events(is_read, created_at DESC);
