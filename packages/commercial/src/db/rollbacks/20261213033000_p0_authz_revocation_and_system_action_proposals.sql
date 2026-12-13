-- Rollback for 20261213033000_p0_authz_revocation_and_system_action_proposals.sql.
-- Re-release code older than 20261213033000 (while retaining compat reader & revocation guards) first.
-- Strictly drops additive objects in reverse dependency order.

ALTER TABLE IF EXISTS system_action_receipts
  DROP COLUMN IF EXISTS receipt_bytes,
  DROP COLUMN IF EXISTS frozen_input_hash,
  DROP COLUMN IF EXISTS request_binding_hash,
  DROP COLUMN IF EXISTS idempotency_key,
  DROP COLUMN IF EXISTS proposal_id,
  DROP COLUMN IF EXISTS schema_version;

DROP TABLE IF EXISTS system_action_proposals;
DROP TABLE IF EXISTS revoked_action_scopes;
DROP TABLE IF EXISTS authz_revocation_epochs;
