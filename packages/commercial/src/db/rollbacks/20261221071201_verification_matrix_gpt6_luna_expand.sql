-- Rollback for 20261221071201_verification_matrix_gpt6_luna_expand.sql (OCV5-1502).
-- Roll back 20261221071203 and 20261221071202 first.
BEGIN;
LOCK TABLE schema_migrations IN SHARE ROW EXCLUSIVE MODE;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '20261221071201_verification_matrix_gpt6_luna_expand') THEN
    RAISE EXCEPTION '20261221071201_verification_matrix_gpt6_luna_expand is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM schema_migrations WHERE version > '20261221071201_verification_matrix_gpt6_luna_expand') THEN
    RAISE EXCEPTION 'a later migration is applied; roll that back first';
  END IF;
END $$;

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';
ALTER TABLE verification_runs DROP CONSTRAINT IF EXISTS verification_runs_allowed_models_check_v2;
ALTER TABLE verification_sponsored_requests DROP CONSTRAINT IF EXISTS verification_sponsored_requests_model_check_v2;
ALTER TABLE release_verification_evidence DROP CONSTRAINT IF EXISTS release_verification_evidence_model_matrix_check_v2;

DELETE FROM schema_migrations WHERE version = '20261221071201_verification_matrix_gpt6_luna_expand';
COMMIT;
