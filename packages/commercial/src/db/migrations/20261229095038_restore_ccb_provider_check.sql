-- 20261229095038_restore_ccb_provider_check.sql (OCV5-1688)
-- Restore model_catalog_ccb_needs_provider CHECK constraint.
-- 0143 created CHECK (engine <> 'ccb' OR provider_id IS NOT NULL), 0275 restored it after
-- 0208/0227 dropped it via LIKE '%engine%' AND LIKE '%ccb%', and 0307_antigravity_engine
-- dropped it again with the same fuzzy LIKE predicate without re-adding it.
-- Rollback: db/rollbacks/20261229095038_restore_ccb_provider_check.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- compat: additive CHECK constraint restore using NOT VALID + VALIDATE; all existing engine='ccb' rows carry provider_id
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'model_catalog'::regclass
       AND conname = 'model_catalog_ccb_needs_provider'
  ) THEN
    ALTER TABLE model_catalog
      ADD CONSTRAINT model_catalog_ccb_needs_provider
      CHECK (engine <> 'ccb' OR provider_id IS NOT NULL) NOT VALID;
  END IF;
END $$;

-- compat: VALIDATE CONSTRAINT acquires SHARE UPDATE EXCLUSIVE only, does not block reads/writes
ALTER TABLE model_catalog VALIDATE CONSTRAINT model_catalog_ccb_needs_provider;

COMMENT ON CONSTRAINT model_catalog_ccb_needs_provider ON model_catalog IS
  'ccb rows must carry provider_id; restored after 0307_antigravity_engine engine-enum expansion dropped it.';
