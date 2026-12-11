-- Rollback for 20261211120000_studio_director_messages.sql.
-- Re-release code older than 20261211120000_studio_director_messages first.
BEGIN;
LOCK TABLE schema_migrations IN SHARE ROW EXCLUSIVE MODE;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '20261211120000_studio_director_messages') THEN
    RAISE EXCEPTION '20261211120000_studio_director_messages is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM schema_migrations WHERE version > '20261211120000_studio_director_messages') THEN
    RAISE EXCEPTION 'a later migration is applied; roll that back first';
  END IF;
  IF EXISTS (SELECT 1 FROM studio_annotations WHERE target_kind = 'project' OR length(text) > 1000) THEN
    RAISE EXCEPTION 'director message annotations exist; clean up before rolling back';
  END IF;
END $$;

ALTER TABLE studio_annotations DROP CONSTRAINT IF EXISTS studio_annotations_target_kind_check;
ALTER TABLE studio_annotations
  ADD CONSTRAINT studio_annotations_target_kind_check
  CHECK (target_kind IN ('shot','line','music','final','asset'));

ALTER TABLE studio_annotations DROP CONSTRAINT IF EXISTS studio_annotations_text_check;
ALTER TABLE studio_annotations
  ADD CONSTRAINT studio_annotations_text_check
  CHECK (length(text) <= 1000);

DELETE FROM schema_migrations WHERE version = '20261211120000_studio_director_messages';
COMMIT;
