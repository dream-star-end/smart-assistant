/**
 * Async (`node:fs/promises`) hot path of the ToolBrokerServer disk spill store (OCV5-1153 P1-5a).
 * Split out of toolBrokerDiskSpill.ts (file-size ratchet); `ToolBrokerDiskSpillStore.persistAsync`
 * / `readAndVerifyAsync` delegate here. Never blocks the event loop on fsync/read/hash.
 */
import { randomUUID } from 'node:crypto'
import { constants as fsConstants, type Stats } from 'node:fs'
import { type FileHandle, lstat, mkdir, open } from 'node:fs/promises'
import { join } from 'node:path'
import {
  type DiskSpillReadResult,
  type PersistedSpillBlobDescriptor,
  type SpillBlobMetaJson,
  SHA256_HEX_RE,
  extractSha256FromBlobRef,
  fsyncDirAsync,
  isSafeLegacyBlobId,
  sha256HexYielding,
  writeAtomicFileAsync,
} from './toolBrokerDiskSpillShared.js'

/** The path surface of `ToolBrokerDiskSpillStore` the async implementation needs. */
export interface SpillStorePaths {
  readonly spillDir: string
  readonly legacySpillDir: string
  blobPathForSha256(sha256: string): string
  metaPathForSha256(sha256: string): string
  legacyBlobPathForId(blobId: string): string
  legacyMetaPathForId(blobId: string): string
}

export async function persistSpillAsync(
  store: SpillStorePaths,
  bytes: Uint8Array,
  mimeType: string,
): Promise<PersistedSpillBlobDescriptor> {
  await mkdir(store.spillDir, { recursive: true, mode: 0o700 })
  const st = await lstat(store.spillDir)
  if (!st.isDirectory() || st.isSymbolicLink()) {
    throw new Error(`TOOL_WAL_DIR_INVALID:Spill directory is not a regular directory: ${store.spillDir}`)
  }

  const sha256 = await sha256HexYielding(bytes)
  const blobId = `blob_${sha256}`
  const byteLength = bytes.byteLength
  const binPath = store.blobPathForSha256(sha256)
  const metaPath = store.metaPathForSha256(sha256)
  const nonce = randomUUID()
  const tmpBin = join(store.spillDir, `.${sha256}.${nonce}.bin.tmp`)
  const tmpMeta = join(store.spillDir, `.${sha256}.${nonce}.meta.tmp`)

  const meta: SpillBlobMetaJson = {
    schemaVersion: 1,
    blobId,
    sha256,
    mimeType,
    bytes: byteLength,
    byteLength,
  }

  await writeAtomicFileAsync(tmpBin, binPath, bytes)
  await writeAtomicFileAsync(tmpMeta, metaPath, Buffer.from(JSON.stringify(meta), 'utf8'))
  await fsyncDirAsync(store.spillDir)

  return Object.freeze({
    blobId,
    sha256,
    mimeType,
    bytes: byteLength,
    byteLength,
    path: binPath,
  })
}

export async function readAndVerifySpillAsync(
  store: SpillStorePaths,
  query: {
  readonly blobId?: string
  readonly sha256?: string
  readonly expectedBytes?: number
  readonly fallbackMimeType?: string
}): Promise<DiskSpillReadResult> {
  const expectedSha = extractSha256FromBlobRef(query)
  if (expectedSha === null) {
    if (isSafeLegacyBlobId(query.blobId)) {
      return readLegacyVerifiedAsync(store, {
        legacyBlobId: query.blobId,
        expectedSha: null,
        expectedBytes: query.expectedBytes,
        fallbackMimeType: query.fallbackMimeType,
      })
    }
    return {
      ok: false,
      errorCode: 'TOOL_SPILLED_BLOB_CORRUPT',
      message: `Spilled blob reference lacks valid SHA-256 digest (blobId=${query.blobId ?? '<none>'})`,
    }
  }

  const binPath = store.blobPathForSha256(expectedSha)
  const metaPath = store.metaPathForSha256(expectedSha)

  let binStat: Stats
  try {
    binStat = await lstat(binPath)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      if (isSafeLegacyBlobId(query.blobId)) {
        const legacyRes = await readLegacyVerifiedAsync(store, {
          legacyBlobId: query.blobId,
          expectedSha,
          expectedBytes: query.expectedBytes,
          fallbackMimeType: query.fallbackMimeType,
        })
        if (legacyRes.ok || legacyRes.errorCode === 'TOOL_SPILLED_BLOB_CORRUPT') {
          return legacyRes
        }
      }
      return {
        ok: false,
        errorCode: 'TOOL_SPILLED_BLOB_MISSING',
        message: `Persisted spilled output file is missing: ${binPath}`,
      }
    }
    return {
      ok: false,
      errorCode: 'TOOL_SPILLED_BLOB_CORRUPT',
      message: `Failed to stat spilled output file ${binPath}: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
  if (!binStat.isFile() || binStat.isSymbolicLink()) {
    return {
      ok: false,
      errorCode: 'TOOL_SPILLED_BLOB_CORRUPT',
      message: `Spilled output path is not a regular file: ${binPath}`,
    }
  }

  let meta: SpillBlobMetaJson | null = null
  let metaExists = false
  try {
    const metaStat = await lstat(metaPath)
    metaExists = true
    if (!metaStat.isFile() || metaStat.isSymbolicLink()) {
      return {
        ok: false,
        errorCode: 'TOOL_SPILLED_BLOB_CORRUPT',
        message: `Spilled blob metadata is not a regular file: ${metaPath}`,
      }
    }
    const metaHandle = await open(metaPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0))
    try {
      const parsed = JSON.parse(await metaHandle.readFile('utf8')) as Partial<SpillBlobMetaJson>
      if (
        typeof parsed.sha256 !== 'string' ||
        parsed.sha256 !== expectedSha ||
        typeof parsed.mimeType !== 'string' ||
        parsed.mimeType.length === 0 ||
        typeof parsed.bytes !== 'number'
      ) {
        return {
          ok: false,
          errorCode: 'TOOL_SPILLED_BLOB_CORRUPT',
          message: `Spilled blob metadata checksum/schema mismatch: ${metaPath}`,
        }
      }
      meta = {
        schemaVersion: 1,
        blobId: parsed.blobId ?? `blob_${expectedSha}`,
        sha256: parsed.sha256,
        mimeType: parsed.mimeType,
        bytes: parsed.bytes,
        byteLength: typeof parsed.byteLength === 'number' ? parsed.byteLength : parsed.bytes,
      }
    } finally {
      await metaHandle.close()
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      return {
        ok: false,
        errorCode: 'TOOL_SPILLED_BLOB_CORRUPT',
        message: `Spilled blob metadata unreadable: ${metaPath}`,
      }
    }
  }

  let fh: FileHandle | undefined
  try {
    fh = await open(binPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0))
    const raw = await fh.readFile()
    const actualByteLength = raw.byteLength

    if (query.expectedBytes !== undefined && actualByteLength !== query.expectedBytes) {
      return {
        ok: false,
        errorCode: 'TOOL_SPILLED_BLOB_CORRUPT',
        message: `Spilled blob byte length mismatch for ${expectedSha}: expected ${query.expectedBytes}, got ${actualByteLength}`,
      }
    }
    if (metaExists && meta !== null && actualByteLength !== meta.bytes) {
      return {
        ok: false,
        errorCode: 'TOOL_SPILLED_BLOB_CORRUPT',
        message: `Spilled blob byte length mismatch vs metadata for ${expectedSha}: expected ${meta.bytes}, got ${actualByteLength}`,
      }
    }

    const actualSha = await sha256HexYielding(raw)
    if (actualSha !== expectedSha) {
      return {
        ok: false,
        errorCode: 'TOOL_SPILLED_BLOB_CORRUPT',
        message: `Spilled blob SHA-256 mismatch: expected ${expectedSha}, got ${actualSha}`,
      }
    }

    return {
      ok: true,
      blobId: meta?.blobId ?? `blob_${expectedSha}`,
      sha256: expectedSha,
      mimeType: meta?.mimeType ?? query.fallbackMimeType ?? 'application/octet-stream',
      bytes: new Uint8Array(raw),
      byteLength: actualByteLength,
    }
  } catch (err) {
    return {
      ok: false,
      errorCode: 'TOOL_SPILLED_BLOB_CORRUPT',
      message: `Failed reading spilled blob ${binPath}: ${err instanceof Error ? err.message : String(err)}`,
    }
  } finally {
    if (fh !== undefined) {
      try {
        await fh.close()
      } catch {
        /* best-effort cleanup: original outcome is reported by the caller */
      }
    }
  }
}

async function readLegacyVerifiedAsync(
  store: SpillStorePaths,
  params: {
  readonly legacyBlobId: string
  readonly expectedSha: string | null
  readonly expectedBytes?: number
  readonly fallbackMimeType?: string
}): Promise<DiskSpillReadResult> {
  let dirStat: Stats
  try {
    dirStat = await lstat(store.legacySpillDir)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return {
        ok: false,
        errorCode: 'TOOL_SPILLED_BLOB_MISSING',
        message: `Legacy spill directory is absent: ${store.legacySpillDir}`,
      }
    }
    return {
      ok: false,
      errorCode: 'TOOL_SPILLED_BLOB_CORRUPT',
      message: `Legacy spill directory unreadable: ${store.legacySpillDir}`,
    }
  }
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    return {
      ok: false,
      errorCode: 'TOOL_SPILLED_BLOB_CORRUPT',
      message: `Legacy spill directory is not a regular directory: ${store.legacySpillDir}`,
    }
  }

  const binPath = store.legacyBlobPathForId(params.legacyBlobId)
  const metaPath = store.legacyMetaPathForId(params.legacyBlobId)

  let binStat: Stats
  try {
    binStat = await lstat(binPath)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return {
        ok: false,
        errorCode: 'TOOL_SPILLED_BLOB_MISSING',
        message: `Persisted legacy spilled output file is missing: ${binPath}`,
      }
    }
    return {
      ok: false,
      errorCode: 'TOOL_SPILLED_BLOB_CORRUPT',
      message: `Failed to stat legacy spilled output file ${binPath}`,
    }
  }
  if (!binStat.isFile() || binStat.isSymbolicLink()) {
    return {
      ok: false,
      errorCode: 'TOOL_SPILLED_BLOB_CORRUPT',
      message: `Legacy spilled output path is not a regular file: ${binPath}`,
    }
  }

  let resolvedSha = params.expectedSha
  let metaBytes: number | undefined
  let metaMimeType: string | undefined

  try {
    const metaStat = await lstat(metaPath)
    if (!metaStat.isFile() || metaStat.isSymbolicLink()) {
      return {
        ok: false,
        errorCode: 'TOOL_SPILLED_BLOB_CORRUPT',
        message: `Legacy spilled blob metadata is not a regular file: ${metaPath}`,
      }
    }
    const metaHandle = await open(metaPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0))
    try {
      const parsed = JSON.parse(await metaHandle.readFile('utf8')) as {
        readonly sha256?: unknown
        readonly mimeType?: unknown
        readonly bytes?: unknown
      }
      if (
        typeof parsed.sha256 !== 'string' ||
        !SHA256_HEX_RE.test(parsed.sha256) ||
        typeof parsed.mimeType !== 'string' ||
        parsed.mimeType.length === 0 ||
        typeof parsed.bytes !== 'number'
      ) {
        return {
          ok: false,
          errorCode: 'TOOL_SPILLED_BLOB_CORRUPT',
          message: `Legacy spilled blob metadata schema invalid: ${metaPath}`,
        }
      }
      if (resolvedSha !== null && parsed.sha256 !== resolvedSha) {
        return {
          ok: false,
          errorCode: 'TOOL_SPILLED_BLOB_CORRUPT',
          message: `Legacy spilled blob metadata SHA-256 mismatch: expected ${resolvedSha}, got ${parsed.sha256}`,
        }
      }
      resolvedSha = parsed.sha256
      metaBytes = parsed.bytes
      metaMimeType = parsed.mimeType
    } finally {
      await metaHandle.close()
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      return {
        ok: false,
        errorCode: 'TOOL_SPILLED_BLOB_CORRUPT',
        message: `Legacy spilled blob metadata unreadable: ${metaPath}`,
      }
    }
  }

  if (resolvedSha === null) {
    return {
      ok: false,
      errorCode: 'TOOL_SPILLED_BLOB_CORRUPT',
      message: `Legacy spilled blob "${params.legacyBlobId}" lacks verifiable SHA-256 metadata`,
    }
  }

  let fh: FileHandle | undefined
  try {
    fh = await open(binPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0))
    const raw = await fh.readFile()
    const actualByteLength = raw.byteLength

    if (params.expectedBytes !== undefined && actualByteLength !== params.expectedBytes) {
      return {
        ok: false,
        errorCode: 'TOOL_SPILLED_BLOB_CORRUPT',
        message: `Legacy spilled blob byte length mismatch: expected ${params.expectedBytes}, got ${actualByteLength}`,
      }
    }
    if (metaBytes !== undefined && actualByteLength !== metaBytes) {
      return {
        ok: false,
        errorCode: 'TOOL_SPILLED_BLOB_CORRUPT',
        message: `Legacy spilled blob byte length mismatch vs metadata: expected ${metaBytes}, got ${actualByteLength}`,
      }
    }

    const actualSha = await sha256HexYielding(raw)
    if (actualSha !== resolvedSha) {
      return {
        ok: false,
        errorCode: 'TOOL_SPILLED_BLOB_CORRUPT',
        message: `Legacy spilled blob SHA-256 mismatch: expected ${resolvedSha}, got ${actualSha}`,
      }
    }

    const mimeType = metaMimeType ?? params.fallbackMimeType ?? 'application/octet-stream'
    const verifiedBytes = new Uint8Array(raw)
    // Best-effort atomic backfill into canonical `<walDir>/spill/<sha256>.bin` after verification.
    try {
      await persistSpillAsync(store, verifiedBytes, mimeType)
    } catch {
      // Read-only fallback still succeeds even if canonical backfill cannot write.
    }

    return {
      ok: true,
      blobId: params.legacyBlobId,
      sha256: resolvedSha,
      mimeType,
      bytes: verifiedBytes,
      byteLength: actualByteLength,
    }
  } catch (err) {
    return {
      ok: false,
      errorCode: 'TOOL_SPILLED_BLOB_CORRUPT',
      message: `Failed reading legacy spilled blob ${binPath}: ${err instanceof Error ? err.message : String(err)}`,
    }
  } finally {
    if (fh !== undefined) {
      try {
        await fh.close()
      } catch {
        /* best-effort cleanup: original outcome is reported by the caller */
      }
    }
  }
}
