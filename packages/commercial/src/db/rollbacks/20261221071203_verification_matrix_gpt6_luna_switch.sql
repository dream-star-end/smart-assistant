-- Rollback for 20261221071203_verification_matrix_gpt6_luna_switch.sql (OCV5-1502).
-- Operational safety: only roll back if ZERO gpt-6-luna verification rows exist;
-- otherwise keep the widened v2 superset constraints (100% compatible with older releases).
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
LOCK TABLE schema_migrations IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE verification_runs, verification_sponsored_requests, release_verification_evidence IN SHARE ROW EXCLUSIVE MODE;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '20261221071203_verification_matrix_gpt6_luna_switch') THEN
    RAISE EXCEPTION '20261221071203_verification_matrix_gpt6_luna_switch is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM schema_migrations WHERE version > '20261221071203_verification_matrix_gpt6_luna_switch') THEN
    RAISE EXCEPTION 'a later migration is applied; roll that back first';
  END IF;
  IF EXISTS (SELECT 1 FROM verification_runs WHERE allowed_models = ARRAY['deepseek-v4-flash'::text, 'gpt-6-luna'::text])
     OR EXISTS (SELECT 1 FROM verification_sponsored_requests WHERE model = 'gpt-6-luna')
     OR EXISTS (SELECT 1 FROM release_verification_evidence WHERE model_matrix = ARRAY['deepseek-v4-flash'::text, 'gpt-6-luna'::text]) THEN
    RAISE EXCEPTION 'retained gpt-6-luna verification rows prevent narrowing back to 0183 checks';
  END IF;
END $$;

ALTER TABLE verification_runs ADD CONSTRAINT verification_runs_allowed_models_check
  CHECK (allowed_models = ARRAY['deepseek-v4-flash'::text, 'gpt-5.6-luna'::text]) NOT VALID;
ALTER TABLE verification_runs VALIDATE CONSTRAINT verification_runs_allowed_models_check;

ALTER TABLE verification_sponsored_requests ADD CONSTRAINT verification_sponsored_requests_model_check
  CHECK (model IN ('deepseek-v4-flash', 'gpt-5.6-luna')) NOT VALID;
ALTER TABLE verification_sponsored_requests VALIDATE CONSTRAINT verification_sponsored_requests_model_check;

ALTER TABLE release_verification_evidence ADD CONSTRAINT release_verification_evidence_model_matrix_check
  CHECK (model_matrix = ARRAY['deepseek-v4-flash'::text, 'gpt-5.6-luna'::text]) NOT VALID;
ALTER TABLE release_verification_evidence VALIDATE CONSTRAINT release_verification_evidence_model_matrix_check;

DELETE FROM schema_migrations WHERE version = '20261221071203_verification_matrix_gpt6_luna_switch';
COMMIT;
