-- Rollback for 20261210190000_pi_engine.sql.
-- Re-release code older than 20261210190000_pi_engine first. Refuses if any Pi model
-- was activated (retire it through the admin catalog path first).
BEGIN;
LOCK TABLE schema_migrations IN SHARE ROW EXCLUSIVE MODE;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '20261210190000_pi_engine') THEN
    RAISE EXCEPTION '20261210190000_pi_engine is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM schema_migrations WHERE version > '20261210190000_pi_engine') THEN
    RAISE EXCEPTION 'a later migration is applied; roll that back first';
  END IF;
  IF EXISTS (SELECT 1 FROM model_catalog WHERE engine = 'pi' AND state <> 'staged') THEN
    RAISE EXCEPTION 'a pi catalog row left staged; retire it via the admin catalog path first';
  END IF;
END $$;

DELETE FROM model_pricing WHERE model_id IN (
  'pi-gemini-4-neon',
  'pi-gemini-4-carbon',
  'pi-gemini-4-hydrogen',
  'pi-gemini-3.5-flash-lite'
);
DELETE FROM model_catalog
 WHERE engine = 'pi'
   AND state = 'staged'
   AND model_id IN (
     'pi-gemini-4-neon',
     'pi-gemini-4-carbon',
     'pi-gemini-4-hydrogen',
     'pi-gemini-3.5-flash-lite'
   );

ALTER TABLE model_catalog DROP CONSTRAINT IF EXISTS model_catalog_engine_check;
ALTER TABLE model_catalog
  ADD CONSTRAINT model_catalog_engine_check
  CHECK (engine IN ('ccb','codex','grok','cursor','zcode','antigravity'));

DELETE FROM schema_migrations WHERE version = '20261210190000_pi_engine';
COMMIT;
