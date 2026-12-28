// Both engines must agree on user-visible pagination, batch admission and
// bounded JSON work. Preserve the legacy literal types for these fixed limits.
import { createLimitRegistry, type LimitOnHit } from '@openclaude/kernel'
import { toPlainSessionText } from './sessionRead.js'

const sidebarLimits = createLimitRegistry()

function sidebarLimit<T extends number>(
  id: string,
  value: T,
  unit: string,
  onHit: LimitOnHit,
  rationale: string,
): T {
  sidebarLimits.register({
    id,
    value,
    domain: 'storage.session_sidebar',
    tier: 'L1_protocol',
    owner: 'storage',
    tunable: false,
    unit,
    onHit,
    rationale,
  })
  if (sidebarLimits.resolve(id) !== value) throw new Error(`Unexpected sidebar limit: ${id}`)
  return value
}

export const SESSION_SEARCH_LIMIT_DEFAULT = 30

export const SESSION_SEARCH_LIMIT_MAX = sidebarLimit(
  'storage.session_sidebar.session_search_limit_max', 50, 'sessions', 'paginate',
  'Cap the merged title and message search results.',
)

export const SESSION_BATCH_IDS_MAX = sidebarLimit(
  'storage.session_sidebar.session_batch_ids_max', 200, 'sessions', 'fail_loud',
  'Reject oversized session mutation batches before deduplication.',
)

export const SEARCH_SNIPPET_MAX = sidebarLimit(
  'storage.session_sidebar.search_snippet_max', 160, 'chars', 'truncate_with_ref',
  'Bound the displayed session search excerpt.',
)

export const SEARCH_SNIPPET_RADIUS = 40

// 搜索 JSON 展开候选上限:TEXT LIKE/ILIKE 先收窄后按 last_at DESC 取最近 N 条再 json_each /
// json_array_elements。结果上限 50;80 给 title+message 合并排名留余量。极端账号(数十 MB
// tape、上百会话)不能把一次搜索变成对该用户全部行做 JSON 解析。
export const SESSION_SEARCH_JSON_CANDIDATE_MAX = sidebarLimit(
  'storage.session_sidebar.session_search_json_candidate_max', 80, 'sessions', 'truncate_with_ref',
  'Limit JSON expansion to the latest matching sessions.',
)

export type SessionSearchKind = 'title' | 'message'

export type SessionSearchHit = {
  sessionId: string
  title: string
  projectId: string | null
  snippet: string
  matchedAt: number
  kind: SessionSearchKind
  unread: boolean
}

export type MarkClientSessionReadResult =
  | { ok: true; updated: number }
  | { ok: false; error: 'not_found' }

export type SearchClientSessionsOpts = {
  q: string
  limit?: number
  includeArchived?: boolean
  /** undefined = no filter; null = ungrouped; string = chat_projects.id */
  projectId?: string | null
}

export type SearchClientSessionsResult = {
  results: SessionSearchHit[]
}

export type BatchClientSessionsAction = 'archive' | 'unarchive' | 'delete' | 'move'

export type BatchSessionCasRow = {
  id: string
  projectId: string | null
  updatedAt: number
}

export type BatchClientSessionsInput = {
  ids?: unknown
  action?: unknown
  projectId?: unknown
  expectedSessions?: unknown
  operationId?: unknown
}

export type BatchClientSessionsResult =
  | {
      ok: true
      updated: number
      skipped: number
      operationId?: string
      post?: Array<{ id: string; projectId: string | null; updatedAt: number }>
    }
  | {
      ok: false
      error: 'invalid_ids' | 'invalid_action' | 'ids_limit' | 'project_not_found' | 'stale_session'
      staleIds?: string[]
    }

export function buildSearchSnippet(haystack: string, q: string): string {
  const plain = toPlainSessionText(haystack)
  if (!plain) return ''
  const needle = q.trim()
  const lower = plain.toLowerCase()
  const idx = needle ? lower.indexOf(needle.toLowerCase()) : 0
  const start = idx < 0 ? 0 : Math.max(0, idx - SEARCH_SNIPPET_RADIUS)
  const end =
    idx < 0
      ? Math.min(plain.length, SEARCH_SNIPPET_MAX)
      : Math.min(plain.length, idx + needle.length + SEARCH_SNIPPET_RADIUS)
  let slice = plain.slice(start, end)
  if (start > 0) slice = `…${slice}`
  if (end < plain.length) slice = `${slice}…`
  return slice.length > SEARCH_SNIPPET_MAX ? slice.slice(0, SEARCH_SNIPPET_MAX) : slice
}

function parseExpectedSessions(raw: unknown): BatchSessionCasRow[] | { invalid: true } | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) return { invalid: true }
  const out: BatchSessionCasRow[] = []
  for (const row of raw) {
    if (!row || typeof row !== 'object') return { invalid: true }
    const rec = row as { id?: unknown; projectId?: unknown; updatedAt?: unknown }
    if (typeof rec.id !== 'string' || !rec.id.trim()) return { invalid: true }
    if (
      rec.projectId !== null &&
      rec.projectId !== undefined &&
      typeof rec.projectId !== 'string'
    ) {
      return { invalid: true }
    }
    if (typeof rec.updatedAt !== 'number' || !Number.isFinite(rec.updatedAt))
      return { invalid: true }
    out.push({
      id: rec.id.trim(),
      projectId: rec.projectId === undefined ? null : (rec.projectId as string | null),
      updatedAt: rec.updatedAt,
    })
  }
  return out
}

type BatchError = Extract<BatchClientSessionsResult, { ok: false }>

function parseBatchIds(rawIds: unknown): string[] | BatchError {
  if (!Array.isArray(rawIds)) return { ok: false, error: 'invalid_ids' }
  if (rawIds.length > SESSION_BATCH_IDS_MAX) return { ok: false, error: 'ids_limit' }
  const ids: string[] = []
  const seen = new Set<string>()
  for (const raw of rawIds) {
    if (typeof raw !== 'string') return { ok: false, error: 'invalid_ids' }
    const id = raw.trim()
    if (id.length < 1 || id.length > 64) return { ok: false, error: 'invalid_ids' }
    if (seen.has(id)) continue
    seen.add(id)
    ids.push(id)
  }
  return ids
}

function validateCasRows(ids: string[], raw: unknown): BatchSessionCasRow[] | BatchError | undefined {
  const expectedSessions = parseExpectedSessions(raw)
  if (expectedSessions && 'invalid' in expectedSessions)
    return { ok: false, error: 'invalid_action' }
  if (expectedSessions && expectedSessions.length > 0) {
    if (expectedSessions.length !== ids.length)
      return { ok: false, error: 'stale_session', staleIds: ids }
    const idSet = new Set(ids)
    for (const row of expectedSessions) {
      if (!idSet.has(row.id)) return { ok: false, error: 'stale_session', staleIds: [row.id] }
    }
  }
  return expectedSessions
}

export function parseSessionBatchInput(input: BatchClientSessionsInput):
  | BatchClientSessionsResult
  | {
      ids: string[]
      action: BatchClientSessionsAction
      projectId?: string | null
      expectedSessions?: BatchSessionCasRow[]
      operationId?: string
    } {
  const ids = parseBatchIds(input.ids)
  if (!Array.isArray(ids)) return ids
  if (
    input.action !== 'archive' &&
    input.action !== 'unarchive' &&
    input.action !== 'delete' &&
    input.action !== 'move'
  ) {
    return { ok: false, error: 'invalid_action' }
  }
  const expectedSessions = validateCasRows(ids, input.expectedSessions)
  if (expectedSessions && !Array.isArray(expectedSessions)) return expectedSessions
  const operationId =
    typeof input.operationId === 'string' && input.operationId.trim()
      ? input.operationId.trim().slice(0, 80)
      : undefined
  if (input.action === 'move') {
    if (
      input.projectId !== undefined &&
      input.projectId !== null &&
      typeof input.projectId !== 'string'
    ) {
      return { ok: false, error: 'invalid_action' }
    }
    const projectId =
      input.projectId === undefined || input.projectId === null ? null : input.projectId.trim()
    if (projectId !== null && (projectId.length < 8 || projectId.length > 64)) {
      return { ok: false, error: 'invalid_action' }
    }
    return { ids, action: 'move', projectId, expectedSessions, operationId }
  }
  return { ids, action: input.action, expectedSessions, operationId }
}

export function rankSessionSearchHits<
  T extends { sessionId: string; matchedAt: number; kind: SessionSearchKind },
>(hits: T[], limit: number): T[] {
  const best = new Map<string, T>()
  for (const hit of hits) {
    const prev = best.get(hit.sessionId)
    if (
      !prev ||
      hit.matchedAt > prev.matchedAt ||
      (hit.matchedAt === prev.matchedAt && hit.kind === 'message')
    ) {
      best.set(hit.sessionId, hit)
    }
  }
  return [...best.values()].sort((a, b) => b.matchedAt - a.matchedAt).slice(0, limit)
}
