import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  filterChangelogForEdition,
  type ChangelogRelease,
  type ChangelogResponse,
} from '@openclaude/protocol'
import { resolveConfigWithLegacy } from '../configRegistry/index.js'
import type { CommercialHttpDeps, RequestContext } from './routes/shared.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const CACHE_CONTROL_VALUE = 'public, max-age=60'
const MAX_CACHE_ENTRIES = 32

type CachedChangelog = {
  mtimeMs: number
  size: number
  body: string
  etag: string
}

const changelogCache = new Map<string, CachedChangelog>()

function computeWeakEtag(body: string): string {
  const hash = createHash('sha256').update(body).digest('hex').slice(0, 16)
  return `W/"${hash}"`
}

const EMPTY_RESPONSE: ChangelogResponse = {
  schemaVersion: 2,
  currentVersion: '',
  releases: [],
}
const EMPTY_BODY = JSON.stringify(EMPTY_RESPONSE)
const EMPTY_ETAG = computeWeakEtag(EMPTY_BODY)

function normalizeEtagToken(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.startsWith('W/') || trimmed.startsWith('w/')) {
    return trimmed.slice(2).trim()
  }
  return trimmed
}

function ifNoneMatchMatches(
  header: string | string[] | undefined,
  currentEtag: string,
): boolean {
  if (!header) return false
  const raw = Array.isArray(header) ? header.join(',') : header
  const target = normalizeEtagToken(currentEtag)
  for (const part of raw.split(',')) {
    const token = part.trim()
    if (!token) continue
    if (token === '*') return true
    if (normalizeEtagToken(token) === target) return true
  }
  return false
}

function defaultCandidatePaths(): string[] {
  return [
    resolve(process.cwd(), 'changelog.json'),
    resolve(HERE, '../../../../changelog.json'),
    resolve(HERE, '../../../../../changelog.json'),
  ]
}

async function resolveReadableChangelog(
  explicitPath: string | undefined,
): Promise<{ path: string; mtimeMs: number; size: number } | null> {
  const candidates =
    typeof explicitPath === 'string' && explicitPath.trim().length > 0
      ? [explicitPath.trim()]
      : defaultCandidatePaths()

  const tried = new Set<string>()
  for (const candidate of candidates) {
    if (tried.has(candidate)) continue
    tried.add(candidate)
    try {
      const info = await stat(candidate)
      if (info.isFile()) {
        return { path: candidate, mtimeMs: info.mtimeMs, size: info.size }
      }
    } catch {
      // Try next fallback candidate silently
    }
  }
  return null
}

async function loadChangelogPayload(
  explicitPath: string | undefined,
  includePreview: boolean,
): Promise<{ body: string; etag: string }> {
  const located = await resolveReadableChangelog(explicitPath)
  if (!located) {
    return { body: EMPTY_BODY, etag: EMPTY_ETAG }
  }

  const cacheKey = `${located.path}\0${includePreview ? '1' : '0'}`
  const cached = changelogCache.get(cacheKey)
  if (cached && cached.mtimeMs === located.mtimeMs && cached.size === located.size) {
    return { body: cached.body, etag: cached.etag }
  }

  try {
    const rawText = await readFile(located.path, 'utf8')
    const parsed = JSON.parse(rawText) as {
      currentVersion?: string
      releases?: ChangelogRelease[]
    }
    const filtered = filterChangelogForEdition(parsed, { includePreview })
    const body = JSON.stringify(filtered)
    const etag = computeWeakEtag(body)

    if (changelogCache.size >= MAX_CACHE_ENTRIES && !changelogCache.has(cacheKey)) {
      const firstKey = changelogCache.keys().next().value
      if (firstKey !== undefined) changelogCache.delete(firstKey)
    }
    changelogCache.set(cacheKey, {
      mtimeMs: located.mtimeMs,
      size: located.size,
      body,
      etag,
    })
    return { body, etag }
  } catch {
    return { body: EMPTY_BODY, etag: EMPTY_ETAG }
  }
}

export function resetChangelogCacheForTest(): void {
  changelogCache.clear()
}

export async function handleGetPublicChangelog(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  // OCV5-1166: ConfigRegistry `changelog_include_preview` wins; legacy selfhost flag is the unset default.
  const includePreview = resolveConfigWithLegacy<boolean>(
    'changelog_include_preview',
    () => (deps.isSelfhostV5 === true ? true : undefined),
  )
  const { body, etag } = await loadChangelogPayload(deps.changelogPath, includePreview)

  res.setHeader('Cache-Control', CACHE_CONTROL_VALUE)
  res.setHeader('ETag', etag)

  if (ifNoneMatchMatches(req.headers['if-none-match'], etag)) {
    res.statusCode = 304
    res.end()
    return
  }

  res.statusCode = 200
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.end(body)
}
