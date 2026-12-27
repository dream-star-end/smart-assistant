import { randomBytes } from 'node:crypto'

export const SITE_DB_AGENT_VERSION = '1.0.0'
export const SITE_DB_DEFAULT_PORT = 18990
export const SITE_DB_SIGNATURE_WINDOW_SEC = 300
export const SITE_DB_MAX_JSON_BODY_BYTES = 4 * 1024 * 1024
export const SITE_DB_MAX_RESTORE_BYTES = 2 * 1024 * 1024 * 1024 // 2 GiB stream cap
export const SITE_DB_DEFAULT_QUOTA_BYTES = 1024 * 1024 * 1024 // 1 GiB default per-site quota
export const SITE_DB_DEFAULT_MAX_CONNECTIONS = 20
export const SITE_DB_DEFAULT_STATEMENT_TIMEOUT_MS = 8_000
export const SITE_DB_MAX_STATEMENT_TIMEOUT_MS = 30_000
export const SITE_DB_DEFAULT_MAX_ROWS = 1_000
export const SITE_DB_HARD_MAX_ROWS = 5_000
export const SITE_DB_MAX_TX_STATEMENTS = 32
export const SITE_DB_MAX_SQL_BYTES = 256 * 1024
export const SITE_DB_MAX_RESPONSE_BYTES = 4 * 1024 * 1024

/** Strict site key format (safe PG identifier suffix without quoting hazards). */
const SITE_KEY_RE = /^[a-z0-9][a-z0-9_-]{1,38}[a-z0-9]$/

export type SiteDbAgentErrorCode =
  | 'UNAUTHORIZED'
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'ALREADY_EXISTS'
  | 'QUOTA_EXCEEDED'
  | 'READ_ONLY'
  | 'TIMEOUT'
  | 'PAYLOAD_TOO_LARGE'
  | 'SQL_ERROR'
  | 'INTERNAL'

export class SiteDbAgentError extends Error {
  readonly code: SiteDbAgentErrorCode
  readonly status: number
  readonly pgCode?: string

  constructor(code: SiteDbAgentErrorCode, message: string, status: number, pgCode?: string) {
    super(message)
    this.name = 'SiteDbAgentError'
    this.code = code
    this.status = status
    if (pgCode) this.pgCode = pgCode
  }
}

export function normalizeSiteKey(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new SiteDbAgentError('INVALID_INPUT', 'siteId 必须是字符串', 400)
  }
  const trimmed = raw.trim().toLowerCase()
  if (!SITE_KEY_RE.test(trimmed)) {
    throw new SiteDbAgentError(
      'INVALID_INPUT',
      'siteId 仅允许 3–40 位小写字母、数字、下划线或连字符，且首尾必须为字母或数字',
      400,
    )
  }
  return trimmed.replace(/-/g, '_')
}

export function dbNameOf(siteKey: string): string {
  return `site_${siteKey}`
}

export function roleNameOf(siteKey: string): string {
  return `site_u_${siteKey}`
}

export function quotePgIdent(ident: string): string {
  if (!/^[a-z0-9_]+$/.test(ident)) {
    throw new SiteDbAgentError('INVALID_INPUT', `非法 PostgreSQL 标识符: ${ident}`, 400)
  }
  return `"${ident}"`
}

export function quotePgLiteral(val: string): string {
  return `'${val.replace(/'/g, "''")}'`
}

export function generateRolePassword(): string {
  return randomBytes(24).toString('base64url')
}

export interface SiteDbInfo {
  siteId: string
  dbName: string
  roleName: string
  sizeBytes: number
  maxBytes: number
  readOnly: boolean
  activeConnections: number
}

export interface CreateSiteDbInput {
  siteId: string
  maxBytes?: number
  maxConnections?: number
  statementTimeoutMs?: number
}

export interface CreateSiteDbResult {
  siteId: string
  dbName: string
  roleName: string
  created: boolean
  sizeBytes: number
  maxBytes: number
  readOnly: boolean
}

export interface SiteSqlQueryInput {
  siteId: string
  sql: string
  params?: unknown[]
  timeoutMs?: number
  maxRows?: number
  readOnly?: boolean
}

export interface SiteSqlQueryResult {
  columns: string[]
  rows: Record<string, unknown>[]
  rowCount: number
  command: string
  truncated: boolean
  durationMs: number
}

export interface SiteSqlTxInput {
  siteId: string
  statements: Array<{ sql: string; params?: unknown[] }>
  timeoutMs?: number
  maxRows?: number
  readOnly?: boolean
}

export interface SiteSqlTxResult {
  results: SiteSqlQueryResult[]
  durationMs: number
}

export interface NodeDiskStats {
  totalBytes: number
  usedBytes: number
  availBytes: number
  usedPercent: number
}

export interface NodeBackupStatus {
  lastRunAt: string | null
  ok: boolean | null
  remoteConfigured: boolean
  remoteTarget: string | null
  databaseCount: number
  totalDumpBytes: number
  durationMs: number
  error: string | null
}

export interface NodeHealthReport {
  ok: boolean
  supportsFreshRestore?: boolean
  pgDisk?: NodeDiskStats | null
  version: string
  nodeName: string
  region: string
  pgOk: boolean
  pgVersion: string | null
  pgbouncerOk: boolean
  databaseCount: number
  totalSiteDbBytes: number
  disk: NodeDiskStats | null
  memoryTotalBytes: number
  memoryFreeBytes: number
  uptimeSec: number
  backup: NodeBackupStatus | null
  checkedAt: string
}

export interface SiteDbManager {
  getHealth(): Promise<NodeHealthReport>
  listDbs(): Promise<SiteDbInfo[]>
  createDb(input: CreateSiteDbInput): Promise<CreateSiteDbResult>
  deleteDb(siteId: string): Promise<{ deleted: boolean; dbName: string }>
  setFreeze(
    siteId: string,
    readOnly: boolean,
  ): Promise<{ siteId: string; dbName: string; readOnly: boolean }>
  rotateRolePassword(
    siteId: string,
  ): Promise<{ siteId: string; roleName: string; rotatedAt: string }>
  query(input: SiteSqlQueryInput): Promise<SiteSqlQueryResult>
  tx(input: SiteSqlTxInput): Promise<SiteSqlTxResult>
  streamDump(
    siteId: string,
    onStream: (stream: NodeJS.ReadableStream) => Promise<void>,
  ): Promise<void>
  restoreDump(
    siteId: string,
    stream: NodeJS.ReadableStream,
    maxBytes: number,
  ): Promise<{ siteId: string; dbName: string; tableCount: number; sizeBytes: number }>
  restoreNewDump?(
    siteId: string,
    stream: NodeJS.ReadableStream,
    maxBytes: number,
  ): Promise<{ siteId: string; dbName: string; tableCount: number; sizeBytes: number }>
  triggerBackup(): Promise<NodeBackupStatus>
  close(): Promise<void>
}

export function requireFreshQuota(maxBytes: number): number {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 16 * 1024 * 1024) {
    throw new SiteDbAgentError('INVALID_INPUT', '站点配额必须是至少 16 MiB 的安全整数', 400)
  }
  return maxBytes
}
