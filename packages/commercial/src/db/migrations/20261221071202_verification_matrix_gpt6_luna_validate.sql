-- order-dependency: 20261221071201_verification_matrix_gpt6_luna_expand
-- OCV5-1502 Step 2 of 3 (Validate): separate transaction so metadata locks from expand are not held during scans.
-- Rollback: db/rollbacks/20261221071202_verification_matrix_gpt6_luna_validate.sql.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';

-- compat: online validation permits concurrent reads and writes under the original 0183 CHECK.
ALTER TABLE verification_runs VALIDATE CONSTRAINT verification_runs_allowed_models_check_v2;

-- compat: online validation permits concurrent reads and writes under the original 0183 CHECK.
ALTER TABLE verification_sponsored_requests VALIDATE CONSTRAINT verification_sponsored_requests_model_check_v2;

-- compat: online validation permits concurrent reads and writes under the original 0183 CHECK.
ALTER TABLE release_verification_evidence VALIDATE CONSTRAINT release_verification_evidence_model_matrix_check_v2;
