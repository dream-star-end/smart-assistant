-- Rollback for 20261211121500_pi_engine_authority_checks.sql.
-- Re-release code older than 20261211121500_pi_engine_authority_checks first.
-- Refuses if any 'pi' rows exist in session_engine_pointers or session_rolling_checkpoints.
BEGIN;
LOCK TABLE schema_migrations IN SHARE ROW EXCLUSIVE MODE;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM schema_migrations WHERE version = '20261211121500_pi_engine_authority_checks'
  ) THEN
    RAISE EXCEPTION '20261211121500_pi_engine_authority_checks is not applied';
  END IF;
  IF EXISTS (
    SELECT 1 FROM schema_migrations WHERE version > '20261211121500_pi_engine_authority_checks'
  ) THEN
    RAISE EXCEPTION 'a later migration is applied; roll that back first';
  END IF;
  IF EXISTS (SELECT 1 FROM session_engine_pointers WHERE engine = 'pi') THEN
    RAISE EXCEPTION 'session_engine_pointers contains pi rows; migrate or clear them before rollback';
  END IF;
  IF EXISTS (SELECT 1 FROM session_rolling_checkpoints WHERE source_engine = 'pi') THEN
    RAISE EXCEPTION 'session_rolling_checkpoints contains pi rows; migrate or clear them before rollback';
  END IF;
END $$;

ALTER TABLE session_engine_pointers
  DROP CONSTRAINT IF EXISTS session_engine_pointers_engine_check;
ALTER TABLE session_engine_pointers
  ADD CONSTRAINT session_engine_pointers_engine_check
  CHECK (engine IN ('ccb', 'codex', 'antigravity', 'grok', 'cursor', 'zcode'));

ALTER TABLE session_rolling_checkpoints
  DROP CONSTRAINT IF EXISTS session_rolling_checkpoints_source_engine_check;
ALTER TABLE session_rolling_checkpoints
  ADD CONSTRAINT session_rolling_checkpoints_source_engine_check
  CHECK (source_engine IN ('ccb', 'codex', 'antigravity', 'grok', 'cursor', 'zcode'));

DELETE FROM schema_migrations WHERE version = '20261211121500_pi_engine_authority_checks';
COMMIT;
