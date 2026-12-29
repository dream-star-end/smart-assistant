import { createHash, randomUUID } from 'node:crypto'
import { constants as C, type Stats } from 'node:fs'
import {
  type FileHandle,
  link,
  lstat,
  mkdir,
  open,
  realpath,
  rename,
  rmdir,
  unlink,
} from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  SEALED_MAX_BYTES,
  isGeneratedRef,
  putSealedGenerated,
  readSealedGenerated,
} from '../../src/agent-sandbox/coldGeneratedStore.js'
import {
  type ColdVolumeFileBlobStore,
  coldErrorCode,
} from '../../src/agent-sandbox/coldVolumeFiles.js'
import { coldObjectKey } from '../../src/crypto/coldVolumeEnvelope.js'
import { type GeneratedCandidate, isSafeGeneratedCandidatePath } from './generatedColdCandidates.js'

export type ColdReceipt = {
  uid: number
  relPath: string
  sha256: string
  ref: string
  size: number
  mtimeMs: number
}
export type ColdProof = Pick<ColdReceipt, 'uid' | 'relPath' | 'sha256'> & {
  /** Operators attest no live file-system consumers and a successful restore on this version. */
  access: 'proxy-only'
  expiresMs: number
  restoredRef: string
  /** Commercial operator attestation from an isolated, same-version agent recall drill. */
  agentRecall?: { via: 'oc-archive-v1'; ref: string; sha256: string; checkedMs: number }
}
export type ColdJob = {
  uid: number
  file: GeneratedCandidate
  volumeDataDir: string
  store: ColdVolumeFileBlobStore
  key: Buffer
  stagingRoot: string
  mode: 'copy' | 'release'
  proof?: ColdProof
  allowed: () => Promise<boolean>
  find: () => Promise<ColdReceipt | null>
  save: (record: ColdReceipt) => Promise<boolean>
  // Must hold the same user lifecycle lock as provisionV3Container; resolve
  // true only after CAS ledger transition and commit. No remote I/O under lock.
  promote: (receipt: ColdReceipt, detach: () => Promise<void>) => Promise<boolean>
}

const thirtyDays = 30 * 86400000
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')
const dirFlags = C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW
const pinned = (dir: FileHandle) => '/proc/self/fd/' + dir.fd

async function openParent(root: string, f: GeneratedCandidate): Promise<FileHandle> {
  if ((await realpath(root)) !== root || root === '/') throw new Error('Non-canonical volume root')
  let dir = await open(root, dirFlags)
  try {
    for (const name of f.relPath.split('/').slice(0, -1)) {
      const next = await open(pinned(dir) + '/' + name, dirFlags)
      await dir.close()
      dir = next
      if ((await dir.stat()).dev !== f.dev) throw new Error('Cross-device path')
    }
    if ((await realpath(pinned(dir))) !== join(root, dirname(f.relPath)))
      throw new Error('Parent changed')
    return dir
  } catch (error) {
    await dir.close()
    throw error
  }
}

function matches(s: Stats, f: GeneratedCandidate, moved = false) {
  return (
    s.isFile() &&
    s.nlink === 1 &&
    (s.mode & 0o7111) === 0 &&
    s.dev === f.dev &&
    s.ino === f.ino &&
    s.size === f.size &&
    s.mtimeMs === f.mtimeMs &&
    (moved || s.ctimeMs === f.ctimeMs)
  )
}

function proven(job: ColdJob, row: ColdReceipt): boolean {
  const p = job.proof
  const now = Date.now()
  return (
    !!p &&
    p.uid === job.uid &&
    p.relPath === job.file.relPath &&
    p.sha256 === row.sha256 &&
    p.restoredRef === row.ref &&
    p.access === 'proxy-only' &&
    Number.isSafeInteger(p.expiresMs) &&
    p.expiresMs > now &&
    p.expiresMs <= now + 86400000
  )
}

async function detachVerified(job: ColdJob, row: ColdReceipt, dir: FileHandle, src: string) {
  const { stagingRoot, file } = job
  const st = await lstat(stagingRoot)
  if (
    (await realpath(stagingRoot)) !== stagingRoot ||
    !st.isDirectory() ||
    st.dev !== file.dev ||
    st.uid !== process.geteuid?.() ||
    (st.mode & 0o077) !== 0
  )
    throw new Error('Untrusted recovery directory')
  const pending = join(stagingRoot, 'pending-' + randomUUID())
  await mkdir(pending, { mode: 0o700 })
  const journal = join(pending, 'receipt.json')
  const retained = join(pending, 'original')
  let moved = false
  let committed = false
  try {
    const note = await open(journal, 'wx', 0o600)
    try {
      await note.writeFile(JSON.stringify(row))
      await note.sync()
    } finally {
      await note.close()
    }
    await syncDir(pending)
    await syncDir(stagingRoot)
    committed = await job.promote(row, async () => {
      if (
        !proven(job, row) ||
        !(await job.allowed()) ||
        (await realpath(pinned(dir))) !== join(job.volumeDataDir, dirname(file.relPath)) ||
        !matches(await lstat(src), file)
      )
        throw new Error('File or permissions changed')
      // Move into a private holding directory, never unlink a freshly resolved user path.
      await rename(src, retained)
      moved = true
      if (!matches(await lstat(retained), file, true)) throw new Error('File changed during move')
      await dir.sync()
      await syncDir(pending)
    })
    if (!committed || !moved) return false
    // The database now points at a verified ciphertext. Re-hash the actual
    // staged inode before retiring it, outside the provision lock.
    const held = await open(retained, C.O_RDONLY | C.O_NOFOLLOW | C.O_NOATIME | C.O_NONBLOCK)
    try {
      const before = await held.stat()
      if (
        !matches(before, file, true) ||
        sha(await held.readFile()) !== row.sha256 ||
        (await held.stat()).ctimeMs !== before.ctimeMs
      )
        throw new Error('Recovery original changed')
    } finally {
      await held.close()
    }
    await unlink(retained)
    moved = false
    return true
  } finally {
    if (moved) {
      // Unknown commit, interruption or concurrent write: never overwrite a
      // replacement. Leave the journal + original if restoration is uncertain.
      await link(retained, src)
      await dir.sync()
      await unlink(retained)
    }
    await unlink(journal).catch(() => {})
    await rmdir(pending).catch(() => {})
  }
}

async function syncDir(path: string) {
  const f = await open(path, dirFlags)
  try {
    await f.sync()
  } finally {
    await f.close()
  }
}

async function isTrustedCopyStagingDir(stagingRoot: string): Promise<boolean> {
  try {
    const st = await lstat(stagingRoot)
    return (
      st.isDirectory() &&
      (await realpath(stagingRoot)) === stagingRoot &&
      st.uid === process.geteuid?.() &&
      (st.mode & 0o077) === 0
    )
  } catch {
    return false
  }
}

const copyReceiptFile = (stagingRoot: string, objKey: string) =>
  join(stagingRoot, `copy-${objKey}.json`)

async function readStagedCopyReceipt(
  stagingRoot: string,
  objKey: string,
  expected: Omit<ColdReceipt, 'ref'>,
): Promise<ColdReceipt | null> {
  if (!(await isTrustedCopyStagingDir(stagingRoot))) return null
  const filePath = copyReceiptFile(stagingRoot, objKey)
  let fh: FileHandle | null = null
  try {
    fh = await open(filePath, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK)
    const st = await fh.stat()
    if (!st.isFile() || st.nlink !== 1 || (st.mode & 0o077) !== 0 || st.size < 2 || st.size > 4096) {
      return null
    }
    const parsed = JSON.parse(await fh.readFile('utf8')) as Partial<ColdReceipt>
    if (
      parsed.uid === expected.uid &&
      parsed.relPath === expected.relPath &&
      parsed.sha256 === expected.sha256 &&
      parsed.size === expected.size &&
      parsed.mtimeMs === expected.mtimeMs &&
      typeof parsed.ref === 'string' &&
      isGeneratedRef(parsed.ref)
    ) {
      return parsed as ColdReceipt
    }
    return null
  } catch {
    return null
  } finally {
    await fh?.close()
  }
}

async function writeStagedCopyReceipt(
  stagingRoot: string,
  objKey: string,
  receipt: ColdReceipt,
): Promise<void> {
  if (!(await isTrustedCopyStagingDir(stagingRoot))) return
  const tmpPath = join(stagingRoot, `copy-${objKey}.${randomUUID()}.tmp`)
  const finalPath = copyReceiptFile(stagingRoot, objKey)
  let fh: FileHandle | null = null
  try {
    fh = await open(tmpPath, 'wx', 0o600)
    await fh.writeFile(JSON.stringify(receipt))
    await fh.sync()
    await fh.close()
    fh = null
    await rename(tmpPath, finalPath)
  } catch {
    await fh?.close().catch(() => {})
    await unlink(tmpPath).catch(() => {})
  }
}

async function clearStagedCopyReceipt(stagingRoot: string, objKey: string): Promise<void> {
  await unlink(copyReceiptFile(stagingRoot, objKey)).catch(() => {})
}

function isDefinitiveStagedReceiptGone(err: unknown): boolean {
  const status =
    (err as { status?: unknown; statusCode?: unknown })?.status ??
    (err as { statusCode?: unknown })?.statusCode
  if (status === 404 || status === 410) return true
  const code = coldErrorCode(err)
  return code === 'DIGEST_MISMATCH' || code === 'AUTHENTICATION_FAILED' || code === 'INVALID_ENVELOPE'
}

export async function tierOneGenerated(job: ColdJob): Promise<'skipped' | 'verified' | 'released'> {
  const { file, uid, volumeDataDir, mode, key, store } = job
  if (
    !Number.isSafeInteger(uid) ||
    uid <= 0 ||
    !isSafeGeneratedCandidatePath(file.relPath) ||
    !Number.isSafeInteger(file.size) ||
    file.size < 65536 ||
    file.size > SEALED_MAX_BYTES ||
    !(Math.max(file.atimeMs, file.mtimeMs) <= Date.now() - thirtyDays) ||
    !(await job.allowed())
  )
    return 'skipped'
  const existing = await job.find()
  if (mode === 'release' && (!existing || !proven(job, existing))) return 'skipped'
  const dir = await openParent(volumeDataDir, file)
  try {
    const src = pinned(dir) + '/' + file.relPath.split('/').at(-1)!
    if (!matches(await lstat(src), file)) return 'skipped'
    const fh = await open(src, C.O_RDONLY | C.O_NOFOLLOW | C.O_NOATIME | C.O_NONBLOCK)
    let bytes: Buffer
    try {
      if (!matches(await fh.stat(), file)) return 'skipped'
      bytes = Buffer.alloc(file.size)
      const { bytesRead } = await fh.read(bytes, 0, file.size, 0)
      if (bytesRead !== file.size || !matches(await fh.stat(), file)) return 'skipped'
    } finally {
      await fh.close()
    }
    const ctx = { uid: String(uid), relPath: file.relPath, sha256: sha(bytes) }
    const objKey = coldObjectKey(ctx, key)
    const same =
      existing?.uid === uid &&
      existing.relPath === file.relPath &&
      existing.size === file.size &&
      existing.sha256 === ctx.sha256 &&
      existing.mtimeMs === Math.floor(file.mtimeMs)
    if (same && existing) {
      await clearStagedCopyReceipt(job.stagingRoot, objKey)
      if (mode === 'copy') return 'skipped'
      await readSealedGenerated(store, existing.ref, ctx, file.size, key)
      if (!proven(job, existing) || !(await job.allowed())) return 'skipped'
      return (await detachVerified(job, existing, dir, src)) ? 'released' : 'skipped'
    }
    if (mode !== 'copy') return 'skipped'
    const expectedMeta = {
      uid,
      relPath: file.relPath,
      sha256: ctx.sha256,
      size: file.size,
      mtimeMs: Math.floor(file.mtimeMs),
    }
    let ref: string | null = null
    const staged = await readStagedCopyReceipt(job.stagingRoot, objKey, expectedMeta)
    if (staged) {
      try {
        await readSealedGenerated(store, staged.ref, ctx, file.size, key)
        ref = staged.ref
      } catch (err) {
        if (!isDefinitiveStagedReceiptGone(err)) {
          // Preserve staged receipt across transient readback errors so retries
          // re-verify the uploaded generation instead of colliding with GCS 412.
          throw err
        }
        await clearStagedCopyReceipt(job.stagingRoot, objKey)
      }
    }
    if (!ref) {
      ref = await putSealedGenerated(store, bytes, ctx, key, {
        onUploaded: async (uploadedRef) => {
          await writeStagedCopyReceipt(job.stagingRoot, objKey, {
            ...expectedMeta,
            ref: uploadedRef,
          })
        },
      })
    }
    if (
      !(await job.allowed()) ||
      !matches(await lstat(src), file) ||
      (await realpath(pinned(dir))) !== join(volumeDataDir, dirname(file.relPath))
    )
      return 'skipped'
    const saved = await job.save({ ...expectedMeta, ref })
    if (!saved) return 'skipped'
    await clearStagedCopyReceipt(job.stagingRoot, objKey)
    return 'verified'
  } finally {
    await dir.close()
  }
}
