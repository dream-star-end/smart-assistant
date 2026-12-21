-- 20261220190000_client_session_execution_device.sql (OCV5-1484)
-- Server-persisted per-session execution environment: NULL = cloud (default),
-- otherwise the desktop device id the user pinned the session to. Written by
-- PATCH /api/sessions/:id and projected by GET /api/sessions/list.
-- Rollback: db/rollbacks/20261220190000_client_session_execution_device.sql.

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';

-- compat: purely additive nullable column with NULL default (metadata-only, no rewrite); old binaries never read or write it and every existing session stays cloud.
ALTER TABLE client_sessions
  ADD COLUMN IF NOT EXISTS execution_device_id TEXT DEFAULT NULL;
