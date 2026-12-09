/**
 * Auto-collect user-sent document/file attachments from chat messages into the
 * library (`project_assets`, `source: 'upload'`).
 *
 * Runs asynchronously after a user turn is durably admitted/persisted on master
 * so it takes effect immediately upon master cutover (no container rebuild) and
 * never blocks or fails the chat turn.
 *
 * Scope: non-hidden `kind === 'file'` attachments pointing to verified CAS upload
 * URLs (`/api/media/<64-hex>.<ext>`). Images/screenshots and audio/video are
 * excluded to avoid flooding the library with ephemeral chat captures.
 */
import { constants as fsConstants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { join, sep } from 'node:path'
import {
  PROJECT_ASSET_EXCERPT_MAX,
  PROJECT_ASSET_NAME_MAX,
  PROJECT_ASSET_URL_RE,
  type ProjectAssetCreateInput,
  type ProjectAssetCreateResult,
  digestFromProjectAssetUrl,
  parseProjectAssetExcerpt,
  parseProjectAssetMime,
  parseProjectAssetName,
} from '@openclaude/storage'
import type { Logger } from '../../logging/logger.js'

export const MAX_CHAT_UPLOAD_ASSETS_PER_TURN = 20
const EXCERPT_READ_BYTES_MAX = 16 * 1024
const MEDIA_URL_PREFIX = '/api/media/'

const EXT_MIME: Readonly<Record<string, string>> = {
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  json: 'application/json',
  yaml: 'application/yaml',
  yml: 'application/yaml',
  xml: 'application/xml',
  html: 'text/html',
  htm: 'text/html',
  css: 'text/css',
  js: 'application/javascript',
  ts: 'application/typescript',
  py: 'text/x-python',
  sql: 'application/sql',
  zip: 'application/zip',
}

const PLAIN_TEXT_EXCERPT_EXTS = new Set([
  'txt',
  'md',
  'markdown',
  'mdx',
  'csv',
  'tsv',
  'json',
  'yaml',
  'yml',
  'toml',
  'xml',
  'sql',
  'log',
  'ini',
  'conf',
  'tex',
  'org',
  'html',
  'htm',
  'css',
  'js',
  'mjs',
  'cjs',
  'jsx',
  'ts',
  'tsx',
  'py',
  'go',
  'rs',
  'java',
  'sh',
])

export interface CollectibleChatFile {
  name: string
  url: string
  digest: string
  mime?: string
}

export type CreateProjectAssetFn = (
  userId: string,
  input: ProjectAssetCreateInput,
) => Promise<ProjectAssetCreateResult>

export interface CollectChatUploadAssetsInput {
  uid: bigint
  sessionId: string
  persistedMedia: readonly unknown[]
  createProjectAsset: CreateProjectAssetFn
  resolveUploadsDir?: (uid: bigint) => string | null
  logger?: Logger | null
}

function extFromName(name: string): string {
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || dot >= name.length - 1) return ''
  return name.slice(dot + 1).toLowerCase()
}

function normalizeAssetName(rawName: unknown, fallbackFilename: string): string | null {
  if (typeof rawName === 'string') {
    const trimmed = rawName.trim()
    if (trimmed.length > 0) {
      const parsed = parseProjectAssetName(trimmed)
      if (parsed) return parsed
      if (trimmed.length > PROJECT_ASSET_NAME_MAX) {
        const ext = extFromName(trimmed)
        const suffix = ext && ext.length <= 16 ? `.${ext}` : ''
        const truncated = `${trimmed.slice(0, PROJECT_ASSET_NAME_MAX - suffix.length)}${suffix}`
        const parsedTruncated = parseProjectAssetName(truncated)
        if (parsedTruncated) return parsedTruncated
      }
    }
  }
  return parseProjectAssetName(fallbackFilename)
}

function resolveMime(rawMime: unknown, name: string): string | undefined {
  const parsed = parseProjectAssetMime(rawMime)
  if ('present' in parsed && parsed.present) return parsed.value
  const ext = extFromName(name)
  return ext ? EXT_MIME[ext] : undefined
}

function isPlainTextExcerptable(mime: string | undefined, name: string): boolean {
  const lowerMime = (mime ?? '').toLowerCase()
  if (
    lowerMime.startsWith('text/') ||
    lowerMime === 'application/json' ||
    lowerMime === 'application/xml' ||
    lowerMime === 'application/javascript' ||
    lowerMime === 'application/typescript' ||
    lowerMime === 'application/yaml'
  ) {
    return true
  }
  const ext = extFromName(name)
  return ext.length > 0 && PLAIN_TEXT_EXCERPT_EXTS.has(ext)
}

/**
 * Pure filter: picks non-hidden `kind === 'file'` attachments with verified
 * CAS `/api/media/<sha256>.<ext>` URLs, deduplicated by digest per turn.
 */
export function extractCollectibleChatFiles(
  persistedMedia: readonly unknown[],
): CollectibleChatFile[] {
  if (!Array.isArray(persistedMedia) || persistedMedia.length === 0) return []
  const out: CollectibleChatFile[] = []
  const seenDigests = new Set<string>()
  const cap = Math.min(persistedMedia.length, MAX_CHAT_UPLOAD_ASSETS_PER_TURN)
  for (let i = 0; i < cap; i += 1) {
    const raw = persistedMedia[i]
    if (!raw || typeof raw !== 'object') continue
    const item = raw as {
      kind?: unknown
      hidden?: unknown
      url?: unknown
      filename?: unknown
      mimeType?: unknown
    }
    if (item.hidden === true || item.kind !== 'file') continue
    if (typeof item.url !== 'string') continue
    const url = item.url.trim()
    if (!PROJECT_ASSET_URL_RE.test(url)) continue
    const digest = digestFromProjectAssetUrl(url)
    if (!digest || seenDigests.has(digest)) continue
    const casFilename = url.slice(MEDIA_URL_PREFIX.length)
    const name = normalizeAssetName(item.filename, casFilename)
    if (!name) continue
    seenDigests.add(digest)
    const mime = resolveMime(item.mimeType, name)
    out.push({ name, url, digest, ...(mime ? { mime } : {}) })
  }
  return out
}

async function probeLocalUploadMeta(
  uploadsDir: string,
  item: CollectibleChatFile,
): Promise<{ size?: number; excerpt?: string | null }> {
  const casFilename = item.url.slice(MEDIA_URL_PREFIX.length)
  let baseReal: string
  try {
    baseReal = await realpath(uploadsDir)
  } catch {
    return {}
  }
  const target = join(baseReal, casFilename)
  let fh: Awaited<ReturnType<typeof open>> | null = null
  try {
    fh = await open(target, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK)
    const opened = await realpath(`/proc/self/fd/${fh.fd}`).catch(() => target)
    if (!opened.startsWith(baseReal + sep)) return {}
    const st = await fh.stat()
    if (!st.isFile()) return {}
    const size = Number.isSafeInteger(st.size) && st.size >= 0 ? st.size : undefined
    let excerpt: string | null = null
    if (isPlainTextExcerptable(item.mime, item.name) && st.size > 0) {
      const toRead = Math.min(st.size, EXCERPT_READ_BYTES_MAX)
      const buf = Buffer.allocUnsafe(toRead)
      const { bytesRead } = await fh.read(buf, 0, toRead, 0)
      if (bytesRead > 0) {
        const rawText = buf.subarray(0, bytesRead).toString('utf8').replaceAll('\u0000', '')
        excerpt = parseProjectAssetExcerpt(rawText.slice(0, PROJECT_ASSET_EXCERPT_MAX))
      }
    }
    return { ...(size !== undefined ? { size } : {}), excerpt }
  } catch {
    return {}
  } finally {
    if (fh) await fh.close().catch(() => {})
  }
}

/**
 * Best-effort async registration of chat-sent document/file attachments into
 * `project_assets`. Leaves `projectId` unset so storage resolves it from the
 * session's current `project_id`, and sets `sessionId` so project moves
 * (OCV5-624) automatically rehome these assets too.
 */
export async function collectChatUploadAssets(
  input: CollectChatUploadAssetsInput,
): Promise<{ registered: number; reused: number; skipped: number }> {
  const files = extractCollectibleChatFiles(input.persistedMedia)
  if (files.length === 0) return { registered: 0, reused: 0, skipped: 0 }
  const sessionId = input.sessionId.trim()
  if (!sessionId) return { registered: 0, reused: 0, skipped: files.length }

  const userId = `c:${input.uid.toString()}`
  let uploadsDir: string | null = null
  if (input.resolveUploadsDir) {
    try {
      uploadsDir = input.resolveUploadsDir(input.uid)
    } catch {
      uploadsDir = null
    }
  }

  let registered = 0
  let reused = 0
  let skipped = 0
  const results = await Promise.all(
    files.map(async (item) => {
      const meta = uploadsDir ? await probeLocalUploadMeta(uploadsDir, item) : {}
      return { item, meta }
    }),
  )

  for (let i = 0; i < results.length && i < MAX_CHAT_UPLOAD_ASSETS_PER_TURN; i += 1) {
    const entry = results[i]!
    try {
      const res = await input.createProjectAsset(userId, {
        source: 'upload',
        sessionId,
        name: entry.item.name,
        url: entry.item.url,
        digest: entry.item.digest,
        ...(entry.item.mime ? { mime: entry.item.mime } : {}),
        ...(entry.meta.size !== undefined ? { size: entry.meta.size } : {}),
        ...(entry.meta.excerpt ? { excerpt: entry.meta.excerpt } : {}),
      })
      if (res.ok) {
        if (res.created) registered += 1
        else reused += 1
      } else {
        skipped += 1
        if (res.error !== 'limit_exceeded') {
          input.logger?.warn('chat_upload_asset_register_rejected', {
            sessionId,
            name: entry.item.name,
            error: res.error,
          })
        }
      }
    } catch (err) {
      skipped += 1
      input.logger?.warn('chat_upload_asset_register_failed', {
        sessionId,
        name: entry.item.name,
        err,
      })
    }
  }

  return { registered, reused, skipped }
}
