-- Rollback for 20261222014000_studio_workflow_extract_frame.sql (OCV5-1530).
-- Refuses if any 'proc_extract_frame' workflow nodes exist so historical rows are never orphaned.
BEGIN;
LOCK TABLE schema_migrations IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE studio_workflow_nodes IN SHARE ROW EXCLUSIVE MODE;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '20261222014000_studio_workflow_extract_frame') THEN
    RAISE EXCEPTION '20261222014000_studio_workflow_extract_frame is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM schema_migrations WHERE version > '20261222014000_studio_workflow_extract_frame') THEN
    RAISE EXCEPTION 'a later migration is applied; roll that back first';
  END IF;
  IF EXISTS (SELECT 1 FROM studio_workflow_nodes WHERE kind = 'proc_extract_frame') THEN
    RAISE EXCEPTION 'retained proc_extract_frame workflow nodes prevent rollback';
  END IF;
END $$;

ALTER TABLE studio_workflow_nodes DROP CONSTRAINT IF EXISTS studio_workflow_nodes_kind_check;
ALTER TABLE studio_workflow_nodes ADD CONSTRAINT studio_workflow_nodes_kind_check CHECK (kind IN (
  'source_prompt','source_asset','source_music',
  'gen_image','gen_video','gen_tts','gen_music','gen_sfx',
  'proc_upscale','proc_stt','qa_inspect','compare_select','compose_cut'
));

DELETE FROM schema_migrations WHERE version = '20261222014000_studio_workflow_extract_frame';
COMMIT;
