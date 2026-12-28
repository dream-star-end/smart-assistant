/**
 * Client session CRUD, user-message append, and background-task subroute helpers.
 * Split out of routes/clientSessions.ts (OCV5-928).
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isPersistedClientMessageId, normalizeMessageReplyQuote } from '@openclaude/protocol'
import {
  appendServerAuthoredMessage,
  deleteClientSession,
  encodeClientTimelineCursor,
  type getClientSession,
  type getClientSessionPartial,
} from '@openclaude/storage'
import type { AdvisorConfigStore } from '../advisorConfigStore.js'
import { memoryControls } from '../contracts/featurePorts.js'
import type { cancelSingleDelegateJob, DelegateCancelHost } from '../delegateCancel.js'
import type {
  DelegateInflightSurfaceStore,
  handleInflightDelegatesRequest,
} from '../delegateInflightSurface.js'
import type { DelegateJobStore } from '../delegateJobs.js'
import type { isDelegateInflightSurfaceEffective } from '../delegateSmFlag.js'
import type { attachPermissionSnapshotIfMissing } from '../contracts/permissionProjection.js'
import type { cancelSessionBgCommand, listSessionBgCommands } from '../sessionBgCommands.js'
import type { SessionRegistryPort as SessionManager } from '../contracts/sessionRegistryPort.js'
import type { GatewayHttpIo } from './httpIo.js'
import { listSessionOriginCrons, type CronJobsWithMetaReader } from '../contracts/sessionBackground.js'

export interface ClientSessionsHttpIo extends GatewayHttpIo {
  readonly clientBackgroundWork: ReturnType<typeof import('../delegateSessionWork.js').bindClientBackgroundWork>
  sendSessionReadFailure(
    res: ServerResponse,
    error: unknown,
    sessionId: string,
    publicError: string,
  ): void
  listSessions: SessionManager['list']
  preheatSessionOnOpen(
    sessId: string,
    userId: string,
    row: { agentId?: string; modelId?: string },
  ): void
  pendingPermissions: Parameters<typeof attachPermissionSnapshotIfMissing>[1]
  delegateJobs(): DelegateJobStore | undefined
  ensureDelegateInflightSurface(): DelegateInflightSurfaceStore
  delegateCancelHost?(): DelegateCancelHost
  listCronJobsWithMeta?: CronJobsWithMetaReader
  advisorConfigStore(): AdvisorConfigStore
}

export interface UserMessagePayloadBody {
  id?: unknown
  text?: unknown
  ts?: unknown
  media?: unknown
  _retryMedia?: unknown
  _imageEdit?: unknown
  _modelText?: unknown
  _replyTo?: unknown
  _routing?: unknown
  _sendAttempt?: unknown
  _isAutoRetry?: unknown
  _recoveryOfClientMessageId?: unknown
  _recoveryMode?: unknown
  _automaticRecovery?: unknown
  _idem?: unknown
}

export interface PutSessionPayload {
  agentId?: string
  title?: string
  pinned?: unknown
  createdAt?: number
  lastAt?: number
  messages?: unknown
  modelId?: unknown
  _baseSyncedAt?: number
}

export interface PatchSessionPayload {
  title?: unknown
  modelId?: unknown
  projectId?: unknown
  pinned?: unknown
  archived?: unknown
  executionDeviceId?: unknown
}

export interface SessionBackgroundRuntimeDeps {
  isSessionActive: (sessionId: string, userId: string) => Promise<boolean>
  cancelSingleDelegateJob: typeof cancelSingleDelegateJob
  listSessionBgCommands: typeof listSessionBgCommands
  cancelSessionBgCommand: typeof cancelSessionBgCommand
  isDelegateInflightSurfaceEffective: typeof isDelegateInflightSurfaceEffective
  handleInflightDelegatesRequest: typeof handleInflightDelegatesRequest
}

function normalizeUserMessageRouting(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const r = raw as { model?: unknown; teamMode?: unknown; effortLevel?: unknown }
  return {
    ...(typeof r.model === 'string' ? { model: r.model } : {}),
    ...(typeof r.teamMode === 'boolean' ? { teamMode: r.teamMode } : {}),
    ...(typeof r.effortLevel === 'string' || r.effortLevel === null
      ? { effortLevel: r.effortLevel }
      : {}),
  }
}

function buildUserMessageOptionalFields(data: UserMessagePayloadBody) {
  const routing = normalizeUserMessageRouting(data._routing)
  const replyTo = normalizeMessageReplyQuote(data._replyTo)
  const hasImageEdit =
    Boolean(data._imageEdit) && typeof data._imageEdit === 'object' && !Array.isArray(data._imageEdit)
  const validAttempt =
    typeof data._sendAttempt === 'number' &&
    Number.isSafeInteger(data._sendAttempt) &&
    data._sendAttempt >= 0
  return {
    ...(Array.isArray(data.media) ? { _media: data.media } : {}),
    ...(Array.isArray(data._retryMedia) ? { _retryMedia: data._retryMedia } : {}),
    ...(hasImageEdit ? { _imageEdit: data._imageEdit } : {}),
    ...(typeof data._modelText === 'string' ? { _modelText: data._modelText } : {}),
    ...(replyTo ? { _replyTo: replyTo } : {}),
    ...(routing ? { _routing: routing } : {}),
    ...(validAttempt ? { _sendAttempt: data._sendAttempt as number } : {}),
    ...(typeof data._isAutoRetry === 'boolean' ? { _isAutoRetry: data._isAutoRetry } : {}),
    ...(isPersistedClientMessageId(data._recoveryOfClientMessageId)
      ? { _recoveryOfClientMessageId: data._recoveryOfClientMessageId }
      : {}),
    ...(data._recoveryMode === 'checkpoint' || data._recoveryMode === 'replay'
      ? { _recoveryMode: data._recoveryMode }
      : {}),
    ...(typeof data._automaticRecovery === 'boolean'
      ? { _automaticRecovery: data._automaticRecovery }
      : {}),
    ...(typeof data._idem === 'string' ? { _idem: data._idem } : {}),
  }
}

export async function readUserMessageBody(
  io: ClientSessionsHttpIo,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<UserMessagePayloadBody | null> {
  let body: string
  try {
    body = await io.readBody(req, 4 * 1024 * 1024)
  } catch (error) {
    if (error instanceof Error && error.message === 'body too large') {
      io.sendJson(res, 413, { error: 'request body too large', maxBytes: 4 * 1024 * 1024 })
    } else {
      io.sendJson(res, 400, { error: 'invalid body' })
    }
    return null
  }
  try {
    return JSON.parse(body) as UserMessagePayloadBody
  } catch {
    io.sendJson(res, 400, { error: 'invalid JSON' })
    return null
  }
}

export async function appendValidatedUserMessage(
  io: ClientSessionsHttpIo,
  res: ServerResponse,
  sessId: string,
  userId: string,
  data: UserMessagePayloadBody & { id: string; text: string },
): Promise<void> {
  const msg = {
    id: data.id,
    role: 'user' as const,
    text: data.text,
    ts: typeof data.ts === 'number' && Number.isFinite(data.ts) ? data.ts : Date.now(),
    ...buildUserMessageOptionalFields(data),
  }
  const r = await appendServerAuthoredMessage(sessId, userId, msg)
  if (r.applied) io.sendJson(res, 200, { ok: true })
  else if (r.reason === 'already_exists') io.sendJson(res, 200, { ok: true, idempotent: true })
  else if (r.reason === 'session_not_found') io.sendJson(res, 404, { error: 'session_not_found' })
  else if (r.reason === 'session_deleted') io.sendJson(res, 410, { error: 'session_deleted' })
  else if (r.reason === 'oversized') {
    io.sendJson(res, 413, { error: 'session too large', reason: 'oversized' })
  } else io.sendJson(res, 409, { error: r.reason ?? 'conflict' })
}

export function sendPartialClientSessionResponse(
  io: ClientSessionsHttpIo,
  res: ServerResponse,
  sessId: string,
  userId: string,
  s: Awaited<ReturnType<typeof getClientSessionPartial>>,
  attachSnapshot: typeof attachPermissionSnapshotIfMissing,
): void {
  if (!s) {
    io.sendJson(res, 404, { error: 'not found' })
    return
  }
  const stamped = attachSnapshot(s, io.pendingPermissions, userId)
  io.sendJson(res, 200, {
    ...stamped,
    timelineCursor: stamped.timelineCursor ? encodeClientTimelineCursor(stamped.timelineCursor) : null,
  })
  io.preheatSessionOnOpen(sessId, userId, s)
}

export function sendFullClientSessionResponse(
  io: ClientSessionsHttpIo,
  res: ServerResponse,
  sessId: string,
  userId: string,
  s: Awaited<ReturnType<typeof getClientSession>>,
  attachSnapshot: typeof attachPermissionSnapshotIfMissing,
): void {
  if (!s) {
    io.sendJson(res, 404, { error: 'not found' })
    return
  }
  const messages = (s.messages as Array<{ _seq?: unknown }>) || []
  let maxSeq = 0
  for (const m of messages) {
    const v = (m as { _seq?: unknown })._seq
    if (typeof v === 'number' && Number.isFinite(v) && v > maxSeq) maxSeq = v
  }
  const archivedCount = s.archivedCount ?? 0
  const stamped = attachSnapshot(s, io.pendingPermissions, userId)
  io.sendJson(res, 200, {
    ...stamped,
    isPartial: false,
    totalMessageCount: messages.length + archivedCount,
    maxSeq: s.timelineSnapshotMaxSeq ?? maxSeq,
    archivedCount,
    archivedThroughSeq: s.archivedThroughSeq ?? 0,
    timelineCursor: stamped.timelineCursor ? encodeClientTimelineCursor(stamped.timelineCursor) : null,
  })
  io.preheatSessionOnOpen(sessId, userId, s)
}

export async function readValidatedPutSessionBody(
  io: ClientSessionsHttpIo,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<{ data: PutSessionPayload; putModelId?: string } | null> {
  let body: string
  try {
    body = await io.readBody(req, 2 * 1024 * 1024)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (msg === 'body too large') {
      io.sendJson(res, 413, { error: 'request body too large', maxBytes: 2 * 1024 * 1024 })
    } else {
      io.sendJson(res, 400, { error: 'invalid body' })
    }
    return null
  }
  let data: PutSessionPayload
  try {
    data = JSON.parse(body) as PutSessionPayload
  } catch {
    io.sendJson(res, 400, { error: 'invalid JSON' })
    return null
  }
  let putModelId: string | undefined
  if (data.modelId !== undefined) {
    const m = typeof data.modelId === 'string' ? data.modelId.trim() : ''
    if (!/^[A-Za-z0-9._:-]{1,120}$/.test(m)) {
      io.sendJson(res, 400, { error: 'modelId invalid (1-120 chars, [A-Za-z0-9._:-])' })
      return null
    }
    putModelId = m
  }
  return { data, putModelId }
}

export function buildPutSessionRecord(
  sessId: string,
  userId: string,
  data: PutSessionPayload,
  putModelId: string | undefined,
  updatedAt: number,
) {
  return {
    id: sessId,
    userId,
    agentId: data.agentId || 'main',
    title: data.title || '新会话',
    pinned: !!data.pinned,
    createdAt: data.createdAt || Date.now(),
    lastAt: data.lastAt || Date.now(),
    messages: (data.messages as unknown[]) || [],
    ...(putModelId ? { modelId: putModelId } : {}),
    updatedAt,
  }
}

export interface ValidatedPatchSession {
  title?: string
  modelId?: string
  projectId?: string | null
  pinned?: boolean
  archived?: boolean
  /** null = 云端；字符串 = 桌面设备 id（小写 UUID，与桌面桥 ?device= 同格式）。 */
  executionDeviceId?: string | null
}

const EXECUTION_DEVICE_ID_RE = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/

function validatePatchExecutionDeviceId(
  raw: unknown,
  io: ClientSessionsHttpIo,
  res: ServerResponse,
): { ok: true; value: string | null } | { ok: false } {
  if (raw === null) return { ok: true, value: null }
  if (typeof raw !== 'string' || !EXECUTION_DEVICE_ID_RE.test(raw)) {
    io.sendJson(res, 400, { error: 'executionDeviceId must be a device id or null' })
    return { ok: false }
  }
  return { ok: true, value: raw }
}

function validatePatchProjectId(
  raw: unknown,
  io: ClientSessionsHttpIo,
  res: ServerResponse,
): { ok: true; value: string | null } | { ok: false } {
  if (raw !== null && typeof raw !== 'string') {
    io.sendJson(res, 400, { error: 'projectId must be a string or null' })
    return { ok: false }
  }
  const value = raw === null ? null : raw.trim()
  if (value !== null && (value.length < 8 || value.length > 64)) {
    io.sendJson(res, 400, { error: 'projectId invalid' })
    return { ok: false }
  }
  return { ok: true, value }
}

function validatePatchStringFields(
  data: PatchSessionPayload,
  io: ClientSessionsHttpIo,
  res: ServerResponse,
): Pick<ValidatedPatchSession, 'title' | 'modelId' | 'projectId' | 'executionDeviceId'> | null {
  const out: Pick<ValidatedPatchSession, 'title' | 'modelId' | 'projectId' | 'executionDeviceId'> = {}
  if (data.title !== undefined) {
    const title = typeof data.title === 'string' ? data.title.trim() : ''
    if (!title || title.length > 120) {
      io.sendJson(res, 400, { error: 'title required (1-120 chars)' })
      return null
    }
    out.title = title
  }
  if (data.modelId !== undefined) {
    const modelId = typeof data.modelId === 'string' ? data.modelId.trim() : ''
    if (!/^[A-Za-z0-9._:-]{1,120}$/.test(modelId)) {
      io.sendJson(res, 400, { error: 'modelId invalid (1-120 chars, [A-Za-z0-9._:-])' })
      return null
    }
    out.modelId = modelId
  }
  if (data.projectId !== undefined) {
    const proj = validatePatchProjectId(data.projectId, io, res)
    if (!proj.ok) return null
    out.projectId = proj.value
  }
  if (data.executionDeviceId !== undefined) {
    const device = validatePatchExecutionDeviceId(data.executionDeviceId, io, res)
    if (!device.ok) return null
    out.executionDeviceId = device.value
  }
  return out
}

function validatePatchBoolFields(
  data: PatchSessionPayload,
  io: ClientSessionsHttpIo,
  res: ServerResponse,
): Pick<ValidatedPatchSession, 'pinned' | 'archived'> | null {
  const out: Pick<ValidatedPatchSession, 'pinned' | 'archived'> = {}
  if (data.pinned !== undefined) {
    if (typeof data.pinned !== 'boolean') {
      io.sendJson(res, 400, { error: 'pinned must be a boolean' })
      return null
    }
    out.pinned = data.pinned
  }
  if (data.archived !== undefined) {
    if (typeof data.archived !== 'boolean') {
      io.sendJson(res, 400, { error: 'archived must be a boolean' })
      return null
    }
    out.archived = data.archived
  }
  return out
}

export function validatePatchSessionFields(
  data: PatchSessionPayload,
  io: ClientSessionsHttpIo,
  res: ServerResponse,
): ValidatedPatchSession | null {
  const hasAny =
    data.title !== undefined ||
    data.modelId !== undefined ||
    data.projectId !== undefined ||
    data.pinned !== undefined ||
    data.archived !== undefined ||
    data.executionDeviceId !== undefined
  if (!hasAny) {
    io.sendJson(res, 400, {
      error: 'title, modelId, projectId, pinned, archived or executionDeviceId required',
    })
    return null
  }
  const strFields = validatePatchStringFields(data, io, res)
  if (!strFields) return null
  const boolFields = validatePatchBoolFields(data, io, res)
  if (!boolFields) return null
  return { ...strFields, ...boolFields }
}

export async function readPatchSessionPayload(
  io: ClientSessionsHttpIo,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<PatchSessionPayload | null> {
  try {
    return JSON.parse(await io.readBody(req, 16 * 1024)) as PatchSessionPayload
  } catch {
    io.sendJson(res, 400, { error: 'invalid JSON' })
    return null
  }
}

function shouldRetireMemoriesOnDelete(url?: URL): boolean {
  const raw = url?.searchParams.get('retireMemories')?.trim().toLowerCase()
  return raw === '1' || raw === 'true'
}

export function handleDeleteClientSessionRoute(
  io: ClientSessionsHttpIo,
  res: ServerResponse,
  sessId: string,
  userId: string,
  url?: URL,
): boolean {
  const retireMemories = shouldRetireMemoriesOnDelete(url)
  deleteClientSession(sessId, userId)
    .then(async (deleted) => {
      let pending = false
      if (deleted && retireMemories) {
        try {
          await memoryControls().retireMemorySource(userId, sessId)
        } catch {
          // The source is already gone. Version-bound retirements retry in L1.
          pending = true
        }
      }
      try {
        await io.advisorConfigStore().deleteSession(sessId)
      } catch (err) {
        // Config cleanup is best-effort; session row is already gone.
        void err
      }
      io.sendJson(res, 200, pending ? { ok: true, memoryCleanupPending: true } : { ok: true })
    })
    .catch(() => io.sendJson(res, 500, { error: 'delete failed' }))
  return true
}

export function handleSessionDelegateCancelRoute(
  io: ClientSessionsHttpIo,
  req: IncomingMessage,
  res: ServerResponse,
  sessId: string,
  rawJobId: string,
  deps: Pick<SessionBackgroundRuntimeDeps, 'isSessionActive' | 'cancelSingleDelegateJob'>,
): boolean {
  const userId = io.getUserId(req)
  if (req.method !== 'POST') {
    io.sendJson(res, 405, { error: 'method not allowed' })
    return true
  }
  let jobId = ''
  try {
    jobId = decodeURIComponent(rawJobId).trim()
  } catch {
    io.sendJson(res, 400, { error: 'invalid job id' })
    return true
  }
  ;(async () => {
    if (!(await deps.isSessionActive(sessId, userId))) {
      io.sendJson(res, 404, { code: 'SESSION_NOT_FOUND', error: 'session not found' })
      return
    }
    const host = io.delegateCancelHost?.()
    if (!host) {
      io.sendJson(res, 503, { error: 'delegate cancel unavailable' })
      return
    }
    const result = deps.cancelSingleDelegateJob(host, sessId, jobId)
    if (!result.ok) {
      io.sendJson(res, result.status, { error: result.error, code: result.code })
      return
    }
    io.sendJson(res, 200, result)
  })().catch((error: unknown) =>
    io.sendSessionReadFailure(res, error, sessId, 'delegate cancel failed'),
  )
  return true
}

export function handleSessionBgCommandsRoute(
  io: ClientSessionsHttpIo,
  req: IncomingMessage,
  res: ServerResponse,
  sessId: string,
  deps: Pick<SessionBackgroundRuntimeDeps, 'isSessionActive' | 'listSessionBgCommands'>,
): boolean {
  const userId = io.getUserId(req)
  if (req.method !== 'GET') {
    io.sendJson(res, 405, { error: 'method not allowed' })
    return true
  }
  ;(async () => {
    if (!(await deps.isSessionActive(sessId, userId))) {
      io.sendJson(res, 404, { code: 'SESSION_NOT_FOUND', error: 'session not found' })
      return
    }
    io.sendJson(res, 200, { items: deps.listSessionBgCommands(sessId) })
  })().catch((error: unknown) =>
    io.sendSessionReadFailure(res, error, sessId, 'bg commands read failed'),
  )
  return true
}

export function handleSessionBgCommandCancelRoute(
  io: ClientSessionsHttpIo,
  req: IncomingMessage,
  res: ServerResponse,
  sessId: string,
  rawEntryId: string,
  deps: Pick<SessionBackgroundRuntimeDeps, 'isSessionActive' | 'cancelSessionBgCommand'>,
): boolean {
  const userId = io.getUserId(req)
  if (req.method !== 'POST') {
    io.sendJson(res, 405, { error: 'method not allowed' })
    return true
  }
  let entryId = ''
  try {
    entryId = decodeURIComponent(rawEntryId).trim()
  } catch {
    io.sendJson(res, 400, { error: 'invalid job id' })
    return true
  }
  ;(async () => {
    if (!(await deps.isSessionActive(sessId, userId))) {
      io.sendJson(res, 404, { code: 'SESSION_NOT_FOUND', error: 'session not found' })
      return
    }
    const result = await deps.cancelSessionBgCommand(sessId, entryId)
    if (!result.ok) {
      io.sendJson(res, result.status, { error: result.error, code: result.code })
      return
    }
    io.sendJson(res, 200, result)
  })().catch((error: unknown) =>
    io.sendSessionReadFailure(res, error, sessId, 'bg command cancel failed'),
  )
  return true
}

export function handleSessionBackgroundTasksRoute(
  io: ClientSessionsHttpIo,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  sessId: string,
  deps: Pick<
    SessionBackgroundRuntimeDeps,
    | 'isSessionActive'
    | 'isDelegateInflightSurfaceEffective'
    | 'handleInflightDelegatesRequest'
    | 'listSessionBgCommands'
  >,
): boolean {
  const userId = io.getUserId(req)
  if (req.method !== 'GET') {
    io.sendJson(res, 405, { error: 'method not allowed' })
    return true
  }
  ;(async () => {
    if (!(await deps.isSessionActive(sessId, userId))) {
      io.sendJson(res, 404, { code: 'SESSION_NOT_FOUND', error: 'session not found' })
      return
    }
    let delegates: unknown[] = []
    if (deps.isDelegateInflightSurfaceEffective()) {
      const resDelegates = await deps.handleInflightDelegatesRequest({
        method: 'GET',
        sessionId: sessId,
        userId,
        enabled: true,
        searchParams: url.searchParams,
        loadSession: async () => ({ id: sessId, userId }),
        store: io.ensureDelegateInflightSurface(),
        overlayJobs: () => io.delegateJobs()?.listNonTerminal() ?? [],
        resolveJob: (jobId) => io.delegateJobs()?.snapshotOf(jobId),
      })
      if (resDelegates.status === 200 && Array.isArray(resDelegates.body.items)) {
        delegates = resDelegates.body.items
      }
    }
    const bgCommands = deps.listSessionBgCommands(sessId)
    const sessionCrons = await listSessionOriginCrons(sessId, io.listCronJobsWithMeta)
    io.sendJson(res, 200, { delegates, museJobs: [], bgCommands, sessionCrons })
  })().catch((error: unknown) =>
    io.sendSessionReadFailure(res, error, sessId, 'background tasks read failed'),
  )
  return true
}
