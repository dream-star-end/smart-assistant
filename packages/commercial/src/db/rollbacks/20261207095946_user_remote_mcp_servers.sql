-- Rollback for 0359_user_remote_mcp_servers.sql (OCV5-1008)

DROP INDEX IF EXISTS idx_user_remote_mcp_servers_user_created;
DROP INDEX IF EXISTS idx_user_remote_mcp_servers_user_slug;
DROP TABLE IF EXISTS user_remote_mcp_servers;
