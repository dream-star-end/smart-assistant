/**
 * Client session HTTP routes facade (/api/sessions/*), delegating domain handlers to
 * clientSessions{Search,Archive,Crud}.ts while preserving exact route matching order and
 * route-inventory / source-guard contracts (OCV5-465, OCV5-928).
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isPersistedClientMessageId } from '@openclaude/protocol'
import {
  ClientTimelineCursorStaleError,
  SESSION_LIST_LIMIT_MAX,
  batchClientSessions,
  classifyClientSessions,
  decodeClientTimelineCursor,
  encodeClientTimelineCursor,
  getClientSession,
  getClientSessionPartial,
  listClientSessions,
  markAllClientSessionsRead,
  markClientSessionRead,
  patchClientSessionMeta,
  readClientTimelinePage,
  readTapeRecordPayloadChunk,
  readUserMessagePayload,
  searchClientSessions,
  upsertClientSession,
} from '@openclaude/storage'
import { cancelSingleDelegateJob } from '../delegateCancel.js'
import { handleInflightDelegatesRequest } from '../delegateInflightSurface.js'
import { isDelegateInflightSurfaceEffective } from '../delegateSmFlag.js'
import { attachPermissionSnapshotIfMissing, parsePermissionLookupQuery } from '../pendingPermissionSnapshot.js'
import { cancelSessionBgCommand, listSessionBgCommands } from '../sessionBgCommands.js'
import { isPatrolSessionKey } from '../taskboard/domain.js'
import { handleChatProjectsHttp } from './chatProjects.js'
import * as archiveRoutes from './clientSessionsArchive.js'
import * as crudRoutes from './clientSessionsCrud.js'
import type { ClientSessionsHttpIo } from './clientSessionsCrud.js'
import * as searchRoutes from './clientSessionsSearch.js'
import { handleProjectAssetsHttp } from './projectAssets.js'

export type { ClientSessionsHttpIo }
export { _immutableRecordIdHeaders, _parseArchiveQuery } from './clientSessionsArchive.js'

function dispatchSessionCollectionRoutes(
  io: ClientSessionsHttpIo,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): boolean {
  if (url.pathname === '/api/sessions') {
    const userId = io.getUserId(req)
    const allLive = io.listSessions()
    listClientSessions(userId)
      .then((owned) => {
        const ownedIds = new Set(owned.sessions.map((s) => s.id))
        io.sendJson(res, 200, { sessions: filterUserVisibleLiveSessions(allLive, ownedIds, userId) })
      })
      .catch(() => io.sendJson(res, 200, { sessions: [] }))
    return true
  }
  // ── Client session sync (cross-device, multi-user) ──
  if (url.pathname === '/api/sessions/list' && req.method === 'GET') {
    const parsed = searchRoutes.parseSessionListQuery(url, SESSION_LIST_LIMIT_MAX)
    if (!parsed.ok) {
      io.sendJson(res, 400, { error: parsed.error })
      return true
    }
    const { includeArchived, limit, before } = parsed.query
    listClientSessions(io.getUserId(req), { includeArchived, limit, before })
      .then((list) =>
        io.sendJson(res, 200, {
          sessions: list.sessions,
          ...(list.nextCursor !== undefined ? { nextCursor: list.nextCursor } : {}),
        }),
      )
      .catch(() => io.sendJson(res, 500, { error: 'list failed' }))
    return true
  }
  if (url.pathname === '/api/sessions/search' && req.method === 'GET') {
    const parsed = searchRoutes.parseSessionSearchQuery(url)
    if (!parsed.ok) {
      io.sendJson(res, 400, { error: parsed.error })
      return true
    }
    searchClientSessions(io.getUserId(req), parsed.query)
      .then((out) => io.sendJson(res, 200, out))
      .catch(() => io.sendJson(res, 500, { error: 'search failed' }))
    return true
  }
  if (url.pathname === '/api/sessions/batch' && req.method === 'POST') {
    return searchRoutes.handleBatchSessionsRequest(io, req, res, (uid, data) => batchClientSessions(uid, data))
  }
  if (url.pathname === '/api/sessions/read-all' && req.method === 'POST') {
    markAllClientSessionsRead(io.getUserId(req))
      .then((out) => io.sendJson(res, 200, { ok: true, updated: out.updated }))
      .catch(() => io.sendJson(res, 500, { error: 'read-all failed' }))
    return true
  }
  if (handleChatProjectsHttp(io, req, res, url)) return true
  if (handleProjectAssetsHttp(io, req, res, url)) return true
  if (url.pathname === '/api/sessions/unclaimed' && req.method === 'GET') {
    return searchRoutes.handleUnclaimedSessionsRequest(io, res)
  }
  if (url.pathname === '/api/sessions/claim' && req.method === 'POST') {
    return searchRoutes.handleClaimSessionsRequest(io, req, res)
  }
  return false
}

function dispatchSessionPayloadAndTimelineRoutes(
  io: ClientSessionsHttpIo,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): boolean {
  const userMsgMatch = url.pathname.match(/^\/api\/sessions\/([a-zA-Z0-9_-]{8,50})\/user-message$/)
  if (userMsgMatch && req.method === 'POST') {
    const sessId = userMsgMatch[1]!
    const userId = io.getUserId(req)
    ;(async () => {
      const data = await crudRoutes.readUserMessageBody(io, req, res)
      if (!data) return
      if (!isPersistedClientMessageId(data.id) || typeof data.text !== 'string') {
        io.sendJson(res, 400, { error: 'id+text required' })
        return
      }
      await crudRoutes.appendValidatedUserMessage(io, res, sessId, userId, { ...data, id: data.id, text: data.text })
    })().catch(() => io.sendJson(res, 500, { error: 'append failed' }))
    return true
  }
  const tapePayloadMatch = url.pathname.match(
    /^\/api\/sessions\/([a-zA-Z0-9_-]{8,50})\/tape\/([A-Za-z0-9_-]{8,128})\/records\/([0-9]+)\/payload$/,
  )
  if (tapePayloadMatch) {
    return archiveRoutes.handleTapePayloadRoute(
      io, req, res, tapePayloadMatch[1]!, tapePayloadMatch[2]!, tapePayloadMatch[3]!, readTapeRecordPayloadChunk,
    )
  }
  const userPayloadMatch = url.pathname.match(/^\/api\/sessions\/([a-zA-Z0-9_-]{8,50})\/messages\/([^/]{1,240})\/payload$/)
  if (userPayloadMatch) {
    let msgId = ''
    try { msgId = decodeURIComponent(userPayloadMatch[2]!) } catch { io.sendJson(res, 400, { error: 'invalid message id' }); return true }
    const isRead = req.method === 'GET' || req.method === 'HEAD'
    if (!isRead || !isPersistedClientMessageId(msgId)) {
      io.sendJson(res, isRead ? 400 : 405, { error: isRead ? 'invalid message id' : 'method not allowed' })
      return true
    }
    const sessId = userPayloadMatch[1]!
    const userId = io.getUserId(req)
    return archiveRoutes.handleUserMessagePayloadRoute(
      io, req, res, sessId, userId, msgId, () => readUserMessagePayload(sessId, userId, msgId, 0, 1), readUserMessagePayload,
    )
  }
  const tapeRecordsMatch = url.pathname.match(/^\/api\/sessions\/([a-zA-Z0-9_-]{8,50})\/tape\/([A-Za-z0-9_-]{8,128})\/records$/)
  if (tapeRecordsMatch) {
    return archiveRoutes.handleTapeRecordsRoute(io, req, res, url, tapeRecordsMatch[1]!, tapeRecordsMatch[2]!)
  }
  const timelineMatch = url.pathname.match(/^\/api\/sessions\/([a-zA-Z0-9_-]{8,50})\/timeline$/)
  if (timelineMatch) return handleTimelineRoute(io, req, res, url, timelineMatch[1]!)
  // 归档分页端点(长会话热尾巴+归档 §2.1):GET /api/sessions/:id/archive?before=<seq>&limit=<n>
  const archiveMatch = url.pathname.match(/^\/api\/sessions\/([a-zA-Z0-9_-]{8,50})\/archive$/)
  if (archiveMatch) return archiveRoutes.handleArchivePageRoute(io, req, res, url, archiveMatch[1]!)
  return false
}

function handleTimelineRoute(
  io: ClientSessionsHttpIo,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  sessId: string,
): boolean {
  if (req.method !== 'GET') {
    io.sendJson(res, 405, { error: 'method not allowed' })
    return true
  }
  const rawCursor = url.searchParams.get('cursor')
  const cursor = rawCursor === null ? null : decodeClientTimelineCursor(rawCursor)
  if (rawCursor !== null && cursor === null) {
    io.sendJson(res, 400, { error: 'invalid timeline cursor' })
    return true
  }
  const rawLimit = Number(url.searchParams.get('limit'))
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.floor(rawLimit)) : 100
  const userId = io.getUserId(req)
  readClientTimelinePage(sessId, userId, cursor, limit)
    .then((page) => {
      if (!page) { io.sendJson(res, 404, { error: 'not found' }); return }
      io.sendJson(res, 200, {
        messages: page.messages,
        nextCursor: page.nextCursor ? encodeClientTimelineCursor(page.nextCursor) : null,
        hasMore: page.hasMore,
        timelineGeneration: page.timelineGeneration,
        historyRevision: page.historyRevision,
        snapshotMaxSeq: page.snapshotMaxSeq,
      })
    })
    .catch((error: unknown) => {
      if (error instanceof ClientTimelineCursorStaleError) {
        io.sendJson(res, 409, { error: 'timeline cursor stale', code: 'TIMELINE_CURSOR_STALE' })
      } else {
        io.sendSessionReadFailure(res, error, sessId, 'timeline read failed')
      }
    })
  return true
}

function dispatchSessionRuntimeRoutes(
  io: ClientSessionsHttpIo,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): boolean {
  const inflightDelegatesMatch = url.pathname.match(/^\/api\/sessions\/([a-zA-Z0-9_-]{8,50})\/inflight-delegates$/)
  if (inflightDelegatesMatch) {
    const sessId = inflightDelegatesMatch[1]!
    const userId = io.getUserId(req)
    const enabled = isDelegateInflightSurfaceEffective()
    handleInflightDelegatesRequest({
      method: req.method ?? 'GET',
      sessionId: sessId,
      userId,
      enabled,
      searchParams: url.searchParams,
      loadSession: async (id, uid) => ((await clientSessionIsActive(id, uid)) ? { id, userId: uid } : null),
      store: enabled ? io.ensureDelegateInflightSurface() : null,
      overlayJobs: () => io.delegateJobs()?.listNonTerminal() ?? [],
      resolveJob: (jobId) => io.delegateJobs()?.snapshotOf(jobId),
    })
      .then((result) => io.sendJson(res, result.status, result.body))
      .catch((error: unknown) => io.sendSessionReadFailure(res, error, sessId, 'inflight delegates read failed'))
    return true
  }
  const delegateCancelMatch = url.pathname.match(/^\/api\/sessions\/([a-zA-Z0-9_-]{8,50})\/inflight-delegates\/([^/]{1,180})\/cancel$/)
  if (delegateCancelMatch) {
    return crudRoutes.handleSessionDelegateCancelRoute(io, req, res, delegateCancelMatch[1]!, delegateCancelMatch[2]!, {
      isSessionActive: clientSessionIsActive, cancelSingleDelegateJob,
    })
  }
  const bgCommandsMatch = url.pathname.match(/^\/api\/sessions\/([a-zA-Z0-9_-]{8,50})\/bg-commands$/)
  if (bgCommandsMatch) {
    return crudRoutes.handleSessionBgCommandsRoute(io, req, res, bgCommandsMatch[1]!, {
      isSessionActive: clientSessionIsActive, listSessionBgCommands,
    })
  }
  const bgCommandCancelMatch = url.pathname.match(/^\/api\/sessions\/([a-zA-Z0-9_-]{8,50})\/bg-commands\/([^/]{1,128})\/cancel$/)
  if (bgCommandCancelMatch) {
    return crudRoutes.handleSessionBgCommandCancelRoute(io, req, res, bgCommandCancelMatch[1]!, bgCommandCancelMatch[2]!, {
      isSessionActive: clientSessionIsActive, cancelSessionBgCommand,
    })
  }
  const backgroundTasksMatch = url.pathname.match(/^\/api\/sessions\/([a-zA-Z0-9_-]{8,50})\/background-tasks$/)
  if (backgroundTasksMatch) {
    return crudRoutes.handleSessionBackgroundTasksRoute(io, req, res, url, backgroundTasksMatch[1]!, {
      isSessionActive: clientSessionIsActive, isDelegateInflightSurfaceEffective, handleInflightDelegatesRequest, listSessionBgCommands,
    })
  }
  const sessionReadMatch = url.pathname.match(/^\/api\/sessions\/([a-zA-Z0-9_-]{8,50})\/read$/)
  if (sessionReadMatch) {
    if (req.method !== 'POST') { io.sendJson(res, 405, { error: 'method not allowed' }); return true }
    markClientSessionRead(io.getUserId(req), sessionReadMatch[1]!)
      .then((result) =>
        result.ok ? io.sendJson(res, 200, { ok: true, updated: result.updated }) : io.sendJson(res, 404, { error: 'not found' }),
      )
      .catch(() => io.sendJson(res, 500, { error: 'mark read failed' }))
    return true
  }
  const liveFramePayloadMatch = url.pathname.match(/^\/api\/sessions\/([a-zA-Z0-9_-]{8,50})\/live-frames\/payload$/)
  if (liveFramePayloadMatch) return archiveRoutes.handleLiveFramePayloadRoute(io, req, res, url, liveFramePayloadMatch[1]!)
  const liveFramesMatch = url.pathname.match(/^\/api\/sessions\/([a-zA-Z0-9_-]{8,50})\/live-frames$/)
  if (liveFramesMatch) return archiveRoutes.handleLiveFramesRoute(io, req, res, url, liveFramesMatch[1]!)
  return false
}

function handleClientSessionGet(
  io: ClientSessionsHttpIo,
  res: ServerResponse,
  url: URL,
  sessId: string,
  userId: string,
): boolean {
  const sinceRaw = url.searchParams.get('since')
  const sinceSeq = sinceRaw !== null ? Number(sinceRaw) : 0
  const historyRevisionRaw = url.searchParams.get('since_history_revision')
  const sinceHistoryRevision = _parseHistoryRevisionCursor(historyRevisionRaw)
  const permissionLookupIds = parsePermissionLookupQuery(url.searchParams.get('permission_lookup'))
  if (Number.isFinite(sinceSeq) && sinceSeq > 0) {
    getClientSessionPartial(sessId, userId, sinceSeq, {
      view: 'timeline', sinceHistoryRevision, ...(permissionLookupIds.length > 0 ? { permissionLookupIds } : {}),
    })
      .then((s) => crudRoutes.sendPartialClientSessionResponse(io, res, sessId, userId, s, attachPermissionSnapshotIfMissing))
      .catch((error: unknown) => io.sendSessionReadFailure(res, error, sessId, 'get failed'))
  } else {
    getClientSession(sessId, userId, {
      view: 'timeline', ...(permissionLookupIds.length > 0 ? { permissionLookupIds } : {}),
    })
      .then((s) => crudRoutes.sendFullClientSessionResponse(io, res, sessId, userId, s, attachPermissionSnapshotIfMissing))
      .catch((error: unknown) => io.sendSessionReadFailure(res, error, sessId, 'get failed'))
  }
  return true
}

function dispatchClientSessionItemRoute(
  io: ClientSessionsHttpIo,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): boolean {
  const clientSessMatch = url.pathname.match(/^\/api\/sessions\/([a-zA-Z0-9_-]{8,50})$/)
  if (!clientSessMatch) return false
  const sessId = clientSessMatch[1]!
  const userId = io.getUserId(req)
  if (req.method === 'GET') return handleClientSessionGet(io, res, url, sessId, userId)
  if (req.method === 'PUT') {
    ;(async () => {
      const parsed = await crudRoutes.readValidatedPutSessionBody(io, req, res)
      if (!parsed) return
      const { data, putModelId } = parsed
      if (isSessionEnsureProbe(data) && (await clientSessionIsActive(sessId, userId))) {
        io.sendJson(res, 200, { ok: true, applied: false, existed: true })
        return
      }
      const updatedAt = Date.now()
      const result = await upsertClientSession(
        crudRoutes.buildPutSessionRecord(sessId, userId, data, putModelId, updatedAt),
        data._baseSyncedAt || 0,
      )
      if (result === 'oversized') io.sendJson(res, 413, { error: 'session too large', reason: 'oversized' })
      else if (result === 'rejected_stale') io.sendJson(res, 409, { error: 'conflict' })
      else io.sendJson(res, 200, { ok: true, applied: true, updatedAt })
    })().catch(() => io.sendJson(res, 500, { error: 'put failed' }))
    return true
  }
  if (req.method === 'PATCH') {
    // 元数据专用更新(title / modelId / projectId / pinned / archived / executionDeviceId)
    ;(async () => {
      const data = await crudRoutes.readPatchSessionPayload(io, req, res)
      if (!data) return
      const hasArchived = data.archived !== undefined
      const patch = crudRoutes.validatePatchSessionFields(data, io, res)
      if (!patch) return
      const result = await patchClientSessionMeta(sessId, userId, {
        ...patch,
        ...(hasArchived ? { archived: patch.archived } : {}),
      })
      if (!result.ok) {
        io.sendJson(res, 404, { error: result.error === 'project_not_found' ? 'project not found' : 'not found' })
        return
      }
      io.sendJson(res, 200, { ok: true, updatedAt: result.updatedAt })
    })().catch(() => io.sendJson(res, 500, { error: 'patch failed' }))
    return true
  }
  if (req.method === 'DELETE') return crudRoutes.handleDeleteClientSessionRoute(io, res, sessId, userId)
  return false
}

export function handleClientSessionsHttp(
  io: ClientSessionsHttpIo,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): boolean {
  if (dispatchSessionCollectionRoutes(io, req, res, url)) return true
  if (dispatchSessionPayloadAndTimelineRoutes(io, req, res, url)) return true
  if (dispatchSessionRuntimeRoutes(io, req, res, url)) return true
  return dispatchClientSessionItemRoute(io, req, res, url)
}

export function isSessionEnsureProbe(data: { messages?: unknown; _baseSyncedAt?: unknown }): boolean {
  if (data._baseSyncedAt !== undefined && data._baseSyncedAt !== 0) return false
  if (data.messages === undefined) return true
  return Array.isArray(data.messages) && data.messages.length === 0
}

export async function clientSessionIsActive(sessionId: string, userId: string): Promise<boolean> {
  const [state] = await classifyClientSessions([{ sessionId, userId }])
  return state?.state === 'active'
}

export function _parseHistoryRevisionCursor(raw: string | null): number | undefined {
  if (raw === null || !/^(0|[1-9]\d*)$/.test(raw)) return undefined
  const parsed = Number(raw)
  return Number.isSafeInteger(parsed) ? parsed : undefined
}

export function filterUserVisibleLiveSessions<T extends { sessionKey: string }>(
  sessions: readonly T[],
  ownedIds: ReadonlySet<string>,
  userId: string,
): T[] {
  return sessions.filter((s) => {
    if (isPatrolSessionKey(s.sessionKey)) return false
    if ((s.sessionKey.split(':')[2] || '') === 'delegate') return false
    const peerId = s.sessionKey.split(':')[4] || ''
    return ownedIds.has(peerId) || (userId === 'default' && !peerId.startsWith('web-'))
  })
}
