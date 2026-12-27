import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { freemem, hostname, totalmem } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { Pool, type PoolClient, type PoolConfig, type QueryResult } from 'pg'
import { spawnSiteDump, spawnSiteRestore } from '../../configRegistry/hostToolLaunch.js'
import { siteDbPoolLimitSetting } from '../../configRegistry/siteDbRuntime.js'
import { openAes256Gcm12, sealAes256Gcm12 } from '../../crypto/digest.js'
import {
  type CreateSiteDbInput,
  type CreateSiteDbResult,
  type NodeBackupStatus,
  type NodeDiskStats,
  type NodeHealthReport,
  SITE_DB_AGENT_VERSION,
  SITE_DB_DEFAULT_MAX_CONNECTIONS,
  SITE_DB_DEFAULT_MAX_ROWS,
  SITE_DB_DEFAULT_QUOTA_BYTES,
  SITE_DB_DEFAULT_STATEMENT_TIMEOUT_MS,
  SITE_DB_HARD_MAX_ROWS,
  SITE_DB_MAX_RESPONSE_BYTES,
  SITE_DB_MAX_RESTORE_BYTES,
  SITE_DB_MAX_SQL_BYTES,
  SITE_DB_MAX_STATEMENT_TIMEOUT_MS,
  SITE_DB_MAX_TX_STATEMENTS,
  SiteDbAgentError,
  type SiteDbInfo,
  type SiteDbManager,
  type SiteSqlQueryInput,
  type SiteSqlQueryResult,
  type SiteSqlTxInput,
  type SiteSqlTxResult,
  dbNameOf,
  generateRolePassword,
  normalizeSiteKey,
  quotePgIdent,
  quotePgLiteral,
  requireFreshQuota,
  roleNameOf,
} from './types.js'

const execFileAsync = promisify(execFile)
export const MAX_CACHED_SITE_POOLS = 128
export const DEFAULT_SITE_POOL_MAX = 16

export function resolveSitePoolMax(
  envValue: string | undefined = siteDbPoolLimitSetting(),
): number {
  if (typeof envValue === 'string' && envValue.trim() !== '') {
    const parsed = Number.parseInt(envValue.trim(), 10)
    if (Number.isFinite(parsed) && parsed >= 1) {
      return Math.min(100, Math.trunc(parsed))
    }
  }
  return DEFAULT_SITE_POOL_MAX
}

export interface PgSiteDbManagerConfig {
  nodeName?: string
  region?: string
  secret: string
  dataDir: string
  adminPgHost: string
  adminPgPort: number
  adminPgUser: string
  adminPgPassword: string
  pgbouncerHost: string
  pgbouncerPort: number
  backupScriptPath?: string
  backupStatusPath?: string
  sitePoolMax?: number
  adminPool?: Pool
  sitePoolFactory?: (config: PoolConfig) => Pool
}

interface StoredSiteRecord {
  siteKey: string
  password: string
  maxBytes: number
  maxConnections: number
  readOnly?: boolean
  createdAt: string
}

function deriveVaultKey(secret: string): Buffer {
  return createHash('sha256').update(`oc-sitedb-vault-v1:${secret}`, 'utf8').digest()
}

function encryptVault(secret: string, obj: Record<string, StoredSiteRecord>): Buffer {
  const {
    iv,
    ciphertext: enc,
    tag,
  } = sealAes256Gcm12(deriveVaultKey(secret), Buffer.from(JSON.stringify(obj), 'utf8'))
  return Buffer.concat([Buffer.from('OCDB1', 'ascii'), iv, tag, enc])
}

function decryptVault(secret: string, raw: Buffer): Record<string, StoredSiteRecord> {
  if (raw.length < 5 + 12 + 16 || raw.subarray(0, 5).toString('ascii') !== 'OCDB1') {
    throw new Error('corrupted site-db role vault')
  }
  const iv = raw.subarray(5, 17)
  const tag = raw.subarray(17, 33)
  const enc = raw.subarray(33)
  const plain = openAes256Gcm12(deriveVaultKey(secret), iv, enc, tag).toString('utf8')
  const parsed = JSON.parse(plain) as unknown
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, StoredSiteRecord>)
    : {}
}

function mapPgError(err: unknown): SiteDbAgentError {
  if (err instanceof SiteDbAgentError) return err
  const e = err as { code?: string; message?: string }
  const code = typeof e?.code === 'string' ? e.code : undefined
  const msg = e?.message || 'PostgreSQL 执行失败'
  if (code === '57014') return new SiteDbAgentError('TIMEOUT', `SQL 执行超时: ${msg}`, 504, code)
  if (code === '25006')
    return new SiteDbAgentError('READ_ONLY', `数据库处于只读迁移状态: ${msg}`, 503, code)
  if (code === '3D000') return new SiteDbAgentError('NOT_FOUND', '站点数据库不存在', 404, code)
  if (code === '42501') return new SiteDbAgentError('SQL_ERROR', `权限不足: ${msg}`, 403, code)
  return new SiteDbAgentError('SQL_ERROR', msg, 400, code)
}

function clampTimeout(raw: unknown): number {
  const n =
    typeof raw === 'number' && Number.isFinite(raw)
      ? Math.trunc(raw)
      : SITE_DB_DEFAULT_STATEMENT_TIMEOUT_MS
  return Math.max(500, Math.min(SITE_DB_MAX_STATEMENT_TIMEOUT_MS, n))
}

function clampMaxRows(raw: unknown): number {
  const n =
    typeof raw === 'number' && Number.isFinite(raw) ? Math.trunc(raw) : SITE_DB_DEFAULT_MAX_ROWS
  return Math.max(1, Math.min(SITE_DB_HARD_MAX_ROWS, n))
}

function validateSqlInput(sql: unknown, params: unknown): { sql: string; params: unknown[] } {
  if (typeof sql !== 'string' || !sql.trim()) {
    throw new SiteDbAgentError('INVALID_INPUT', 'sql 不能为空', 400)
  }
  if (Buffer.byteLength(sql, 'utf8') > SITE_DB_MAX_SQL_BYTES) {
    throw new SiteDbAgentError('INVALID_INPUT', '单条 SQL 超过 256 KiB 上限', 400)
  }
  if (params !== undefined && !Array.isArray(params)) {
    throw new SiteDbAgentError('INVALID_INPUT', 'params 必须是数组', 400)
  }
  return { sql, params: params ?? [] }
}

function runTxStep(
  client: PoolClient,
  statements: Array<{ sql: string; params: unknown[] }>,
  idx: number,
  limit: number,
  maxRows: number,
  acc: SiteSqlQueryResult[],
): Promise<SiteSqlQueryResult[]> {
  if (idx >= limit) return Promise.resolve(acc)
  const st = statements[idx]!
  const s0 = Date.now()
  return client.query(st.sql, st.params).then((res) => {
    acc.push(formatQueryResult(res, maxRows, Math.max(0, Date.now() - s0)))
    return runTxStep(client, statements, idx + 1, limit, maxRows, acc)
  })
}

const REASSIGN_OWNERSHIP_DO_SQL = [
  'DO $$',
  'DECLARE',
  "  target_role text := current_setting('oc.target_role', true);",
  '  r record;',
  'BEGIN',
  "  IF target_role IS NULL OR target_role = '' THEN RETURN; END IF;",
  "  FOR r IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' LOOP",
  "    EXECUTE format('ALTER TABLE public.%I OWNER TO %I', r.tablename, target_role);",
  '  END LOOP;',
  "  FOR r IN SELECT sequencename FROM pg_sequences WHERE schemaname = 'public' LOOP",
  "    EXECUTE format('ALTER SEQUENCE public.%I OWNER TO %I', r.sequencename, target_role);",
  '  END LOOP;',
  'END $$;',
].join('\n')

function formatQueryResult(
  res: QueryResult,
  maxRows: number,
  durationMs: number,
): SiteSqlQueryResult {
  const columns = Array.isArray(res.fields) ? res.fields.map((f) => f.name) : []
  const allRows = Array.isArray(res.rows) ? (res.rows as Record<string, unknown>[]) : []
  const truncated = allRows.length > maxRows
  const rows = truncated ? allRows.slice(0, maxRows) : allRows
  const approxBytes = Buffer.byteLength(JSON.stringify(rows), 'utf8')
  if (approxBytes > SITE_DB_MAX_RESPONSE_BYTES) {
    throw new SiteDbAgentError(
      'PAYLOAD_TOO_LARGE',
      '查询结果超过 4 MiB 上限，请增加 LIMIT 或筛选字段',
      413,
    )
  }
  return {
    columns,
    rows,
    rowCount: typeof res.rowCount === 'number' ? res.rowCount : rows.length,
    command: res.command || '',
    truncated,
    durationMs,
  }
}

async function readDiskStats(targetDir: string): Promise<NodeDiskStats | null> {
  try {
    const { stdout } = await execFileAsync(
      'df',
      ['-B1', '--output=size,used,avail,pcent', targetDir],
      {
        timeout: 3_000,
      },
    )
    const line = stdout.trim().split('\n').pop()?.trim()
    if (!line) return null
    const parts = line.split(/\s+/)
    const totalBytes = Number(parts[0])
    const usedBytes = Number(parts[1])
    const availBytes = Number(parts[2])
    const usedPercent = Number((parts[3] || '0').replace('%', ''))
    if (!Number.isFinite(totalBytes) || totalBytes <= 0) return null
    return { totalBytes, usedBytes, availBytes, usedPercent }
  } catch {
    return null
  }
}

// The agent's state directory can be on a completely different device. Never
// publish its capacity as PG headroom. pg_default lives under PGDATA/base.
export async function readLocalPgDisk(host: string, admin: Pool): Promise<NodeDiskStats | null> {
  const socket = host.startsWith('/')
  if (!socket && !['localhost', '127.0.0.1', '::1'].includes(host)) return null
  try {
    const { rows } = await admin.query<{ data_directory: string }>(
      `
      SELECT current_setting('data_directory') AS data_directory
      WHERE current_setting('default_tablespace') IN ('', 'pg_default')
        AND CASE WHEN $1::boolean THEN inet_server_addr() IS NULL
                 ELSE inet_server_addr() <<= '127.0.0.0/8'::inet OR inet_server_addr() = '::1'::inet END
        AND (SELECT count(*) FROM pg_database d
             JOIN pg_tablespace t ON t.oid = d.dattablespace
             WHERE d.datname IN (current_database(), 'template0') AND t.spcname = 'pg_default') = 2
    `,
      [socket],
    )
    const dir = rows[0]?.data_directory
    if (!dir?.startsWith('/')) return null
    const disk = await readDiskStats(join(dir, 'base'))
    if (
      !disk ||
      !Object.values(disk).every((v) => Number.isSafeInteger(v) && v >= 0) ||
      disk.usedBytes + disk.availBytes > disk.totalBytes
    )
      return null
    return disk
  } catch {
    return null
  }
}

function targetConflict(): SiteDbAgentError {
  return new SiteDbAgentError('ALREADY_EXISTS', '站点库、角色或登记已存在，或站点正在变更', 409)
}

function readBackupStatus(statusPath: string): NodeBackupStatus | null {
  try {
    if (!existsSync(statusPath)) return null
    const raw = JSON.parse(readFileSync(statusPath, 'utf8')) as Partial<NodeBackupStatus>
    return {
      lastRunAt: typeof raw.lastRunAt === 'string' ? raw.lastRunAt : null,
      ok: typeof raw.ok === 'boolean' ? raw.ok : null,
      remoteConfigured: Boolean(raw.remoteConfigured),
      remoteTarget: typeof raw.remoteTarget === 'string' ? raw.remoteTarget : null,
      databaseCount: Number(raw.databaseCount || 0),
      totalDumpBytes: Number(raw.totalDumpBytes || 0),
      durationMs: Number(raw.durationMs || 0),
      error: typeof raw.error === 'string' ? raw.error : null,
    }
  } catch {
    return null
  }
}

export class PgSiteDbManager implements SiteDbManager {
  private readonly cfg: PgSiteDbManagerConfig
  private readonly adminPool: Pool
  private readonly vaultPath: string
  private readonly backupStatusPath: string
  private readonly backupScriptPath: string
  private readonly sitePools = new Map<string, Pool>()
  private readonly startedAtMs = Date.now()
  private vault: Record<string, StoredSiteRecord>

  constructor(cfg: PgSiteDbManagerConfig) {
    this.cfg = cfg
    mkdirSync(cfg.dataDir, { recursive: true, mode: 0o700 })
    this.vaultPath = join(cfg.dataDir, 'roles.vault.enc')
    this.backupStatusPath = cfg.backupStatusPath ?? join(cfg.dataDir, 'backup-status.json')
    this.backupScriptPath = cfg.backupScriptPath ?? '/usr/local/bin/oc-site-db-backup.sh'
    this.vault = this.readVault()

    this.adminPool =
      cfg.adminPool ??
      new Pool({
        host: cfg.adminPgHost,
        port: cfg.adminPgPort,
        user: cfg.adminPgUser,
        password: cfg.adminPgPassword,
        database: 'postgres',
        max: 8,
        idleTimeoutMillis: 30_000,
        connectionTimeoutMillis: 5_000,
      })
  }

  private saveVault(): void {
    mkdirSync(dirname(this.vaultPath), { recursive: true, mode: 0o700 })
    const tmp = `${this.vaultPath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
    writeFileSync(tmp, encryptVault(this.cfg.secret, this.vault), { mode: 0o600 })
    renameSync(tmp, this.vaultPath)
  }

  private async evictSitePoolAsync(siteKey: string): Promise<void> {
    const existing = this.sitePools.get(siteKey)
    if (!existing) return
    this.sitePools.delete(siteKey)
    await existing.end().catch(() => {})
  }

  private adminDatabase(database: string, viaBouncer = false): Pool {
    return new Pool({
      host: viaBouncer ? this.cfg.pgbouncerHost : this.cfg.adminPgHost,
      port: viaBouncer ? this.cfg.pgbouncerPort : this.cfg.adminPgPort,
      user: this.cfg.adminPgUser,
      password: this.cfg.adminPgPassword,
      database,
      max: 1,
      connectionTimeoutMillis: viaBouncer ? 3_000 : 5_000,
    })
  }

  private async reconnectPgBouncerDb(dbName: string): Promise<void> {
    const pbAdmin = this.adminDatabase('pgbouncer', true)
    try {
      await pbAdmin.query(`RECONNECT ${quotePgIdent(dbName)}`)
    } catch {
      /* best effort if PgBouncer has no pooled server for this db yet */
    } finally {
      await pbAdmin.end().catch(() => {})
    }
  }

  private getOrCreateSitePool(siteKey: string): { pool: Pool; rec: StoredSiteRecord } {
    const rec = this.vault[siteKey]
    if (!rec) {
      throw new SiteDbAgentError('NOT_FOUND', `站点数据库 ${siteKey} 尚未在此节点开通`, 404)
    }
    const cached = this.sitePools.get(siteKey)
    if (cached) {
      this.sitePools.delete(siteKey)
      this.sitePools.set(siteKey, cached)
      return { pool: cached, rec }
    }
    if (this.sitePools.size >= MAX_CACHED_SITE_POOLS) {
      const oldestKey = this.sitePools.keys().next().value
      if (oldestKey !== undefined) void this.evictSitePoolAsync(oldestKey)
    }
    const poolConfig: PoolConfig = {
      host: this.cfg.pgbouncerHost,
      port: this.cfg.pgbouncerPort,
      user: roleNameOf(siteKey),
      password: rec.password,
      database: dbNameOf(siteKey),
      max: this.cfg.sitePoolMax ?? resolveSitePoolMax(),
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
    }
    const pool = this.cfg.sitePoolFactory
      ? this.cfg.sitePoolFactory(poolConfig)
      : new Pool(poolConfig)
    this.sitePools.set(siteKey, pool)
    return { pool, rec }
  }

  private async ensureDatabaseQuotaAllowsWrite(siteKey: string, maxBytes: number): Promise<void> {
    if (maxBytes <= 0) return
    const dbName = dbNameOf(siteKey)
    const { rows } = await this.adminPool.query<{ size_bytes: string }>(
      'SELECT pg_database_size($1)::text AS size_bytes',
      [dbName],
    )
    const curBytes = Number(rows[0]?.size_bytes || 0)
    if (curBytes >= maxBytes) {
      const limitMiB = Math.round(maxBytes / (1024 * 1024))
      throw new SiteDbAgentError(
        'QUOTA_EXCEEDED',
        `站点数据库已达容量配额上限 (${limitMiB} MiB)`,
        413,
      )
    }
  }

  async getHealth(): Promise<NodeHealthReport> {
    let pgOk = false
    let pgVersion: string | null = null
    let pgbouncerOk = false
    let databaseCount = 0
    let totalSiteDbBytes = 0

    try {
      const verRes = await this.adminPool.query<{ ver: string }>(
        "SELECT current_setting('server_version') AS ver",
      )
      pgVersion = verRes.rows[0]?.ver ?? null
      pgOk = true
      const dbs = await this.listDbs()
      databaseCount = dbs.length
      totalSiteDbBytes = dbs.reduce((acc, d) => acc + d.sizeBytes, 0)
    } catch {
      pgOk = false
    }

    try {
      const pbPool = this.adminDatabase('postgres', true)
      try {
        await pbPool.query('SELECT 1')
        pgbouncerOk = true
      } finally {
        await pbPool.end()
      }
    } catch {
      pgbouncerOk = false
    }

    const disk = await readDiskStats(this.cfg.dataDir)
    const backup = readBackupStatus(this.backupStatusPath)
    return {
      ok: pgOk && pgbouncerOk,
      supportsFreshRestore: true,
      pgDisk: pgOk ? await readLocalPgDisk(this.cfg.adminPgHost, this.adminPool) : null,
      version: SITE_DB_AGENT_VERSION,
      nodeName: this.cfg.nodeName || hostname(),
      region: this.cfg.region || 'default',
      pgOk,
      pgVersion,
      pgbouncerOk,
      databaseCount,
      totalSiteDbBytes,
      disk,
      memoryTotalBytes: totalmem(),
      memoryFreeBytes: freemem(),
      uptimeSec: Math.floor((Date.now() - this.startedAtMs) / 1000),
      backup,
      checkedAt: new Date().toISOString(),
    }
  }

  async listDbs(): Promise<SiteDbInfo[]> {
    const res = await this.adminPool.query<{
      datname: string
      size_bytes: string
      active_conns: string
      setconfig: string[] | null
    }>(`
      SELECT
        d.datname,
        pg_database_size(d.oid)::text AS size_bytes,
        (SELECT count(*) FROM pg_stat_activity a WHERE a.datid = d.oid)::text AS active_conns,
        s.setconfig
      FROM pg_database d
      LEFT JOIN pg_db_role_setting s ON s.setdatabase = d.oid AND s.setrole = 0
      WHERE d.datname LIKE 'site\\_%' ESCAPE '\\'
      ORDER BY d.datname ASC
    `)
    return res.rows.map((r) => {
      const siteKey = r.datname.slice('site_'.length)
      const cfg = Array.isArray(r.setconfig) ? r.setconfig : []
      const readOnly = cfg.some((c) => c.toLowerCase() === 'default_transaction_read_only=on')
      const vaultRec = this.vault[siteKey]
      return {
        siteId: siteKey,
        dbName: r.datname,
        roleName: roleNameOf(siteKey),
        sizeBytes: Number(r.size_bytes || 0),
        maxBytes: vaultRec?.maxBytes ?? SITE_DB_DEFAULT_QUOTA_BYTES,
        readOnly,
        activeConnections: Number(r.active_conns || 0),
      }
    })
  }

  // CREATE DATABASE cannot run inside a transaction. Pin a single admin
  // session throughout each site lifecycle operation, including pg_restore.
  // An uncertain unlock destroys the session rather than leaking a lock.
  private async withSiteChange<T>(
    siteKey: string,
    change: (admin: PoolClient) => Promise<T>,
  ): Promise<T> {
    const admin = await this.adminPool.connect()
    let discard = true
    try {
      const lock = await admin.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_lock(1673, hashtext($1)) AS acquired',
        [siteKey],
      )
      if (lock.rows[0]?.acquired !== true) {
        discard = lock.rows[0]?.acquired !== false
        throw targetConflict()
      }
      try {
        return await change(admin)
      } finally {
        const unlock = await admin.query<{ released: boolean }>(
          'SELECT pg_advisory_unlock(1673, hashtext($1)) AS released',
          [siteKey],
        )
        discard = unlock.rows[0]?.released !== true
      }
    } finally {
      admin.release(discard)
    }
  }

  private readVault(): Record<string, StoredSiteRecord> {
    return existsSync(this.vaultPath)
      ? decryptVault(this.cfg.secret, readFileSync(this.vaultPath))
      : {}
  }

  private async provisionDb(
    admin: PoolClient,
    input: CreateSiteDbInput,
    fresh: boolean,
  ): Promise<{ record: StoredSiteRecord; created: boolean }> {
    const siteKey = normalizeSiteKey(input.siteId)
    const dbName = dbNameOf(siteKey)
    const roleName = roleNameOf(siteKey)
    const maxBytes =
      typeof input.maxBytes === 'number' &&
      Number.isFinite(input.maxBytes) &&
      input.maxBytes >= 16 * 1024 * 1024
        ? Math.trunc(input.maxBytes)
        : SITE_DB_DEFAULT_QUOTA_BYTES
    const maxConnections =
      typeof input.maxConnections === 'number' && Number.isFinite(input.maxConnections)
        ? Math.max(2, Math.min(50, Math.trunc(input.maxConnections)))
        : SITE_DB_DEFAULT_MAX_CONNECTIONS
    const stmtTimeoutMs = clampTimeout(input.statementTimeoutMs)

    // Check every namespace before the first DDL. Never fall through to
    // ALTER ROLE or reuse a database when a competing creator wins a race.
    const disk = this.readVault()
    const known = Object.hasOwn(this.vault, siteKey) ? this.vault[siteKey] : undefined
    const existing = Object.hasOwn(disk, siteKey) ? disk[siteKey] : known
    if (
      known?.readOnly ||
      existing?.readOnly ||
      (fresh &&
        (Object.hasOwn(this.vault, siteKey) ||
          Object.hasOwn(disk, siteKey) ||
          this.sitePools.has(siteKey)))
    )
      throw targetConflict()

    const db = await admin.query<{ frozen: boolean }>(
      `
      SELECT EXISTS (SELECT 1 FROM pg_db_role_setting s WHERE s.setdatabase = d.oid
        AND s.setrole = 0 AND 'default_transaction_read_only=on' = ANY(s.setconfig)) AS frozen
      FROM pg_database d WHERE d.datname = $1
    `,
      [dbName],
    )
    if (db.rows[0]?.frozen || (fresh && db.rowCount !== 0)) throw targetConflict()
    const role = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [roleName])
    if (fresh && role.rowCount !== 0) throw targetConflict()

    const password = existing?.password ?? generateRolePassword()
    const created = db.rowCount === 0
    try {
      if (role.rowCount === 0) {
        await admin.query(
          `CREATE ROLE ${quotePgIdent(roleName)} WITH LOGIN PASSWORD ${quotePgLiteral(password)} NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION CONNECTION LIMIT ${maxConnections}`,
        )
      } else {
        await admin.query(
          `ALTER ROLE ${quotePgIdent(roleName)} WITH PASSWORD ${quotePgLiteral(password)} CONNECTION LIMIT ${maxConnections}`,
        )
      }
      if (created) {
        await admin.query(
          `CREATE DATABASE ${quotePgIdent(dbName)} OWNER ${quotePgIdent(roleName)} ENCODING 'UTF8' TEMPLATE template0${fresh ? ' TABLESPACE pg_default' : ''}`,
        )
      }
    } catch (err) {
      if (fresh && ['42710', '42P04', '23505'].includes((err as { code?: string }).code ?? '')) {
        throw targetConflict()
      }
      throw err
    }

    await admin.query(`REVOKE ALL ON DATABASE ${quotePgIdent(dbName)} FROM PUBLIC`)
    await admin.query(`GRANT ALL ON DATABASE ${quotePgIdent(dbName)} TO ${quotePgIdent(roleName)}`)
    await admin.query(
      `ALTER DATABASE ${quotePgIdent(dbName)} SET statement_timeout = ${quotePgLiteral(`${stmtTimeoutMs}ms`)}`,
    )
    return {
      created,
      record: {
        siteKey,
        password,
        maxBytes,
        maxConnections,
        createdAt: existing?.createdAt ?? new Date().toISOString(),
      },
    }
  }

  private async initSchema(dbName: string, roleName: string): Promise<void> {
    // Pre-install safe extensions & tighten public schema ownership inside target DB
    const dbInitPool = this.adminDatabase(dbName)
    try {
      await dbInitPool.query(`ALTER SCHEMA public OWNER TO ${quotePgIdent(roleName)}`)
      await dbInitPool.query('REVOKE ALL ON SCHEMA public FROM PUBLIC')
      await dbInitPool.query(`GRANT ALL ON SCHEMA public TO ${quotePgIdent(roleName)}`)
      await dbInitPool.query('CREATE EXTENSION IF NOT EXISTS pgcrypto')
      await dbInitPool.query('CREATE EXTENSION IF NOT EXISTS pg_trgm')
    } finally {
      await dbInitPool.end()
    }
  }

  private async publishRecord(record: StoredSiteRecord, fresh: boolean): Promise<void> {
    const { siteKey } = record
    const disk = this.readVault()
    if (fresh && (Object.hasOwn(this.vault, siteKey) || Object.hasOwn(disk, siteKey))) {
      throw targetConflict()
    }
    const previous = this.vault
    this.vault = { ...disk, [siteKey]: record }
    try {
      this.saveVault()
    } catch (err) {
      this.vault = previous
      throw err
    }
    await this.evictSitePoolAsync(siteKey)
  }

  async createDb(input: CreateSiteDbInput): Promise<CreateSiteDbResult> {
    const siteKey = normalizeSiteKey(input.siteId)
    return this.withSiteChange(siteKey, (admin) =>
      this.createDbLocked(admin, { ...input, siteId: siteKey }),
    )
  }

  private async createDbLocked(
    admin: PoolClient,
    input: CreateSiteDbInput,
  ): Promise<CreateSiteDbResult> {
    const { record, created } = await this.provisionDb(admin, input, false)
    const { siteKey } = record
    const dbName = dbNameOf(siteKey)
    const roleName = roleNameOf(siteKey)
    await this.initSchema(dbName, roleName)
    await this.publishRecord(record, false)
    const sizeRes = await admin.query<{ size_bytes: string }>(
      'SELECT pg_database_size($1)::text AS size_bytes',
      [dbName],
    )
    return {
      siteId: siteKey,
      dbName,
      roleName,
      created,
      sizeBytes: Number(sizeRes.rows[0]?.size_bytes || 0),
      maxBytes: record.maxBytes,
      readOnly: false,
    }
  }

  async deleteDb(rawSiteId: string): Promise<{ deleted: boolean; dbName: string }> {
    const siteKey = normalizeSiteKey(rawSiteId)
    return this.withSiteChange(siteKey, (admin) => this.deleteDbLocked(admin, siteKey))
  }

  private async deleteDbLocked(admin: PoolClient, siteKey: string) {
    const dbName = dbNameOf(siteKey)
    const roleName = roleNameOf(siteKey)
    await this.evictSitePoolAsync(siteKey)

    await admin.query(
      'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
      [dbName],
    )
    const dbExists = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName])
    if (dbExists.rowCount && dbExists.rowCount > 0) {
      await admin.query(`DROP DATABASE ${quotePgIdent(dbName)}`)
    }
    const roleExists = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [roleName])
    if (roleExists.rowCount && roleExists.rowCount > 0) {
      await admin.query(`DROP ROLE ${quotePgIdent(roleName)}`)
    }

    const existed = Boolean(this.vault[siteKey] || (dbExists.rowCount && dbExists.rowCount > 0))
    delete this.vault[siteKey]
    this.saveVault()
    return { deleted: existed, dbName }
  }

  async setFreeze(
    rawSiteId: string,
    readOnly: boolean,
  ): Promise<{ siteId: string; dbName: string; readOnly: boolean }> {
    const siteKey = normalizeSiteKey(rawSiteId)
    return this.withSiteChange(siteKey, (admin) => this.setFreezeLocked(admin, siteKey, readOnly))
  }

  private async setFreezeLocked(admin: PoolClient, siteKey: string, readOnly: boolean) {
    const dbName = dbNameOf(siteKey)
    const dbExists = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName])
    if (!dbExists.rowCount) {
      throw new SiteDbAgentError('NOT_FOUND', `站点数据库 ${siteKey} 不存在`, 404)
    }
    await admin.query(
      `ALTER DATABASE ${quotePgIdent(dbName)} SET default_transaction_read_only = ${readOnly ? 'on' : 'off'}`,
    )
    if (this.vault[siteKey]) {
      this.vault[siteKey] = { ...this.vault[siteKey]!, readOnly }
      this.saveVault()
    }
    await this.evictSitePoolAsync(siteKey)
    if (readOnly) {
      await admin.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [dbName],
      )
    }
    await this.reconnectPgBouncerDb(dbName)
    return { siteId: siteKey, dbName, readOnly }
  }

  async rotateRolePassword(
    rawSiteId: string,
  ): Promise<{ siteId: string; roleName: string; rotatedAt: string }> {
    const siteKey = normalizeSiteKey(rawSiteId)
    return this.withSiteChange(siteKey, (admin) => this.rotateRolePasswordLocked(admin, siteKey))
  }

  private async rotateRolePasswordLocked(admin: PoolClient, siteKey: string) {
    const rec = this.vault[siteKey]
    if (!rec) throw new SiteDbAgentError('NOT_FOUND', `站点数据库 ${siteKey} 不存在`, 404)
    const roleName = roleNameOf(siteKey)
    const nextPassword = generateRolePassword()
    await admin.query(
      `ALTER ROLE ${quotePgIdent(roleName)} WITH PASSWORD ${quotePgLiteral(nextPassword)}`,
    )
    this.vault[siteKey] = { ...rec, password: nextPassword }
    this.saveVault()
    await this.evictSitePoolAsync(siteKey)
    return { siteId: siteKey, roleName, rotatedAt: new Date().toISOString() }
  }

  async query(input: SiteSqlQueryInput): Promise<SiteSqlQueryResult> {
    const siteKey = normalizeSiteKey(input.siteId)
    const { sql, params } = validateSqlInput(input.sql, input.params)
    const timeoutMs = clampTimeout(input.timeoutMs)
    const maxRows = clampMaxRows(input.maxRows)
    const { pool, rec } = this.getOrCreateSitePool(siteKey)
    const readOnly = input.readOnly === true

    if (!readOnly) {
      const isLikelyWrite = !/^\s*(?:SELECT|WITH|EXPLAIN|SHOW)\b/i.test(sql)
      if (isLikelyWrite) {
        if (rec.readOnly) {
          throw new SiteDbAgentError('READ_ONLY', '数据库处于只读迁移状态，禁止写入', 503, '25006')
        }
        await this.ensureDatabaseQuotaAllowsWrite(siteKey, rec.maxBytes)
      }
    }

    const startedAt = Date.now()
    let client: PoolClient | null = null
    const useExplicitTx = readOnly || input.timeoutMs !== undefined
    try {
      client = await pool.connect()
      if (useExplicitTx) {
        await client.query(readOnly ? 'BEGIN TRANSACTION READ ONLY' : 'BEGIN')
        if (input.timeoutMs !== undefined) {
          await client.query("SELECT set_config('statement_timeout', $1, true)", [`${timeoutMs}ms`])
        }
        const res = await client.query(sql, params)
        await client.query('COMMIT')
        return formatQueryResult(res, maxRows, Math.max(0, Date.now() - startedAt))
      }
      const res = await client.query(sql, params)
      return formatQueryResult(res, maxRows, Math.max(0, Date.now() - startedAt))
    } catch (err) {
      if (useExplicitTx && client) {
        try {
          await client.query('ROLLBACK')
        } catch {
          /* ignore rollback failure */
        }
      }
      throw mapPgError(err)
    } finally {
      client?.release()
    }
  }

  async tx(input: SiteSqlTxInput): Promise<SiteSqlTxResult> {
    const siteKey = normalizeSiteKey(input.siteId)
    if (!Array.isArray(input.statements) || input.statements.length === 0) {
      throw new SiteDbAgentError('INVALID_INPUT', 'statements 不能为空数组', 400)
    }
    if (input.statements.length > SITE_DB_MAX_TX_STATEMENTS) {
      throw new SiteDbAgentError(
        'INVALID_INPUT',
        `单次事务最多执行 ${SITE_DB_MAX_TX_STATEMENTS} 条语句`,
        400,
      )
    }
    const validated = input.statements.map((s) => validateSqlInput(s?.sql, s?.params))
    const timeoutMs = clampTimeout(input.timeoutMs)
    const maxRows = clampMaxRows(input.maxRows)
    const { pool, rec } = this.getOrCreateSitePool(siteKey)
    const readOnly = input.readOnly === true
    if (!readOnly) {
      if (rec.readOnly) {
        throw new SiteDbAgentError(
          'READ_ONLY',
          '数据库处于只读迁移状态，禁止写入事务',
          503,
          '25006',
        )
      }
      await this.ensureDatabaseQuotaAllowsWrite(siteKey, rec.maxBytes)
    }

    const startedAt = Date.now()
    let client: PoolClient | null = null
    try {
      client = await pool.connect()
      await client.query(readOnly ? 'BEGIN TRANSACTION READ ONLY' : 'BEGIN')
      await client.query("SELECT set_config('statement_timeout', $1, true)", [`${timeoutMs}ms`])
      const limit = Math.min(validated.length, SITE_DB_MAX_TX_STATEMENTS)
      const results = await runTxStep(client, validated, 0, limit, maxRows, [])
      await client.query('COMMIT')
      return { results, durationMs: Math.max(0, Date.now() - startedAt) }
    } catch (err) {
      if (client) {
        try {
          await client.query('ROLLBACK')
        } catch {
          /* ignore rollback failure */
        }
      }
      throw mapPgError(err)
    } finally {
      client?.release()
    }
  }

  async streamDump(
    rawSiteId: string,
    onStream: (stream: NodeJS.ReadableStream) => Promise<void>,
  ): Promise<void> {
    const siteKey = normalizeSiteKey(rawSiteId)
    const dbName = dbNameOf(siteKey)
    const dbExists = await this.adminPool.query('SELECT 1 FROM pg_database WHERE datname = $1', [
      dbName,
    ])
    if (!dbExists.rowCount) {
      throw new SiteDbAgentError('NOT_FOUND', `站点数据库 ${siteKey} 不存在`, 404)
    }

    const child = spawnSiteDump(this.cfg, dbName)

    let stderrText = ''
    child.stderr?.on('data', (c: Buffer) => {
      if (stderrText.length < 4096) stderrText += c.toString('utf8')
    })

    const exitPromise = new Promise<number>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code) => resolve(code ?? 1))
    })

    try {
      await onStream(child.stdout)
      const code = await exitPromise
      if (code !== 0) {
        throw new SiteDbAgentError(
          'INTERNAL',
          `pg_dump 失败 (exit=${code}): ${stderrText.trim()}`,
          500,
        )
      }
    } catch (err) {
      child.kill('SIGTERM')
      throw err instanceof SiteDbAgentError
        ? err
        : new SiteDbAgentError('INTERNAL', `pg_dump 异常: ${(err as Error)?.message}`, 500)
    }
  }

  async restoreDump(
    rawSiteId: string,
    stream: NodeJS.ReadableStream,
    maxBytes: number,
  ): Promise<{ siteId: string; dbName: string; tableCount: number; sizeBytes: number }> {
    const siteKey = normalizeSiteKey(rawSiteId)
    return this.withSiteChange(siteKey, async (admin) => {
      await this.createDbLocked(admin, { siteId: siteKey })
      return this.restoreInto(admin, siteKey, stream, maxBytes, false)
    })
  }

  async restoreNewDump(rawSiteId: string, stream: NodeJS.ReadableStream, maxBytes: number) {
    const siteKey = normalizeSiteKey(rawSiteId)
    const quota = requireFreshQuota(maxBytes)
    return this.withSiteChange(siteKey, async (admin) => {
      const { created, record } = await this.provisionDb(
        admin,
        { siteId: siteKey, maxBytes: quota },
        true,
      )
      if (!created) throw targetConflict()
      // A failed import stays intact for investigation. Never auto-drop it
      // or expose the new site's credentials to traffic before success.
      const result = await this.restoreInto(admin, siteKey, stream, SITE_DB_MAX_RESTORE_BYTES, true)
      await this.publishRecord(record, true)
      return result
    })
  }

  private launchRestore(dbName: string, fresh: boolean) {
    return spawnSiteRestore(this.cfg, dbName, fresh)
  }

  private async restoreInto(
    admin: PoolClient,
    siteKey: string,
    stream: NodeJS.ReadableStream,
    maxBytes: number,
    fresh: boolean,
  ) {
    const dbName = dbNameOf(siteKey)
    const roleName = roleNameOf(siteKey)
    const child = this.launchRestore(dbName, fresh)

    let stderrText = ''
    child.stdin.on('error', () => {
      /* ignore EPIPE if pg_restore exits early */
    })
    child.stderr?.on('data', (c: Buffer) => {
      if (stderrText.length < 4096) stderrText += c.toString('utf8')
    })

    const exitPromise = new Promise<number>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code) => resolve(code ?? 1))
    })

    let totalBytes = 0
    try {
      for await (const rawChunk of stream) {
        const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk)
        totalBytes += buf.length
        if (totalBytes > maxBytes) {
          child.kill('SIGTERM')
          throw new SiteDbAgentError('PAYLOAD_TOO_LARGE', '导入 dump 超出大小上限', 413)
        }
        if (!child.stdin.write(buf)) {
          await new Promise<void>((resolve) => child.stdin.once('drain', resolve))
        }
      }
      child.stdin.end()
      const code = await exitPromise
      if (code !== 0) {
        throw new SiteDbAgentError(
          'INVALID_INPUT',
          `pg_restore 失败 (exit=${code}): ${stderrText.trim()}`,
          400,
        )
      }
    } catch (err) {
      child.kill('SIGTERM')
      throw err instanceof SiteDbAgentError
        ? err
        : new SiteDbAgentError('INTERNAL', `pg_restore 异常: ${(err as Error)?.message}`, 500)
    }

    // The dump can include both extensions and schema metadata. For a
    // fresh target restore first, then install only missing safe extensions.
    if (fresh) await this.initSchema(dbName, roleName)
    // Reassign restored objects to the isolated site role
    const ownPool = this.adminDatabase(dbName)
    let tableCount = 0
    try {
      const ownClient = await ownPool.connect()
      try {
        await ownClient.query('BEGIN')
        await ownClient.query("SELECT set_config('oc.target_role', $1, true)", [roleName])
        await ownClient.query(REASSIGN_OWNERSHIP_DO_SQL)
        await ownClient.query('COMMIT')
      } catch (err) {
        await ownClient.query('ROLLBACK').catch(() => {})
        throw err
      } finally {
        ownClient.release()
      }
      const cnt = await ownPool.query<{ cnt: string }>(
        "SELECT count(*)::text AS cnt FROM pg_tables WHERE schemaname = 'public'",
      )
      tableCount = Number(cnt.rows[0]?.cnt || 0)
    } finally {
      await ownPool.end()
    }

    const sizeRes = await admin.query<{ size_bytes: string }>(
      'SELECT pg_database_size($1)::text AS size_bytes',
      [dbName],
    )
    return {
      siteId: siteKey,
      dbName,
      tableCount,
      sizeBytes: Number(sizeRes.rows[0]?.size_bytes || 0),
    }
  }

  async triggerBackup(): Promise<NodeBackupStatus> {
    if (!existsSync(this.backupScriptPath)) {
      throw new SiteDbAgentError('NOT_FOUND', `备份脚本不存在: ${this.backupScriptPath}`, 404)
    }
    try {
      await execFileAsync(this.backupScriptPath, [], { timeout: 600_000 })
    } catch (err) {
      const msg = (err as Error)?.message || '备份脚本执行失败'
      throw new SiteDbAgentError('INTERNAL', `备份失败: ${msg}`, 500)
    }
    const status = readBackupStatus(this.backupStatusPath)
    if (!status) {
      throw new SiteDbAgentError('INTERNAL', '备份完成但未生成 backup-status.json', 500)
    }
    return status
  }

  async close(): Promise<void> {
    const pools = [...this.sitePools.values()]
    this.sitePools.clear()
    await Promise.allSettled([this.adminPool.end(), ...pools.map((p) => p.end())])
  }
}
