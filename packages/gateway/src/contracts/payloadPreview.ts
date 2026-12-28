/** Identical inline budgets and surrogate-safe previews for sync gateway and async MCP output. */
import { safeSliceHead, safeSliceTail } from './previewSlice.js'

export interface OffloadPayloadOptions {
  workspaceDir: string
  /** Full server-side sessionKey (preferred for B4 strict per-session ownership). */
  sessionKey?: string
  sessionId?: string
  category: string
  content: string
  inlineMaxChars: number
  headChars?: number
  tailChars?: number
  label?: string
}

export interface OffloadPayloadResult {
  offloaded: boolean
  text: string
  artifactPath?: string
  originalChars: number
  originalBytes: number
  inlineChars: number
}

function sanitizeSlug(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return cleaned.slice(0, 32) || fallback
}

export function planPayload(opts: OffloadPayloadOptions) {
  const content = opts.content ?? ''
  const originalChars = content.length
  const originalBytes = Buffer.byteLength(content, 'utf8')
  const inlineMax = Math.max(256, Math.floor(opts.inlineMaxChars))

  if (originalChars <= inlineMax) {
    return {
      offloaded: false as const,
      text: content,
      originalChars,
      originalBytes,
      inlineChars: originalChars,
    }
  }

  const category = sanitizeSlug(opts.category, 'payload')
  const sessionTag = opts.sessionId ? `-${sanitizeSlug(opts.sessionId, 's').slice(0, 12)}` : ''
  const defaultHead = Math.max(128, Math.floor(inlineMax * 0.65))
  const defaultTail = Math.max(64, Math.floor(inlineMax * 0.2))
  const headChars = Math.min(opts.headChars ?? defaultHead, inlineMax)
  const tailChars = Math.min(opts.tailChars ?? defaultTail, Math.max(0, inlineMax - headChars))

  function preview(artifactPath?: string): OffloadPayloadResult {
    const head = safeSliceHead(content, headChars)
    const tail = tailChars > 0 ? safeSliceTail(content, tailChars) : ''
    const omittedChars = Math.max(0, originalChars - head.length - tail.length)
    const labelPrefix = opts.label ? `[${opts.label}] ` : ''
    const locationLine = artifactPath
      ? `Full content offloaded to: \`${artifactPath}\` (${originalChars} chars, ${originalBytes} bytes). Use Read/Grep in bounded chunks if needed.`
      : `Content truncated (${originalChars} chars, ${originalBytes} bytes; artifact spill unavailable).`

    const sections = [
      head,
      `\n\n… (${labelPrefix}${omittedChars} chars omitted; ${locationLine}) …`,
    ]
    if (tail) sections.push(`\n\n${tail}`)
    const text = sections.join('')

    return {
      offloaded: true,
      text,
      artifactPath,
      originalChars,
      originalBytes,
      inlineChars: text.length,
    }
  }
  return { offloaded: true as const, content, category, sessionTag, preview }
}
