import type Database from 'better-sqlite3'

export const SURFACE_SCHEMA_VERSION = 3

const DDL = `
CREATE TABLE IF NOT EXISTS inflight_delegate_surface (
  job_id TEXT PRIMARY KEY,
  parent_session_key TEXT NOT NULL,
  session_id TEXT NOT NULL DEFAULT '',
  user_id TEXT NOT NULL DEFAULT '',
  run_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  goal TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL,
  live_hint TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  fencing_epoch INTEGER NOT NULL DEFAULT 0,
  generation INTEGER NOT NULL DEFAULT 0,
  folded_group_json TEXT,
  payload_truncated INTEGER NOT NULL DEFAULT 0,
  payload_bytes INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER,
  nested INTEGER NOT NULL DEFAULT 0,
  owner_run_id TEXT NOT NULL DEFAULT '',
  tombstoned INTEGER NOT NULL DEFAULT 0,
  authority INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_inflight_surface_parent
  ON inflight_delegate_surface(parent_session_key);
CREATE INDEX IF NOT EXISTS idx_inflight_surface_user_session
  ON inflight_delegate_surface(user_id, session_id);
CREATE INDEX IF NOT EXISTS idx_inflight_surface_expires
  ON inflight_delegate_surface(expires_at);
`

export function sessionIdFromParentKey(parentSessionKey: string): string {
  if (!parentSessionKey) return ''
  const last = parentSessionKey.split(':').pop()
  return last || parentSessionKey
}

export function migrateInflightSurface(db: InstanceType<typeof Database>): void {
  const current = Number(db.pragma('user_version', { simple: true }) ?? 0)
  if (current < 1) db.exec(DDL)
  if (current === 1) {
    const existing = new Set(
      (db.prepare('PRAGMA table_info(inflight_delegate_surface)').all() as Array<{ name: string }>).map(
        (row) => row.name,
      ),
    )
    const columns: Array<[string, string]> = [
      ['session_id', "ALTER TABLE inflight_delegate_surface ADD COLUMN session_id TEXT NOT NULL DEFAULT ''"],
      ['user_id', "ALTER TABLE inflight_delegate_surface ADD COLUMN user_id TEXT NOT NULL DEFAULT ''"],
      ['fencing_epoch', 'ALTER TABLE inflight_delegate_surface ADD COLUMN fencing_epoch INTEGER NOT NULL DEFAULT 0'],
      ['generation', 'ALTER TABLE inflight_delegate_surface ADD COLUMN generation INTEGER NOT NULL DEFAULT 0'],
      ['payload_truncated', 'ALTER TABLE inflight_delegate_surface ADD COLUMN payload_truncated INTEGER NOT NULL DEFAULT 0'],
      ['payload_bytes', 'ALTER TABLE inflight_delegate_surface ADD COLUMN payload_bytes INTEGER NOT NULL DEFAULT 0'],
      ['expires_at', 'ALTER TABLE inflight_delegate_surface ADD COLUMN expires_at INTEGER'],
      ['nested', 'ALTER TABLE inflight_delegate_surface ADD COLUMN nested INTEGER NOT NULL DEFAULT 0'],
      ['owner_run_id', "ALTER TABLE inflight_delegate_surface ADD COLUMN owner_run_id TEXT NOT NULL DEFAULT ''"],
    ]
    for (const [name, ddl] of columns) {
      if (existing.has(name)) continue
      db.exec(ddl)
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_inflight_surface_user_session
        ON inflight_delegate_surface(user_id, session_id);
      CREATE INDEX IF NOT EXISTS idx_inflight_surface_expires
        ON inflight_delegate_surface(expires_at);
    `)
    const legacy = db.prepare('SELECT job_id, parent_session_key FROM inflight_delegate_surface').all() as Array<{
      job_id: string
      parent_session_key: string
    }>
    const fill = db.prepare('UPDATE inflight_delegate_surface SET session_id = ? WHERE job_id = ?')
    for (const row of legacy) {
      fill.run(sessionIdFromParentKey(row.parent_session_key), row.job_id)
    }
  }
  if (current < 3) {
    const existing = new Set(
      (db.prepare('PRAGMA table_info(inflight_delegate_surface)').all() as Array<{ name: string }>).map(
        (row) => row.name,
      ),
    )
    if (!existing.has('tombstoned')) {
      db.exec('ALTER TABLE inflight_delegate_surface ADD COLUMN tombstoned INTEGER NOT NULL DEFAULT 0')
    }
    if (!existing.has('authority')) {
      db.exec('ALTER TABLE inflight_delegate_surface ADD COLUMN authority INTEGER NOT NULL DEFAULT 0')
    }
  }
  if (current < SURFACE_SCHEMA_VERSION) {
    db.pragma(`user_version = ${SURFACE_SCHEMA_VERSION}`)
  }
}
