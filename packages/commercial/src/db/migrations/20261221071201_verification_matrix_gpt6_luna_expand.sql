-- OCV5-1502: widen verification matrix CHECK constraints online to accept gpt-6-luna
-- while retaining historical gpt-5.6-luna audit rows (0183_luna_verification_runs).
-- Step 1 of 3 (Expand): add parallel superset CHECK constraints NOT VALID (no table scan).
-- Rollback: db/rollbacks/20261221071201_verification_matrix_gpt6_luna_expand.sql.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '10s';

-- compat: parallel superset CHECK NOT VALID; no table scan, and historical gpt-5.6-luna rows and legacy writes remain valid.
ALTER TABLE verification_runs ADD CONSTRAINT verification_runs_allowed_models_check_v2
  CHECK (
    allowed_models = ARRAY['deepseek-v4-flash'::text, 'gpt-5.6-luna'::text]
    OR allowed_models = ARRAY['deepseek-v4-flash'::text, 'gpt-6-luna'::text]
  ) NOT VALID;

-- compat: parallel superset CHECK NOT VALID; no table scan, and historical gpt-5.6-luna rows and legacy writes remain valid.
ALTER TABLE verification_sponsored_requests ADD CONSTRAINT verification_sponsored_requests_model_check_v2
  CHECK (model IN ('deepseek-v4-flash', 'gpt-5.6-luna', 'gpt-6-luna')) NOT VALID;

-- compat: parallel superset CHECK NOT VALID; no table scan, and historical gpt-5.6-luna rows and legacy writes remain valid.
ALTER TABLE release_verification_evidence ADD CONSTRAINT release_verification_evidence_model_matrix_check_v2
  CHECK (
    model_matrix = ARRAY['deepseek-v4-flash'::text, 'gpt-5.6-luna'::text]
    OR model_matrix = ARRAY['deepseek-v4-flash'::text, 'gpt-6-luna'::text]
  ) NOT VALID;
