/**
 * OCV5-928 — Leaf runtime binding & media filename/version helpers for `LocalCasArtifactBlobStore`.
 *
 * Acyclic leaf shared by `artifactBlobRuntime.ts` and `artifactBlobMediaMirror.ts`
 * (`app-container` L4; `0` `syncIo`, `0` `process.env`, `0` circular value imports).
 */
import { createHash, randomUUID } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { chmod, lstat, mkdir, open, readdir, readFile, rename, stat, unlink } from 'node:fs/promises'
import * as path from 'node:path'
import { validateArtifactBlobRef, type ArtifactBlobRef } from '@openclaude/protocol'
import { rootLogger } from '../logging/logger.js'
import type { LocalCasArtifactBlobStore } from './artifactBlobStore.js'

export interface AtomicFileAsyncFsOps {
  readonly open: typeof open
  readonly chmod: typeof chmod
  readonly rename: typeof rename
  readonly unlink: typeof unlink
}

const DEFAULT_ATOMIC_FS_OPS: AtomicFileAsyncFsOps = { open, chmod, rename, unlink }
const IGNORED_DIR_FSYNC_CODES: ReadonlySet<string> = new Set([
  'EINVAL',
  'ENOTSUP',
  'EPERM',
  'EISDIR',
  'EBADF',
])

async function syncDirectoryAsyncNoFollow(dirPath: string, ops: AtomicFileAsyncFsOps): Promise<void> {
  let dirHandle: Awaited<ReturnType<typeof open>> | undefined
  try {
    const dirFlags =
      fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0) | (fsConstants.O_NOFOLLOW ?? 0)
    dirHandle = await ops.open(dirPath, dirFlags)
    await dirHandle.sync()
  } catch (err: unknown) {
    const code = typeof err === 'object' && err !== null && 'code' in err ? String(err.code) : ''
    if (!IGNORED_DIR_FSYNC_CODES.has(code)) {
      throw err
    }
  } finally {
    if (dirHandle !== undefined) {
      await dirHandle.close().catch(() => undefined)
    }
  }
}

export async function writeAtomicFileAsyncNoFollow(
  targetPath: string,
  bytes: Uint8Array,
  options?: { readonly fileMode?: number; readonly fsOps?: AtomicFileAsyncFsOps },
): Promise<void> {
  const ops = options?.fsOps ?? DEFAULT_ATOMIC_FS_OPS
  const dir = path.dirname(targetPath)
  const tmpPath = path.join(dir, `.tmp-${randomUUID()}`)
  const flags =
    fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0)
  const handle = await ops.open(tmpPath, flags, 0o600)
  try {
    await handle.writeFile(bytes)
    await handle.sync()
  } catch (err) {
    await handle.close().catch(() => undefined)
    await ops.unlink(tmpPath).catch(() => undefined)
    throw err
  }
  await handle.close()
  try {
    if (options?.fileMode !== undefined) {
      await ops.chmod(tmpPath, options.fileMode)
    }
    await ops.rename(tmpPath, targetPath)
  } catch (err) {
    await ops.unlink(tmpPath).catch(() => undefined)
    throw err
  }
  await syncDirectoryAsyncNoFollow(dir, ops)
}

const SAFE_MEDIA_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/
let localDiskTombstoneSeq = 0

export interface LocalDiskMediaTombstone {
  readonly tenantId: string
  readonly kind: 'upload' | 'generated'
  readonly logicalName: string
  readonly tombstoneId: string
  readonly generationHex: string
  readonly deletedAtMs: number
  readonly suppressed: boolean
}

export interface TenantBlobLister {
  listTenantBlobs(tenantId: string): Promise<readonly ArtifactBlobRef[]>
}

export interface MasterCasRuntimeBinding {
  readonly rootDir: string
  readonly metaStore?: TenantBlobLister
}

export const masterCasBindings = new WeakMap<LocalCasArtifactBlobStore, MasterCasRuntimeBinding>()

const MEDIA_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.pdf': 'application/pdf', '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav', '.mp4': 'video/mp4', '.webm': 'video/webm', '.json': 'application/json', '.txt': 'text/plain',
}

function defaultExtForMimeType(mime: string): string {
  for (const [ext, candidate] of Object.entries(MEDIA_MIME_BY_EXT)) {
    if (candidate === mime && ext !== '.jpeg') return ext
  }
  return ''
}

function isTenantBlobLister(candidate: unknown): candidate is TenantBlobLister {
  if (!candidate || typeof candidate !== 'object') return false
  return typeof Reflect.get(candidate, 'listTenantBlobs') === 'function'
}

export function resolveCasStoreRuntimeBinding(
  blobStore: LocalCasArtifactBlobStore,
): MasterCasRuntimeBinding | null {
  const bound = masterCasBindings.get(blobStore)
  if (bound) return bound
  const rawRoot = Reflect.get(blobStore, 'rootDir')
  if (typeof rawRoot !== 'string' || rawRoot.length === 0) return null
  const rawMeta = Reflect.get(blobStore, 'metaStore')
  const binding: MasterCasRuntimeBinding = {
    rootDir: rawRoot,
    ...(isTenantBlobLister(rawMeta) ? { metaStore: rawMeta } : {}),
  }
  masterCasBindings.set(blobStore, binding)
  return binding
}

export function inferMediaMimeType(filename: string): string {
  const ext = path.extname(filename).toLowerCase()
  return MEDIA_MIME_BY_EXT[ext] ?? 'application/octet-stream'
}

export function safeMediaBasename(rawPath: string | undefined): string | null {
  if (!rawPath) return null
  const normalized = rawPath.replaceAll('\\', '/').trim()
  if (normalized.includes('..') || normalized.startsWith('/')) return null
  const base = path.posix.basename(normalized)
  return SAFE_MEDIA_FILENAME_RE.test(base) ? base : null
}

export function candidateFilenamesForMediaBlob(blob: ArtifactBlobRef): readonly string[] {
  const names = new Set<string>()
  const fromLogical = safeMediaBasename(blob.logicalName)
  const fromRel = safeMediaBasename(blob.containerRelativePath)
  if (fromLogical) names.add(fromLogical)
  if (fromRel) names.add(fromRel)
  const extFromName = path.extname(fromLogical ?? fromRel ?? '').toLowerCase()
  const ext =
    extFromName && /^[.][a-z0-9]{1,10}$/.test(extFromName)
      ? extFromName
      : defaultExtForMimeType(blob.mimeType.toLowerCase())
  const digestName = `${blob.sha256}${ext}`
  if (SAFE_MEDIA_FILENAME_RE.test(digestName)) names.add(digestName)
  return [...names]
}

type CasFallback =
  | 'stat' | 'metadata' | 'tombstone' | 'verify_cache'
  | 'directory_recovery' | 'write_baseline' | 'remote_fallback' | 'upload_mirror'

// One bounded counter per operation, never per tenant or path. A single bad
// record can otherwise produce a warning on every file in a directory scan.
const fallbackCounts = new Map<CasFallback, { at: number; suppressed: number }>()
const expectedMisses = new Set(['ENOENT', 'ABORT_ERR', 'ECONNRESET', 'EPIPE', 'ERR_STREAM_PREMATURE_CLOSE'])

export function reportCasFallback(operation: CasFallback, error: unknown): void {
  if (error instanceof Error && error.name === 'AbortError') return
  if (typeof error === 'object' && error !== null && 'code' in error &&
      typeof error.code === 'string' && expectedMisses.has(error.code)) return
  const now = Date.now()
  const last = fallbackCounts.get(operation)
  if (last && now - last.at < 60_000) {
    last.suppressed++
    return
  }
  fallbackCounts.set(operation, { at: now, suppressed: 0 })
  rootLogger.warn('artifact_cas.fallback', { operation, occurrences: 1 + (last?.suppressed ?? 0) })
}

export async function lstatNoFollow(targetPath: string) {
  try {
    return await lstat(targetPath)
  } catch (err) {
    reportCasFallback('stat', err)
    return null
  }
}

export async function listLocalCasDiskMediaBlobs(
  metaDir: string,
  tenantId: string,
): Promise<readonly ArtifactBlobRef[]> {
  const dirStat = await lstatNoFollow(metaDir)
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return []
  const entries = await readdir(metaDir, { withFileTypes: true })
  const rows: Array<{ readonly ref: ArtifactBlobRef; readonly ts: number; readonly mtimeNs: bigint }> = []
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith('.json')) continue
    try {
      const fullPath = path.join(metaDir, ent.name)
      const [raw, st] = await Promise.all([readFile(fullPath, 'utf8'), stat(fullPath, { bigint: true })])
      const parsed = validateArtifactBlobRef(JSON.parse(raw))
      if (parsed.tenantId === tenantId && (parsed.kind === 'upload' || parsed.kind === 'generated')) {
        const ts = parsed.createdAt ? Date.parse(parsed.createdAt) : Number.NaN
        rows.push({ ref: parsed, ts: Number.isFinite(ts) ? ts : 0, mtimeNs: st.mtimeNs })
      }
    } catch (err) {
      reportCasFallback('metadata', err)
    }
  }
  rows.sort((a, b) => {
    if (a.ts !== b.ts) return b.ts - a.ts
    if (a.ref.blobId !== b.ref.blobId) return b.ref.blobId.localeCompare(a.ref.blobId)
    return a.mtimeNs === b.mtimeNs ? 0 : a.mtimeNs > b.mtimeNs ? -1 : 1
  })
  return rows.map((r) => r.ref)
}

function localDiskTombstoneFilePath(
  rootDir: string,
  tenantId: string,
  kind: 'upload' | 'generated',
  safeName: string,
): string {
  const key = createHash('sha256').update(`${tenantId}\0${kind}\0${safeName}`, 'utf8').digest('hex')
  return path.join(rootDir, 'tombstones', `${key}.json`)
}

export async function readLocalDiskMediaTombstone(
  rootDir: string,
  tenantId: string,
  kind: 'upload' | 'generated',
  safeName: string,
): Promise<LocalDiskMediaTombstone | null> {
  const filePath = localDiskTombstoneFilePath(rootDir, tenantId, kind, safeName)
  const st = await lstatNoFollow(filePath)
  if (!st || st.isSymbolicLink() || !st.isFile()) return null
  try {
    const raw = JSON.parse(await readFile(filePath, 'utf8')) as Partial<LocalDiskMediaTombstone>
    if (
      raw.tenantId !== tenantId ||
      raw.kind !== kind ||
      raw.logicalName !== safeName ||
      typeof raw.tombstoneId !== 'string' ||
      typeof raw.generationHex !== 'string' ||
      typeof raw.deletedAtMs !== 'number'
    ) {
      return null
    }
    return {
      tenantId,
      kind,
      logicalName: safeName,
      tombstoneId: raw.tombstoneId,
      generationHex: raw.generationHex,
      deletedAtMs: raw.deletedAtMs,
      suppressed: raw.suppressed === true,
    }
  } catch (err) {
    reportCasFallback('tombstone', err)
    return null
  }
}

export async function writeLocalDiskMediaTombstone(opts: {
  readonly rootDir: string
  readonly tenantId: string
  readonly kind: 'upload' | 'generated'
  readonly safeName: string
  readonly suppressed: boolean
  readonly preserveRecord?: LocalDiskMediaTombstone
}): Promise<LocalDiskMediaTombstone> {
  const tombDir = path.join(opts.rootDir, 'tombstones')
  await mkdir(tombDir, { recursive: true })
  localDiskTombstoneSeq = (localDiskTombstoneSeq + 1) & 0xfffff
  const nowMs = Date.now()
  const genHex =
    opts.preserveRecord?.generationHex ??
    (((BigInt(nowMs) << 20n) | BigInt(localDiskTombstoneSeq)).toString(16).padStart(16, '0'))
  const record: LocalDiskMediaTombstone = {
    tenantId: opts.tenantId,
    kind: opts.kind,
    logicalName: opts.safeName,
    tombstoneId: opts.preserveRecord?.tombstoneId ?? `tomb-${genHex}-${randomUUID().slice(0, 8)}`,
    generationHex: genHex,
    deletedAtMs: opts.preserveRecord?.deletedAtMs ?? nowMs,
    suppressed: opts.suppressed,
  }
  const destPath = localDiskTombstoneFilePath(opts.rootDir, opts.tenantId, opts.kind, opts.safeName)
  await writeAtomicFileAsyncNoFollow(destPath, Buffer.from(JSON.stringify(record), 'utf8'))
  return record
}

export async function listSuppressedLocalDiskMediaNames(
  rootDir: string,
  tenantId: string,
  kind?: 'upload' | 'generated',
): Promise<ReadonlySet<string>> {
  const tombDir = path.join(rootDir, 'tombstones')
  const dirStat = await lstatNoFollow(tombDir)
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return new Set()
  const out = new Set<string>()
  const entries = await readdir(tombDir, { withFileTypes: true })
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith('.json')) continue
    try {
      const raw = JSON.parse(await readFile(path.join(tombDir, ent.name), 'utf8')) as Partial<LocalDiskMediaTombstone>
      if (
        raw.tenantId === tenantId &&
        raw.suppressed === true &&
        typeof raw.logicalName === 'string' &&
        (kind === undefined || raw.kind === kind)
      ) {
        out.add(raw.logicalName)
      }
    } catch (err) {
      reportCasFallback('tombstone', err)
    }
  }
  return out
}

export function isDirectLogicalMediaMatch(blob: ArtifactBlobRef, safeName: string): boolean {
  return (
    safeMediaBasename(blob.logicalName) === safeName ||
    safeMediaBasename(blob.containerRelativePath) === safeName
  )
}

export function isNewerMediaBlob(candidate: ArtifactBlobRef, incumbent: ArtifactBlobRef): boolean {
  const candTs = candidate.createdAt ? Date.parse(candidate.createdAt) : Number.NaN
  const incTs = incumbent.createdAt ? Date.parse(incumbent.createdAt) : Number.NaN
  if (Number.isFinite(candTs) && Number.isFinite(incTs) && candTs !== incTs) {
    return candTs > incTs
  }
  return false
}

export function selectNewestActiveMediaBlob(
  blobs: readonly ArtifactBlobRef[],
  safeName: string,
  kind?: 'upload' | 'generated',
  suppressedNames?: ReadonlySet<string>,
): ArtifactBlobRef | null {
  let winner: ArtifactBlobRef | null = null
  for (const blob of blobs) {
    if (kind !== undefined && blob.kind !== kind) continue
    if (!candidateFilenamesForMediaBlob(blob).includes(safeName)) continue
    if (!isDirectLogicalMediaMatch(blob, safeName) && suppressedNames?.has(safeName)) continue
    if (winner === null || isNewerMediaBlob(blob, winner)) {
      winner = blob
    }
  }
  return winner
}
