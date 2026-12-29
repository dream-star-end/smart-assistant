import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, opendir, rename, unlink } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import { detectIsoStillImage, detectRasterImage } from '@openclaude/channel-wechat/content'
import { type MediaRef, uploadQuotaExceeded } from '@openclaude/protocol'
import type { UserMediaLocation } from '../agent-sandbox/userMedia.js'
import {
  classifyWechatMediaFilename,
  makeWechatOutboundMediaResolver,
} from '../wechat/outboundMedia.js'
import { type InboundMedia, MediaTooLarge, type OutboundMedia } from './protocol.js'

const MiB = 1024 * 1024
export const mediaBudget = 50 * MiB
export function mediaLimit(kind: InboundMedia['kind']) {
  return kind === 'image' ? 10 * MiB : kind === 'voice' ? 20 * MiB : mediaBudget
}

// Reaching this sentinel requires a verified, current, regular file. It
// allows private retrieval without buffering large or non-native formats.
export class LinkOnly extends Error {}
export class UnrecognizedMedia extends Error {}
export class UploadSpaceFull extends Error {}
export interface DeliveryFile {
  path: string
  filename: string
  /** Observed on the same checked descriptor as the bytes, never client-supplied. */
  version?: string
}
export type ChatDelivery = { files: DeliveryFile[]; expiresInMs: number; sessionPath?: string }
export type DeliveryChecker = (file: DeliveryFile) => Promise<'changed' | 'missing' | undefined>
export interface MediaServices {
  deliveryChecker?: (uid: string) => DeliveryChecker
  save: (uid: string, item: InboundMedia, data: Buffer, signal: AbortSignal) => Promise<MediaRef>
  open: (
    uid: string,
    file: DeliveryFile,
    since: number,
    linkOnly?: boolean,
    notAfter?: number,
    observed?: (version: string) => void,
  ) => Promise<OutboundMedia>
  link?: (info: { uid: string; peer: string; files: DeliveryFile[] }) => Promise<string | undefined>
  transcribe?: (
    uid: bigint,
    data: Buffer,
    mime: string,
    stop: AbortSignal,
  ) => Promise<string | undefined>
}

type Location = Extract<UserMediaLocation, { kind: 'ok' } | { reason: 'remote-host' }>
interface StorageDeps {
  resolve: (id: string) => Promise<UserMediaLocation>
  ready?: (uid: bigint) => Promise<void>
  push?: (args: { hostUuid: string; remotePath: string; content: Buffer }) => Promise<void>
  usage?: (args: { hostUuid: string; remoteDir: string }) => Promise<{
    usedBytes: number
    truncated: boolean
    files: { name: string; size: number; mtimeMs: number }[]
  }>
  pull?: (args: { hostUuid: string; remotePath: string }) => Promise<Buffer | null>
}

function safeName(name: string) {
  const last = name.split(/[\\/]/).pop() ?? ''
  const clean = last
    .replace(/[\p{Cc}\p{Cf}<>`"|\[\]]/gu, '')
    .trim()
    .replace(/^\.+/, '')
  const ext = extname(clean).slice(0, 12)
  return (
    Array.from(clean.slice(0, clean.length - ext.length))
      .slice(0, 120)
      .join('') + ext
  )
}

const TEXT_CODE_EXTS = new Set([
  'txt', 'md', 'csv', 'json', 'tsv', 'log', 'py', 'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs',
  'yaml', 'yml', 'xml', 'html', 'htm', 'css', 'scss', 'sql', 'sh', 'bash', 'toml', 'ini',
  'cfg', 'conf', 'rtf', 'tex', 'bib', 'svg', 'go', 'rs', 'java', 'kt', 'c', 'h', 'cpp',
  'hpp', 'rb', 'php', 'swift', 'ipynb', 'jsonl', 'ndjson', 'vue', 'svelte', 'ets', 'proto',
  'graphql', 'prisma', 'tf', 'dart', 'lua', 'r', 'cs', 'scala', 'ics', 'vcf', 'eml',
  'dockerfile',
])

const EXTENSIONLESS_TEXT_NAMES = new Set(['dockerfile', 'makefile'])

function isSafeGeneratedRelPath(rel: string): boolean {
  if (!rel || rel.length > 380 || rel.includes('\\') || rel.includes('..')) return false
  const parts = rel.split('/')
  if (parts.length < 1 || parts.length > 6) return false
  return parts.every(
    (part) => part.length > 0 && !part.startsWith('.') && !/[\p{Cc}\p{Cf}`"<>|]/u.test(part),
  )
}

// Do not trust a channel's "image" label or the sender's extension. Office
// documents are ZIP containers: keep their document extension, not ".zip".
function fileExtension(data: Buffer, item: InboundMedia, name: string) {
  const ext = extname(name).toLowerCase().slice(1)
  const raster = detectRasterImage(data)
  if (raster) return raster.ext === 'jpg' && ext === 'jpeg' ? ext : raster.ext
  const photo = detectIsoStillImage(data)
  if (photo) return ext === 'heif' && photo === 'heic' ? 'heif' : photo
  if (item.kind === 'image') throw new UnrecognizedMedia()
  const head = data.toString('latin1', 0, 16)
  if (head.startsWith('%PDF-')) return 'pdf'
  if (head.startsWith('PK\x03\x04') || head.startsWith('PK\x05\x06'))
    return ['docx', 'xlsx', 'pptx'].includes(ext) ? ext : 'zip'
  if (head.startsWith('\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1') && ['doc', 'xls', 'ppt'].includes(ext))
    return ext
  if (head.startsWith('OggS')) return ext === 'opus' ? 'opus' : 'ogg'
  if (head.startsWith('#!AMR')) return 'amr'
  if (head.startsWith('#!SILK') || head.startsWith('\x02#!SILK')) return 'silk'
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'WAVE') return 'wav'
  if (head.startsWith('fLaC')) return 'flac'
  if (head.startsWith('ID3') || (data[0] === 255 && (data[1] & 0xe0) === 0xe0))
    return ext === 'aac' && (data[1] & 0xf6) === 0xf0 ? 'aac' : 'mp3'
  if (head.slice(4, 8) === 'ftyp' && ['heic', 'heif', 'avif'].includes(ext))
    throw new UnrecognizedMedia()
  if (head.slice(4, 8) === 'ftyp')
    return item.kind === 'voice' || ext === 'm4a' || head.startsWith('M4A', 8)
      ? 'm4a'
      : ext === 'mov'
        ? 'mov'
        : 'mp4'
  if (head.startsWith('\x1a\x45\xdf\xa3')) return 'webm'
  if (head.startsWith('\x1f\x8b')) return 'gz'
  if (head.startsWith('7z\xbc\xaf\x27\x1c')) return '7z'
  if (head.startsWith('Rar!\x1a\x07')) return 'rar'
  if (head.startsWith('PAR1')) return 'parquet'
  if (data.toString('ascii', 257, 262) === 'ustar') return 'tar'
  if (TEXT_CODE_EXTS.has(ext) && !data.subarray(0, 4096).includes(0)) return ext
  const baseLower = basename(name).toLowerCase()
  if (!ext && EXTENSIONLESS_TEXT_NAMES.has(baseLower) && !data.subarray(0, 4096).includes(0)) return 'txt'
  if (!ext && item.mimeType === 'text/plain' && !data.subarray(0, 4096).includes(0)) return 'txt'
  throw new UnrecognizedMedia()
}

function classify(name: string) {
  const ext = extname(name).slice(1).toLowerCase()
  const extra = new Map([
    ['doc', 'application/msword'],
    ['xls', 'application/vnd.ms-excel'],
    ['ppt', 'application/vnd.ms-powerpoint'],
    ['tsv', 'text/tab-separated-values'],
    ['log', 'text/plain'],
    ['opus', 'audio/ogg'],
    ['m4a', 'audio/mp4'],
    ['flac', 'audio/flac'],
    ['aac', 'audio/aac'],
    ['7z', 'application/x-7z-compressed'],
    ['rar', 'application/vnd.rar'],
    ['parquet', 'application/vnd.apache.parquet'],
    ['ipynb', 'application/x-ipynb+json'],
    ['jsonl', 'application/x-ndjson'],
    ['ndjson', 'application/x-ndjson'],
    ['ics', 'text/calendar'],
    ['vcf', 'text/vcard'],
    ['eml', 'message/rfc822'],
    ['html', 'text/html'],
    ['htm', 'text/html'],
    ['xml', 'application/xml'],
    ['svg', 'image/svg+xml'],
    ['yaml', 'text/yaml'],
    ['yml', 'text/yaml'],
    ['css', 'text/css'],
    ['scss', 'text/css'],
    ['rtf', 'application/rtf'],
  ])
  const mimeType = extra.get(ext) ?? (TEXT_CODE_EXTS.has(ext) ? 'text/plain' : undefined)
  if (mimeType)
    return {
      kind: mimeType.startsWith('audio/') ? ('voice' as const) : ('file' as const),
      mimeType,
    }
  const result = classifyWechatMediaFilename(name)
  return result && typeof result.mimeType === 'string' ? result : null
}

async function localSave(dir: string, file: string, data: Buffer, signal: AbortSignal) {
  const created = await mkdir(dir, { recursive: true })
  const folder = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    if (created && process.getuid?.() === 0) await folder.chown(1000, 1000)
    // Pin the opened directory through quota accounting and atomic publication.
    const base = `/proc/self/fd/${folder.fd}`
    const entries = await opendir(base)
    let used = 0
    for await (const entry of entries) {
      signal.throwIfAborted()
      if (entry.name === file || !entry.isFile()) continue
      const stat = await lstat(join(base, entry.name)).catch((e) => {
        if (e.code !== 'ENOENT') throw e
      })
      used += stat?.size ?? 0
      if (uploadQuotaExceeded(used, data.length)) throw new UploadSpaceFull()
    }
    const temp = join(base, `.im-${randomUUID()}`)
    const fh = await open(temp, 'wx', 0o600)
    try {
      await fh.writeFile(data, { signal })
      if (process.getuid?.() === 0) await fh.chown(1000, 1000)
      signal.throwIfAborted()
      await rename(temp, join(base, file))
    } finally {
      await fh.close()
      await unlink(temp).catch(() => {})
    }
  } finally {
    await folder.close()
  }
}

export function createMediaStore(
  deps: StorageDeps,
): Pick<MediaServices, 'save' | 'open' | 'deliveryChecker'> {
  const pending = new Map<string, Promise<void>>()
  async function location(id: string): Promise<Location> {
    const loc = await deps.resolve(id)
    if ((loc.kind === 'fail' && loc.reason !== 'remote-host') || `c:${loc.uid}` !== id)
      throw new Error('chat media location unavailable')
    return loc
  }
  async function write(uid: string, file: string, content: Buffer, signal: AbortSignal) {
    if (!/^[1-9]\d{0,18}$/.test(uid) || !Number.isSafeInteger(Number(uid)))
      throw new Error('invalid owner')
    signal.throwIfAborted()
    await deps.ready?.(BigInt(uid))
    const loc = await location(`c:${uid}`)
    signal.throwIfAborted()
    if (loc.kind === 'ok') return localSave(loc.uploads, file, content, signal)
    const { hostUuid, uploads } = loc
    if (!deps.push || !deps.usage) throw new Error('remote upload unavailable')
    const usage = await deps.usage({ hostUuid, remoteDir: uploads })
    const previous = usage.files.find((f) => f.name === file)?.size ?? 0
    if (usage.truncated || uploadQuotaExceeded(usage.usedBytes - previous, content.length))
      throw new UploadSpaceFull()
    signal.throwIfAborted()
    await deps.push({ hostUuid, remotePath: join(uploads, file), content })
  }
  return {
    async save(uid, item, data, signal) {
      if (!data.length) throw new UnrecognizedMedia()
      const name = safeName(item.filename ?? '')
      const suffix = fileExtension(data, item, name)
      const filename = `${name.slice(0, name.length - extname(name).length).trim() || item.kind}.${suffix}`
      const photo = ['heic', 'heif', 'avif'].includes(suffix)
      const type = photo
        ? { kind: 'file' as const, mimeType: `image/${suffix}` }
        : classify(filename)
      if (!type) throw new UnrecognizedMedia()
      if (data.length > mediaLimit(photo ? 'image' : type.kind)) throw new MediaTooLarge()
      const file = `${createHash('sha256').update(data).digest('hex')}.${suffix}`
      // Serialize only publication for this owner, not unrelated downloads.
      const job = (pending.get(uid) ?? Promise.resolve())
        .catch(() => {})
        .then(() => write(uid, file, data, signal))
      pending.set(uid, job)
      try {
        await job
      } finally {
        if (pending.get(uid) === job) pending.delete(uid)
      }
      return {
        kind: type.kind === 'voice' ? 'audio' : type.kind,
        filename,
        mimeType: type.mimeType,
        url: `/api/media/${file}`,
      }
    },
    open: (...args) => openArtifact({}, ...args),
    deliveryChecker(uid) {
      // Scope the owner lookup and remote directory listing to just this
      // owner and this GET. Always reopen native bytes on a subsequent send.
      const snapshot: Metadata = {}
      return async (file) => {
        if (!file.version) return 'changed'
        let version: string | undefined
        try {
          await openArtifact(snapshot, uid, file, 0, true, undefined, (v) => {
            version = v
          })
        } catch (error) {
          if (!(error instanceof LinkOnly)) return 'missing'
        }
        return !version ? 'missing' : version !== file.version ? 'changed' : undefined
      }
    },
  }
  type Metadata = {
    location?: Promise<Location>
    usage?: ReturnType<NonNullable<StorageDeps['usage']>>
  }
  async function openArtifact(
    snapshot: Metadata,
    ...[uid, { path, filename, version }, since, linkOnly, notAfter, observed]: Parameters<
      MediaServices['open']
    >
  ) {
    const generatedPrefix = '/home/agent/.openclaude/generated/'
    const rel = path.startsWith(generatedPrefix) ? path.slice(generatedPrefix.length) : ''
    if (
      !rel ||
      !isSafeGeneratedRelPath(rel) ||
      filename.startsWith('.') ||
      filename.includes('..') ||
      filename.includes('/') ||
      filename.includes('\\') ||
      basename(rel) !== filename ||
      (notAfter !== undefined && (!Number.isFinite(notAfter) || notAfter < since)) ||
      !Number.isFinite(since)
    )
      throw new UnrecognizedMedia()
    const type = classify(filename)
    function checkSize(size: number) {
      if (!Number.isSafeInteger(size) || size <= 0) throw new UnrecognizedMedia()
      if (linkOnly || !type || size > mediaLimit(type.kind)) throw new LinkOnly()
    }
    const loc = await (snapshot.location ??= location(`c:${uid}`))
    let expected: number | undefined
    if (loc.kind === 'fail') {
      // Remote usage is Unix milliseconds. Allow reusing prior owner generated files
      // while still guarding against post-completion modification when notAfter is set.
      const seen = version?.split(':')[2] ?? Date.now()
      const files = await (snapshot.usage ??= deps.usage?.({
        hostUuid: loc.hostUuid,
        remoteDir: loc.generated,
      }))
      const file = files?.files.find((f) => f.name === rel)
      if (!file || (notAfter !== undefined && file.mtimeMs > notAfter))
        throw new Error('unverified output')
      if (!Number.isFinite(file.mtimeMs)) throw new UnrecognizedMedia()
      observed?.([file.size, file.mtimeMs, seen].join(':'))
      checkSize(file.size)
      expected = file.size
    }
    const read = makeWechatOutboundMediaResolver({
      resolveUserMediaDirs: async () => loc,
      pullRemoteHostMedia: deps.pull,
    })
    const result = await read({
      bindingUserId: uid,
      part: {
        type: type?.kind ?? 'file',
        filename,
        containerPath: path,
        mimeType: type?.mimeType,
      },
      checkLocalSize(size, st) {
        observed?.([size, st.mtimeMs, st.ctimeMs, st.ino].join(':'))
        checkSize(size)
      },
      notBefore: since,
      notAfter,
    })
    if (!type) throw new LinkOnly()
    if (expected !== undefined && expected !== result.content.length)
      throw new Error('remote file changed')
    if (type.kind === 'image' && detectRasterImage(result.content)?.mimeType !== type.mimeType)
      throw new UnrecognizedMedia()
    if (type.kind === 'file' && result.kind !== 'file') throw new UnrecognizedMedia()
    return { ...result, kind: type.kind, mimeType: type.mimeType }
  }
}
