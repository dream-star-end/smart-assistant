/**
 * Shared pieces of the ToolBrokerServer disk spill store (OCV5-1153 P1-5a split for the file-size
 * ratchet): blob-ref parsing, result/metadata types, async atomic-file helpers and the
 * cooperative CPU-slice scheduler used by the async hot path.
 *
 * Architecture invariants: zero `process.env`, network APIs, or forbidden crypto primitives.
 */
import { createHash } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { type FileHandle, open, rename, unlink } from 'node:fs/promises'

export const SHA256_HEX_RE = /^[a-f0-9]{64}$/
const BLOB_ID_SHA256_RE = /^blob_([a-f0-9]{64})$/
const SAFE_LEGACY_BLOB_ID_RE = /^[A-Za-z0-9._-]{1,128}$/

export function isSafeLegacyBlobId(raw: unknown): raw is string {
  return (
    typeof raw === 'string' &&
    SAFE_LEGACY_BLOB_ID_RE.test(raw) &&
    raw !== '.' &&
    raw !== '..' &&
    !raw.includes('..')
  )
}

export interface PersistedSpillBlobDescriptor {
  readonly blobId: string
  readonly sha256: string
  readonly mimeType: string
  readonly bytes: number
  readonly byteLength: number
  readonly path: string
}

export interface VerifiedSpillBlobPayload {
  readonly blobId: string
  readonly sha256: string
  readonly mimeType: string
  readonly bytes: Uint8Array
  readonly byteLength: number
}

export type DiskSpillReadResult =
  | ({ readonly ok: true } & VerifiedSpillBlobPayload)
  | {
      readonly ok: false
      readonly errorCode: 'TOOL_SPILLED_BLOB_MISSING' | 'TOOL_SPILLED_BLOB_CORRUPT'
      readonly message: string
    }

export interface SpillBlobMetaJson {
  readonly schemaVersion: 1
  readonly blobId: string
  readonly sha256: string
  readonly mimeType: string
  readonly bytes: number
  readonly byteLength: number
}

/**
 * OCV5-1153 P1-5a: async (`node:fs/promises`) counterpart of `fsyncDirSync`.
 * Does not block the event loop on `fsync`.
 */
export async function fsyncDirAsync(dirPath: string): Promise<void> {
  let dirHandle: FileHandle | undefined
  try {
    const flags = fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0)
    dirHandle = await open(dirPath, flags)
    await dirHandle.sync()
  } finally {
    if (dirHandle !== undefined) await dirHandle.close()
  }
}

/** Async counterpart of `writeAtomicFileSync` (same O_EXCL|O_NOFOLLOW tmp + fsync + rename semantics). */
export async function writeAtomicFileAsync(
  tmpPath: string,
  finalPath: string,
  data: Uint8Array | Buffer,
): Promise<void> {
  let fh: FileHandle | undefined
  try {
    fh = await open(
      tmpPath,
      fsConstants.O_CREAT |
        fsConstants.O_EXCL |
        fsConstants.O_WRONLY |
        (fsConstants.O_NOFOLLOW ?? 0),
      0o600,
    )
    await fh.writeFile(data)
    await fh.sync()
    await fh.close()
    fh = undefined
    await rename(tmpPath, finalPath)
  } catch (err) {
    if (fh !== undefined) {
      try {
        await fh.close()
      } catch {
        /* best-effort cleanup: original outcome is reported by the caller */
      }
    }
    try {
      await unlink(tmpPath)
    } catch {
      /* best-effort cleanup: original outcome is reported by the caller */
    }
    throw err
  }
}

/**
 * OCV5-1153 P1-5a: process-wide cooperative CPU-slice scheduler. CPU-heavy work on large payloads
 * (encoding / SHA-256 of >256 KiB spills) calls `cooperativeYield()` between small slices. Once the
 * shared slice budget is spent, callers queue FIFO and are released ONE per `setImmediate` turn, so
 * a burst of N concurrent spills costs the event loop one slice per loop turn (timers / I/O
 * callbacks run in between) instead of N x slice-cost in a single macrotask.
 */
const COOPERATIVE_SLICE_BUDGET_MS = 2
let cooperativeSliceStartMs = 0
let cooperativePumpScheduled = false
const cooperativeWaiters: Array<() => void> = []

function cooperativePump(): void {
  cooperativePumpScheduled = false
  cooperativeSliceStartMs = performance.now()
  cooperativeWaiters.shift()?.()
  if (cooperativeWaiters.length > 0) {
    cooperativePumpScheduled = true
    setImmediate(cooperativePump)
  }
}

export function cooperativeYield(): Promise<void> {
  if (
    !cooperativePumpScheduled &&
    cooperativeWaiters.length === 0 &&
    performance.now() - cooperativeSliceStartMs < COOPERATIVE_SLICE_BUDGET_MS
  ) {
    return Promise.resolve()
  }
  return new Promise<void>((resolve) => {
    cooperativeWaiters.push(resolve)
    if (!cooperativePumpScheduled) {
      cooperativePumpScheduled = true
      setImmediate(cooperativePump)
    }
  })
}

/**
 * SHA-256 over large buffers in 64 KiB slices, yielding cooperatively between slices.
 * Digest is identical to a one-shot `createHash('sha256').update(bytes)`.
 */
const SHA256_YIELD_CHUNK_BYTES = 64 * 1024
export async function sha256HexYielding(bytes: Uint8Array): Promise<string> {
  const hash = createHash('sha256')
  if (bytes.byteLength <= SHA256_YIELD_CHUNK_BYTES) {
    return hash.update(bytes).digest('hex')
  }
  for (let offset = 0; offset < bytes.byteLength; offset += SHA256_YIELD_CHUNK_BYTES) {
    await cooperativeYield()
    hash.update(bytes.subarray(offset, Math.min(offset + SHA256_YIELD_CHUNK_BYTES, bytes.byteLength)))
  }
  return hash.digest('hex')
}

export function extractSha256FromBlobRef(query: {
  readonly blobId?: string
  readonly sha256?: string
}): string | null {
  if (typeof query.sha256 === 'string' && SHA256_HEX_RE.test(query.sha256)) {
    return query.sha256
  }
  if (typeof query.blobId === 'string') {
    if (SHA256_HEX_RE.test(query.blobId)) {
      return query.blobId
    }
    const match = BLOB_ID_SHA256_RE.exec(query.blobId)
    if (match?.[1]) {
      return match[1]
    }
  }
  return null
}
