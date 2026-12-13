-- order-dependency: 20261213033000_p0_authz_revocation_and_system_action_proposals
-- app-grant-table: personal_chat_apps
-- compat: additive only. Old slots neither inspect nor mutate this table.
SET LOCAL lock_timeout = '5s';
CREATE TABLE IF NOT EXISTS personal_chat_apps (
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform TEXT NOT NULL CHECK (platform IN ('wechat','qq','wecom','feishu','dingtalk')),
  revision UUID NOT NULL DEFAULT gen_random_uuid(),
  identity_hash TEXT NOT NULL UNIQUE,
  cipher BYTEA NOT NULL,
  nonce BYTEA NOT NULL,
  expires_at TIMESTAMPTZ,
  verified_at TIMESTAMPTZ,
  paused BOOLEAN NOT NULL DEFAULT FALSE,
  agent TEXT NOT NULL DEFAULT 'main',
  model TEXT NOT NULL,
  allow_group BOOLEAN NOT NULL DEFAULT FALSE,
  notify BOOLEAN NOT NULL DEFAULT FALSE,
  notified_through TIMESTAMPTZ,
  last_reply TIMESTAMPTZ,
  PRIMARY KEY (user_id,platform)
);
