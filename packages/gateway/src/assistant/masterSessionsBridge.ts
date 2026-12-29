import type { PeekProjection } from './peekProjection.js'
import { createLogger } from '../logger.js'
import { createHash } from 'node:crypto'
import { createLimitRegistry, type LimitOnHit, type LimitTier } from '@openclaude/kernel'
import {
  getClientSessionCollabParent,
  listClientSessions,
  patchClientSessionMeta,
  readClientTimelinePage,
} from '@openclaude/storage'
import {
  ASSISTANT_SESSIONS_INTERNAL_PATH,
  isAssistantPrimarySessionId,
  normalizeAssistantCanonicalUid,
  type AssistantConfirmationKind,
  type AssistantManagedSessionSummary,
  type AssistantQuotaAnomaly,
  type AssistantVisiblePendingDecision,
  type AssistantVisibleSurfaceSnapshot,
} from '@openclaude/protocol'
import type { GatewayRouteBuilderHost as Gateway } from '../contracts/gatewayHostPort.js'
import { parseOriginWebchatSessionKey } from '../contracts/originWebchatSession.js'
import type { OwnedSession } from '../routes/assistant.js'
import type { V3WechatOutboundConfig } from '../v3WechatOutbound.js'
import { chatNotificationText } from './chatNotificationText.js'
import type { AssistantCallbackInbox } from './callbackInbox.js'
import { AssistantError, sameAssistantUserId } from './operations.js'

const failureLog = createLogger({ module: 'masterSessionsBridge' })

const _lim = createLimitRegistry()
const reg = (id: string, value: number, unit: string, rationale: string, tier: LimitTier = 'L1_protocol', onHit: LimitOnHit = 'fail_loud') => { _lim.register({ id, domain: 'gateway.master_sessions_bridge', tier, unit, rationale, onHit, owner: 'gateway', value }); return _lim.resolve(id) }
const MASTER_SESSIONS_TIMEOUT_MS = reg('gateway.master_sessions_bridge.master_sessions_timeout_ms', 5_000, 'ms', 'HTTP timeout for Master internal assistant sessions RPC')
const MASTER_CHAT_APPS_TIMEOUT_MS = reg('gateway.master_sessions_bridge.master_chat_apps_timeout_ms', 3_000, 'ms', 'HTTP timeout for Master chat-apps outbound push RPC')
const MAX_CHAT_APPS_OUTBOUND_ID_LEN = reg('gateway.master_sessions_bridge.max_chat_apps_outbound_id_len', 128, 'chars', 'Maximum outbound identifier length accepted for chat-apps push')
const MAX_CHAT_APPS_TEXT_LEN = reg('gateway.master_sessions_bridge.max_chat_apps_text_len', 4_000, 'chars', 'Maximum text length forwarded to Master chat-apps outbound push', 'L1_protocol', 'truncate_with_ref')

export type MasterChatAppsPushKind = 'confirmation' | 'callback' | 'reminder'

export interface MasterChatAppsPushInput {
  readonly outboundId: string
  readonly kind: MasterChatAppsPushKind
  readonly text: string
}

export function deriveAssistantConfirmationShortCode(
  userId: string,
  confirmationId: string,
): string {
  return createHash('sha256')
    .update(`${normalizeAssistantCanonicalUid(userId)}:${confirmationId}`)
    .digest('hex')
    .slice(0, 4)
    .toUpperCase()
}

export function formatAssistantConfirmationChatAppsText(input: {
  userId: string
  confirmationId: string
  confirmationKind: AssistantConfirmationKind
  goal?: string
  reason: string
}): string {
  const code = deriveAssistantConfirmationShortCode(input.userId, input.confirmationId)
  const goalPreview = chatNotificationText(input.goal || '', 120, true) || '后台操作'
  const budget = input.confirmationKind === 'budget'
  const heading = budget ? '💡 任务预算确认' : '⚠️ 高风险操作确认'
  const reason = chatNotificationText(input.reason, 600) || '请先在从简原会话核对详情。'
  const actionLine = budget
    ? `请回复「确认 ${code}」按原方案执行、「轻量 ${code}」改用轻量方案，或「取消 ${code}」。`
    : `请回复「确认 ${code}」或「取消 ${code}」。`
  // Keep the allowed actions and full code even on the smallest channel.
  return `${heading}（确认码 ${code}）\n事项：${goalPreview}\n说明：${reason}\n${actionLine}`
}

export function formatAssistantCallbackChatAppsText(input: {
  goal?: string
  output?: string
  error?: string
}): string {
  const goal = chatNotificationText(input.goal || '', 100, true) || '后台任务'
  if (typeof input.error === 'string' && input.error.trim()) {
    const reason = chatNotificationText(input.error, 500) || '请在从简原会话查看详情。'
    return `❌ 任务未完成：${goal}\n原因：${reason}`
  }
  const summary = chatNotificationText(typeof input.output === 'string' ? input.output : '', 800) || '已处理完成，可前往网页端查看完整结果。'
  return `✅ 任务已完成：${goal}\n${summary}`
}

function clampOutboundId(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (trimmed.length <= MAX_CHAT_APPS_OUTBOUND_ID_LEN) return trimmed
  const digest = createHash('sha256').update(trimmed).digest('hex').slice(0, 16)
  return `${trimmed.slice(0, MAX_CHAT_APPS_OUTBOUND_ID_LEN - 17)}-${digest}`
}

async function callMasterAssistantSessions(
  config: V3WechatOutboundConfig,
  payload: Record<string, unknown>,
  fetchImpl: typeof fetch,
  timeoutMs = MASTER_SESSIONS_TIMEOUT_MS,
): Promise<{ ok: true; status: number; data: Record<string, unknown> } | { ok: false; status?: number }> {
  try {
    const res = await fetchImpl(`${config.baseUrl}${ASSISTANT_SESSIONS_INTERNAL_PATH}`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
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
    failureLog.warn('master_sessions_request_failed', { errorType: err instanceof Error ? err.name : typeof err })
    return { ok: false }
  }
}

export async function readCoordinationProof(bridge: MasterSessionsBridge, sessionId: string, job: string) {
  const config = bridge.readConfig()
  if (!config) return 'unknown' as const
  const clientMessageId = 'sta-cb-' + job
  const res = await callMasterAssistantSessions(config, { action: 'receipt', sessionId, clientMessageId }, bridge.fetchImpl, 1500)
  if (res.ok && res.data.clientMessageId === clientMessageId && res.data.sessionId === sessionId) {
    const status = res.data.delivery
    if (status === 'completed' || status === 'failed' || status === 'interrupted' ||
        status === 'not_accepted' || status === 'pending') return status
  }
  return 'unknown' as const
}

export async function readVisibleSurfaceWithMasterBridge(
  bridge: MasterSessionsBridge,
): Promise<AssistantVisibleSurfaceSnapshot | null> {
  const config = bridge.readConfig()
  if (!config) return null
  const res = await callMasterAssistantSessions(
    config,
    { action: 'visible_surface' },
    bridge.fetchImpl,
    1_500,
  )
  if (!res.ok || res.data.ok !== true) return null
  const rows = res.data.pendingDecisions
  const pendingDecisions = Array.isArray(rows)
    ? rows.filter((row): row is AssistantVisiblePendingDecision =>
        row && typeof row.id === 'string' && typeof row.title === 'string' &&
        typeof row.summary === 'string' && typeof row.source === 'string')
    : []
  // Legacy masters erased failed sources. Keep usable rows without asserting
  // that the reported list is exhaustive during a rolling update.
  const pendingStatus = !Array.isArray(rows) || res.data.pendingStatus === 'unavailable'
    ? 'unavailable'
    : res.data.pendingStatus === 'ok' && pendingDecisions.length === rows.length ? 'ok' : 'partial'
  const rawAnomaly = res.data.quotaAnomaly
  const quotaAnomaly =
    rawAnomaly && typeof rawAnomaly === 'object' && !Array.isArray(rawAnomaly)
      ? (rawAnomaly as AssistantQuotaAnomaly)
      : null
  return { pendingDecisions, pendingStatus, pendingTruncated: res.data.pendingTruncated === true, quotaAnomaly }
}

export async function resolvePlatformDecisionWithMasterBridge(
  bridge: MasterSessionsBridge,
  input: {
    decisionId: string
    decision: 'approve' | 'deny'
    reason: string
    idempotencyKey?: string
  },
): Promise<{
  ok: true
  source: string
  status: 'approved' | 'denied'
}> {
  const config = bridge.readConfig()
  if (!config) throw new AssistantError(503, 'PENDING_DECISIONS_UNAVAILABLE')
  try {
    const res = await bridge.fetchImpl(`${config.baseUrl}${ASSISTANT_SESSIONS_INTERNAL_PATH}`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(MASTER_SESSIONS_TIMEOUT_MS),
      headers: {
        'content-type': 'application/json; charset=utf-8',
        authorization: `Bearer ${config.bearer}`,
      },
      body: JSON.stringify({
        action: 'resolve_pending_decision',
        decisionId: input.decisionId,
        decision: input.decision,
        reason: input.reason,
        ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      }),
    })
    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null
    if (!res.ok || data?.ok !== true) {
      const errObj =
        data?.error && typeof data.error === 'object' ? (data.error as Record<string, unknown>) : null
      const code =
        (typeof errObj?.code === 'string' && errObj.code) ||
        (typeof data?.code === 'string' && data.code) ||
        'PENDING_DECISION_RESOLVE_FAILED'
      throw new AssistantError(res.status >= 400 ? res.status : 503, code)
    }
    const result = data.result as { source?: string; status?: 'approved' | 'denied' } | undefined
    return {
      ok: true,
      source: result?.source ?? input.decisionId.split(':')[0] ?? 'platform',
      status: result?.status ?? (input.decision === 'approve' ? 'approved' : 'denied'),
    }
  } catch (err) {
    if (err instanceof AssistantError) throw err
    bridge.warn(err)
    throw new AssistantError(503, 'PENDING_DECISIONS_UNAVAILABLE')
  }
}

export async function syncMasterChatAppsPrefs(
  cfg: V3WechatOutboundConfig | null | undefined,
  chatAppsSyncEnabled: boolean,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  if (!cfg) return false
  const remote = await callMasterAssistantSessions(
    cfg,
    { action: 'sync_prefs', chatAppsSyncEnabled: Boolean(chatAppsSyncEnabled) },
    fetchImpl,
    MASTER_CHAT_APPS_TIMEOUT_MS,
  )
  return remote.ok && remote.data.ok === true
}

export type MasterChatAppsOutcome = 'delivered' | 'quiet' | 'unavailable' | 'failed' | 'unknown' | 'duplicate'

export async function pushMasterChatAppsOutcome(
  cfg: V3WechatOutboundConfig | null | undefined,
  input: MasterChatAppsPushInput,
  fetchImpl: typeof fetch = fetch,
): Promise<MasterChatAppsOutcome> {
  if (!cfg) return 'unavailable'
  const outboundId = clampOutboundId(input.outboundId)
  const text = chatNotificationText(input.text, MAX_CHAT_APPS_TEXT_LEN)
  if (!outboundId || !text) return 'failed'
  const remote = await callMasterAssistantSessions(
    cfg,
    {
      action: 'chat_apps_push',
      outboundId,
      kind: input.kind,
      text,
    },
    fetchImpl,
    MASTER_CHAT_APPS_TIMEOUT_MS,
  )
  // HTTP acceptance is not a platform receipt. A timeout can follow
  // delivery, so neither an unknown result nor a quiet skip is retried.
  if (!remote.ok) {
    const status = remote.status ?? 0
    return status >= 400 && status < 500 && status !== 408 ? 'failed' : 'unknown'
  }
  return chatAppsReceipt(remote.data)
}

// Legacy masters return only the count; reject contradictory or malformed
// fields rather than tell a user that a notification reached a channel.
function chatAppsReceipt({ ok, delivered, outcome }: Record<string, unknown>): MasterChatAppsOutcome {
  if (ok !== true) return ok === false ? 'failed' : 'unknown'
  if (typeof delivered !== 'number' || !Number.isSafeInteger(delivered) || delivered < 0) return 'unknown'
  if (delivered > 0) return outcome === undefined || outcome === 'delivered' ? 'delivered' : 'unknown'
  if (outcome === 'quiet' || outcome === 'unavailable' || outcome === 'duplicate' || outcome === 'failed') return outcome
  return 'unknown'
}

export async function pushMasterChatAppsNotification(
  cfg: V3WechatOutboundConfig | null | undefined,
  input: MasterChatAppsPushInput,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  const outcome = await pushMasterChatAppsOutcome(cfg, input, fetchImpl).catch(() => 'unknown')
  if (outcome === 'failed' || outcome === 'unknown' || outcome === 'unavailable') {
    failureLog.warn('assistant_chat_push_unconfirmed', { kind: input.kind, outcome })
  }
  return outcome === 'delivered'
}

export interface MasterSessionsBridge {
  /** Cross-chat permissions must not fall back to local, possibly stale owner records. */
  masterOnly?: boolean
  readConfig: () => V3WechatOutboundConfig | null
  fetchImpl: typeof fetch
  warn: (error: unknown) => void
  readTimelinePage?: typeof readClientTimelinePage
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
  if (bridge.masterOnly) throw new AssistantError(503, 'SESSION_LIST_UNAVAILABLE')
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
      if (s.sessionId === id && typeof s.agentId === 'string') {
        return { sessionId: s.sessionId, agentId: s.agentId }
      }
    }
  }
  if (bridge.masterOnly) return null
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
  projection: PeekProjection,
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
  if (bridge.masterOnly) throw new AssistantError(503, 'SESSION_PEEK_UNAVAILABLE')
  const boundedLimit = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : 30
  const fetchLimit = Math.min(120, Math.max(boundedLimit * 6, 30))
  const readTimeline = bridge.readTimelinePage ?? readClientTimelinePage
  const page = await readTimeline(id, userId, null, fetchLimit)
  if (!page) throw new AssistantError(404, 'SESSION_NOT_FOUND')
  return projection.select(page.messages, boundedLimit)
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
