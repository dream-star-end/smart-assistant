-- no-transaction
-- order-dependency: 20261208160001_tape_payload_compression_and_tier
-- statement-timeout: 10min
-- P0 storage hardening: online CONCURRENTLY partial indexes for turn tape cold
-- archive candidate scanning (client_session_turn_tapes.finalized_at) and
-- unarchived record lookup (client_session_turn_tape_records where
-- payload_encoding <> 'cold_cas'). Purely additive; no table rewrites or
-- ACCESS EXCLUSIVE locks.
--
-- Fail-loud preflight (follows 0347_commercial_perf_timeline_and_live_snapshot_indexes.sql):
-- abort if an earlier interrupted CONCURRENTLY build left either index invalid.

-- compat: read-only pg_class/pg_index preflight checking only the two new cold-archive index names for indisvalid=false; mutates no schema or rows and is safe for existing binaries and rollbacks
DO $$
DECLARE
  invalid_names TEXT;
BEGIN
  SELECT string_agg(c.relname, ', ' ORDER BY c.relname)
    INTO invalid_names
    FROM pg_class c
    JOIN pg_index i ON i.indexrelid = c.oid
   WHERE c.relname IN (
     'idx_cstt_finalized_at_not_null',
     'idx_csttr_unarchived_tape_ordinal'
   )
     AND NOT i.indisvalid;
  IF invalid_names IS NOT NULL THEN
    RAISE EXCEPTION '20261222063000 fail-loud: invalid index(es) detected (%). Runbook: DROP INDEX CONCURRENTLY <name>; then re-run migrate. Do not insert into schema_migrations.', invalid_names;
  END IF;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cstt_finalized_at_not_null
  ON client_session_turn_tapes (finalized_at ASC)
  WHERE finalized_at IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_csttr_unarchived_tape_ordinal
  ON client_session_turn_tape_records (session_id, user_id, tape_id, ordinal)
  WHERE payload_encoding <> 'cold_cas';

-- Postflight: verify both indexes are valid before schema_migrations records this migration.
-- compat: read-only pg_class/pg_index postflight verifying both new CONCURRENTLY indexes are valid; mutates no schema or rows and rollback drops only these two indexes
DO $$
DECLARE
  missing_or_invalid TEXT;
BEGIN
  SELECT string_agg(req.name, ', ' ORDER BY req.name)
    INTO missing_or_invalid
    FROM (
      VALUES
        ('idx_cstt_finalized_at_not_null'),
        ('idx_csttr_unarchived_tape_ordinal')
    ) AS req(name)
   WHERE NOT EXISTS (
     SELECT 1
       FROM pg_class c
       JOIN pg_index i ON i.indexrelid = c.oid
      WHERE c.relname = req.name
        AND i.indisvalid
   );
  IF missing_or_invalid IS NOT NULL THEN
    RAISE EXCEPTION '20261222063000 fail-loud: required index(es) missing or invalid (%). Runbook: DROP INDEX CONCURRENTLY <name>; then re-run migrate.', missing_or_invalid;
  END IF;
END $$;
