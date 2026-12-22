-- 20261222014000_studio_workflow_extract_frame.sql (OCV5-1530)
-- Widen studio_workflow_nodes.kind CHECK constraint to allow video frame extraction ('proc_extract_frame').
-- Rollback: db/rollbacks/20261222014000_studio_workflow_extract_frame.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- compat: additive CHECK widening on studio_workflow_nodes.kind using NOT VALID + VALIDATE; old binaries never write 'proc_extract_frame'
ALTER TABLE studio_workflow_nodes DROP CONSTRAINT IF EXISTS studio_workflow_nodes_kind_check;
-- compat: NOT VALID avoids full-table ACCESS EXCLUSIVE scan while enforcing allowed kinds for new rows
ALTER TABLE studio_workflow_nodes ADD CONSTRAINT studio_workflow_nodes_kind_check CHECK (kind IN (
  'source_prompt','source_asset','source_music',
  'gen_image','gen_video','gen_tts','gen_music','gen_sfx',
  'proc_upscale','proc_stt','proc_extract_frame','qa_inspect','compare_select','compose_cut'
)) NOT VALID;
-- compat: VALIDATE CONSTRAINT acquires SHARE UPDATE EXCLUSIVE only, does not block reads/writes
ALTER TABLE studio_workflow_nodes VALIDATE CONSTRAINT studio_workflow_nodes_kind_check;
