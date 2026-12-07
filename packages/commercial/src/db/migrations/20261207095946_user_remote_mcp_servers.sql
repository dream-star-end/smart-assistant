-- order-dependency: 20261207095945_model_logical_pool_bindings_admin_disabled
-- app-grant-table: user_remote_mcp_servers
-- OCV5-1008: First-class user Remote MCP (Streamable HTTP / SSE) server registry.
-- Credentials remain encrypted at rest on Master (AES-256-GCM via OPENCLAUDE_KMS_KEY)
-- and are never exposed to containers or returned in plaintext by APIs.
-- Purely additive CREATE TABLE / CREATE INDEX statements for zero-downtime DDL safety.

CREATE TABLE IF NOT EXISTS user_remote_mcp_servers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  url TEXT NOT NULL,
  transport TEXT NOT NULL DEFAULT 'streamable-http'
    CHECK (transport IN ('streamable-http', 'sse')),
  auth_type TEXT NOT NULL DEFAULT 'none'
    CHECK (auth_type IN ('none', 'bearer', 'headers')),
  encrypted_credentials BYTEA,
  credentials_nonce BYTEA,
  credentials_aad_seed TEXT,
  credential_header_keys JSONB NOT NULL DEFAULT '[]'::jsonb,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  tools_snapshot_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  last_probed_at TIMESTAMPTZ,
  last_probe_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- compat: new table created in this additive migration; unique index cannot conflict with existing rows
CREATE UNIQUE INDEX IF NOT EXISTS idx_user_remote_mcp_servers_user_slug
  ON user_remote_mcp_servers (user_id, slug);

CREATE INDEX IF NOT EXISTS idx_user_remote_mcp_servers_user_created
  ON user_remote_mcp_servers (user_id, created_at DESC);
