import { randomBytes } from 'node:crypto'
import { REDACTED, redactText } from '@openclaude/kernel'
import type {
  SiteRuntimeLogEntry,
  SiteRuntimeLogLevel,
  SiteRuntimeLogStream,
} from './edgeSharedTypes.js'

export const EDGE_LOGS_MAX_PER_SITE = 200
const MAX_LOG_MESSAGE_CHARS = 2048
const MAX_KNOWN_SECRET_SCAN_CHARS = 16_384
const MAX_LOG_PATH_CHARS = 256
const MAX_TRACKED_SLUGS = 2_000

export function redactLogMessage(raw: string, knownSecrets?: ReadonlyArray<string>): string {
  const normalized = String(raw ?? '').replace(/\r\n?/g, '\n').trim()
  if (!normalized) return ''
  let bounded =
    normalized.length > MAX_KNOWN_SECRET_SCAN_CHARS
      ? normalized.slice(0, MAX_KNOWN_SECRET_SCAN_CHARS)
      : normalized
  if (knownSecrets && knownSecrets.length > 0) {
    for (const secret of knownSecrets) {
      if (typeof secret === 'string' && secret.length >= 6 && bounded.includes(secret)) {
        bounded = bounded.split(secret).join(REDACTED)
      }
    }
  }
  const redacted = redactText(bounded, MAX_LOG_MESSAGE_CHARS)
  if (normalized.length > MAX_KNOWN_SECRET_SCAN_CHARS && !redacted.includes('…<truncated:')) {
    return `${redacted}…<truncated:${normalized.length}>`
  }
  return redacted
}

export interface AppendSiteLogInput {
  slug: string
  stream: SiteRuntimeLogStream
  level?: SiteRuntimeLogLevel
  method?: string
  path?: string
  status?: number
  durationMs?: number
  message: string
  knownSecrets?: ReadonlyArray<string>
  ts?: string
}

export class EdgeLogsRing {
  private readonly buffers = new Map<string, SiteRuntimeLogEntry[]>()
  private readonly maxPerSite: number

  constructor(maxPerSite = EDGE_LOGS_MAX_PER_SITE) {
    this.maxPerSite = Math.max(10, Math.min(1_000, Math.trunc(maxPerSite)))
  }

  append(input: AppendSiteLogInput): SiteRuntimeLogEntry {
    const cleanMsg = redactLogMessage(input.message, input.knownSecrets)
    const level: SiteRuntimeLogLevel =
      input.level ??
      (input.stream === 'stderr'
        ? 'error'
        : typeof input.status === 'number' && input.status >= 500
          ? 'error'
          : typeof input.status === 'number' && input.status >= 400
            ? 'warn'
            : 'info')

    const entry: SiteRuntimeLogEntry = {
      id: `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`,
      ts: input.ts ?? new Date().toISOString(),
      stream: input.stream,
      level,
      ...(input.method ? { method: input.method } : {}),
      ...(input.path ? { path: redactText(input.path, MAX_LOG_PATH_CHARS) } : {}),
      ...(typeof input.status === 'number' ? { status: input.status } : {}),
      ...(typeof input.durationMs === 'number'
        ? { durationMs: Math.max(0, Math.round(input.durationMs)) }
        : {}),
      message: cleanMsg,
    }

    let list = this.buffers.get(input.slug)
    if (!list) {
      if (this.buffers.size >= MAX_TRACKED_SLUGS) {
        const oldestKey = this.buffers.keys().next().value
        if (oldestKey !== undefined) this.buffers.delete(oldestKey)
      }
      list = []
      this.buffers.set(input.slug, list)
    }
    list.push(entry)
    if (list.length > this.maxPerSite) {
      list.splice(0, list.length - this.maxPerSite)
    }
    return entry
  }

  recordHttp(args: {
    slug: string
    method: string
    path: string
    status: number
    durationMs: number
    detail?: string
    knownSecrets?: ReadonlyArray<string>
  }): SiteRuntimeLogEntry {
    const baseMsg = `${args.method.toUpperCase()} ${args.path} -> ${args.status} (${Math.max(0, Math.round(args.durationMs))}ms)`
    const msg = args.detail ? `${baseMsg} ${args.detail}` : baseMsg
    return this.append({
      slug: args.slug,
      stream: 'http',
      method: args.method.toUpperCase(),
      path: args.path,
      status: args.status,
      durationMs: args.durationMs,
      message: msg,
      knownSecrets: args.knownSecrets,
    })
  }

  getLogs(
    slug: string,
    opts?: { limit?: number; level?: 'all' | 'error' | 'warn' | 'info' },
  ): SiteRuntimeLogEntry[] {
    const list = this.buffers.get(slug)
    if (!list || list.length === 0) return []
    const level = opts?.level ?? 'all'
    const limit = Math.max(1, Math.min(this.maxPerSite, Math.trunc(opts?.limit ?? 100)))
    const filtered =
      level === 'error'
        ? list.filter((e) => e.level === 'error' || e.stream === 'stderr')
        : level === 'warn'
          ? list.filter((e) => e.level === 'warn' || e.level === 'error')
          : level === 'info'
            ? list.filter((e) => e.level === 'info')
            : list
    return filtered.slice(-limit)
  }

  renameSlug(oldSlug: string, newSlug: string): void {
    const existing = this.buffers.get(oldSlug)
    if (!existing) return
    this.buffers.set(newSlug, existing)
    this.buffers.delete(oldSlug)
  }

  deleteSlug(slug: string): void {
    this.buffers.delete(slug)
  }
}
