// File staging, upload verification, stored file lookup, and orphan directory cleanup for MuseBridgeHub.

import { createHash } from 'node:crypto'
import { access, appendFile, mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'

import type { BoxExecVideoSuccess } from './boxExecVideo.js'
import type { MuseDurability } from './durable.js'
import {
  type HubJob,
  type MuseFileView,
  type Outcome,
  fail,
  isObj,
  museFileName,
} from './hubTypes.js'
import {
  DONE_RETAIN_MS,
  JOB_ID_RE,
  MIME_EXT,
  MUSE_LIMITS,
  MuseError,
  mimeAllowed,
  perFileLimit,
  sniffMime,
} from './protocol.js'
import type { MuseJobRecord, MuseStore } from './store.js'

async function readMagicHeader(filePath: string): Promise<Buffer> {
  const fh = await open(filePath, 'r')
  try {
    const buf = Buffer.alloc(16)
    const { bytesRead } = await fh.read(buf, 0, 16, 0)
    return buf.subarray(0, bytesRead)
  } finally {
    await fh.close()
  }
}

export async function cleanOrphanJobDirs(
  root: string,
  orphanGraceMs: number,
  durability?: MuseDurability,
): Promise<void> {
  await mkdir(root, { recursive: true, mode: 0o700 })
  // One master (no grace): every leftover is from a dead process. A/B slots share the directory:
  // only job directories older than any live job of either slot can go.
  const cutoff = Date.now() - orphanGraceMs - DONE_RETAIN_MS
  for (const name of await readdir(root)) {
    if (!JOB_ID_RE.test(name)) continue
    if (await durability?.protectedFile(name)) continue
    const dir = join(root, name)
    if (orphanGraceMs > 0) {
      const st = await stat(dir).catch(() => null)
      if (!st || st.mtimeMs >= cutoff) continue
    }
    await rm(dir, { recursive: true, force: true })
  }
}

export async function writeJobChunk(params: {
  root: string
  job: HubJob
  jobId: string
  nonce: string
  idx: number
  n: number
  data: Buffer
  sha256: string
  now: () => number
  requireRunning: (jobId: string, nonce: string) => HubJob
  finish: (job: HubJob, outcome: Outcome) => void
}): Promise<void> {
  const { root, job, jobId, nonce, idx, n, data, sha256, now, requireRunning, finish } = params
  if (!Number.isInteger(idx) || idx < 0 || idx >= MUSE_LIMITS.max_files) {
    throw new MuseError(400, 'BAD_FILE_INDEX', 'file index out of range')
  }
  if (!Number.isInteger(n) || n < 0) {
    throw new MuseError(400, 'BAD_CHUNK_INDEX', 'bad chunk index')
  }
  if (data.length > MUSE_LIMITS.chunk_bytes) {
    throw new MuseError(413, 'CHUNK_TOO_LARGE', 'chunk exceeds the chunk size limit')
  }
  if (createHash('sha256').update(data).digest('hex') !== sha256) {
    throw new MuseError(400, 'CHUNK_SHA_MISMATCH', 'chunk sha256 does not match')
  }
  if (job.uploadBusy) throw new MuseError(429, 'UPLOAD_BUSY', 'another chunk is being written')
  let up = job.uploads.get(idx)
  if (!up) {
    up = { chunks: 0, bytes: 0, hash: createHash('sha256'), lastChunkSha: null }
    job.uploads.set(idx, up)
  }
  // A retried PUT whose response was lost: same index, same content → already stored.
  if (n === up.chunks - 1 && up.lastChunkSha === sha256) return
  if (n !== up.chunks) throw new MuseError(400, 'CHUNK_OUT_OF_ORDER', 'chunks must be sequential')
  if (data.length === 0 && n > 0) throw new MuseError(400, 'EMPTY_CHUNK', 'empty chunk')
  let total = data.length
  for (const u of job.uploads.values()) total += u.bytes
  if (up.bytes + data.length > perFileLimit(job.spec.kind) || total > MUSE_LIMITS.job_max_bytes) {
    finish(job, fail('MUSE_FILE_TOO_LARGE', 'the generated file exceeds the size limit'))
    throw new MuseError(410, 'JOB_GONE', 'file too large; job failed')
  }
  job.uploadBusy = true
  try {
    const dir = join(root, job.id, nonce)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await appendFile(join(dir, `${idx}.part`), data, { mode: 0o600 })
  } finally {
    if (job.nonce === nonce) job.uploadBusy = false
  }
  requireRunning(jobId, nonce)
  if (job.state !== 'running') throw new MuseError(410, 'JOB_GONE', 'job is no longer running')
  up.hash.update(data)
  up.chunks += 1
  up.bytes += data.length
  up.lastChunkSha = sha256
  job.lastBeatAt = now()
}

export async function verifyHatchUploads(
  root: string,
  job: HubJob,
  raw: unknown,
): Promise<MuseFileView[]> {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MUSE_LIMITS.max_files) {
    throw new MuseError(400, 'BAD_RESULT', 'result must list 1-4 files')
  }
  if (job.uploads.size !== raw.length) {
    throw new MuseError(400, 'BAD_RESULT', 'uploaded files and result files differ')
  }
  const out: MuseFileView[] = []
  for (const [i, f] of raw.entries()) {
    const up = job.uploads.get(i)
    if (!isObj(f) || f.idx !== i || !up) {
      throw new MuseError(400, 'BAD_RESULT', 'file index mismatch')
    }
    if (f.chunks !== up.chunks || f.bytes !== up.bytes) {
      throw new MuseError(400, 'BAD_RESULT', `file ${i} size or chunk count mismatch`)
    }
    const digest = up.hash.copy().digest('hex')
    if (f.sha256 !== digest) throw new MuseError(400, 'BAD_RESULT', `file ${i} sha256 mismatch`)
    const head = await readMagicHeader(join(root, job.id, job.nonce, `${i}.part`))
    const mime = sniffMime(head)
    if (!mime || !mimeAllowed(job.spec.kind, mime) || f.mime !== mime) {
      throw new MuseError(400, 'BAD_RESULT', `file ${i} is not an allowed ${job.spec.kind} type`)
    }
    out.push({
      idx: i,
      // Never trust the bridge-supplied name; derive it.
      filename: museFileName(job.spec.kind, job.id, i, mime),
      mime,
      bytes: up.bytes,
      sha256: digest,
    })
  }
  for (const f of out) {
    await rename(
      join(root, job.id, job.nonce, `${f.idx}.part`),
      join(root, job.id, ...(job.durable ? [job.nonce] : []), `${f.idx}.bin`),
    )
  }
  return out
}

/** Same limits and type checks a hatch upload gets (count, size, sniffed MP4). */
export async function verifyBoxExecFiles(
  job: HubJob,
  raw: BoxExecVideoSuccess['files'],
): Promise<MuseFileView[]> {
  if (raw.length === 0 || raw.length > MUSE_LIMITS.max_files) {
    throw new MuseError(502, 'MUSE_BAD_OUTPUT', 'relay returned no files or too many files')
  }
  const out: MuseFileView[] = []
  let total = 0
  for (const [i, f] of raw.entries()) {
    if (f.idx !== i) throw new MuseError(502, 'MUSE_BAD_OUTPUT', 'relay file index mismatch')
    total += f.bytes
    if (f.bytes > perFileLimit(job.spec.kind) || total > MUSE_LIMITS.job_max_bytes) {
      throw new MuseError(502, 'MUSE_FILE_TOO_LARGE', 'the generated file exceeds the size limit')
    }
    const head = await readMagicHeader(f.path)
    const mime = sniffMime(head)
    if (!mime || !mimeAllowed(job.spec.kind, mime)) {
      throw new MuseError(502, 'MUSE_BAD_OUTPUT', `relay file ${i} is not an allowed video type`)
    }
    out.push({
      idx: i,
      filename: museFileName(job.spec.kind, job.id, i, mime),
      mime,
      bytes: f.bytes,
      sha256: f.sha256,
    })
  }
  return out
}

/** A succeeded row's files, when every one is still in the state directory. */
export async function loadStoredFiles(
  root: string,
  rec: MuseJobRecord,
): Promise<MuseFileView[] | null> {
  if (!rec.files?.length) return null
  const out: MuseFileView[] = []
  for (const [idx, f] of rec.files.entries()) {
    if (!MIME_EXT[f.mime]) return null
    try {
      await access(join(root, rec.id, ...(rec.durable ? [rec.durable.nonce] : []), `${idx}.bin`))
    } catch {
      return null
    }
    out.push({ idx, filename: museFileName(rec.kind, rec.id, idx, f.mime), ...f })
  }
  return out
}

/** Path of a finished file, for the owner only. */
export async function resolveOwnerFile(
  root: string,
  jobs: Map<string, HubJob>,
  store: MuseStore,
  userId: string,
  jobId: string,
  idx: number,
): Promise<{ path: string; file: MuseFileView } | null> {
  const job = jobs.get(jobId)
  let files: MuseFileView[] | null = null
  let durable = job?.durable
  if (job && job.userId === userId) {
    files = job.outcome?.ok ? job.outcome.files : null
  } else {
    const rec = await store.findJob(userId, jobId)
    durable = rec?.durable
    files = rec?.status === 'succeeded' ? await loadStoredFiles(root, rec) : null
  }
  const file = files?.find((f) => f.idx === idx)
  return file
    ? { path: join(root, jobId, ...(durable ? [durable.nonce] : []), `${idx}.bin`), file }
    : null
}
