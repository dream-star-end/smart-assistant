/**
 * Client session search, list, batch, read-state, and migration HTTP route handlers.
 * Split out of routes/clientSessions.ts (OCV5-928).
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  SESSION_SEARCH_LIMIT_DEFAULT,
  SESSION_SEARCH_LIMIT_MAX,
  SESSION_SEARCH_Q_MAX,
  claimSession,
  listUnclaimedSessions,
  parseIncludeArchivedFlag,
  parseOptionalPositiveInt,
  parseSessionBatchInput,
  type batchClientSessions,
} from '@openclaude/storage'
import type { ClientSessionsHttpIo } from './clientSessions.js'

export interface SessionListQuery {
  includeArchived: boolean
  limit?: number
  before?: number
}

export interface SessionSearchQuery {
  q: string
  limit: number
  includeArchived: boolean
  projectId: string | null | undefined
}

export function parseSessionListQuery(
  url: URL,
  maxLimit: number,
): { ok: true; query: SessionListQuery } | { ok: false; error: string } {
  const includeArchived = parseIncludeArchivedFlag(url.searchParams.get('includeArchived'))
  const limitRaw = url.searchParams.get('limit')
  const beforeRaw = url.searchParams.get('before')
  let limit: number | undefined
  let before: number | undefined
  if (limitRaw !== null && limitRaw !== '') {
    const n = Number(limitRaw)
    if (!Number.isFinite(n) || n <= 0) {
      return { ok: false, error: 'limit must be a positive integer' }
    }
    limit = Math.min(maxLimit, Math.floor(n))
  }
  if (beforeRaw !== null && beforeRaw !== '') {
    const n = Number(beforeRaw)
    if (!Number.isFinite(n) || n <= 0) {
      return { ok: false, error: 'before must be a positive millisecond timestamp' }
    }
    before = Math.floor(n)
  }
  return { ok: true, query: { includeArchived, limit, before } }
}

export function parseSessionSearchQuery(
  url: URL,
): { ok: true; query: SessionSearchQuery } | { ok: false; error: string } {
  const q = (url.searchParams.get('q') ?? '').trim()
  if (q.length > SESSION_SEARCH_Q_MAX) {
    return { ok: false, error: `q too long (max ${SESSION_SEARCH_Q_MAX} chars)` }
  }
  const limit = parseOptionalPositiveInt(
    url.searchParams.get('limit'),
    SESSION_SEARCH_LIMIT_DEFAULT,
    SESSION_SEARCH_LIMIT_MAX,
  )
  const includeArchived = parseIncludeArchivedFlag(url.searchParams.get('includeArchived'))
  const projectRaw = url.searchParams.get('projectId')
  const projectId =
    projectRaw === null || projectRaw === '' || projectRaw === 'all'
      ? undefined
      : projectRaw === 'none'
        ? null
        : projectRaw.trim()
  if (projectId && (projectId.length < 8 || projectId.length > 64)) {
    return { ok: false, error: 'invalid projectId' }
  }
  return { ok: true, query: { q, limit, includeArchived, projectId } }
}

type BatchPayload = {
  ids?: unknown
  action?: unknown
  projectId?: unknown
  expectedSessions?: unknown
  operationId?: unknown
}

function sendBatchValidationError(res: ServerResponse, io: ClientSessionsHttpIo, error: string): void {
  if (error === 'ids_limit') {
    io.sendJson(res, 400, { error: 'ids limit exceeded (max 200)' })
  } else if (error === 'invalid_action') {
    io.sendJson(res, 400, { error: 'action must be archive, unarchive, delete or move' })
  } else {
    io.sendJson(res, 400, { error: 'ids required (string array)' })
  }
}

export function handleBatchSessionsRequest(
  io: ClientSessionsHttpIo,
  req: IncomingMessage,
  res: ServerResponse,
  runBatch: typeof batchClientSessions,
): boolean {
  const userId = io.getUserId(req)
  ;(async () => {
    let data: BatchPayload
    try {
      data = JSON.parse(await io.readBody(req, 64 * 1024)) as BatchPayload
    } catch {
      io.sendJson(res, 400, { error: 'invalid JSON' })
      return
    }
    const parsed = parseSessionBatchInput(data)
    if ('ok' in parsed && parsed.ok === false) {
      sendBatchValidationError(res, io, parsed.error)
      return
    }
    const result = await runBatch(userId, data)
    if (!result.ok) {
      if (result.error === 'project_not_found') {
        io.sendJson(res, 404, { error: 'project not found' })
        return
      }
      if (result.error === 'stale_session') {
        io.sendJson(res, 409, {
          error: 'stale session',
          code: 'stale_session',
          staleIds: result.staleIds ?? [],
        })
        return
      }
      io.sendJson(res, 400, { error: result.error.replace(/_/g, ' ') })
      return
    }
    io.sendJson(res, 200, result)
  })().catch(() => io.sendJson(res, 500, { error: 'batch failed' }))
  return true
}

export function handleUnclaimedSessionsRequest(
  io: ClientSessionsHttpIo,
  res: ServerResponse,
): boolean {
  listUnclaimedSessions()
    .then((list) => io.sendJson(res, 200, { sessions: list }))
    .catch(() => io.sendJson(res, 500, { error: 'list failed' }))
  return true
}

export function handleClaimSessionsRequest(
  io: ClientSessionsHttpIo,
  req: IncomingMessage,
  res: ServerResponse,
): boolean {
  const userId = io.getUserId(req)
  io.readBody(req)
    .then(async (body) => {
      const { sessionIds } = JSON.parse(body) as { sessionIds: string[] }
      if (!Array.isArray(sessionIds) || sessionIds.length === 0) {
        io.sendJson(res, 400, { error: 'sessionIds required' })
        return
      }
      const results: Record<string, boolean> = {}
      for (const sid of sessionIds) {
        results[sid] = await claimSession(sid, userId)
      }
      io.sendJson(res, 200, { ok: true, results })
    })
    .catch(() => io.sendJson(res, 400, { error: 'invalid body' }))
  return true
}
