-- Rollback for 0361_selfhost_minimax_m4_catalog.sql: disable MiniMax-M4 without dropping rows.
UPDATE model_pricing
   SET enabled = FALSE, lock_version = lock_version + 1, updated_at = clock_timestamp()
 WHERE model_id = 'MiniMax-M4' AND enabled IS TRUE;

DO $$
DECLARE
  rec RECORD;
BEGIN
  FOR rec IN
    SELECT entry_id, lock_version FROM model_catalog
     WHERE model_id = 'MiniMax-M4' AND state = 'active'
  LOOP
    PERFORM fn_model_disable_entry(rec.entry_id, rec.lock_version, NULL);
  END LOOP;
END $$;
