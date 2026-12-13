import {
  getClientSessionCollabParent,
  listClientSessions,
  patchClientSessionMeta,
  readClientTimelinePage,
} from '@openclaude/storage'
import {
  ASSISTANT_SESSIONS_INTERNAL_PATH,
  isAssistantPrimarySessionId,
  type AssistantManagedSessionSummary,
} from '@openclaude/protocol'
import type { GatewayRouteBuilderHost as Gateway } from '../contracts/gatewayHostPort.js'
import { parseOriginWebchatSessionKey } from '../cronOriginSession.js'
import type { OwnedSession } from '../routes/assistant.js'
import type { V3WechatOutboundConfig } from '../v3WechatOutbound.js'
import type { AssistantCallbackInbox } from './callbackInbox.js'
import { AssistantError, sameAssistantUserId } from './operations.js'

const MASTER_SESSIONS_TIMEOUT_MS = 5_000

export interface MasterSessionsBridge {
  readConfig: () => V3WechatOutboundConfig | null
  fetchImpl: typeof fetch
  warn: (error: unknown) => void
}

async function callMasterAssistantSessions(
  config: V3WechatOutboundConfig,
  payload: Record<string, unknown>,
  fetchImpl: typeof fetch,
): Promise<{ ok: true; status: number; data: Record<string, unknown> } | { ok: false; status?: number }> {
  try {
    const res = await fetchImpl(`${config.baseUrl}${ASSISTANT_SESSIONS_INTERNAL_PATH}`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(MASTER_SESSIONS_TIMEOUT_MS),
      headers: {
        'content-type': 'application/json; charset=utf-8',
        authorization: `Bearer ${config.bearer}`,
      },
      body: JSON.stringify(payload),
    })
    if (!res.ok) return { ok: false, status: res.status }
    const data: unknown = await res.json()
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, status: res.status }
    return { ok: true, status: res.status, data: data as Record<string, unknown> }
  } catch (err) {
    void err
    return { ok: false }
  }
}

export async function listSessionsWithMasterBridge(
  bridge: MasterSessionsBridge,
  userId: string,
  includeArchived: boolean,
  limit: number,
): Promise<AssistantManagedSessionSummary[]> {
  const cfg = bridge.readConfig()
  if (cfg) {
    const remote = await callMasterAssistantSessions(
      cfg,
      { action: 'list', includeArchived, limit },
      bridge.fetchImpl,
    )
    if (remote.ok && remote.data.ok === true && Array.isArray(remote.data.sessions)) {
      return (remote.data.sessions as AssistantManagedSessionSummary[])
        .filter(s => s && typeof s.sessionId === 'string' && !isAssistantPrimarySessionId(s.sessionId))
        .slice(0, limit)
    }
  }
  const result = await listClientSessions(userId, { includeArchived, limit: limit + 1 })
  return result.sessions
    .filter(s => !isAssistantPrimarySessionId(s.id))
    .slice(0, limit)
    .map(s => ({
      sessionId: s.id,
      agentId: s.agentId,
      title: s.title,
      pinned: s.pinned,
      archived: s.archived,
      messageCount: s.messageCount,
      updatedAt: s.updatedAt,
      lastMessagePreview: s.lastMessagePreview?.slice(0, 200),
    }))
}

export async function ownerWithMasterBridge(
  bridge: MasterSessionsBridge,
  gw: Gateway,
  inbox: AssistantCallbackInbox,
  userId: string,
  id: string,
): Promise<OwnedSession | null> {
  const cfg = bridge.readConfig()
  if (cfg) {
    const remote = await callMasterAssistantSessions(cfg, { action: 'owner', sessionId: id }, bridge.fetchImpl)
    if (remote.ok && remote.data.ok === true && remote.data.session && typeof remote.data.session === 'object') {
      const s = remote.data.session as { sessionId?: unknown; agentId?: unknown }
      if (typeof s.sessionId === 'string' && typeof s.agentId === 'string') {
        return { sessionId: s.sessionId, agentId: s.agentId }
      }
    }
  }
  const row = await getClientSessionCollabParent(id, userId)
  if (row) return row
  const primary = inbox.getPrimarySession(userId)
  if (primary && primary.sessionId === id) {
    return { sessionId: id, agentId: primary.agentId }
  }
  for (const s of gw.sessions.sessions.values()) {
    if (
      sameAssistantUserId(s.userId, userId) &&
      s.peerId === id &&
      s.channel === 'webchat' &&
      parseOriginWebchatSessionKey(s.sessionKey)?.peerId === id
    ) {
      return { sessionId: id, agentId: s.agentId }
    }
  }
  return null
}

export async function peekWithMasterBridge(
  bridge: MasterSessionsBridge,
  userId: string,
  id: string,
  limit: number,
): Promise<unknown[]> {
  const cfg = bridge.readConfig()
  if (cfg) {
    const remote = await callMasterAssistantSessions(
      cfg,
      { action: 'peek', sessionId: id, limit },
      bridge.fetchImpl,
    )
    if (remote.ok && remote.data.ok === true && Array.isArray(remote.data.messages)) {
      return remote.data.messages
    }
  }
  const page = await readClientTimelinePage(id, userId, null, limit)
  if (!page) throw new AssistantError(404, 'SESSION_NOT_FOUND')
  return page.messages
}

export async function archiveWithMasterBridge(
  bridge: MasterSessionsBridge,
  userId: string,
  id: string,
  archived: boolean,
): Promise<void> {
  if (isAssistantPrimarySessionId(id)) {
    throw new AssistantError(403, 'PRIMARY_SESSION_PROTECTED')
  }
  const cfg = bridge.readConfig()
  if (cfg) {
    const remote = await callMasterAssistantSessions(
      cfg,
      { action: 'archive', sessionId: id, archived },
      bridge.fetchImpl,
    )
    if (remote.ok && remote.data.ok === true) return
    if (remote.status === 400 || remote.status === 403) {
      throw new AssistantError(
        remote.status,
        remote.status === 403 ? 'PRIMARY_SESSION_PROTECTED' : 'INVALID_ARCHIVE_REQUEST',
      )
    }
  }
  const result = await patchClientSessionMeta(id, userId, { archived })
  if (!result.ok) throw new AssistantError(404, 'SESSION_NOT_FOUND')
}
