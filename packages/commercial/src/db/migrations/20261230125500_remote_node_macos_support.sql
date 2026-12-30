-- 20261230125500_remote_node_macos_support.sql
-- Add platform metadata columns to remote_agent_nodes so macOS (Darwin) nodes can be
-- registered, probed, placed, and recovered alongside existing Linux nodes with zero
-- regressions. Existing rows default to Linux (`/usr/bin/python3`, implicit `/home/<user>`).
-- Rollback: db/rollbacks/20261230125500_remote_node_macos_support.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- compat: purely additive columns with constant defaults (metadata-only in PG 11+, no table rewrite); old binaries ignore them and existing Linux nodes keep exact defaults.
ALTER TABLE remote_agent_nodes
  ADD COLUMN IF NOT EXISTS node_os TEXT NOT NULL DEFAULT 'linux',
  ADD COLUMN IF NOT EXISTS home_dir TEXT DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS python_path TEXT NOT NULL DEFAULT '/usr/bin/python3';

-- compat: additive CHECK constraint using NOT VALID + VALIDATE avoids full-table ACCESS EXCLUSIVE scan while enforcing allowed node_os values for new rows.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'remote_agent_nodes'::regclass
       AND conname = 'remote_agent_nodes_node_os_check'
  ) THEN
    ALTER TABLE remote_agent_nodes
      ADD CONSTRAINT remote_agent_nodes_node_os_check
      CHECK (node_os IN ('linux', 'darwin')) NOT VALID;
  END IF;
END $$;

-- compat: VALIDATE CONSTRAINT acquires SHARE UPDATE EXCLUSIVE only, does not block reads/writes.
ALTER TABLE remote_agent_nodes VALIDATE CONSTRAINT remote_agent_nodes_node_os_check;

COMMENT ON COLUMN remote_agent_nodes.node_os IS
  'Target remote host OS platform: linux (default) or darwin (macOS).';
COMMENT ON COLUMN remote_agent_nodes.home_dir IS
  'Optional validated remote home directory override (e.g. /Users/<user> on darwin); NULL derives default from node_os and ssh_user.';
COMMENT ON COLUMN remote_agent_nodes.python_path IS
  'Validated absolute Python 3 interpreter path on the remote node (e.g. /usr/bin/python3 on linux, /opt/homebrew/bin/python3 on darwin).';
