/**
 * 会话产出物自动归集 + 上传参考资料 excerpt 提取。
 *
 * 产出物:扫助手正文里的 `/home/agent/.openclaude/generated/...` 绝对路径,
 * 以及会话 cwd `workspace/sessions/<id>/` 下的顶层文件（复制进 generated/session-ws/
 * 后再登记，以符合 containerPath 白名单）。登记为 source='output'。失败不得影响回合收口。
 *
 * 容器里(有 master 地址与容器令牌)必须登记到 master:容器自己的 sessions
 * 后端是本地 SQLite,界面读的是 master 的 PG,登记在本地等于没登记。项目
 * 取回合开始时解析出的 chat project(冻结),不取登记那一刻会话所在项目。
 * master 暂时不可达时重试,仍失败就写进本地待登记队列,下次归集时补发。
 *
 * 版本:登记前先把产出当前的字节复制进与上传同一个内容寻址区(sha256),登记行
 * 带 digest + url 指向这份不可变副本,containerPath 只作源路径。同一路径写两次
 * 不同内容 = 两个版本,各自可下载;源文件之后被覆盖或删除不影响旧版本。
 */
import { createHash, randomUUID } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import {
  appendFile,
  chmod,
  copyFile,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
  type FileHandle,
} from 'node:fs/promises'
import { basename, dirname, join, sep } from 'node:path'
import { sleep as kernelSleep } from '@openclaude/kernel'
import {
  createProjectAsset,
  digestFromProjectAssetUrl,
  parseProjectAssetContainerPath,
  parseProjectAssetExcerpt,
  parseProjectAssetName,
  paths as storagePaths,
  PROJECT_ASSET_EXCERPT_MAX,
  PROJECT_ASSET_URL_RE,
} from '@openclaude/storage'
import { isCanonicalSessionId, PROJECT_ASSETS_REGISTER_PATH } from '@openclaude/protocol'
import { request as undiciRequest } from 'undici'
import { parseDocument } from './documentParser.js'
import { deduplicateColdGeneratedCasFiles } from './generatedCasDedup.js'
import { createLogger } from './logger.js'

const log = createLogger({ module: 'projectAssets' })

export const GENERATED_OUTPUT_PATH_RE = /\/home\/agent\/\.openclaude\/generated\/[^\s<"'\`>]+/g
export const PROJECT_ASSET_TURN_COLLECT_MAX = 5
/** Outputs above this are registered by source path only, without a version copy. */
export const OUTPUT_VERSION_COPY_MAX_BYTES = 512 * 1024 * 1024
/** Threshold above which CAS large-file quota is enforced before version copy (OCV5-725). */
export const OUTPUT_VERSION_LARGE_THRESHOLD_BYTES = 50 * 1024 * 1024
/** Maximum cumulative bytes of >50 MiB version copies in CAS before falling back to source path. */
export const OUTPUT_VERSION_LARGE_CAS_QUOTA_BYTES = 2 * 1024 * 1024 * 1024
const GENERATED_PREFIX = '/home/agent/.openclaude/generated/'
/** Session-isolated agent cwd (Write tool default). Not in the asset path allowlist. */
const WORKSPACE_SESSIONS_PREFIX = '/home/agent/.openclaude/workspace/sessions/'
/** Promoted copies of workspace session files live here so register stays on generated/. */
const GENERATED_SESSION_WS_REL = 'session-ws/'
const COPY_CHUNK_BYTES = 1024 * 1024
const EXCERPT_PARSE_TIMEOUT_MS = 8_000
const EXCERPT_TEXT_BYTES_MAX = 16 * 1024

const TRAILING_PUNCT_CHARS = new Set([
  '.', ',', ';', ':', '!', '?', '。', '，', '、', ')', ']', '}', '>',
])

function stripTrailingAssetPunct(raw: string): string {
  let end = raw.length
  while (end > 0 && TRAILING_PUNCT_CHARS.has(raw[end - 1]!)) end -= 1
  return end === raw.length ? raw : raw.slice(0, end)
}

const EXT_MIME: Record<string, string> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  txt: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  mp4: 'video/mp4',
  webm: 'video/webm',
  html: 'text/html',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}

export function mimeFromAssetName(name: string): string | undefined {
  const ext = name.split('.').pop()?.toLowerCase()
  return ext ? EXT_MIME[ext] : undefined
}

export function extractGeneratedOutputPaths(text: string): string[] {
  if (!text) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const match of text.matchAll(GENERATED_OUTPUT_PATH_RE)) {
    const raw = stripTrailingAssetPunct(match[0])
    const parsed = parseProjectAssetContainerPath(raw)
    if (!parsed || !parsed.startsWith('/home/agent/.openclaude/generated/')) continue
    if (seen.has(parsed)) continue
    seen.add(parsed)
    out.push(parsed)
    if (out.length >= PROJECT_ASSET_TURN_COLLECT_MAX) break
  }
  return out
}

/** Absolute container path for one session's isolated workspace cwd. */
export function sessionWorkspaceContainerDir(sessionId: string): string | null {
  if (!isCanonicalSessionId(sessionId)) return null
  return `${WORKSPACE_SESSIONS_PREFIX}${sessionId}`
}

/**
 * Copy (or hardlink) top-level regular files from workspace/sessions/<id>/ into
 * generated/session-ws/<id>/ so they can be registered under the generated/
 * containerPath allowlist. Returns generated absolute paths (deduped, capped).
 * OCV5-625: Write-tool outputs land in session cwd, not generated/.
 */
export async function promoteSessionWorkspaceOutputs(
  sessionId: string,
  roots: OutputVersionRoots = defaultOutputRoots(),
  opts?: { max?: number },
): Promise<string[]> {
  const max = opts?.max ?? PROJECT_ASSET_TURN_COLLECT_MAX
  if (max <= 0) return []
  const containerDir = sessionWorkspaceContainerDir(sessionId)
  if (!containerDir) return []
  const wsRoot = roots.workspaceSessions ?? WORKSPACE_SESSIONS_PREFIX.slice(0, -1)
  const sessionFsDir = join(wsRoot, sessionId)
  let names: string[]
  try {
    names = await readdir(sessionFsDir)
  } catch (err) {
    if ((err as { code?: string }).code === 'ENOENT') return []
    log.warn('session workspace readdir failed', { sessionId }, err)
    return []
  }
  let rootReal: string
  try {
    rootReal = await realpath(wsRoot)
  } catch {
    return []
  }
  let generatedReal: string
  try {
    await mkdir(roots.generated, { recursive: true })
    generatedReal = await realpath(roots.generated)
  } catch {
    return []
  }

  type Cand = { name: string; real: string; mtimeMs: number; alreadyPromoted: boolean; destFs: string; destRel: string }
  const cands: Cand[] = []
  for (const name of names) {
    if (!name || name.startsWith('.')) continue
    if (name.includes('/') || name.includes(String.fromCharCode(92)) || name.includes('..')) continue
    const abs = join(sessionFsDir, name)
    let st
    try {
      st = await lstat(abs)
    } catch {
      continue
    }
    // Skip symlinks at the source (lstat: isSymbolicLink true even when target is a file).
    if (st.isSymbolicLink() || !st.isFile()) continue
    let real: string
    try {
      real = await realpath(abs)
    } catch {
      continue
    }
    if (!real.startsWith(rootReal + sep)) {
      log.warn('session workspace file resolves outside sessions root, skipped', { sessionId, name })
      continue
    }
    const destRel = `${GENERATED_SESSION_WS_REL}${sessionId}/${name}`
    const destFs = join(roots.generated, destRel)
    let alreadyPromoted = false
    try {
      const dstSt = await lstat(destFs)
      // Treat only a regular file as "already promoted"; a dangling/hostile symlink is not.
      alreadyPromoted = dstSt.isFile() && !dstSt.isSymbolicLink()
    } catch {
      alreadyPromoted = false
    }
    cands.push({ name, real, mtimeMs: st.mtimeMs, alreadyPromoted, destFs, destRel })
  }

  // Prefer not-yet-promoted so later turns can register new files under the per-turn cap;
  // among equals, newer mtime first. Already-promoted fill remaining slots (re-register / rehome).
  cands.sort((a, b) => {
    if (a.alreadyPromoted !== b.alreadyPromoted) return a.alreadyPromoted ? 1 : -1
    return b.mtimeMs - a.mtimeMs
  })

  const out: string[] = []
  for (const c of cands) {
    if (out.length >= max) break
    try {
      await mkdir(dirname(c.destFs), { recursive: true })
      // Ensure dest parent stays under generated (no symlink escape via parent).
      const destParentReal = await realpath(dirname(c.destFs))
      if (!destParentReal.startsWith(generatedReal + sep) && destParentReal !== generatedReal) {
        log.warn('promote dest parent outside generated, skipped', { sessionId, name: c.name })
        continue
      }
      await materializePromotedCopy(c.real, c.destFs)
    } catch (err) {
      log.warn('promote session workspace file failed', { sessionId, name: c.name }, err)
      continue
    }
    const containerPath = `${GENERATED_PREFIX}${c.destRel}`
    const parsed = parseProjectAssetContainerPath(containerPath)
    if (!parsed) continue
    out.push(parsed)
  }
  return out
}

/**
 * Place source bytes at destFs without following a pre-existing dest symlink
 * (copyFile would otherwise overwrite the symlink target outside generated/).
 */
async function materializePromotedCopy(srcReal: string, destFs: string): Promise<void> {
  try {
    const dstSt = await lstat(destFs)
    if (dstSt.isSymbolicLink() || !dstSt.isFile()) {
      await rm(destFs, { force: true })
    }
  } catch (err) {
    if ((err as { code?: string }).code !== 'ENOENT') throw err
  }
  const tmp = `${destFs}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`
  try {
    try {
      await link(srcReal, tmp)
    } catch (linkErr) {
      const code = (linkErr as { code?: string }).code
      if (code === 'EXDEV' || code === 'EEXIST') {
        await copyFile(srcReal, tmp)
      } else {
        throw linkErr
      }
    }
    // rename replaces a regular file atomically; if a symlink reappeared, unlink first.
    try {
      await rename(tmp, destFs)
    } catch (renErr) {
      const code = (renErr as { code?: string }).code
      if (code === 'EEXIST' || code === 'ENOTEMPTY') {
        await rm(destFs, { force: true })
        await rename(tmp, destFs)
      } else {
        throw renErr
      }
    }
  } finally {
    await rm(tmp, { force: true }).catch(() => {})
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
    p.then(
      (v) => {
        clearTimeout(t)
        resolve(v)
      },
      (e) => {
        clearTimeout(t)
        reject(e)
      },
    )
  })
}

export function resolveUploadExcerptPath(url?: string | null, containerPath?: string | null): string | null {
  const parsedPath = containerPath ? parseProjectAssetContainerPath(containerPath) : null
  if (parsedPath) return parsedPath
  if (url && PROJECT_ASSET_URL_RE.test(url)) {
    return `/home/agent/.openclaude/uploads/${url.slice('/api/media/'.length)}`
  }
  return null
}

function isExcerptableMime(mime: string | undefined, pathOrName: string): boolean {
  const m = (mime ?? '').toLowerCase()
  const p = pathOrName.toLowerCase()
  if (m === 'application/pdf' || p.endsWith('.pdf')) return true
  if (m.includes('wordprocessingml.document') || p.endsWith('.docx')) return true
  if (m.startsWith('text/')) return true
  if (m === 'application/json' || m === 'application/csv' || m === 'text/csv' || m === 'text/markdown') return true
  if (/\.(md|markdown|csv|json|txt)$/.test(p)) return true
  return false
}

async function readPlainExcerpt(filePath: string): Promise<string | null> {
  const buf = await readFile(filePath)
  const slice = buf.subarray(0, Math.min(buf.length, EXCERPT_TEXT_BYTES_MAX))
  const text = slice.toString('utf8').replace(/\u0000/g, '')
  const excerpt = parseProjectAssetExcerpt(text)
  return excerpt
}

/** 尽力解析前 2000 字符;失败/超时返回 null,调用方不得因此拒绝登记。 */
export async function tryExtractProjectAssetExcerpt(opts: {
  source: string
  mime?: string | null
  url?: string | null
  containerPath?: string | null
  name?: string | null
}): Promise<string | null> {
  if (opts.source !== 'upload') return null
  const filePath = resolveUploadExcerptPath(opts.url, opts.containerPath)
  if (!filePath) return null
  const hint = `${opts.mime ?? ''} ${opts.name ?? ''} ${filePath}`
  if (!isExcerptableMime(opts.mime ?? undefined, hint)) return null
  try {
    const mime = (opts.mime ?? mimeFromAssetName(opts.name ?? filePath) ?? '').toLowerCase()
    const looksDoc =
      mime === 'application/pdf' ||
      mime.includes('wordprocessingml.document') ||
      filePath.toLowerCase().endsWith('.pdf') ||
      filePath.toLowerCase().endsWith('.docx')
    if (looksDoc) {
      const parsed = await withTimeout(
        parseDocument(filePath, mime || 'application/octet-stream'),
        EXCERPT_PARSE_TIMEOUT_MS,
        'asset excerpt parseDocument',
      )
      if (!parsed?.markdown) return null
      return parseProjectAssetExcerpt(parsed.markdown.slice(0, PROJECT_ASSET_EXCERPT_MAX))
    }
    return await withTimeout(readPlainExcerpt(filePath), EXCERPT_PARSE_TIMEOUT_MS, 'asset excerpt read')
  } catch (err) {
    log.warn('asset excerpt extraction failed', { filePath }, err)
    return null
  }
}

const ENV_MASTER_URL = 'OPENCLAUDE_V3_MASTER_BASE_URL'
const ENV_CONTAINER_TOKEN = 'OPENCLAUDE_V3_CONTAINER_TOKEN'
const REGISTER_TIMEOUT_MS = 5_000
const REGISTER_RETRY_DELAYS_MS = [0, 1_000, 5_000]
const SPOOL_MAX_ENTRIES = 500
const SPOOL_FLUSH_MIN_INTERVAL_MS = 60_000

export interface OutputAssetItem {
  containerPath: string
  name: string
  mime?: string
  size?: number
  /** sha256 of the version copy; absent when the output was not copied (too big / copy failed). */
  digest?: string
  /** `/api/media/<digest>.<ext>` of the version copy; always sent together with digest. */
  url?: string
  /** Source file mtime (ms) when these bytes were read; lets the master tell a replay from a rewrite. */
  capturedAt?: number
}

/** Where outputs are read from and where version copies go (test seam). */
export interface OutputVersionRoots {
  /** Real directory behind `/home/agent/.openclaude/generated/`. */
  generated: string
  /** Content-addressed store, the same directory uploads land in (served by /api/media). */
  cas: string
  /** Real directory behind `/home/agent/.openclaude/workspace/sessions/` (test seam). */
  workspaceSessions?: string
  /** Optional override for per-file copy cap (test seam). */
  maxCopyBytes?: number
  /** Optional override for cumulative >50 MiB CAS quota (test seam). */
  largeVersionQuotaBytes?: number
}

export interface CapturedOutputVersion {
  size: number
  digest?: string
  url?: string
  capturedAt?: number
}

/** One registration request; also the shape of a pending spool line. */
export interface OutputAssetRegistration {
  sessionId: string
  /** Chat project frozen at turn start; absent = unknown, master infers. */
  projectId?: string | null
  items: OutputAssetItem[]
}

export interface CollectSessionOutputAssetsOpts {
  userId: string
  sessionId: string
  assistantText: string
  /** Chat project the turn resolved when it started. undefined = not resolved (flag off). */
  chatProjectId?: string | null
  env?: NodeJS.ProcessEnv
  fetcher?: typeof undiciRequest
  sleep?: (ms: number) => Promise<void>
  spoolFile?: string
  /** Test seam: outputs live under /home/agent, which tests cannot create. */
  outputRoots?: OutputVersionRoots
}

type RegisterOutcome = 'registered' | 'rejected' | 'unreachable'

function defaultOutputRoots(): OutputVersionRoots {
  return { generated: GENERATED_PREFIX.slice(0, -1), cas: storagePaths.uploadsDir }
}

/** Storage suffix from the output's own name; same charset PROJECT_ASSET_URL_RE accepts. */
export function outputVersionExt(name: string): string {
  const m = name.match(/\.([A-Za-z0-9]{1,32})$/)
  return m ? m[1]!.toLowerCase() : 'bin'
}

async function writeAll(fh: FileHandle, chunk: Buffer): Promise<void> {
  let off = 0
  while (off < chunk.length) {
    const { bytesWritten } = await fh.write(chunk, off, chunk.length - off)
    off += bytesWritten
  }
}

/**
 * Copy the already-opened source into the content-addressed store, hashing
 * exactly the bytes copied (a file rewritten mid-copy still gets a digest
 * that matches what is stored). Publish is tmp + link, like uploads: an
 * existing `<digest>.<ext>` is the same bytes and is kept.
 */
const largeCasCopyLocks = new Map<string, Promise<void>>()

async function withLargeCasLock<T>(casDir: string, fn: () => Promise<T>): Promise<T> {
  const prev = largeCasCopyLocks.get(casDir) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = prev.then(() => gate)
  largeCasCopyLocks.set(casDir, tail)
  await prev
  try {
    return await fn()
  } finally {
    release()
    if (largeCasCopyLocks.get(casDir) === tail) {
      largeCasCopyLocks.delete(casDir)
    }
  }
}

async function sumLargeCasBytes(casDir: string, thresholdBytes: number): Promise<number> {
  let names: string[]
  try {
    names = await readdir(casDir)
  } catch {
    return 0
  }
  let total = 0
  for (const entry of names) {
    if (entry.startsWith('.tmp-')) continue
    try {
      const st = await lstat(join(casDir, entry))
      if (st.isFile() && st.size > thresholdBytes) total += st.size
    } catch {
      // ignore concurrent removals
    }
  }
  return total
}

async function publishCasVersionFile(
  tmp: string,
  finalPath: string,
  digest: string,
  copied: number,
  casDir: string,
  quotaBytes: number,
): Promise<void> {
  if (copied > OUTPUT_VERSION_LARGE_THRESHOLD_BYTES) {
    const usedLargeBytes = await sumLargeCasBytes(casDir, OUTPUT_VERSION_LARGE_THRESHOLD_BYTES)
    const existingSameDigest = await lstat(finalPath).catch(() => null)
    const alreadyCountedBytes =
      existingSameDigest && existingSameDigest.isFile() && existingSameDigest.size > OUTPUT_VERSION_LARGE_THRESHOLD_BYTES
        ? existingSameDigest.size
        : 0
    if (usedLargeBytes - alreadyCountedBytes + copied > quotaBytes) {
      throw new Error('output exceeded large version CAS quota')
    }
  }
  try {
    await link(tmp, finalPath)
  } catch (err) {
    if ((err as { code?: string }).code !== 'EEXIST') throw err
    // Same digest already stored. Anything that is not a regular file of the
    // exact verified digest there is not those bytes: replace it.
    if (!(await verifyExistingCasFile(finalPath, digest, copied))) {
      await rename(tmp, finalPath)
    }
  }
}

async function hashFileHandle(
  fh: FileHandle,
  maxBytes: number,
): Promise<{ digest: string; size: number }> {
  const hash = createHash('sha256')
  const buf = Buffer.allocUnsafe(COPY_CHUNK_BYTES)
  let size = 0
  for (;;) {
    const { bytesRead } = await fh.read(buf, 0, buf.length, size)
    if (bytesRead === 0) break
    size += bytesRead
    if (size > maxBytes) throw new Error('output grew past the version copy cap')
    hash.update(buf.subarray(0, bytesRead))
  }
  return { digest: hash.digest('hex'), size }
}

async function verifyExistingCasFile(
  finalPath: string,
  expectedDigest: string,
  expectedSize: number,
): Promise<boolean> {
  let existingSt: Awaited<ReturnType<typeof lstat>>
  try {
    existingSt = await lstat(finalPath)
  } catch {
    return false
  }
  if (!existingSt.isFile() || existingSt.size !== expectedSize) return false
  let fh: FileHandle | null = null
  try {
    fh = await open(finalPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK)
    const st = await fh.stat()
    if (!st.isFile() || st.size !== expectedSize) return false
    const { digest, size } = await hashFileHandle(fh, expectedSize)
    return size === expectedSize && digest === expectedDigest
  } catch {
    return false
  } finally {
    await fh?.close().catch(() => {})
  }
}

async function probeExistingCasHit(
  src: FileHandle,
  name: string,
  casDir: string,
  maxCopyBytes: number,
): Promise<CapturedOutputVersion | null> {
  const { digest, size } = await hashFileHandle(src, maxCopyBytes)
  const finalName = `${digest}.${outputVersionExt(name)}`
  const finalPath = join(casDir, finalName)
  if (await verifyExistingCasFile(finalPath, digest, size)) {
    return { size, digest, url: `/api/media/${finalName}` }
  }
  return null
}

/**
 * Attempt zero-block copy-on-write reflink into `tmp` via `/proc/self/fd/<fd>`.
 * Succeeds atomically on CoW filesystems (XFS/Btrfs/APFS) while staying immune
 * to subsequent in-place O_TRUNC overwrites of the source file. On ext4
 * (EOPNOTSUPP) or unsupported environments, returns null to fall back cleanly.
 */
async function tryReflinkIntoTmp(
  src: FileHandle,
  tmp: string,
  maxCopyBytes: number,
): Promise<{ digest: string; size: number } | null> {
  if (src.fd < 0) return null
  try {
    await copyFile(
      `/proc/self/fd/${src.fd}`,
      tmp,
      fsConstants.COPYFILE_EXCL | fsConstants.COPYFILE_FICLONE_FORCE,
    )
  } catch {
    await rm(tmp, { force: true }).catch(() => {})
    return null
  }
  let tmpFh: FileHandle | null = null
  try {
    tmpFh = await open(tmp, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK)
    const st = await tmpFh.stat()
    if (!st.isFile()) {
      await rm(tmp, { force: true }).catch(() => {})
      return null
    }
    const verified = await hashFileHandle(tmpFh, maxCopyBytes)
    await chmod(tmp, 0o644)
    return verified
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {})
    throw err
  } finally {
    await tmpFh?.close().catch(() => {})
  }
}

async function copyIntoCas(
  src: FileHandle,
  name: string,
  casDir: string,
  maxCopyBytes: number = OUTPUT_VERSION_COPY_MAX_BYTES,
  largeQuotaCheck?: { usedBeforeCopy?: number; quotaBytes: number; lockAlreadyHeld: boolean },
  opts?: { skipCasHitProbe?: boolean },
): Promise<CapturedOutputVersion> {
  await mkdir(casDir, { recursive: true })
  if (!opts?.skipCasHitProbe) {
    const hit = await probeExistingCasHit(src, name, casDir, maxCopyBytes)
    if (hit) return hit
  }
  const tmp = join(casDir, `.tmp-output-${process.pid}-${randomUUID()}`)
  const quotaBytes = largeQuotaCheck?.quotaBytes ?? OUTPUT_VERSION_LARGE_CAS_QUOTA_BYTES
  try {
    let digest: string
    let copied: number
    const reflunk = await tryReflinkIntoTmp(src, tmp, maxCopyBytes)
    if (reflunk) {
      copied = reflunk.size
      digest = reflunk.digest
      if (
        largeQuotaCheck &&
        copied > OUTPUT_VERSION_LARGE_THRESHOLD_BYTES &&
        (copied > largeQuotaCheck.quotaBytes ||
          (largeQuotaCheck.usedBeforeCopy !== undefined &&
            largeQuotaCheck.usedBeforeCopy + copied > largeQuotaCheck.quotaBytes))
      ) {
        throw new Error('output exceeded large version CAS quota')
      }
    } else {
      const out = await open(tmp, 'wx', 0o644)
      const hash = createHash('sha256')
      copied = 0
      try {
        const buf = Buffer.allocUnsafe(COPY_CHUNK_BYTES)
        for (;;) {
          const { bytesRead } = await src.read(buf, 0, buf.length, copied)
          if (bytesRead === 0) break
          copied += bytesRead
          if (copied > maxCopyBytes) throw new Error('output grew past the version copy cap')
          if (
            largeQuotaCheck &&
            copied > OUTPUT_VERSION_LARGE_THRESHOLD_BYTES &&
            (copied > largeQuotaCheck.quotaBytes ||
              (largeQuotaCheck.usedBeforeCopy !== undefined &&
                largeQuotaCheck.usedBeforeCopy + copied > largeQuotaCheck.quotaBytes))
          ) {
            throw new Error('output exceeded large version CAS quota')
          }
          const chunk = buf.subarray(0, bytesRead)
          hash.update(chunk)
          await writeAll(out, chunk)
        }
        await out.chmod(0o644)
      } finally {
        await out.close()
      }
      digest = hash.digest('hex')
    }
    const finalName = `${digest}.${outputVersionExt(name)}`
    const finalPath = join(casDir, finalName)
    if (copied > OUTPUT_VERSION_LARGE_THRESHOLD_BYTES && !largeQuotaCheck?.lockAlreadyHeld) {
      await withLargeCasLock(casDir, async () => {
        await publishCasVersionFile(tmp, finalPath, digest, copied, casDir, quotaBytes)
      })
    } else {
      await publishCasVersionFile(tmp, finalPath, digest, copied, casDir, quotaBytes)
    }
    return { size: copied, digest, url: `/api/media/${finalName}` }
  } finally {
    await rm(tmp, { force: true })
  }
}

/**
 * Capture the current bytes of one output as an immutable version.
 * null = do not register (missing, not a regular file, or resolving outside
 * generated/ through a symlink). Over the cap, or if the copy fails, only
 * the size comes back and the output is registered by source path as before.
 */
export async function captureOutputVersion(
  containerPath: string,
  roots: OutputVersionRoots = defaultOutputRoots(),
): Promise<CapturedOutputVersion | null> {
  if (!containerPath.startsWith(GENERATED_PREFIX)) return null
  const rootReal = await realpath(roots.generated)
  const real = await realpath(join(rootReal, containerPath.slice(GENERATED_PREFIX.length)))
  if (!real.startsWith(rootReal + sep)) {
    log.warn('output path resolves outside generated/, not registered', { containerPath })
    return null
  }
  // O_NONBLOCK: opening a FIFO with no writer would otherwise wait forever and
  // pin a libuv worker thread. Only a regular file is ever read.
  const src = await open(real, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK)
  try {
    // A directory swapped for a symlink between realpath and open is caught
    // here: what we actually opened must still live under generated/.
    const opened = await realpath(`/proc/self/fd/${src.fd}`).catch(() => real)
    if (!opened.startsWith(rootReal + sep)) {
      log.warn('output path moved outside generated/ while opening, not registered', { containerPath })
      return null
    }
    const st = await src.stat()
    if (!st.isFile()) return null
    const maxCopyBytes = roots.maxCopyBytes ?? OUTPUT_VERSION_COPY_MAX_BYTES
    if (st.size > maxCopyBytes) return { size: st.size }
    const quotaBytes = roots.largeVersionQuotaBytes ?? OUTPUT_VERSION_LARGE_CAS_QUOTA_BYTES
    if (st.size > OUTPUT_VERSION_LARGE_THRESHOLD_BYTES) {
      return await withLargeCasLock(roots.cas, async () => {
        try {
          const hit = await probeExistingCasHit(src, basename(containerPath), roots.cas, maxCopyBytes)
          if (hit) return { ...hit, capturedAt: Math.round(st.mtimeMs) }
        } catch (err) {
          log.warn('output version CAS probe failed, registering the source path only', { containerPath }, err)
          return { size: st.size }
        }
        const usedLargeBytes = await sumLargeCasBytes(roots.cas, OUTPUT_VERSION_LARGE_THRESHOLD_BYTES)
        if (usedLargeBytes + st.size > quotaBytes) {
          log.warn('large output version skipped due to CAS quota, registering source path only', {
            containerPath,
            size: st.size,
            usedLargeBytes,
            quotaBytes,
          })
          return { size: st.size }
        }
        try {
          const copied = await copyIntoCas(
            src,
            basename(containerPath),
            roots.cas,
            maxCopyBytes,
            {
              usedBeforeCopy: usedLargeBytes,
              quotaBytes,
              lockAlreadyHeld: true,
            },
            { skipCasHitProbe: true },
          )
          return { ...copied, capturedAt: Math.round(st.mtimeMs) }
        } catch (err) {
          log.warn('output version copy failed, registering the source path only', { containerPath }, err)
          return { size: st.size }
        }
      })
    }
    try {
      const copied = await copyIntoCas(src, basename(containerPath), roots.cas, maxCopyBytes, {
        quotaBytes,
        lockAlreadyHeld: false,
      })
      return { ...copied, capturedAt: Math.round(st.mtimeMs) }
    } catch (err) {
      log.warn('output version copy failed, registering the source path only', { containerPath }, err)
      return { size: st.size }
    }
  } finally {
    await src.close()
  }
}

export function outputAssetSpoolFile(): string {
  return join(storagePaths.home, 'pending-output-assets.jsonl')
}

async function postRegistration(
  reg: OutputAssetRegistration,
  opts: CollectSessionOutputAssetsOpts,
): Promise<RegisterOutcome> {
  const env = opts.env ?? process.env
  const base = env[ENV_MASTER_URL]
  const bearer = env[ENV_CONTAINER_TOKEN]
  if (!base || !bearer) return 'unreachable'
  const fetcher = opts.fetcher ?? undiciRequest
  const sleep = opts.sleep ?? ((ms: number) => kernelSleep(ms))
  const url = `${base.replace(/\/+$/, '')}${PROJECT_ASSETS_REGISTER_PATH}`
  for (const delay of REGISTER_RETRY_DELAYS_MS) {
    if (delay > 0) await sleep(delay)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), REGISTER_TIMEOUT_MS)
    try {
      const res = await fetcher(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
        body: JSON.stringify(reg),
        signal: controller.signal,
      })
      const text = await res.body.text().catch(() => '')
      if (res.statusCode === 200) return 'registered'
      // A 4xx will not change on retry (bad item, foreign session, identity).
      if (res.statusCode >= 400 && res.statusCode < 500 && res.statusCode !== 408 && res.statusCode !== 429) {
        log.warn('output asset registration rejected', {
          sessionId: reg.sessionId,
          status: res.statusCode,
          body: text.slice(0, 200),
        })
        return 'rejected'
      }
    } catch {
      /* network / timeout: retry */
    } finally {
      clearTimeout(timer)
    }
  }
  return 'unreachable'
}

// Every spool file operation runs through this one in-process lock. The
// container gateway is the only writer (single process), so a promise chain
// is enough. A flush moves the queue to <file>.inflight under the lock and
// sends without holding it; appends during the send land in a fresh queue
// file, and whatever still fails is appended back under the lock. An
// .inflight left by a crash is picked up by the next flush, so a record is
// never dropped (at worst sent twice, which the master dedups).
let spoolChain: Promise<unknown> = Promise.resolve()
function withSpoolLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = spoolChain.then(fn, fn)
  spoolChain = run.catch(() => undefined)
  return run
}

function serialize(regs: OutputAssetRegistration[]): string {
  return regs.map((r) => `${JSON.stringify(r)}\n`).join('')
}

function parseSpool(raw: string): OutputAssetRegistration[] {
  const out: OutputAssetRegistration[] = []
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    try {
      const reg = JSON.parse(line) as OutputAssetRegistration
      if (reg && typeof reg.sessionId === 'string' && Array.isArray(reg.items)) out.push(reg)
    } catch {
      /* drop a torn line */
    }
  }
  return out
}

async function readIfExists(file: string): Promise<string> {
  try {
    return await readFile(file, 'utf8')
  } catch {
    return ''
  }
}

async function appendSpool(file: string, regs: OutputAssetRegistration[]): Promise<void> {
  if (regs.length === 0) return
  await withSpoolLock(async () => {
    await mkdir(dirname(file), { recursive: true })
    await appendFile(file, serialize(regs), { encoding: 'utf8', mode: 0o600 })
  })
}

let lastFlushAt = 0
let flushing: Promise<void> | null = null

/** Resend spooled registrations. Keeps whatever still fails; bounded. */
export async function flushOutputAssetSpool(opts: CollectSessionOutputAssetsOpts, force = false): Promise<void> {
  // One flush at a time; a collection arriving meanwhile does not wait for it
  // (its own failures are appended under the lock and picked up next time).
  if (flushing) return
  if (!force && Date.now() - lastFlushAt < SPOOL_FLUSH_MIN_INTERVAL_MS) return
  lastFlushAt = Date.now()
  const file = opts.spoolFile ?? outputAssetSpoolFile()
  const inflight = `${file}.inflight`
  flushing = (async () => {
    const pending = await withSpoolLock(async () => {
      const carried = await readIfExists(inflight)
      const queued = await readIfExists(file)
      if (!carried.trim() && !queued.trim()) return [] as OutputAssetRegistration[]
      await mkdir(dirname(file), { recursive: true })
      const tmp = `${inflight}.tmp-${process.pid}`
      await writeFile(tmp, carried + queued, { encoding: 'utf8', mode: 0o600 })
      await rename(tmp, inflight)
      await writeFile(file, '', { encoding: 'utf8', mode: 0o600 })
      return parseSpool(carried + queued)
    })
    if (pending.length === 0) return
    // At most SPOOL_MAX_ENTRIES per flush; the rest stays queued, nothing is dropped.
    const keep: OutputAssetRegistration[] = pending.slice(SPOOL_MAX_ENTRIES)
    const sendable = pending.slice(0, SPOOL_MAX_ENTRIES)
    for (const reg of sendable) {
      const outcome = await postRegistration(reg, { ...opts, sleep: async () => {} })
      if (outcome === 'unreachable') keep.push(reg)
    }
    await withSpoolLock(async () => {
      if (keep.length > 0) await appendFile(file, serialize(keep), { encoding: 'utf8', mode: 0o600 })
      await rm(inflight, { force: true })
    })
  })()
  try {
    await flushing
  } finally {
    flushing = null
  }
}

const COLD_DEDUP_MIN_INTERVAL_MS = 6 * 60 * 60 * 1000 // 6h
let lastColdDedupAt = 0
let coldDedupRunning = false

function maybeScheduleColdCasDedup(roots: OutputVersionRoots): void {
  if (coldDedupRunning) return
  const now = Date.now()
  if (now - lastColdDedupAt < COLD_DEDUP_MIN_INTERVAL_MS) return
  lastColdDedupAt = now
  coldDedupRunning = true
  void deduplicateColdGeneratedCasFiles({
    generatedDir: roots.generated,
    casDir: roots.cas,
    nowMs: now,
  })
    .then((res) => {
      if (res.deduplicatedFiles > 0) {
        log.info('cold generated/uploads hardlink dedup', {
          deduplicatedFiles: res.deduplicatedFiles,
          bytesFreed: res.bytesFreed,
        })
      }
    })
    .catch((err) => {
      log.warn('cold generated/uploads hardlink dedup failed', {}, err)
    })
    .finally(() => {
      coldDedupRunning = false
    })
}

export async function collectSessionOutputAssets(opts: CollectSessionOutputAssetsOpts): Promise<void> {
  const env = opts.env ?? process.env
  const viaMaster = Boolean(env[ENV_MASTER_URL] && env[ENV_CONTAINER_TOKEN])
  if (viaMaster) {
    await flushOutputAssetSpool(opts).catch((err) => log.warn('output asset spool flush failed', {}, err))
  }
  const resolvedRoots = opts.outputRoots ?? defaultOutputRoots()
  if (!opts.outputRoots) {
    maybeScheduleColdCasDedup(resolvedRoots)
  }
  const fromText = extractGeneratedOutputPaths(opts.assistantText)
  const remaining = Math.max(0, PROJECT_ASSET_TURN_COLLECT_MAX - fromText.length)
  const fromWorkspace =
    remaining > 0
      ? await promoteSessionWorkspaceOutputs(opts.sessionId, resolvedRoots, {
          max: remaining,
        })
      : []
  const seen = new Set(fromText)
  const paths = [...fromText]
  for (const p of fromWorkspace) {
    if (seen.has(p)) continue
    seen.add(p)
    paths.push(p)
  }
  if (paths.length === 0) return
  const items: OutputAssetItem[] = []
  for (const containerPath of paths) {
    try {
      // The copy happens before the registration exists, so a registered
      // version always points at bytes that are already stored.
      const captured = await captureOutputVersion(containerPath, opts.outputRoots)
      if (!captured) continue
      const name = basename(containerPath)
      const mime = mimeFromAssetName(name)
      items.push({
        containerPath,
        name,
        ...(mime ? { mime } : {}),
        size: captured.size,
        ...(captured.digest && captured.url
          ? { digest: captured.digest, url: captured.url, capturedAt: captured.capturedAt }
          : {}),
      })
    } catch (err) {
      log.warn('collectSessionOutputAssets skipped', { sessionId: opts.sessionId, containerPath }, err)
    }
  }
  if (items.length === 0) return

  if (viaMaster) {
    const reg: OutputAssetRegistration = {
      sessionId: opts.sessionId,
      ...(opts.chatProjectId !== undefined ? { projectId: opts.chatProjectId } : {}),
      items,
    }
    const outcome = await postRegistration(reg, opts)
    if (outcome === 'unreachable') {
      await appendSpool(opts.spoolFile ?? outputAssetSpoolFile(), [reg])
      log.warn('output assets queued for later registration', {
        sessionId: opts.sessionId,
        count: items.length,
      })
    }
    return
  }

  // Personal / test: the local sessions backend is the one the UI reads.
  for (const item of items) {
    try {
      const result = await createProjectAsset(opts.userId, {
        source: 'output',
        sessionId: opts.sessionId,
        ...(opts.chatProjectId !== undefined ? { projectId: opts.chatProjectId } : {}),
        name: item.name,
        containerPath: item.containerPath,
        mime: item.mime,
        size: item.size,
        ...(item.digest && item.url ? { digest: item.digest, url: item.url, capturedAt: item.capturedAt } : {}),
      })
      if (!result.ok && result.error !== 'limit_exceeded') {
        log.warn('collectSessionOutputAssets create failed', {
          sessionId: opts.sessionId,
          containerPath: item.containerPath,
          error: result.error,
        })
      }
    } catch (err) {
      log.warn('collectSessionOutputAssets skipped', { sessionId: opts.sessionId, containerPath: item.containerPath }, err)
    }
  }
}

export interface CollectSessionInputAssetItem {
  kind: string
  path: string
  name: string
  mimeType: string
  url?: string
  sizeBytes?: number
}

export interface CollectSessionInputAssetsOpts {
  userId: string
  sessionId: string
  savedMedia: readonly CollectSessionInputAssetItem[]
  chatProjectId?: string | null
  env?: NodeJS.ProcessEnv
}

/**
 * Standalone / non-master gateway counterpart to master's chatUploadAssetCollector:
 * registers user-sent `kind === 'file'` attachments into the local sessions store.
 * When `viaMaster` is true, master registers them directly on turn admission.
 */
export async function collectSessionInputAssets(opts: CollectSessionInputAssetsOpts): Promise<void> {
  const env = opts.env ?? process.env
  const viaMaster = Boolean(env[ENV_MASTER_URL] && env[ENV_CONTAINER_TOKEN])
  if (viaMaster) return
  if (!opts.userId || !opts.sessionId || opts.savedMedia.length === 0) return

  const seenKeys = new Set<string>()
  const cap = Math.min(opts.savedMedia.length, 20)
  for (let i = 0; i < cap; i += 1) {
    const item = opts.savedMedia[i]!
    if (item.kind !== 'file') continue
    const url = typeof item.url === 'string' && PROJECT_ASSET_URL_RE.test(item.url.trim())
      ? item.url.trim()
      : null
    const containerPath = !url ? parseProjectAssetContainerPath(item.path) : null
    if (!url && !containerPath) continue
    const digest = url ? digestFromProjectAssetUrl(url) : null
    const dedupKey = digest ?? containerPath ?? url!
    if (seenKeys.has(dedupKey)) continue
    seenKeys.add(dedupKey)

    const fallbackName = url ? url.slice('/api/media/'.length) : basename(item.path)
    const name = parseProjectAssetName(item.name) ?? parseProjectAssetName(fallbackName)
    if (!name) continue

    try {
      const excerpt = await tryExtractProjectAssetExcerpt({
        source: 'upload',
        mime: item.mimeType || null,
        url,
        containerPath,
        name,
      })
      const result = await createProjectAsset(opts.userId, {
        source: 'upload',
        sessionId: opts.sessionId,
        ...(opts.chatProjectId !== undefined ? { projectId: opts.chatProjectId } : {}),
        name,
        ...(url ? { url } : {}),
        ...(containerPath ? { containerPath } : {}),
        ...(item.mimeType ? { mime: item.mimeType } : {}),
        ...(typeof item.sizeBytes === 'number' && Number.isSafeInteger(item.sizeBytes) && item.sizeBytes >= 0
          ? { size: item.sizeBytes }
          : {}),
        ...(digest ? { digest } : {}),
        ...(excerpt ? { excerpt } : {}),
      })
      if (!result.ok && result.error !== 'limit_exceeded') {
        log.warn('collectSessionInputAssets create failed', {
          sessionId: opts.sessionId,
          name,
          error: result.error,
        })
      }
    } catch (err) {
      log.warn('collectSessionInputAssets skipped', { sessionId: opts.sessionId, name }, err)
    }
  }
}

/** Test seam. */
export function _resetOutputAssetSpoolThrottleForTest(): void {
  lastFlushAt = 0
  flushing = null
}
