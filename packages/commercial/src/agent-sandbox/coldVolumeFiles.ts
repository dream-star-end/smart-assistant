/**
 * Cold user Docker volume files — CAS archival & on-demand 404 rehydration.
 *
 * When aged files under a user's Docker volume (`generated/`, `uploads/`, `workspace/`)
 * are offloaded to S3/R2-compatible CAS (e.g. Google Drive via rclone S3 gateway) and
 * unlinked locally, Master intercepts container `404` responses in `containerFileProxy`
 * and `containerOfficePreviewProxy`, atomically restores the verified regular file back
 * into `/var/lib/docker/volumes/oc-<channel>-data-u<uid>/_data/<relPath>` (chown 1000:1000),
 * and retries the container request once.
 *
 * Security invariants:
 * - Zero symlinks created or traversed: every path segment from `<volumeDataDir>` down
 *   to the final file is verified with `lstat`, and temp writes use `O_CREAT|O_EXCL|O_NOFOLLOW`.
 * - Strict allowlist: only `generated/`, `uploads/`, and `workspace/` relative paths are
 *   accepted; `..`, `.`, null bytes, and backslashes are rejected before any I/O.
 * - Mandatory SHA-256 + byte-length verification on both archive read-back and rehydration.
 * - No zombie resurrection: only rows in `state = 'archived'` are auto-rehydrated; once
 *   restored, rows transition to `state = 'rehydrated'`.
 */

import { createHash, randomUUID } from 'node:crypto'
import { constants as fsConstants, type Stats } from 'node:fs'
import { chown, link, lstat, mkdir, open, realpath, unlink } from 'node:fs/promises'
import * as path from 'node:path'
import type { QueryResult } from 'pg'
import {
  R2CasBlobStore,
  type R2CasBlobStoreConfig,
  type R2CasBlobStoreOptions,
} from '../db/sessions/r2CasBlobStore.js'
import {
  type TapeColdBlobStore,
  createLocalCasTapeColdBlobStore,
  readLocalCasObjectBySha256,
} from '../db/tapePayloadCodec.js'
import { v3VolumeNameFor } from './v3supervisor.js'
import {
  GCS_REF_PREFIX,
  type GcsVersion,
  isGeneratedRef,
  readGeneratedColdKey,
  readSealedGenerated,
  SEALED_GENERATED_PREFIX,
} from './coldGeneratedStore.js'

export const CONTAINER_OPENCLAUDE_HOME = '/home/agent/.openclaude'
export const DEFAULT_VOLUME_BASE_DIR = '/var/lib/docker/volumes'
export const DEFAULT_CONTAINER_FILE_UID = 1000
export const DEFAULT_CONTAINER_FILE_GID = 1000
export const DEFAULT_COLD_FILE_MAX_BYTES = 512 * 1024 * 1024 // limit-registered: commercial.cold_volume_files.max_blob_bytes
export const DEFAULT_COLD_FILE_FETCH_TIMEOUT_MS = 120_000 // limit-registered: commercial.cold_volume_files.fetch_timeout_ms
export const COLD_ARCHIVE_MANIFEST_FILENAME = '.cold-archive-manifest.jsonl'

const ALLOWED_COLD_VOLUME_PREFIXES = ['generated/', 'uploads/', 'workspace/'] as const
const SHA256_HEX_RE = /^[0-9a-f]{64}$/
const MAX_REL_PATH_LEN = 1024 // limit-registered: commercial.cold_volume_files.max_rel_path_len
const MAX_REL_PATH_SEGMENTS = 32 // limit-registered: commercial.cold_volume_files.max_rel_path_segments
const DEFAULT_R2_REGION = 'auto'

export interface ColdPhysicalObjectOptions {
  /** Optional deterministic 64-hex logical object key (HMAC of context) for dedup/idempotent naming. */
  readonly objectKey?: string
}

export interface ColdVolumeFileBlobStore extends TapeColdBlobStore {
  storePhysicalObject(
    bytes: Uint8Array,
    opts?: ColdPhysicalObjectOptions,
  ): Promise<{
    readonly sha256: string
    readonly sizeBytes: number
    readonly storageUri: string
  }>
  readGcsGeneration?(
    version: GcsVersion,
    expectedBytes: number,
    opts?: ColdPhysicalObjectOptions,
  ): Promise<Buffer>
  verifyTargetPhysicalObject?(
    sha256: string,
    opts?: ColdPhysicalObjectOptions,
  ): Promise<Buffer | null>
}

export interface ColdVolumeFilePool {
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<Pick<QueryResult<T>, 'rows' | 'rowCount'>>
}

export interface ColdVolumeFileLogger {
  info?(msg: string, meta?: Record<string, unknown>): void
  warn?(msg: string, meta?: Record<string, unknown>): void
}

export type ColdVolumeFileState = 'backed_up' | 'archived' | 'rehydrated'

export interface ColdVolumeFileRecord {
  readonly userId: string
  readonly relPath: string
  readonly sha256: string
  readonly sizeBytes: number
  readonly origMtimeMs: number
  readonly coldBlobRef: string
  readonly state: ColdVolumeFileState
}

export type ColdRehydrateOutcome =
  | { readonly status: 'rehydrated'; readonly relPath: string; readonly sizeBytes: number }
  | { readonly status: 'already_present'; readonly relPath: string }
  | { readonly status: 'miss' }
  | { readonly status: 'volume_missing'; readonly relPath: string }
  | { readonly status: 'blob_missing'; readonly relPath: string }
  | { readonly status: 'transient_error'; readonly relPath: string }
  | { readonly status: 'integrity_error'; readonly relPath: string }
  | { readonly status: 'security_rejected'; readonly relPath: string; readonly reason: string }

const transferCode = /^(?:RCLONE_(?:EXIT_\d{1,3}|TIMEOUT|IO)|UND_ERR_(?:CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT|SOCKET)|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ECONNABORTED|EPIPE|EAI_AGAIN|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|EIO|TIMEOUT|NETWORK|RATE_LIMIT)$/

// Never pass through raw transport errors (URLs, stderr, SQL and key paths).
export function coldErrorCode(error: unknown): string {
  const e = error as {
    code?: unknown; name?: string; message?: string; status?: number; statusCode?: number
    cause?: { code?: unknown }
  }
  const code = e?.code ?? e?.cause?.code
  if (typeof code === 'string' && (transferCode.test(code) ||
    /^(?:ENOENT|EACCES|ENOSPC|EEXIST|EPERM|ERR_INVALID_URL|\d{5})$/.test(code))) return code
  const message = typeof e?.message === 'string' ? e.message : ''
  const http = e?.status ?? e?.statusCode ?? /\bHTTP (\d{3})\b/i.exec(message)?.[1] ?? code
  if ((typeof http === 'number' || typeof http === 'string') && /^[45]\d{2}$/.test(String(http)))
    return `HTTP_${http}`
  if (/authentication failed/i.test(message)) return 'AUTHENTICATION_FAILED'
  if (/mismatch|integrity failure/i.test(message)) return 'DIGEST_MISMATCH'
  if (/^Invalid (?:sealed file reference|cold object )/.test(message)) return 'INVALID_ENVELOPE'
  if (/^Cold key /.test(message)) return 'INVALID_KEY_FILE'
  if (e?.name === 'AbortError' || e?.name === 'TimeoutError' || /timeout|timed out/i.test(message)) return 'TIMEOUT'
  if (/rate limit|too many requests|throttl/i.test(message)) return 'RATE_LIMIT'
  if (/rclone|Drive (?:transfer|stream)/i.test(message)) return 'RCLONE_IO'
  if (/network|fetch failed|socket hang up|temporarily unavailable|connection reset/i.test(message)) return 'NETWORK'
  if (error instanceof SyntaxError) return 'INVALID_JSON'
  return 'COLD_STORAGE_ERROR'
}

export function coldProxyFailure(status: ColdRehydrateOutcome['status']) {
  if (status === 'transient_error')
    return { status: 503, code: 'COLD_STORAGE_UNAVAILABLE', message: '文件恢复服务暂不可用，请稍后重试。' }
  if (status === 'integrity_error')
    return { status: 500, code: 'COLD_INTEGRITY_ERROR', message: '文件恢复校验失败，请联系管理员。' }
}

export interface ColdVolumeFileRehydrator {
  /** Internal container RPC. No legacy blobs or non-generated paths. */
  recallArchivedGenerated?(args: {
    readonly uid: bigint | number
    readonly containerPath: string
  }): Promise<ColdRehydrateOutcome>
  rehydrateForProxyUrl(args: {
    readonly uid: bigint | number
    readonly reqUrl: URL
    readonly log?: ColdVolumeFileLogger
  }): Promise<ColdRehydrateOutcome>
  rehydrateForContainerPath(args: {
    readonly uid: bigint | number
    readonly containerPath: string
    readonly log?: ColdVolumeFileLogger
  }): Promise<ColdRehydrateOutcome>
}

export interface CreateColdVolumeFileRehydratorOptions {
  readonly gcsStore?: ColdVolumeFileBlobStore | null
  readonly readSealKey?: () => Promise<Buffer>
  readonly pool: ColdVolumeFilePool
  readonly store: ColdVolumeFileBlobStore
  readonly volumeDataDirForUid?: (uid: number) => string
  readonly targetUid?: number
  readonly targetGid?: number
}

function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

function isErrno(err: unknown, code: string): boolean {
  return typeof err === 'object' && err !== null && (err as NodeJS.ErrnoException).code === code
}

async function bestEffortChown(targetPath: string, uid: number, gid: number): Promise<void> {
  try {
    await chown(targetPath, uid, gid)
  } catch (err) {
    if (!isErrno(err, 'EPERM') && !isErrno(err, 'EINVAL') && !isErrno(err, 'ENOSYS')) {
      throw err
    }
  }
}

/**
 * Normalize and validate a relative path inside a user's Docker volume `_data/`.
 * Accepts only `generated/...`, `uploads/...`, or `workspace/...` with zero traversal.
 */
export function normalizeColdVolumeRelPath(rawRelPath: string): string | null {
  if (!rawRelPath || rawRelPath.length > MAX_REL_PATH_LEN) return null
  if (rawRelPath.includes('\0') || rawRelPath.includes('\\')) return null
  if (rawRelPath.startsWith('/') || rawRelPath.endsWith('/')) return null

  const rawSegments = rawRelPath.split('/')
  if (rawSegments.length < 2 || rawSegments.length > MAX_REL_PATH_SEGMENTS) return null
  for (const seg of rawSegments) {
    if (!seg || seg === '.' || seg === '..') return null
  }
  const normalized = rawSegments.join('/')
  if (!ALLOWED_COLD_VOLUME_PREFIXES.some((prefix) => normalized.startsWith(prefix))) {
    return null
  }
  return normalized
}

/**
 * Extract a validated volume-relative path from an in-container path such as
 * `/home/agent/.openclaude/generated/report.pdf`.
 */
export function extractColdVolumeRelPathFromContainerPath(containerPath: string): string | null {
  if (!containerPath || containerPath.length > MAX_REL_PATH_LEN + 64) return null
  if (containerPath.includes('\0') || containerPath.includes('\\')) return null
  const prefix = `${CONTAINER_OPENCLAUDE_HOME}/`
  if (!containerPath.startsWith(prefix)) return null
  // Reject any raw `..` segment before normalization so callers cannot smuggle escapes.
  const rawTail = containerPath.slice(prefix.length)
  if (rawTail.split('/').some((seg) => seg === '..' || seg === '.')) return null
  const collapsed = path.posix.normalize(containerPath)
  if (!collapsed.startsWith(prefix)) return null
  return normalizeColdVolumeRelPath(collapsed.slice(prefix.length))
}

/**
 * Derive ordered candidate volume-relative paths for `/api/media/<encodedName>`.
 * Matches container `handleMediaGet` priority: `uploads/` first, then `generated/`.
 */
export function extractColdVolumeMediaCandidates(
  reqPathname: string,
): readonly [string, string] | null {
  const prefix = '/api/media/'
  if (!reqPathname.startsWith(prefix)) return null
  const rawEncoded = reqPathname.slice(prefix.length)
  if (!rawEncoded) return null
  let decoded: string
  try {
    decoded = decodeURIComponent(rawEncoded)
  } catch {
    return null
  }
  if (!decoded || decoded.includes('\0') || decoded.includes('\\')) return null
  if (decoded.startsWith('/') || decoded.endsWith('/')) return null
  const segments = decoded.split('/')
  if (segments.length === 0 || segments.length > MAX_REL_PATH_SEGMENTS - 1) return null
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return null
  }
  const safeName = segments.join('/')
  const uploadsRel = normalizeColdVolumeRelPath(`uploads/${safeName}`)
  const generatedRel = normalizeColdVolumeRelPath(`generated/${safeName}`)
  if (!uploadsRel || !generatedRel) return null
  return [uploadsRel, generatedRel]
}

export function resolveColdVolumeCandidatesForProxyUrl(reqUrl: URL): readonly string[] | null {
  if (reqUrl.pathname === '/api/file') {
    const rawPath = reqUrl.searchParams.get('path')
    if (!rawPath) return null
    const rel = extractColdVolumeRelPathFromContainerPath(rawPath)
    return rel ? [rel] : null
  }
  if (reqUrl.pathname.startsWith('/api/media/')) {
    return extractColdVolumeMediaCandidates(reqUrl.pathname)
  }
  return null
}

export function defaultVolumeDataDirForUid(
  uid: number,
  volumeBaseDir = DEFAULT_VOLUME_BASE_DIR,
): string {
  return path.join(volumeBaseDir, v3VolumeNameFor(uid), '_data')
}

export function resolveColdVolumeFileR2ConfigFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): R2CasBlobStoreConfig | null {
  const endpoint = env.COMMERCIAL_FILE_COLD_R2_ENDPOINT?.trim()
  const bucket = env.COMMERCIAL_FILE_COLD_R2_BUCKET?.trim()
  const accessKeyId = env.COMMERCIAL_FILE_COLD_R2_ACCESS_KEY_ID?.trim()
  const secretAccessKey = env.COMMERCIAL_FILE_COLD_R2_SECRET_ACCESS_KEY?.trim()
  const anyConfigured = Boolean(endpoint || bucket || accessKeyId || secretAccessKey)
  if (!anyConfigured) return null

  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
    throw new Error(
      '[coldVolumeFiles] incomplete COMMERCIAL_FILE_COLD_R2_* configuration: ENDPOINT, BUCKET, ACCESS_KEY_ID, and SECRET_ACCESS_KEY are all required',
    )
  }

  const region = env.COMMERCIAL_FILE_COLD_R2_REGION?.trim() || DEFAULT_R2_REGION
  const prefix = env.COMMERCIAL_FILE_COLD_R2_PREFIX?.trim()
  const localFallbackDir = env.COMMERCIAL_FILE_COLD_CAS_DIR?.trim()
  return {
    endpoint,
    bucket,
    accessKeyId,
    secretAccessKey,
    region,
    ...(prefix ? { prefix } : {}),
    ...(localFallbackDir ? { localFallbackDir } : {}),
  }
}

export function createColdVolumeFileBlobStoreFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  overrides?: Pick<
    R2CasBlobStoreOptions,
    'fetchFn' | 'now' | 'maxBlobBytes' | 'localFallbackDir' | 'localFallbackReader'
  >,
): ColdVolumeFileBlobStore | null {
  const r2Cfg = resolveColdVolumeFileR2ConfigFromEnv(env)
  const localCasDir = env.COMMERCIAL_FILE_COLD_CAS_DIR?.trim()
  if (r2Cfg) {
    const baseFetch = overrides?.fetchFn ?? globalThis.fetch
    const timedFetch: typeof globalThis.fetch = overrides?.fetchFn
      ? baseFetch
      : (input, init) => {
          if (init?.signal) return baseFetch(input, init)
          return baseFetch(input, {
            ...init,
            signal: AbortSignal.timeout(DEFAULT_COLD_FILE_FETCH_TIMEOUT_MS),
          })
        }
    return new R2CasBlobStore({
      ...r2Cfg,
      maxBlobBytes: overrides?.maxBlobBytes ?? DEFAULT_COLD_FILE_MAX_BYTES,
      ...(localCasDir
        ? {
            localFallbackDir: localCasDir,
            localFallbackReader: async (sha256: string) =>
              readLocalCasObjectBySha256(localCasDir, sha256),
          }
        : {}),
      ...overrides,
      fetchFn: timedFetch,
    })
  }
  if (localCasDir) {
    const localStore = createLocalCasTapeColdBlobStore(localCasDir)
    return {
      ...localStore,
      verifyTargetPhysicalObject: (sha256) => localStore.readPhysicalObject(sha256),
    }
  }
  return null
}

/**
 * Walk every directory segment under `volumeDataDir` without following symlinks,
 * optionally creating missing intermediate directories with container uid:gid ownership.
 */
async function ensureSafeParentDir(args: {
  readonly volumeDataDir: string
  readonly parentSegments: readonly string[]
  readonly createMissing: boolean
  readonly targetUid: number
  readonly targetGid: number
}): Promise<{ ok: true; realVolumeDataDir: string; parentDir: string } | { ok: false; code: 'volume_missing' | 'symlink_forbidden' }> {
  let rootStat: Stats
  try {
    rootStat = await lstat(args.volumeDataDir)
  } catch (err) {
    if (isErrno(err, 'ENOENT')) return { ok: false, code: 'volume_missing' }
    throw err
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { ok: false, code: 'symlink_forbidden' }
  }
  const realVolumeDataDir = await realpath(args.volumeDataDir)
  let current = realVolumeDataDir

  for (let i = 0; i < args.parentSegments.length; i += 1) {
    const seg = args.parentSegments[i]!
    const next = path.join(current, seg)
    let st: Stats | null = null
    try {
      // sast-ignore: SEC-SAST-UNBOUNDED-LOOP-AWAIT -- parentSegments is strictly capped at MAX_REL_PATH_SEGMENTS (32).
      st = await lstat(next)
    } catch (err) {
      if (!isErrno(err, 'ENOENT')) throw err
    }
    if (!st) {
      if (!args.createMissing) return { ok: false, code: 'volume_missing' }
      try {
        // sast-ignore: SEC-SAST-UNBOUNDED-LOOP-AWAIT -- parentSegments is strictly capped at MAX_REL_PATH_SEGMENTS (32).
        await mkdir(next, { mode: 0o755 })
        // sast-ignore: SEC-SAST-UNBOUNDED-LOOP-AWAIT -- parentSegments is strictly capped at MAX_REL_PATH_SEGMENTS (32).
        await bestEffortChown(next, args.targetUid, args.targetGid)
      } catch (err) {
        if (!isErrno(err, 'EEXIST')) throw err
      }
      // sast-ignore: SEC-SAST-UNBOUNDED-LOOP-AWAIT -- parentSegments is strictly capped at MAX_REL_PATH_SEGMENTS (32).
      st = await lstat(next)
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return { ok: false, code: 'symlink_forbidden' }
    }
    current = next
  }

  const realParent = await realpath(current)
  if (realParent !== realVolumeDataDir && !realParent.startsWith(`${realVolumeDataDir}/`)) {
    return { ok: false, code: 'symlink_forbidden' }
  }
  return { ok: true, realVolumeDataDir, parentDir: realParent }
}

interface ColdFileDbRow extends Record<string, unknown> {
  readonly rel_path: string
  readonly sha256: string
  readonly size_bytes: string | number
  readonly orig_mtime_ms: string | number
  readonly cold_blob_ref: string
}

async function lookupArchivedColdFile(
  pool: ColdVolumeFilePool,
  uidStr: string,
  candidates: readonly string[],
): Promise<ColdFileDbRow | null> {
  const res = await pool.query<ColdFileDbRow>(
    `SELECT rel_path, sha256, size_bytes, orig_mtime_ms, cold_blob_ref
       FROM cold_volume_files
      WHERE user_id = $1::bigint
        AND state = 'archived'
        AND rel_path = ANY($2::text[])
      ORDER BY array_position($2::text[], rel_path) ASC
      LIMIT 1`,
    [uidStr, [...candidates]],
  )
  return res.rows[0] ?? null
}

async function markColdFileRehydratedBestEffort(
  pool: ColdVolumeFilePool,
  uidStr: string,
  relPath: string,
  ref: string,
  log?: ColdVolumeFileLogger,
): Promise<void> {
  try {
    await pool.query(
      `UPDATE cold_volume_files
          SET state = 'rehydrated',
              rehydrated_at = now()
        WHERE user_id = $1::bigint
          AND rel_path = $2
          AND state = 'archived'
          AND cold_blob_ref = $3`,
      [uidStr, relPath, ref],
    )
  } catch (err) {
    log?.warn?.('cold_volume_file_mark_rehydrated_failed', {
      uid: uidStr,
      relPath,
      code: coldErrorCode(err),
    })
  }
}

export function createColdVolumeFileRehydrator(
  opts: CreateColdVolumeFileRehydratorOptions,
): ColdVolumeFileRehydrator {
  const volumeDataDirForUid = opts.volumeDataDirForUid ?? defaultVolumeDataDirForUid
  const targetUid = opts.targetUid ?? DEFAULT_CONTAINER_FILE_UID
  const targetGid = opts.targetGid ?? DEFAULT_CONTAINER_FILE_GID
  const inflight = new Map<string, Promise<ColdRehydrateOutcome>>()

  async function rehydrateRow(
    uidNum: number,
    uidStr: string,
    row: ColdFileDbRow,
    log?: ColdVolumeFileLogger,
  ): Promise<ColdRehydrateOutcome> {
    const relPath = normalizeColdVolumeRelPath(row.rel_path)
    if (!relPath) {
      return { status: 'security_rejected', relPath: row.rel_path, reason: 'INVALID_REL_PATH' }
    }
    if (!SHA256_HEX_RE.test(row.sha256)) {
      log?.warn?.('cold_volume_file_invalid_metadata', { uid: uidStr, relPath, code: 'INVALID_SHA256' })
      return { status: 'integrity_error', relPath }
    }
    const expectedSize = Number(row.size_bytes)
    if (!Number.isSafeInteger(expectedSize) || expectedSize < 0) {
      log?.warn?.('cold_volume_file_invalid_metadata', { uid: uidStr, relPath, code: 'INVALID_SIZE' })
      return { status: 'integrity_error', relPath }
    }

    const startedAt = Date.now()
    const segments = relPath.split('/')
    const fileName = segments[segments.length - 1]!
    const parentSegments = segments.slice(0, -1)
    const volumeDataDir = volumeDataDirForUid(uidNum)

    const parentCheck = await ensureSafeParentDir({
      volumeDataDir,
      parentSegments,
      createMissing: true,
      targetUid,
      targetGid,
    })
    if (!parentCheck.ok) {
      if (parentCheck.code === 'volume_missing') {
        log?.warn?.('cold_volume_file_rehydrate_volume_missing', { uid: uidStr, relPath, code: 'VOLUME_MISSING' })
        return { status: 'volume_missing', relPath }
      }
      log?.warn?.('cold_volume_file_rehydrate_symlink_rejected', { uid: uidStr, relPath, code: 'SYMLINK_FORBIDDEN' })
      return { status: 'security_rejected', relPath, reason: 'COLD_REHYDRATE_SYMLINK_FORBIDDEN' }
    }

    const targetPath = path.join(parentCheck.parentDir, fileName)
    let existingStat: Stats | null = null
    try {
      existingStat = await lstat(targetPath)
    } catch (err) {
      if (!isErrno(err, 'ENOENT')) throw err
    }
    if (existingStat) {
      if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
        log?.warn?.('cold_volume_file_rehydrate_target_symlink_rejected', { uid: uidStr, relPath, code: 'SYMLINK_FORBIDDEN' })
        return { status: 'security_rejected', relPath, reason: 'COLD_REHYDRATE_SYMLINK_FORBIDDEN' }
      }
      await markColdFileRehydratedBestEffort(opts.pool, uidStr, relPath, row.cold_blob_ref, log)
      return { status: 'already_present', relPath }
    }

    const sealed = row.cold_blob_ref.startsWith(SEALED_GENERATED_PREFIX)
    let blobBytes: Buffer | null
    try {
      if (sealed) {
        const key = await (opts.readSealKey ?? readGeneratedColdKey)()
        try {
          const target = row.cold_blob_ref.startsWith(GCS_REF_PREFIX) ? opts.gcsStore : opts.store
          if (!target) throw new Error('Missing cold target')
          blobBytes = await readSealedGenerated(target, row.cold_blob_ref,
            { uid: uidStr, relPath, sha256: row.sha256 }, expectedSize, key)
        } finally {
          key.fill(0)
        }
      } else {
        blobBytes = await opts.store.readPhysicalObject(row.sha256)
      }
    } catch (err) {
      const code = coldErrorCode(err)
      const transient = transferCode.test(code) || /^HTTP_(?:408|429|5\d\d)$/.test(code)
      const status = transient ? 'transient_error' : 'integrity_error'
      log?.warn?.('cold_volume_file_read_failed', { uid: uidStr, relPath, status, code })
      return { status, relPath }
    }
    if (blobBytes === null) {
      log?.warn?.('cold_volume_file_rehydrate_blob_missing', {
        uid: uidStr,
        relPath,
        code: 'BLOB_MISSING',
        sha256: row.sha256,
      })
      return { status: 'blob_missing', relPath }
    }
    const actualSha = sha256Hex(blobBytes)
    if (actualSha !== row.sha256 || blobBytes.byteLength !== expectedSize) {
      log?.warn?.('cold_volume_file_rehydrate_integrity_mismatch', {
        uid: uidStr,
        relPath,
        code: 'DIGEST_OR_SIZE_MISMATCH',
        expectedSha256: row.sha256,
        actualSha256: actualSha,
        expectedSize,
        actualSize: blobBytes.byteLength,
      })
      return { status: 'integrity_error', relPath }
    }

    // Pin the Linux parent again after the (potentially slow) object read.
    // Refuse to publish into a replacement or across a mount boundary.
    const parent = await open(parentCheck.parentDir,
      fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW)
    const pinnedParent = process.platform === 'linux' ? `/proc/self/fd/${parent.fd}` : parentCheck.parentDir
    const tmpPath = path.join(pinnedParent, `.cold-rehydrate-${randomUUID()}.tmp`)
    const destination = path.join(pinnedParent, fileName)
    let created = false
    try {
      if (await realpath(pinnedParent) !== parentCheck.parentDir ||
          (await parent.stat()).dev !== (await lstat(parentCheck.realVolumeDataDir)).dev) {
        return { status: 'security_rejected', relPath, reason: 'COLD_REHYDRATE_SYMLINK_FORBIDDEN' }
      }
      const fh = await open(
        tmpPath,
        fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW,
        0o600,
      )
      created = true
      try {
        await fh.writeFile(blobBytes)
        await fh.chmod(sealed ? 0o600 : 0o644)
        try {
          await fh.chown(targetUid, targetGid)
        } catch (err) {
          if (sealed || (!isErrno(err, 'EPERM') && !isErrno(err, 'EINVAL') && !isErrno(err, 'ENOSYS'))) {
            throw err
          }
        }
        await fh.sync()
      } finally {
        await fh.close()
      }

      // Publishing with link instead of rename cannot overwrite a concurrent new file.
      const realParentAfter = await realpath(pinnedParent)
      if (realParentAfter !== parentCheck.parentDir) {
        return { status: 'security_rejected', relPath, reason: 'COLD_REHYDRATE_SYMLINK_FORBIDDEN' }
      }
      try {
        await link(tmpPath, destination)
        if (process.platform === 'linux') await parent.sync()
      } catch (err) {
        if (!isErrno(err, 'EEXIST')) throw err
        const preRenameTarget = await lstat(destination)
        if (preRenameTarget.isSymbolicLink() || !preRenameTarget.isFile()) {
          return {
            status: 'security_rejected',
            relPath,
            reason: 'COLD_REHYDRATE_SYMLINK_FORBIDDEN',
          }
        }
        await markColdFileRehydratedBestEffort(opts.pool, uidStr, relPath, row.cold_blob_ref, log)
        return { status: 'already_present', relPath }
      }
    } finally {
      if (created) {
        await unlink(tmpPath).catch(() => {})
      }
      await parent.close()
    }

    await markColdFileRehydratedBestEffort(opts.pool, uidStr, relPath, row.cold_blob_ref, log)
    log?.info?.('cold_volume_file_rehydrated', {
      uid: uidStr,
      relPath,
      sizeBytes: blobBytes.byteLength,
      durationMs: Date.now() - startedAt,
    })
    return { status: 'rehydrated', relPath, sizeBytes: blobBytes.byteLength }
  }

  async function rehydrateCandidates(
    uidInput: bigint | number,
    candidates: readonly string[] | null,
    log?: ColdVolumeFileLogger,
    sealedOnly = false,
  ): Promise<ColdRehydrateOutcome> {
    if (!candidates || candidates.length === 0) return { status: 'miss' }
    const uidBig = typeof uidInput === 'bigint' ? uidInput : BigInt(uidInput)
    if (uidBig <= 0n || uidBig > BigInt(Number.MAX_SAFE_INTEGER)) return { status: 'miss' }
    const uidNum = Number(uidBig)
    const uidStr = String(uidBig)

    const row = await lookupArchivedColdFile(opts.pool, uidStr, candidates)
    if (!row || !candidates.includes(row.rel_path)) return { status: 'miss' }
    if (sealedOnly && !isGeneratedRef(row.cold_blob_ref)) return { status: 'miss' }

    const key = JSON.stringify([uidStr, row.rel_path, row.cold_blob_ref])
    const existing = inflight.get(key)
    if (existing) return existing

    const task = rehydrateRow(uidNum, uidStr, row, log).finally(() => {
      inflight.delete(key)
    })
    inflight.set(key, task)
    return task
  }

  return {
    recallArchivedGenerated: async ({ uid, containerPath }) => {
      const rel = extractColdVolumeRelPathFromContainerPath(containerPath)
      if (
        !rel?.startsWith('generated/') ||
        containerPath !== `${CONTAINER_OPENCLAUDE_HOME}/${rel}` ||
        rel.split('/').some((part) => part.startsWith('.') || part.trim() !== part) ||
        /[\p{Cc}\p{Cf}\uFFFD]/u.test(rel)
      ) return { status: 'security_rejected', relPath: '', reason: 'INVALID_REL_PATH' }
      return rehydrateCandidates(uid, [rel], undefined, true)
    },
    rehydrateForProxyUrl: ({ uid, reqUrl, log }) =>
      rehydrateCandidates(uid, resolveColdVolumeCandidatesForProxyUrl(reqUrl), log),
    rehydrateForContainerPath: ({ uid, containerPath, log }) => {
      const rel = extractColdVolumeRelPathFromContainerPath(containerPath)
      return rehydrateCandidates(uid, rel ? [rel] : null, log)
    },
  }
}

let defaultColdVolumeFileRehydrator: ColdVolumeFileRehydrator | null = null

export function registerDefaultColdVolumeFileRehydrator(
  rehydrator: ColdVolumeFileRehydrator | null,
): void {
  defaultColdVolumeFileRehydrator = rehydrator
}

export function getDefaultColdVolumeFileRehydrator(): ColdVolumeFileRehydrator | null {
  return defaultColdVolumeFileRehydrator
}

export interface ArchiveSingleVolumeFileInput {
  readonly pool: ColdVolumeFilePool
  readonly store: ColdVolumeFileBlobStore
  readonly uid: bigint | number
  readonly volumeDataDir: string
  readonly relPath: string
  readonly unlinkHot: boolean
  readonly maxBytes?: number
  readonly writeManifest?: boolean
}

export type ArchiveSingleVolumeFileResult =
  | {
      readonly status: 'backed_up' | 'archived'
      readonly relPath: string
      readonly sha256: string
      readonly sizeBytes: number
      readonly storageUri: string
    }
  | {
      readonly status: 'skipped'
      readonly relPath: string
      readonly reason: string
    }

async function appendManifestRecordSafe(args: {
  readonly realVolumeDataDir: string
  readonly record: Record<string, unknown>
}): Promise<void> {
  const manifestPath = path.join(args.realVolumeDataDir, COLD_ARCHIVE_MANIFEST_FILENAME)
  try {
    const st = await lstat(manifestPath)
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error('[coldVolumeFiles] manifest path is a symlink or non-regular file')
    }
  } catch (err) {
    if (!isErrno(err, 'ENOENT')) throw err
  }
  const fh = await open(
    manifestPath,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | fsConstants.O_NOFOLLOW,
    0o644,
  )
  try {
    await fh.writeFile(`${JSON.stringify(args.record)}\n`, 'utf8')
  } finally {
    await fh.close()
  }
}

/**
 * Safely archive a single regular file from a user's Docker volume to CAS:
 *   1. Validate relPath & reject any symlink along the path.
 *   2. Open with O_NOFOLLOW, read bytes, compute SHA-256.
 *   3. Upload to CAS and verify direct remote read-back byte-for-byte.
 *   4. Append manifest record (optional) & upsert `cold_volume_files`.
 *   5. When `unlinkHot=true`, verify (dev, ino, size, mtimeMs) unchanged before unlinking;
 *      if the file was modified concurrently, revert PG state to `backed_up` and keep hot file.
 */
export async function archiveSingleVolumeFile(
  args: ArchiveSingleVolumeFileInput,
): Promise<ArchiveSingleVolumeFileResult> {
  const relPath = normalizeColdVolumeRelPath(args.relPath)
  if (!relPath) {
    return { status: 'skipped', relPath: args.relPath, reason: 'INVALID_REL_PATH' }
  }
  const uidBig = typeof args.uid === 'bigint' ? args.uid : BigInt(args.uid)
  if (uidBig <= 0n || uidBig > BigInt(Number.MAX_SAFE_INTEGER)) {
    return { status: 'skipped', relPath, reason: 'INVALID_UID' }
  }
  const uidStr = String(uidBig)
  const maxBytes = args.maxBytes ?? DEFAULT_COLD_FILE_MAX_BYTES

  const segments = relPath.split('/')
  const fileName = segments[segments.length - 1]!
  const parentSegments = segments.slice(0, -1)
  const parentCheck = await ensureSafeParentDir({
    volumeDataDir: args.volumeDataDir,
    parentSegments,
    createMissing: false,
    targetUid: DEFAULT_CONTAINER_FILE_UID,
    targetGid: DEFAULT_CONTAINER_FILE_GID,
  })
  if (!parentCheck.ok) {
    return { status: 'skipped', relPath, reason: parentCheck.code }
  }

  const absPath = path.join(parentCheck.parentDir, fileName)
  let initialStat: Stats
  try {
    initialStat = await lstat(absPath)
  } catch (err) {
    if (isErrno(err, 'ENOENT')) return { status: 'skipped', relPath, reason: 'ENOENT' }
    throw err
  }
  if (initialStat.isSymbolicLink() || !initialStat.isFile()) {
    return { status: 'skipped', relPath, reason: 'NOT_REGULAR_FILE' }
  }
  if (initialStat.size > maxBytes) {
    return { status: 'skipped', relPath, reason: 'EXCEEDS_MAX_BYTES' }
  }

  let bytes: Buffer
  let openedStat: Stats
  const fh = await open(absPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW)
  try {
    openedStat = await fh.stat()
    if (!openedStat.isFile() || openedStat.size > maxBytes) {
      return { status: 'skipped', relPath, reason: 'NOT_REGULAR_FILE' }
    }
    bytes = await fh.readFile()
  } finally {
    await fh.close()
  }

  if (bytes.byteLength !== openedStat.size) {
    return { status: 'skipped', relPath, reason: 'CONCURRENT_MODIFICATION' }
  }

  const expectedSha = sha256Hex(bytes)
  const stored = await args.store.storePhysicalObject(bytes)
  if (stored.sha256 !== expectedSha || stored.sizeBytes !== bytes.byteLength) {
    throw new Error(`[coldVolumeFiles] CAS store digest mismatch for ${relPath}`)
  }

  const verifyFn = args.store.verifyTargetPhysicalObject
    ? (sha: string) => args.store.verifyTargetPhysicalObject!(sha)
    : (sha: string) => args.store.readPhysicalObject(sha)
  const verifiedBytes = await verifyFn(stored.sha256)
  if (
    !verifiedBytes ||
    verifiedBytes.byteLength !== bytes.byteLength ||
    sha256Hex(verifiedBytes) !== stored.sha256
  ) {
    throw new Error(`[coldVolumeFiles] CAS post-write read-back verification failed for ${relPath}`)
  }

  const origMtimeMs = Math.max(0, Math.floor(openedStat.mtimeMs))
  const targetState: ColdVolumeFileState = args.unlinkHot ? 'archived' : 'backed_up'

  const matchesSnapshot = (st: Stats): boolean =>
    !st.isSymbolicLink() &&
    st.isFile() &&
    st.dev === openedStat.dev &&
    st.ino === openedStat.ino &&
    st.size === openedStat.size &&
    Math.floor(st.mtimeMs) === origMtimeMs

  if (args.unlinkHot) {
    const preUpsertStat = await lstat(absPath).catch(() => null)
    if (!preUpsertStat || !matchesSnapshot(preUpsertStat)) {
      return { status: 'skipped', relPath, reason: 'CONCURRENT_MODIFICATION' }
    }
  }

  if (args.writeManifest !== false) {
    await appendManifestRecordSafe({
      realVolumeDataDir: parentCheck.realVolumeDataDir,
      record: {
        ts: new Date().toISOString(),
        uid: uidStr,
        relPath,
        sha256: stored.sha256,
        sizeBytes: stored.sizeBytes,
        origMtimeMs,
        coldBlobRef: stored.storageUri,
        state: targetState,
      },
    })
  }

  const recorded = await args.pool.query(
    `INSERT INTO cold_volume_files (
       user_id, rel_path, sha256, size_bytes, orig_mtime_ms, cold_blob_ref, state, archived_at, rehydrated_at
     ) VALUES ($1::bigint, $2, $3, $4::bigint, $5::bigint, $6, $7, now(), NULL)
     ON CONFLICT (user_id, rel_path) DO UPDATE SET
       sha256 = EXCLUDED.sha256,
       size_bytes = EXCLUDED.size_bytes,
       orig_mtime_ms = EXCLUDED.orig_mtime_ms,
       cold_blob_ref = EXCLUDED.cold_blob_ref,
       state = EXCLUDED.state,
       archived_at = now(),
       rehydrated_at = CASE WHEN EXCLUDED.state = 'archived' THEN NULL ELSE cold_volume_files.rehydrated_at END
     WHERE cold_volume_files.cold_blob_ref NOT LIKE 'ocv1:%'`,
    [uidStr, relPath, stored.sha256, String(stored.sizeBytes), String(origMtimeMs), stored.storageUri, targetState],
  )

  if (recorded.rowCount !== 1)
    return { status: 'skipped', relPath, reason: 'PROTECTED_SEALED_RECEIPT' }
  if (args.unlinkHot) {
    const preUnlinkStat = await lstat(absPath).catch(() => null)
    if (!preUnlinkStat || !matchesSnapshot(preUnlinkStat)) {
      await args.pool.query(
        `UPDATE cold_volume_files SET state = 'backed_up' WHERE user_id = $1::bigint AND rel_path = $2`,
        [uidStr, relPath],
      )
      return { status: 'skipped', relPath, reason: 'CONCURRENT_MODIFICATION' }
    }
    await unlink(absPath)
  }

  return {
    status: targetState,
    relPath,
    sha256: stored.sha256,
    sizeBytes: stored.sizeBytes,
    storageUri: stored.storageUri,
  }
}
