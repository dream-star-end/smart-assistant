-- order-dependency: 20261221071202_verification_matrix_gpt6_luna_validate
-- OCV5-1502 Step 3 of 3 (Switch): retire superseded 0183 narrow CHECK constraints after all three v2 supersets are validated.
-- Rollback: db/rollbacks/20261221071203_verification_matrix_gpt6_luna_switch.sql.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '10s';

-- compat: read-only catalog preflight verifying all three validated v2 superset checks before retiring narrow 0183 checks.
DO $$
DECLARE
  expected_runs CONSTANT text := $def$CHECK (((allowed_models = ARRAY['deepseek-v4-flash'::text, 'gpt-5.6-luna'::text]) OR (allowed_models = ARRAY['deepseek-v4-flash'::text, 'gpt-6-luna'::text])))$def$;
  expected_req  CONSTANT text := $def$CHECK ((model = ANY (ARRAY['deepseek-v4-flash'::text, 'gpt-5.6-luna'::text, 'gpt-6-luna'::text])))$def$;
  expected_ev   CONSTANT text := $def$CHECK (((model_matrix = ARRAY['deepseek-v4-flash'::text, 'gpt-5.6-luna'::text]) OR (model_matrix = ARRAY['deepseek-v4-flash'::text, 'gpt-6-luna'::text])))$def$;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'verification_runs'::regclass
       AND conname = 'verification_runs_allowed_models_check_v2'
       AND contype = 'c' AND convalidated
       AND pg_get_constraintdef(oid) = expected_runs
  ) THEN
    RAISE EXCEPTION '20261221071203 fail-loud: validated verification_runs_allowed_models_check_v2 missing or mismatched';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'verification_sponsored_requests'::regclass
       AND conname = 'verification_sponsored_requests_model_check_v2'
       AND contype = 'c' AND convalidated
       AND pg_get_constraintdef(oid) = expected_req
  ) THEN
    RAISE EXCEPTION '20261221071203 fail-loud: validated verification_sponsored_requests_model_check_v2 missing or mismatched';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'release_verification_evidence'::regclass
       AND conname = 'release_verification_evidence_model_matrix_check_v2'
       AND contype = 'c' AND convalidated
       AND pg_get_constraintdef(oid) = expected_ev
  ) THEN
    RAISE EXCEPTION '20261221071203 fail-loud: validated release_verification_evidence_model_matrix_check_v2 missing or mismatched';
  END IF;
END $$;

-- compat: retire superseded narrow 0183 CHECK only; validated superset v2 remains enforced and historical rows stay intact.
ALTER TABLE verification_runs DROP CONSTRAINT verification_runs_allowed_models_check;

-- compat: retire superseded narrow 0183 CHECK only; validated superset v2 remains enforced and historical rows stay intact.
ALTER TABLE verification_sponsored_requests DROP CONSTRAINT verification_sponsored_requests_model_check;

-- compat: retire superseded narrow 0183 CHECK only; validated superset v2 remains enforced and historical rows stay intact.
ALTER TABLE release_verification_evidence DROP CONSTRAINT release_verification_evidence_model_matrix_check;
