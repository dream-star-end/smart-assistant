import { mkdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import {
  SANDBOX_DEFAULT_DB_TIMEOUT_MS,
  assertReadOnlySiteSql,
  assertSafeSiteSql,
  cleanupSiteDataExtras,
  resolveBetterSqliteModulePath,
  runInSiteSandbox,
} from './edgeSandbox.js'
import type { EnhancedSiteDbQueryResponse } from './edgeSharedTypes.js'
import type { SiteDbInspectResponse, SiteDbQueryResponse } from './types.js'
import { SitesError } from './types.js'

const MAX_INSPECT_LIMIT = 200
const MAX_DB_IPC_OUTPUT_BYTES = 1024 * 1024

export {
  assertReadOnlySiteSql,
  assertSafeSiteSql,
  cleanupSiteDataExtras,
  resolveBetterSqliteModulePath,
}

export function siteDbPathOf(siteDir: string): string {
  return join(siteDir, 'data', 'site.db')
}

async function getFileSizeIfExists(filePath: string): Promise<number | null> {
  try {
    return (await stat(filePath)).size
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    throw err
  }
}

export async function inspectSiteDatabase(
  siteDir: string,
  requestedTable?: string,
  requestedLimit = 100,
  slug = 'site',
): Promise<SiteDbInspectResponse> {
  const siteDataDir = join(siteDir, 'data')
  const dbPath = siteDbPathOf(siteDir)
  const sizeBytes = await getFileSizeIfExists(dbPath)
  if (sizeBytes === null) {
    return {
      connected: true,
      hasDatabaseFile: false,
      sizeBytes: 0,
      tables: [],
      selectedTable: null,
      columns: [],
      rows: [],
      truncated: false,
    }
  }
  const limit = Math.max(1, Math.min(MAX_INSPECT_LIMIT, Math.trunc(requestedLimit || 100)))
  try {
    const out = await runInSiteSandbox({
      slug,
      mode: 'db-inspect',
      siteDataDir,
      timeoutMs: SANDBOX_DEFAULT_DB_TIMEOUT_MS,
      maxResponseBytes: MAX_DB_IPC_OUTPUT_BYTES,
      initPayload: {
        table: requestedTable ?? null,
        limit,
        sizeBytes,
      },
    })
    return out as SiteDbInspectResponse
  } catch (err) {
    if (err instanceof SitesError) throw err
    const msg = (err as Error)?.message || 'SQLite 查询失败'
    if (msg === 'DB_TIMEOUT') {
      throw new SitesError('API_TIMEOUT', '数据库检查超时（已中止）', 504, true)
    }
    throw new SitesError('INVALID_INPUT', `SQLite 读取失败: ${msg}`, 400)
  }
}

export async function executeSiteSql(
  siteDir: string,
  sql: string,
  params: unknown[] = [],
  slug = 'site',
  opts?: { readOnly?: boolean; limit?: number },
): Promise<EnhancedSiteDbQueryResponse> {
  const readOnly = Boolean(opts?.readOnly)
  if (readOnly) {
    assertReadOnlySiteSql(sql)
  } else {
    assertSafeSiteSql(sql)
  }
  const siteDataDir = join(siteDir, 'data')
  const dbPath = siteDbPathOf(siteDir)
  if (readOnly && (await getFileSizeIfExists(dbPath)) === null) {
    throw new SitesError('SITE_NOT_FOUND', '站点尚未创建数据库文件', 404)
  }
  if (!readOnly) {
    await mkdir(siteDataDir, { recursive: true })
  }
  const startedAt = Date.now()
  try {
    const out = (await runInSiteSandbox({
      slug,
      mode: 'db-sql',
      siteDataDir,
      readOnlyDb: readOnly,
      timeoutMs: SANDBOX_DEFAULT_DB_TIMEOUT_MS,
      maxResponseBytes: MAX_DB_IPC_OUTPUT_BYTES,
      initPayload: {
        sql,
        params,
        readOnly,
        ...(typeof opts?.limit === 'number' && Number.isFinite(opts.limit)
          ? { limit: Math.max(1, Math.min(500, Math.trunc(opts.limit))) }
          : {}),
      },
    })) as SiteDbQueryResponse & { rowCount?: number }
    const durationMs = Math.max(0, Date.now() - startedAt)
    const rows = Array.isArray(out.rows) ? out.rows : []
    return {
      columns: Array.isArray(out.columns) ? out.columns : [],
      rows,
      rowCount: typeof out.rowCount === 'number' ? out.rowCount : rows.length,
      changes: Number(out.changes || 0),
      lastInsertRowid: out.lastInsertRowid ?? null,
      truncated: Boolean(out.truncated),
      durationMs,
    }
  } catch (err) {
    if (err instanceof SitesError) throw err
    const msg = (err as Error)?.message || 'SQLite 执行失败'
    if (msg === 'DB_TIMEOUT') {
      throw new SitesError('API_TIMEOUT', 'SQL 执行超时（已中止）', 504, true)
    }
    throw new SitesError('INVALID_INPUT', `SQLite 执行失败: ${msg}`, 400)
  }
}
