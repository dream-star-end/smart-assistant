-- order-dependency: 20261210190000_pi_engine
-- 20261211120000_studio_director_messages.sql
-- Media Studio director messages reuse studio_annotations (take_id is already nullable in 0324).
-- Widen target_kind CHECK to allow project-level director messages ('project') and widen
-- text length CHECK to 2000 chars using zero-lock NOT VALID + VALIDATE CONSTRAINT.
-- Rollback: db/rollbacks/20261211120000_studio_director_messages.sql.

-- compat: additive CHECK constraint widening via NOT VALID + online VALIDATE
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE studio_annotations DROP CONSTRAINT IF EXISTS studio_annotations_target_kind_check;
ALTER TABLE studio_annotations
  ADD CONSTRAINT studio_annotations_target_kind_check
  CHECK (target_kind IN ('shot','line','music','final','asset','project')) NOT VALID;
ALTER TABLE studio_annotations VALIDATE CONSTRAINT studio_annotations_target_kind_check;

ALTER TABLE studio_annotations DROP CONSTRAINT IF EXISTS studio_annotations_text_check;
ALTER TABLE studio_annotations
  ADD CONSTRAINT studio_annotations_text_check
  CHECK (length(text) <= 2000) NOT VALID;
ALTER TABLE studio_annotations VALIDATE CONSTRAINT studio_annotations_text_check;
