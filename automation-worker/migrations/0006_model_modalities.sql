-- Migration 0006: Model Output Modality & Purpose Awareness
ALTER TABLE provider_models ADD COLUMN supports_text_output INTEGER DEFAULT 1;
ALTER TABLE provider_models ADD COLUMN supports_audio_output INTEGER DEFAULT 0;
ALTER TABLE provider_models ADD COLUMN supports_image_output INTEGER DEFAULT 0;
ALTER TABLE provider_models ADD COLUMN model_purpose TEXT DEFAULT 'general_text';
