/** Read-only preview for project uploads. No registration, CAS publication or spool access. */
import { readFile } from 'node:fs/promises'
import { createLimitRegistry } from '@openclaude/kernel'
import { projectAssetIo } from '../contracts/featurePorts.js'
import { createLogger } from '../logger.js'

type ExcerptRules = Pick<typeof import('@openclaude/storage'),
  'parseProjectAssetContainerPath' | 'parseProjectAssetExcerpt' | 'PROJECT_ASSET_EXCERPT_MAX' | 'PROJECT_ASSET_URL_RE'
>

const log = createLogger({ module: 'projectAssets' })
const limits = createLimitRegistry()
limits.registerMany([
  {
    id: 'gateway.project_excerpt.excerpt_parse_timeout_ms', domain: 'gateway.project_excerpt', owner: 'gateway',
    value: 8_000, unit: 'ms', tier: 'L2_budget', onHit: 'fail_loud',
    rationale: 'Stop waiting for document parsing rather than block registration of the upload.',
  },
  {
    id: 'gateway.project_excerpt.excerpt_text_bytes_max', domain: 'gateway.project_excerpt', owner: 'gateway',
    value: 16 * 1024, unit: 'bytes', tier: 'L2_budget', onHit: 'fail_loud',
    rationale: 'Decode only the bounded UTF-8 preview prefix of a plain-text project upload.',
  },
])
const EXCERPT_PARSE_TIMEOUT_MS = limits.resolve('gateway.project_excerpt.excerpt_parse_timeout_ms')
const EXCERPT_TEXT_BYTES_MAX = limits.resolve('gateway.project_excerpt.excerpt_text_bytes_max')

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

export function bindProjectExcerpt({
  parseProjectAssetContainerPath,
  parseProjectAssetExcerpt,
  PROJECT_ASSET_EXCERPT_MAX,
  PROJECT_ASSET_URL_RE,
}: ExcerptRules) {
  function resolveUploadExcerptPath(url?: string | null, containerPath?: string | null): string | null {
    const parsedPath = containerPath ? parseProjectAssetContainerPath(containerPath) : null
    if (parsedPath) return parsedPath
    if (url && PROJECT_ASSET_URL_RE.test(url)) {
      return `/home/agent/.openclaude/uploads/${url.slice('/api/media/'.length)}`
    }
    return null
  }

  async function readPlainExcerpt(filePath: string): Promise<string | null> {
    const buf = await readFile(filePath)
    const slice = buf.subarray(0, Math.min(buf.length, EXCERPT_TEXT_BYTES_MAX))
    const text = slice.toString('utf8').split(String.fromCharCode(0)).join('')
    const excerpt = parseProjectAssetExcerpt(text)
    return excerpt
  }

  /** 尽力解析前 2000 字符;失败/超时返回 null,调用方不得因此拒绝登记。 */
  async function tryExtractProjectAssetExcerpt(opts: {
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
          projectAssetIo().parseDocument(filePath, mime || 'application/octet-stream'),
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

  return { resolveUploadExcerptPath, tryExtractProjectAssetExcerpt }
}
