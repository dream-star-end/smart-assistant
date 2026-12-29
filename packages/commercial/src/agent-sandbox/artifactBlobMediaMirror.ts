/**
 * OCV5-928 — Master CAS per-file media mirror, authorization, & streaming helpers (`app-container` L4).
 *
 * Extracted from `artifactBlobRuntime.ts` so single-file read/write/delete & remote mirror
 * operations share a single canonical policy-check pipeline, atomic version registration,
 * durable logical soft-delete, and explicit node-denial pass-through (`0` `syncIo`, `0` `process.env`).
 */
import { createHash, randomUUID } from 'node:crypto'
import { unlink } from 'node:fs/promises'
import * as path from 'node:path'
import { pipeline } from 'node:stream/promises'
import type { ArtifactBlobRef } from '@openclaude/protocol'
import { isNodeAgentExplicitDenialError } from '../compute-pool/nodeAgentRangeStream.js'
import type { CasMediaChunkMirrorCallbacks } from '../compute-pool/remoteHostChunkHooks.js'
import type { CompleteBlobRowInput } from '../db/threeLayerStateStore.js'
import type { LocalCasArtifactBlobStore } from './artifactBlobStore.js'
import {
  inferMediaMimeType,
  isDirectLogicalMediaMatch,
  listLocalCasDiskMediaBlobs,
  listSuppressedLocalDiskMediaNames,
  readLocalDiskMediaTombstone,
  reportCasFallback,
  resolveCasStoreRuntimeBinding,
  safeMediaBasename,
  selectNewestActiveMediaBlob,
  writeLocalDiskMediaTombstone,
} from './artifactBlobCore.js'
import { parseUserVolumeMediaFilePath } from './userMedia.js'

const IMMUTABLE_DIGEST_RE = /^[0-9a-f]{64}(?:\.[a-z0-9]{1,16})?$/i
const localRegisterLocks = new Map<string, Promise<unknown>>()
let monotonicMirrorSeq = 0

export interface CasMediaWriteBaseline {
  readonly tombstoneId: string | null
  readonly startedAtMs: number
}

export class MediaAccessDeniedError extends Error {
  readonly httpStatus = 403
  constructor(filename: string) {
    super(`CAS media access denied: ${filename}`)
    this.name = 'MediaAccessDeniedError'
  }
}

export interface IndexedMediaMetaStore {
  findNewestMediaBlob(
    tenantId: string,
    safeName: string,
    kind?: 'upload' | 'generated',
  ): Promise<ArtifactBlobRef | null>
  peekLogicalMediaTombstone?(
    tenantId: string,
    kind: 'upload' | 'generated',
    safeName: string,
  ): Promise<{ readonly tombstoneId: string; readonly generationHex: string; readonly deletedAtMs: number } | null>
  registerLogicalMediaBlobAtomically(
    blobRow: CompleteBlobRowInput,
    ensureObjectStored: () => Promise<void>,
    opts?: {
      readonly baselineTombstoneId?: string | null
      readonly operationStartedAtMs?: number
    },
  ): Promise<ArtifactBlobRef | null>
  softDeleteLogicalMediaBlobs(
    tenantId: string,
    kind: 'upload' | 'generated',
    safeName: string,
  ): Promise<number>
}

function asIndexedMediaMetaStore(raw: unknown): IndexedMediaMetaStore | null {
  if (!raw || typeof raw !== 'object') return null
  const cand = raw as Partial<IndexedMediaMetaStore>
  if (
    typeof cand.findNewestMediaBlob === 'function' &&
    typeof cand.registerLogicalMediaBlobAtomically === 'function' &&
    typeof cand.softDeleteLogicalMediaBlobs === 'function'
  ) {
    return cand as IndexedMediaMetaStore
  }
  return null
}

function nextMirrorBlobId(): string {
  monotonicMirrorSeq = (monotonicMirrorSeq + 1) % 1_000_000
  const tsHex = Date.now().toString(16).padStart(12, '0')
  const seqHex = monotonicMirrorSeq.toString(16).padStart(5, '0')
  return `blob-${tsHex}-${seqHex}-${randomUUID().slice(0, 8)}`
}

async function withLocalKeyLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = localRegisterLocks.get(key) ?? Promise.resolve()
  const run = prev.then(fn, fn)
  const settled = run.then(
    () => undefined,
    () => undefined,
  )
  localRegisterLocks.set(key, settled)
  try {
    return await run
  } finally {
    if (localRegisterLocks.get(key) === settled) localRegisterLocks.delete(key)
  }
}

export async function captureCasMediaWriteBaseline(opts: {
  readonly blobStore: LocalCasArtifactBlobStore
  readonly tenantId: string
  readonly kind: 'upload' | 'generated'
  readonly filename: string
  readonly startedAtMs?: number
}): Promise<CasMediaWriteBaseline> {
  const startedAtMs = opts.startedAtMs ?? Date.now()
  const safeName = safeMediaBasename(opts.filename)
  if (!safeName) return { tombstoneId: null, startedAtMs }
  const binding = resolveCasStoreRuntimeBinding(opts.blobStore)
  if (!binding) return { tombstoneId: null, startedAtMs }
  const indexed = asIndexedMediaMetaStore(binding.metaStore)
  try {
    if (indexed?.peekLogicalMediaTombstone) {
      const tomb = await indexed.peekLogicalMediaTombstone(opts.tenantId, opts.kind, safeName)
      return { tombstoneId: tomb?.tombstoneId ?? null, startedAtMs }
    }
    const localTomb = await readLocalDiskMediaTombstone(binding.rootDir, opts.tenantId, opts.kind, safeName)
    return { tombstoneId: localTomb?.tombstoneId ?? null, startedAtMs }
  } catch (err) {
    reportCasFallback('write_baseline', err)
    return { tombstoneId: null, startedAtMs }
  }
}

export function buildCasPolicyCheckPaths(
  meta: ArtifactBlobRef,
  requestedName: string,
): readonly string[] {
  const dirSeg = meta.kind === 'upload' ? 'uploads' : 'generated'
  const paths = new Set<string>([`/${dirSeg}/${requestedName}`])
  if (meta.logicalName) paths.add(`/${dirSeg}/${meta.logicalName}`)
  if (meta.containerRelativePath) paths.add(`/${meta.containerRelativePath.replace(/^\/+/, '')}`)
  return [...paths]
}

export async function resolveAuthorizedCasMediaBlob(opts: {
  readonly blobStore: LocalCasArtifactBlobStore
  readonly tenantId: string
  readonly filename: string
  readonly kind?: 'upload' | 'generated'
  readonly isFileBlocked?: (pathOrName: string) => boolean
}): Promise<{
  readonly meta: ArtifactBlobRef
  readonly safeName: string
  readonly policyCheckPaths: readonly string[]
  readonly isImmutableDigest: boolean
} | null> {
  const safeName = safeMediaBasename(opts.filename)
  if (!safeName) return null
  const binding = resolveCasStoreRuntimeBinding(opts.blobStore)
  const indexed = asIndexedMediaMetaStore(binding?.metaStore)
  let picked: ArtifactBlobRef | null = null
  if (indexed) {
    picked = await indexed.findNewestMediaBlob(opts.tenantId, safeName, opts.kind)
  } else if (binding) {
    const blobs = binding.metaStore
      ? (await binding.metaStore.listTenantBlobs(opts.tenantId)).filter(
          (b) => b.kind === 'upload' || b.kind === 'generated',
        )
      : await listLocalCasDiskMediaBlobs(path.join(binding.rootDir, 'meta'), opts.tenantId)
    if (opts.kind !== undefined) {
      const suppressed = await listSuppressedLocalDiskMediaNames(binding.rootDir, opts.tenantId, opts.kind)
      picked = selectNewestActiveMediaBlob(blobs, safeName, opts.kind, suppressed)
    } else {
      const supUpload = await listSuppressedLocalDiskMediaNames(binding.rootDir, opts.tenantId, 'upload')
      const supGen = await listSuppressedLocalDiskMediaNames(binding.rootDir, opts.tenantId, 'generated')
      picked =
        selectNewestActiveMediaBlob(blobs, safeName, 'upload', supUpload) ??
        selectNewestActiveMediaBlob(blobs, safeName, 'generated', supGen)
    }
  }
  if (!picked) return null
  const meta = await opts.blobStore.stat(opts.tenantId, picked.blobId)
  if (!meta) return null
  const policyCheckPaths = buildCasPolicyCheckPaths(meta, safeName)
  if (opts.isFileBlocked && policyCheckPaths.some((p) => opts.isFileBlocked!(p))) {
    throw new MediaAccessDeniedError(safeName)
  }
  const isImmutableDigest =
    IMMUTABLE_DIGEST_RE.test(safeName) &&
    safeName.toLowerCase().startsWith(meta.sha256.toLowerCase())
  return { meta, safeName, policyCheckPaths, isImmutableDigest }
}

async function registerNonPgMediaBlobLocked(opts: {
  readonly blobStore: LocalCasArtifactBlobStore
  readonly rootDir: string | undefined
  readonly tenantId: string
  readonly kind: 'upload' | 'generated'
  readonly safeName: string
  readonly relPath: string
  readonly mimeType: string
  readonly bytes: Uint8Array
  readonly sha256: string
  readonly baseline: CasMediaWriteBaseline
  readonly baselinePreCaptured: boolean
}): Promise<ArtifactBlobRef | null> {
  return withLocalKeyLock(`${opts.tenantId}:${opts.kind}:${opts.safeName}`, async () => {
    const currentTomb = opts.rootDir
      ? await readLocalDiskMediaTombstone(opts.rootDir, opts.tenantId, opts.kind, opts.safeName)
      : null
    if (currentTomb !== null) {
      if (currentTomb.tombstoneId !== opts.baseline.tombstoneId) return null
      if (!opts.baselinePreCaptured && currentTomb.deletedAtMs >= opts.baseline.startedAtMs && currentTomb.suppressed) {
        return null
      }
    }
    const resolved = await resolveAuthorizedCasMediaBlob({
      blobStore: opts.blobStore,
      tenantId: opts.tenantId,
      filename: opts.safeName,
      kind: opts.kind,
    })
    if (
      resolved &&
      isDirectLogicalMediaMatch(resolved.meta, opts.safeName) &&
      resolved.meta.sha256 === opts.sha256
    ) {
      return resolved.meta
    }
    const created = await opts.blobStore.put({
      tenantId: opts.tenantId,
      kind: opts.kind,
      bytes: opts.bytes,
      mimeType: opts.mimeType,
      logicalName: opts.safeName,
      containerRelativePath: opts.relPath,
    })
    if (opts.rootDir && currentTomb?.suppressed) {
      await writeLocalDiskMediaTombstone({
        rootDir: opts.rootDir,
        tenantId: opts.tenantId,
        kind: opts.kind,
        safeName: opts.safeName,
        suppressed: false,
        preserveRecord: currentTomb,
      })
    }
    return created
  })
}

export async function registerMasterMediaUploadInCas(opts: {
  readonly blobStore?: LocalCasArtifactBlobStore
  readonly tenantId: string
  readonly kind: 'upload' | 'generated'
  readonly filename: string
  readonly bytes: Uint8Array
  readonly mimeType?: string
  readonly writeBaseline?: CasMediaWriteBaseline
  readonly operationStartedAtMs?: number
}): Promise<ArtifactBlobRef | null> {
  const blobStore = opts.blobStore
  if (!blobStore) return null
  const safeName = safeMediaBasename(opts.filename)
  if (!safeName) return null
  const baseline =
    opts.writeBaseline ??
    (await captureCasMediaWriteBaseline({
      blobStore,
      tenantId: opts.tenantId,
      kind: opts.kind,
      filename: safeName,
      ...(opts.operationStartedAtMs !== undefined ? { startedAtMs: opts.operationStartedAtMs } : {}),
    }))
  const relDir = opts.kind === 'upload' ? 'uploads' : 'generated'
  const relPath = `${relDir}/${safeName}`
  const mimeType = opts.mimeType ?? inferMediaMimeType(safeName)
  const binding = resolveCasStoreRuntimeBinding(blobStore)
  const indexed = asIndexedMediaMetaStore(binding?.metaStore)
  if (binding && indexed) {
    const sha256 = createHash('sha256').update(opts.bytes).digest('hex')
    return indexed.registerLogicalMediaBlobAtomically(
      {
        blobId: nextMirrorBlobId(),
        tenantId: opts.tenantId,
        sha256,
        sizeBytes: opts.bytes.byteLength,
        mimeType,
        kind: opts.kind,
        logicalName: safeName,
        containerRelativePath: relPath,
        storageBackend: 'local_cas',
        storageUri: `cas://sha256/${sha256}`,
      },
      async () => {
        await blobStore.storePhysicalObject(opts.bytes)
      },
      {
        baselineTombstoneId: baseline.tombstoneId,
        ...(opts.operationStartedAtMs !== undefined
          ? { operationStartedAtMs: opts.operationStartedAtMs }
          : {}),
      },
    )
  }
  const stored = await blobStore.storePhysicalObject(opts.bytes)
  return registerNonPgMediaBlobLocked({
    blobStore,
    rootDir: binding?.rootDir,
    tenantId: opts.tenantId,
    kind: opts.kind,
    safeName,
    relPath,
    mimeType,
    bytes: opts.bytes,
    sha256: stored.sha256,
    baseline,
    baselinePreCaptured: opts.writeBaseline !== undefined,
  })
}

export async function deleteMasterMediaUploadInCas(opts: {
  readonly blobStore?: LocalCasArtifactBlobStore
  readonly tenantId: string
  readonly kind: 'upload' | 'generated'
  readonly filename: string
}): Promise<number> {
  const blobStore = opts.blobStore
  if (!blobStore) return 0
  const safeName = safeMediaBasename(opts.filename)
  if (!safeName) return 0
  const binding = resolveCasStoreRuntimeBinding(blobStore)
  if (!binding) return 0
  const uidMatch = /^c:([1-9][0-9]{0,18})$/.exec(opts.tenantId)
  if (uidMatch) {
    const dirSeg = opts.kind === 'upload' ? 'uploads' : 'generated'
    const cachedPath = path.join(binding.rootDir, 'media-bridge', `u${uidMatch[1]}`, dirSeg, safeName)
    await unlink(cachedPath).catch(() => undefined)
  }
  const indexed = asIndexedMediaMetaStore(binding.metaStore)
  if (indexed) {
    return indexed.softDeleteLogicalMediaBlobs(opts.tenantId, opts.kind, safeName)
  }
  const relPath = `${opts.kind === 'upload' ? 'uploads' : 'generated'}/${safeName}`
  return withLocalKeyLock(`${opts.tenantId}:${opts.kind}:${safeName}`, async () => {
    const blobs = binding.metaStore
      ? await binding.metaStore.listTenantBlobs(opts.tenantId)
      : await listLocalCasDiskMediaBlobs(path.join(binding.rootDir, 'meta'), opts.tenantId)
    let deleted = 0
    for (const b of blobs) {
      if (b.kind === opts.kind && (b.logicalName === safeName || b.containerRelativePath === relPath)) {
        if (await blobStore.delete(opts.tenantId, b.blobId)) deleted += 1
      }
    }
    await writeLocalDiskMediaTombstone({
      rootDir: binding.rootDir,
      tenantId: opts.tenantId,
      kind: opts.kind,
      safeName,
      suppressed: true,
    })
    return deleted
  })
}

export async function readMasterMediaBytesFromCas(opts: {
  readonly blobStore?: LocalCasArtifactBlobStore
  readonly tenantId: string
  readonly filename: string
  readonly kind?: 'upload' | 'generated'
  readonly isFileBlocked?: (pathOrName: string) => boolean
}): Promise<Buffer | null> {
  if (!opts.blobStore) return null
  const resolved = await resolveAuthorizedCasMediaBlob({
    blobStore: opts.blobStore,
    tenantId: opts.tenantId,
    filename: opts.filename,
    kind: opts.kind,
    isFileBlocked: opts.isFileBlocked,
  })
  if (!resolved) return null
  const bytes = await opts.blobStore.getBytes(opts.tenantId, resolved.meta.blobId)
  return bytes ? Buffer.from(bytes) : null
}

export async function openMasterCasMediaFallback(opts: {
  readonly blobStore?: LocalCasArtifactBlobStore
  readonly userId: string
  readonly filename: string
  readonly dest: NodeJS.WritableStream
  readonly resolveRange?: (totalSize: number) => { readonly start: number; readonly end: number } | null
  readonly isHead?: boolean
  readonly isFileBlocked?: (pathOrName: string) => boolean
  readonly onReady: (info: {
    readonly totalSize: number
    readonly range: { readonly start: number; readonly end: number } | null
    readonly contentLength: number
    readonly sha256?: string
    readonly isImmutableDigest?: boolean
    readonly policyCheckPaths?: readonly string[]
  }) => boolean
}): Promise<'ok' | 'missing' | 'rejected'> {
  if (!opts.blobStore || !/^c:[1-9][0-9]{0,18}$/.test(opts.userId)) return 'missing'
  let resolved: Awaited<ReturnType<typeof resolveAuthorizedCasMediaBlob>>
  try {
    resolved = await resolveAuthorizedCasMediaBlob({
      blobStore: opts.blobStore,
      tenantId: opts.userId,
      filename: opts.filename,
      isFileBlocked: opts.isFileBlocked,
    })
  } catch (err) {
    if (err instanceof MediaAccessDeniedError) return 'rejected'
    throw err
  }
  if (!resolved) return 'missing'
  const { meta, policyCheckPaths, isImmutableDigest } = resolved
  const range = opts.isHead ? null : opts.resolveRange ? opts.resolveRange(meta.sizeBytes) : null
  const handle = await opts.blobStore.openReadStream(
    opts.userId,
    meta.blobId,
    range ? { range } : undefined,
  )
  if (!handle) return 'missing'
  const contentLength = range ? range.end - range.start + 1 : meta.sizeBytes
  if (
    !opts.onReady({
      totalSize: meta.sizeBytes,
      range,
      contentLength,
      sha256: meta.sha256,
      isImmutableDigest,
      policyCheckPaths,
    })
  ) {
    handle.stream.destroy()
    return 'rejected'
  }
  if (opts.isHead) {
    handle.stream.destroy()
    return 'ok'
  }
  const onClose = () => handle.stream.destroy()
  opts.dest.once('close', onClose)
  try {
    await pipeline(handle.stream, opts.dest)
    return 'ok'
  } catch (err) {
    const destroyable = opts.dest as { destroy?: (error?: Error) => void; destroyed?: boolean }
    if (!destroyable.destroyed) {
      destroyable.destroy?.(err instanceof Error ? err : new Error(String(err)))
    }
    throw err
  } finally {
    opts.dest.removeListener('close', onClose)
  }
}

export function createCasBridgedRemoteMediaPuller(deps: {
  readonly getBlobStore: () => LocalCasArtifactBlobStore | undefined
  readonly pullFromNodeAgent: (args: {
    readonly hostUuid: string
    readonly remotePath: string
  }) => Promise<Buffer | null>
}) {
  return async (args: {
    hostUuid: string
    remotePath: string
    isFileBlocked?: (pathOrName: string) => boolean
  }): Promise<Buffer | null> => {
    let remoteErr: unknown
    let hasRemoteErr = false
    try {
      const hit = await deps.pullFromNodeAgent(args)
      if (hit !== null) return hit
    } catch (err) {
      if (isNodeAgentExplicitDenialError(err)) throw err
      remoteErr = err
      hasRemoteErr = true
    }
    const blobStore = deps.getBlobStore()
    const parsed = parseUserVolumeMediaFilePath(args.remotePath)
    if (blobStore && parsed) {
      try {
        const casBytes = await readMasterMediaBytesFromCas({
          blobStore,
          tenantId: `c:${parsed.uid}`,
          filename: parsed.filename,
          kind: parsed.kind === 'uploads' ? 'upload' : 'generated',
          isFileBlocked: args.isFileBlocked,
        })
        if (casBytes !== null) return casBytes
      } catch (err) {
        if (err instanceof MediaAccessDeniedError) throw err
        reportCasFallback('remote_fallback', err)
      }
    }
    if (hasRemoteErr) {
      throw remoteErr instanceof Error ? remoteErr : new Error(String(remoteErr))
    }
    return null
  }
}

export function createCasBridgedRemoteHostUploadPusher(deps: {
  readonly getBlobStore: () => LocalCasArtifactBlobStore | undefined
  readonly putToNodeAgent: (args: {
    readonly hostUuid: string
    readonly remotePath: string
    readonly content: Buffer
  }) => Promise<void>
}) {
  return async (args: {
    hostUuid: string
    remotePath: string
    content: Buffer
  }): Promise<void> => {
    const parsed = parseUserVolumeMediaFilePath(args.remotePath)
    const preStore = deps.getBlobStore()
    const kind = parsed?.kind === 'uploads' ? 'upload' : 'generated'
    const writeBaseline =
      preStore && parsed
        ? await captureCasMediaWriteBaseline({
            blobStore: preStore,
            tenantId: `c:${parsed.uid}`,
            kind,
            filename: parsed.filename,
          })
        : undefined
    await deps.putToNodeAgent(args)
    const blobStore = deps.getBlobStore()
    if (blobStore && parsed) {
      try {
        await registerMasterMediaUploadInCas({
          blobStore,
          tenantId: `c:${parsed.uid}`,
          kind,
          filename: parsed.filename,
          bytes: args.content,
          ...(writeBaseline ? { writeBaseline } : {}),
        })
      } catch (err) {
        reportCasFallback('upload_mirror', err)
      }
    }
  }
}

export function createCasMediaChunkMirrorCallbacks(
  getBlobStore: () => LocalCasArtifactBlobStore | undefined,
): CasMediaChunkMirrorCallbacks {
  return {
    captureRemotePathWriteBaseline: async (remotePath, startedAtMs) => {
      const blobStore = getBlobStore()
      const parsed = parseUserVolumeMediaFilePath(remotePath)
      if (!blobStore || !parsed) return undefined
      return captureCasMediaWriteBaseline({
        blobStore,
        tenantId: `c:${parsed.uid}`,
        kind: parsed.kind === 'uploads' ? 'upload' : 'generated',
        filename: parsed.filename,
        ...(startedAtMs !== undefined ? { startedAtMs } : {}),
      })
    },
    mirrorRemotePathBytes: async (remotePath, bytes, opts) => {
      const blobStore = getBlobStore()
      const parsed = parseUserVolumeMediaFilePath(remotePath)
      if (!blobStore || !parsed) return
      await registerMasterMediaUploadInCas({
        blobStore,
        tenantId: `c:${parsed.uid}`,
        kind: parsed.kind === 'uploads' ? 'upload' : 'generated',
        filename: parsed.filename,
        bytes,
        ...(opts?.writeBaseline ? { writeBaseline: opts.writeBaseline } : {}),
        ...(opts?.operationStartedAtMs !== undefined
          ? { operationStartedAtMs: opts.operationStartedAtMs }
          : {}),
      })
    },
    deleteRemotePathInCas: async (remotePath) => {
      const blobStore = getBlobStore()
      const parsed = parseUserVolumeMediaFilePath(remotePath)
      if (!blobStore || !parsed) return
      await deleteMasterMediaUploadInCas({
        blobStore,
        tenantId: `c:${parsed.uid}`,
        kind: parsed.kind === 'uploads' ? 'upload' : 'generated',
        filename: parsed.filename,
      })
    },
    openCasMediaFallback: (args) =>
      openMasterCasMediaFallback({ blobStore: getBlobStore(), ...args }),
  }
}
