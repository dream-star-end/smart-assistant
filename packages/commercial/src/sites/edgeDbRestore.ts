import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, lstat, mkdir, open, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { runInSiteSandbox, sharedSandboxAdmission } from './edgeSandbox.js'
import {
  SITE_DB_BACKUP_TIMEOUT_MS,
  SITE_DB_MAX_BACKUP_BYTES,
  SITE_DB_MAX_DATA_BYTES,
  SITE_DB_MAX_PAGE_COUNT,
  SQLITE_HEADER_MAGIC,
  SQLITE_MIN_VALID_BYTES,
  type SiteDbRestoreResult,
} from './edgeSharedTypes.js'
import { SitesError } from './types.js'

const SITE_DB_SIDE_FILES = ['site.db', 'site.db-wal', 'site.db-shm', 'site.db-journal'] as const
const SITE_DB_AUX_SUFFIXES = ['-wal', '-shm', '-journal'] as const

export function assertValidSqliteBackupBuffer(
  rawBuf: Buffer,
  maxBackupBytes = SITE_DB_MAX_BACKUP_BYTES,
): void {
  if (!Buffer.isBuffer(rawBuf) || rawBuf.length < SQLITE_MIN_VALID_BYTES) {
    throw new SitesError('INVALID_INPUT', '无效的 SQLite 备份文件（文件为空或文件头不完整）', 400)
  }
  if (rawBuf.length > maxBackupBytes) {
    const limitMiB = Math.max(1, Math.round(maxBackupBytes / (1024 * 1024)))
    throw new SitesError('INVALID_INPUT', `站点数据库备份超出 ${limitMiB} MiB 大小限制`, 413)
  }
  if (!SQLITE_HEADER_MAGIC.equals(rawBuf.subarray(0, SQLITE_HEADER_MAGIC.length))) {
    throw new SitesError(
      'INVALID_INPUT',
      '文件头魔数校验失败：仅支持标准 SQLite 3 (.sqlite / .db) 数据库备份文件',
      400,
    )
  }
}

async function assertNoSymlinkDbEntries(siteDataReal: string): Promise<void> {
  for (const name of SITE_DB_SIDE_FILES) {
    const full = join(siteDataReal, name)
    let st: Awaited<ReturnType<typeof lstat>>
    try {
      st = await lstat(full)
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') continue
      throw err
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new SitesError('INVALID_INPUT', '拒绝通过符号链接或非法路径覆盖站点数据库', 400)
    }
  }
}

async function resolveSafeSiteDataDir(siteDir: string): Promise<{ siteDirReal: string; siteDataReal: string }> {
  let dirSt: Awaited<ReturnType<typeof lstat>>
  try {
    dirSt = await lstat(siteDir)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      throw new SitesError('SITE_NOT_FOUND', 'site missing on edge', 404)
    }
    throw err
  }
  if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
    throw new SitesError('INVALID_INPUT', '站点目录异常（拒绝符号链接）', 400)
  }
  const siteDirReal = await realpath(siteDir)
  const siteDataDir = join(siteDirReal, 'data')
  try {
    const dataSt = await lstat(siteDataDir)
    if (dataSt.isSymbolicLink() || !dataSt.isDirectory()) {
      throw new SitesError('INVALID_INPUT', '站点数据目录异常（拒绝符号链接）', 400)
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
    await mkdir(siteDataDir, { recursive: true, mode: 0o777 })
    await chmod(siteDataDir, 0o777)
  }
  const siteDataReal = await realpath(siteDataDir)
  if (siteDataReal !== join(siteDirReal, 'data') || !siteDataReal.startsWith(siteDirReal + sep)) {
    throw new SitesError('INVALID_INPUT', '站点数据目录路径校验失败', 400)
  }
  await assertNoSymlinkDbEntries(siteDataReal)
  return { siteDirReal, siteDataReal }
}

async function verifyAndChmodStagedSqlite(
  stagedPath: string,
  maxBackupBytes: number,
): Promise<number> {
  const st = await lstat(stagedPath)
  if (st.isSymbolicLink() || !st.isFile() || st.size < SQLITE_MIN_VALID_BYTES || st.size > maxBackupBytes) {
    throw new SitesError('INTERNAL', '恢复导出文件状态校验失败', 500)
  }
  const handle = await open(stagedPath, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const hdr = Buffer.alloc(SQLITE_HEADER_MAGIC.length)
    const { bytesRead } = await handle.read(hdr, 0, hdr.length, 0)
    if (bytesRead !== hdr.length || !SQLITE_HEADER_MAGIC.equals(hdr)) {
      throw new SitesError('INTERNAL', '恢复导出文件头校验失败', 500)
    }
    await handle.chmod(0o640)
  } finally {
    await handle.close()
  }
  return st.size
}

/**
 * Validates and atomically restores a site's SQLite database from an uploaded `.sqlite`/`.db` buffer.
 * Must be invoked under the site's `withSlugLock(slug, ...)`.
 */
export async function restoreSiteDbBuffer(
  siteDir: string,
  rawBuf: Buffer,
  slug = 'site',
  opts?: { maxBackupBytes?: number; maxDataBytes?: number; maxPageCount?: number; drainTimeoutMs?: number },
): Promise<SiteDbRestoreResult> {
  const maxBackupBytes = opts?.maxBackupBytes ?? SITE_DB_MAX_BACKUP_BYTES
  const maxDataBytes = Math.min(maxBackupBytes, opts?.maxDataBytes ?? SITE_DB_MAX_DATA_BYTES)
  const maxPageCount = opts?.maxPageCount ?? SITE_DB_MAX_PAGE_COUNT
  assertValidSqliteBackupBuffer(rawBuf, maxBackupBytes)

  const { siteDirReal, siteDataReal } = await resolveSafeSiteDataDir(siteDir)
  const stageDir = join(siteDirReal, `.db-restore-${randomBytes(8).toString('hex')}`)
  await mkdir(stageDir, { mode: 0o777 })
  await chmod(stageDir, 0o777)

  try {
    const uploadPath = join(stageDir, 'upload.sqlite')
    await writeFile(uploadPath, rawBuf, { mode: 0o644 })

    const sandboxOut = (await runInSiteSandbox({
      slug,
      mode: 'db-restore',
      siteDataDir: stageDir,
      timeoutMs: SITE_DB_BACKUP_TIMEOUT_MS,
      maxResponseBytes: 64 * 1024,
      initPayload: { maxBackupBytes, maxDataBytes, maxPageCount },
    })) as SiteDbRestoreResult

    if (!sandboxOut || sandboxOut.ok !== true) {
      throw new SitesError('INTERNAL', 'SQLite 沙箱恢复校验返回异常结果', 500)
    }

    const stagedCleanPath = join(stageDir, 'site.db')
    const verifiedSize = await verifyAndChmodStagedSqlite(stagedCleanPath, maxDataBytes)

    // Pause new sandboxes for this site and wait for all in-flight sandboxes (and their
    // cleanupSiteDataExtras finalizers) to finish before swapping site.db atomically.
    // Rename first so a rename failure leaves both the existing site.db and its WAL intact.
    await sharedSandboxAdmission.runExclusiveForSite(
      slug,
      async () => {
        await assertNoSymlinkDbEntries(siteDataReal)
        await rename(stagedCleanPath, join(siteDataReal, 'site.db'))
        for (const suf of SITE_DB_AUX_SUFFIXES) {
          await rm(join(siteDataReal, `site.db${suf}`), { force: true })
        }
      },
      opts?.drainTimeoutMs,
    )

    return {
      ok: true,
      sizeBytes: verifiedSize,
      pageCount: Number(sandboxOut.pageCount || 0),
      tableCount: Number(sandboxOut.tableCount || 0),
    }
  } catch (err) {
    if (err instanceof SitesError) throw err
    const msg = err instanceof Error ? err.message : String(err)
    if (msg === 'DB_TIMEOUT') {
      throw new SitesError('API_TIMEOUT', '数据库备份恢复校验超时（已中止）', 504, true)
    }
    throw new SitesError('INTERNAL', `SQLite 备份恢复失败: ${msg}`, 500)
  } finally {
    await rm(stageDir, { recursive: true, force: true }).catch(() => undefined)
  }
}
