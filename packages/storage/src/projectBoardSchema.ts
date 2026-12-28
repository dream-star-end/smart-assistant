/**
 * The board owns its transaction and database lifetime. These schema primitives
 * are shared by its migrator and the ledgers; importing them opens no backend.
 */
export type ProjectWorkspace =
  | { kind: 'default' }
  | { kind: 'isolated' }
  | { kind: 'container_path'; path: string }

export function parseProjectWorkspace(raw: unknown): ProjectWorkspace | null {
  if (raw == null) return null
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return null
    if (trimmed === 'default') return { kind: 'default' }
    if (trimmed === 'isolated') return { kind: 'isolated' }
    return { kind: 'container_path', path: trimmed }
  }
  if (typeof raw !== 'object') return null
  const obj = raw as { kind?: unknown; path?: unknown }
  if (obj.kind === 'default') return { kind: 'default' }
  if (obj.kind === 'isolated') return { kind: 'isolated' }
  if (obj.kind === 'container_path' && typeof obj.path === 'string' && obj.path.trim()) {
    return { kind: 'container_path', path: obj.path.trim() }
  }
  return null
}

export const PROJECT_MEMORY_LEDGER_DDL = `
CREATE TABLE IF NOT EXISTS tb_project_memory_event (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  action TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  actor TEXT NOT NULL,
  source_agent TEXT,
  source_session TEXT,
  source_ticket TEXT,
  supersedes TEXT,
  expires TEXT,
  idempotency_key TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tb_pmem_event_project
  ON tb_project_memory_event(project_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_tb_pmem_event_idem
  ON tb_project_memory_event(project_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS tb_project_memory_candidate (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  file TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  status TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  source_agent TEXT,
  source_session TEXT,
  source_ticket TEXT,
  supersedes TEXT,
  expires TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tb_pmem_cand_project
  ON tb_project_memory_candidate(project_id, status, slug);

CREATE TABLE IF NOT EXISTS tb_project_memory_official (
  project_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  file TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  event_id TEXT NOT NULL,
  expires TEXT,
  deprecated INTEGER NOT NULL DEFAULT 0,
  supersedes TEXT,
  source_agent TEXT,
  source_session TEXT,
  source_ticket TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, slug)
);
`

export interface SqlStatement {
  get(...params: unknown[]): unknown
  all(...params: unknown[]): unknown[]
  run(...params: unknown[]): { changes: number }
}

export interface SqlDb {
  exec(sql: string): unknown
  prepare(sql: string): SqlStatement
  transaction<T>(fn: () => T): (() => T) & { immediate?: () => T }
}

export function ensureProjectMemoryLedger(db: SqlDb): void {
  db.exec(PROJECT_MEMORY_LEDGER_DDL)
}

export const PROJECT_SKILL_LEDGER_DDL = `
CREATE TABLE IF NOT EXISTS tb_project_skill (
  project_id TEXT NOT NULL,
  name TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  files_json TEXT NOT NULL,
  tree_sha256 TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  actor TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, name)
);
`

export function ensureProjectSkillLedger(db: SqlDb): void {
  db.exec(PROJECT_SKILL_LEDGER_DDL)
}
