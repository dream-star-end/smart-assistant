-- 20261211121500_pi_engine_authority_checks.sql: Allow `engine = 'pi'` in
-- authoritative session_engine_pointers and session_rolling_checkpoints tables.
--
-- 20261210190000_pi_engine widened model_catalog_engine_check to include 'pi',
-- while protocol AUTHORITY_ENGINE_KINDS already allows 'pi'. Without widening
-- these two CHECK constraints, every Pi session pointer PUT fails with HTTP 500
-- (AUTHORITY_STATE_ERROR) and Pi rolling checkpoints would be rejected.
-- Rollback: db/rollbacks/20261211121500_pi_engine_authority_checks.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- compat: purely additive widening of session_engine_pointers_engine_check to accept 'pi' alongside the 6 existing engines; pre-migration binaries never write 'pi' and continue reading/writing all existing engines unchanged.
ALTER TABLE session_engine_pointers
  DROP CONSTRAINT IF EXISTS session_engine_pointers_engine_check;

-- compat: purely additive CHECK constraint widening (NOT VALID + VALIDATE) to allow 'pi' in session_engine_pointers.engine without locking table scans; existing rows remain valid.
ALTER TABLE session_engine_pointers
  ADD CONSTRAINT session_engine_pointers_engine_check
  CHECK (engine IN ('ccb', 'codex', 'antigravity', 'grok', 'cursor', 'zcode', 'pi')) NOT VALID;

-- compat: non-blocking SHARE UPDATE EXCLUSIVE validation of the widened session_engine_pointers_engine_check constraint.
ALTER TABLE session_engine_pointers
  VALIDATE CONSTRAINT session_engine_pointers_engine_check;

-- compat: purely additive widening of session_rolling_checkpoints_source_engine_check to accept 'pi' alongside the 6 existing engines; pre-migration binaries continue reading/writing all existing engines unchanged.
ALTER TABLE session_rolling_checkpoints
  DROP CONSTRAINT IF EXISTS session_rolling_checkpoints_source_engine_check;

-- compat: purely additive CHECK constraint widening (NOT VALID + VALIDATE) to allow 'pi' in session_rolling_checkpoints.source_engine without locking table scans; existing rows remain valid.
ALTER TABLE session_rolling_checkpoints
  ADD CONSTRAINT session_rolling_checkpoints_source_engine_check
  CHECK (source_engine IN ('ccb', 'codex', 'antigravity', 'grok', 'cursor', 'zcode', 'pi')) NOT VALID;

-- compat: non-blocking SHARE UPDATE EXCLUSIVE validation of the widened session_rolling_checkpoints_source_engine_check constraint.
ALTER TABLE session_rolling_checkpoints
  VALIDATE CONSTRAINT session_rolling_checkpoints_source_engine_check;
