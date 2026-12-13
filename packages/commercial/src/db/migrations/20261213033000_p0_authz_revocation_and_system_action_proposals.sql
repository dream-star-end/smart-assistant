-- order-dependency: 20261212003000_gpt63_astra_onboard_retire_62_astra
-- app-grant-table: authz_revocation_epochs
-- app-grant-table: revoked_action_scopes
-- app-grant-table: system_action_proposals
-- 20261213033000_p0_authz_revocation_and_system_action_proposals.sql
--
-- P0 Security Base v2.1 (PR-2a):
--   1. authz_revocation_epochs: monotonic revocation epochs per (scope_kind, scope_id)
--      with durable tombstones (no physical DELETE, prevents ABA epoch regression).
--   2. revoked_action_scopes: fine-grained irreversible revocation barrier across 7 stable
--      key prefixes with TTL-based batched GC.
--   3. system_action_proposals: PostgreSQL single-authority proposal lifecycle table with
--      cross-instance UNIQUE (user_id, idempotency_key) and external-keyring sealed payload.
--   4. system_action_receipts: purely additive nullable/defaulted compatibility columns
--      preserving existing append-only REVOKE UPDATE, DELETE, TRUNCATE hardening.
-- Rollback: db/rollbacks/20261213033000_p0_authz_revocation_and_system_action_proposals.sql

-- compat: purely additive new tables, indexes on those new tables, and nullable/defaulted columns on system_action_receipts; existing writers and append-only ACLs remain intact.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- compat: brand-new table for durable monotonic revocation epochs (never physically deleted).
CREATE TABLE IF NOT EXISTS authz_revocation_epochs (
  scope_kind TEXT NOT NULL
    CHECK (scope_kind IN ('user', 'org_membership', 'org', 'session')),
  scope_id TEXT NOT NULL
    CHECK (char_length(scope_id) BETWEEN 1 AND 256 AND scope_id !~ '[[:cntrl:][:space:]]'),
  epoch BIGINT NOT NULL DEFAULT 1
    CHECK (epoch >= 1),
  tombstoned_at TIMESTAMPTZ NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (scope_kind, scope_id)
);

-- compat: brand-new table for fine-grained irreversible action scope revocations.
CREATE TABLE IF NOT EXISTS revoked_action_scopes (
  scope_key TEXT PRIMARY KEY
    CHECK (
      char_length(scope_key) BETWEEN 3 AND 320
      AND scope_key ~ '^(dispatch|family|device|session|org|membership|user):[^[:cntrl:][:space:]]+$'
    ),
  revoked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reason TEXT NOT NULL
    CHECK (char_length(reason) BETWEEN 1 AND 512),
  actor_id BIGINT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_revoked_action_scopes_expires_at
  ON revoked_action_scopes (expires_at);

-- compat: brand-new PG single-authority proposal lifecycle table; pre-PR-2a code neither reads nor writes it.
CREATE TABLE IF NOT EXISTS system_action_proposals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL
    CHECK (char_length(session_id) BETWEEN 1 AND 256),
  agent_id TEXT NOT NULL
    CHECK (char_length(agent_id) BETWEEN 1 AND 128),
  idempotency_key TEXT NOT NULL
    CHECK (char_length(idempotency_key) BETWEEN 1 AND 256),
  command_kind TEXT NOT NULL
    CHECK (command_kind IN ('prepare', 'apply')),
  operation_id TEXT NOT NULL
    CHECK (char_length(operation_id) BETWEEN 1 AND 128),
  operation_title TEXT NOT NULL
    CHECK (char_length(operation_title) BETWEEN 1 AND 256),
  operation_version INTEGER NOT NULL
    CHECK (operation_version > 0),
  executor TEXT NOT NULL
    CHECK (executor IN ('master', 'control', 'browser')),
  risk_tier TEXT NOT NULL
    CHECK (risk_tier IN ('low', 'medium', 'high')),
  state TEXT NOT NULL
    CHECK (
      state IN (
        'prepared',
        'approved_waiting_browser',
        'executing',
        'succeeded',
        'failed',
        'denied',
        'expired',
        'unknown'
      )
    ),
  admission_snapshot_json JSONB NULL
    CHECK (admission_snapshot_json IS NULL OR jsonb_typeof(admission_snapshot_json) = 'object'),
  scope_summary_json JSONB NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(scope_summary_json) = 'object'),
  request_binding_hash TEXT NOT NULL
    CHECK (request_binding_hash ~ '^[a-f0-9]{64}$'),
  frozen_input_hash TEXT NOT NULL
    CHECK (frozen_input_hash ~ '^[a-f0-9]{64}$'),
  preview_hash TEXT NOT NULL
    CHECK (preview_hash ~ '^[a-f0-9]{64}$'),
  preview_json JSONB NULL
    CHECK (preview_json IS NULL OR jsonb_typeof(preview_json) = 'object'),
  resource_key TEXT NOT NULL
    CHECK (char_length(resource_key) BETWEEN 1 AND 512),
  expected_version TEXT NULL,
  quote_hash TEXT NULL
    CHECK (quote_hash IS NULL OR quote_hash ~ '^[a-f0-9]{64}$'),
  sealed_payload_key_id TEXT NULL
    CHECK (sealed_payload_key_id IS NULL OR sealed_payload_key_id ~ '^[A-Za-z0-9._-]{1,64}$'),
  sealed_payload_ciphertext BYTEA NULL,
  sealed_payload_iv BYTEA NULL
    CHECK (sealed_payload_iv IS NULL OR octet_length(sealed_payload_iv) = 12),
  sealed_payload_tag BYTEA NULL
    CHECK (sealed_payload_tag IS NULL OR octet_length(sealed_payload_tag) = 16),
  challenge_nonce_hash TEXT NULL
    CHECK (challenge_nonce_hash IS NULL OR challenge_nonce_hash ~ '^[a-f0-9]{64}$'),
  challenge_device_hash TEXT NULL
    CHECK (challenge_device_hash IS NULL OR challenge_device_hash ~ '^[a-f0-9]{64}$'),
  challenge_expires_at TIMESTAMPTZ NULL,
  challenge_consumed_at TIMESTAMPTZ NULL,
  claim_nonce TEXT NULL,
  owner_id TEXT NULL,
  lease_epoch BIGINT NULL
    CHECK (lease_epoch IS NULL OR lease_epoch >= 0),
  executor_identity TEXT NULL,
  receipt_json JSONB NULL
    CHECK (receipt_json IS NULL OR jsonb_typeof(receipt_json) = 'object'),
  error_code TEXT NULL
    CHECK (error_code IS NULL OR char_length(error_code) BETWEEN 1 AND 128),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  terminal_at TIMESTAMPTZ NULL,
  CONSTRAINT uq_system_action_proposals_user_idempotency UNIQUE (user_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_system_action_proposals_user_session_key
  ON system_action_proposals (user_id, session_id, idempotency_key);

CREATE INDEX IF NOT EXISTS idx_system_action_proposals_user_created
  ON system_action_proposals (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_system_action_proposals_user_resource_active
  ON system_action_proposals (user_id, resource_key, state)
  WHERE state IN ('prepared', 'approved_waiting_browser', 'executing', 'unknown');

CREATE INDEX IF NOT EXISTS idx_system_action_proposals_state_expires
  ON system_action_proposals (state, expires_at)
  WHERE terminal_at IS NULL;

-- compat: purely additive nullable/defaulted columns on system_action_receipts; old writers omit them and existing REVOKE UPDATE, DELETE, TRUNCATE privileges remain unchanged.
ALTER TABLE system_action_receipts
  ADD COLUMN IF NOT EXISTS schema_version SMALLINT NOT NULL DEFAULT 1
    CHECK (schema_version >= 1),
  ADD COLUMN IF NOT EXISTS proposal_id UUID NULL,
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT NULL
    CHECK (idempotency_key IS NULL OR char_length(idempotency_key) BETWEEN 1 AND 256),
  ADD COLUMN IF NOT EXISTS request_binding_hash TEXT NULL
    CHECK (request_binding_hash IS NULL OR request_binding_hash ~ '^[a-f0-9]{64}$'),
  ADD COLUMN IF NOT EXISTS frozen_input_hash TEXT NULL
    CHECK (frozen_input_hash IS NULL OR frozen_input_hash ~ '^[a-f0-9]{64}$'),
  ADD COLUMN IF NOT EXISTS receipt_bytes INTEGER NULL
    CHECK (receipt_bytes IS NULL OR (receipt_bytes > 0 AND receipt_bytes <= 8192));
