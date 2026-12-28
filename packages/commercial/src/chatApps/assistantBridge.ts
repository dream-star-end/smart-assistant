import { createHash } from 'node:crypto'
import {
  isAssistantPrimarySessionId,
  normalizeAssistantCanonicalUid,
  type AssistantConfirmationResolveResponse,
  type AssistantInflightItem,
  type AssistantPreferencesResponse,
  type AssistantPrimarySessionResponse,
} from '@openclaude/protocol'
import type { ChatRequest } from './hub.js'

export const ASSISTANT_PREFS_CACHE_TTL_MS = 30_000
const MAX_PREFS_CACHE_ENTRIES = 4096
const QUICK_CONFIRM_RE = /^(确认|轻量|取消)(?:\s+([0-9A-Fa-f]{4}))?$/
const SAFE_CONFIRMATION_ID_RE = /^[a-zA-Z0-9_-]+$/

export type QuickConfirmationAction = 'confirm' | 'confirm_light' | 'cancel'

export interface QuickConfirmationCommand {
  action: QuickConfirmationAction
  shortCode?: string
}

export interface AssistantContainerReply {
  status: number
  data: unknown
}

export type AssistantContainerRequestFn = (input: {
  uid: string
  method: 'GET' | 'POST'
  pathAndQuery: string
  body?: unknown
}) => Promise<AssistantContainerReply>

export interface AssistantPrefsCacheEntry {
  sync: boolean
  primaryId?: string
  primaryTitle?: string
  exp: number
}

export type AssistantInboundOutcome =
  | { kind: 'reply'; text: string }
  | { kind: 'turn'; request: ChatRequest }

export interface AssistantChatBridge {
  setSyncEnabled: (uid: string, sync: boolean) => void
  invalidate: (uid: string) => void
  readSync: (uid: string) => Promise<boolean | undefined>
  peekCache: (uid: string) => AssistantPrefsCacheEntry | undefined
  handleInbound: (input: ChatRequest) => Promise<AssistantInboundOutcome>
}

export function deriveAssistantConfirmationShortCode(uid: string, confirmationId: string): string {
  return createHash('sha256')
    .update(`${normalizeAssistantCanonicalUid(uid)}:${confirmationId}`)
    .digest('hex')
    .slice(0, 4)
    .toUpperCase()
}

export function parseQuickConfirmationCommand(text: string): QuickConfirmationCommand | null {
  const match = QUICK_CONFIRM_RE.exec(text.trim())
  if (!match) return null
  const verb = match[1]
  const action: QuickConfirmationAction =
    verb === '确认' ? 'confirm' : verb === '轻量' ? 'confirm_light' : 'cancel'
  const shortCode = match[2] ? match[2].toUpperCase() : undefined
  return { action, ...(shortCode ? { shortCode } : {}) }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function formatPendingListPrompt(
  pending: ReadonlyArray<{ item: AssistantInflightItem; code: string }>,
  action: QuickConfirmationAction,
): string {
  const lines = pending.slice(0, 5).map(({ item, code }) => {
    const title = (item.title || '待确认操作').trim()
    return `• [${code}] ${title}（待确认）`
  })
  const exampleCode = pending[0]!.code
  const hint = action === 'cancel' ? `取消 ${exampleCode}` : `确认 ${exampleCode}`
  const suffix = pending.length > 5 ? `\n…另有 ${pending.length - 5} 项请在从简网页端查看` : ''
  return `当前有 ${pending.length} 项待确认，请回复『${hint}』指定处理：\n${lines.join('\n')}${suffix}`
}

function formatResolveSuccess(
  action: QuickConfirmationAction,
  code: string,
  title: string,
  data: unknown,
): string {
  const label = title.trim() || '待确认操作'
  const parsed = isRecord(data) ? (data as Partial<AssistantConfirmationResolveResponse>) : null
  const dispatchMsg =
    parsed?.dispatch &&
    typeof parsed.dispatch.message === 'string' &&
    parsed.dispatch.message.trim()
      ? `（${parsed.dispatch.message.trim()}）`
      : ''
  if (action === 'cancel') return `已取消「${label}」（确认码 ${code}）。`
  if (action === 'confirm_light') {
    return `已切换为轻量执行「${label}」（确认码 ${code}）${dispatchMsg}。`
  }
  return `已确认执行「${label}」（确认码 ${code}）${dispatchMsg}。`
}

function formatResolveError(status: number, data: unknown): string {
  const rec = isRecord(data) ? data : null
  const code =
    typeof rec?.code === 'string' ? rec.code : typeof rec?.error === 'string' ? rec.error : ''
  if (code === 'CONFIRMATION_NOT_FOUND' || status === 404) {
    return '未找到该待确认事项（可能已过期或已被清理）。'
  }
  if (code === 'CONFIRMATION_EXPIRED' || status === 410) {
    return '该待确认事项已过期，如需继续请重新发起。'
  }
  if (code === 'CONFIRMATION_ALREADY_RESOLVED') {
    return '该待确认事项已被处理。'
  }
  if (code === 'INVALID_action') {
    return '当前事项不支持该操作模式，请按提示重试。'
  }
  if (code === 'PARENT_NOT_LIVE') {
    return '主会话尚未就绪，请稍后重试或在从简网页端确认。'
  }
  return '确认操作失败，请稍后重试或在从简网页端处理。'
}

export function createAssistantChatBridge(deps: {
  passiveRequest?: AssistantContainerRequestFn
  requestContainer: AssistantContainerRequestFn
  cacheTtlMs?: number
  now?: () => number
}): AssistantChatBridge {
  const ttlMs = deps.cacheTtlMs ?? ASSISTANT_PREFS_CACHE_TTL_MS
  const now = deps.now ?? Date.now
  const cache = new Map<string, AssistantPrefsCacheEntry>()

  function putCache(uid: string, entry: AssistantPrefsCacheEntry): void {
    if (!uid) return
    if (!cache.has(uid) && cache.size >= MAX_PREFS_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) cache.delete(oldest)
    }
    cache.set(uid, entry)
  }

  function setSyncEnabled(uid: string, sync: boolean): void {
    const key = normalizeAssistantCanonicalUid(uid)
    if (!key) return
    const prev = cache.get(key)
    putCache(key, {
      sync,
      ...(sync && prev?.primaryId
        ? { primaryId: prev.primaryId, primaryTitle: prev.primaryTitle }
        : {}),
      exp: now() + ttlMs,
    })
  }

  function invalidate(uid: string): void {
    const key = normalizeAssistantCanonicalUid(uid)
    if (key) cache.delete(key)
  }

  function peekCache(uid: string): AssistantPrefsCacheEntry | undefined {
    const key = normalizeAssistantCanonicalUid(uid)
    return key ? cache.get(key) : undefined
  }

  async function getSyncEnabled(
    uid: string,
    request = deps.requestContainer,
  ): Promise<{ ok: boolean; sync: boolean }> {
    const key = normalizeAssistantCanonicalUid(uid)
    if (!key) return { ok: false, sync: false }
    const hit = cache.get(key)
    if (hit && hit.exp > now()) return { ok: true, sync: hit.sync }
    try {
      const resp = await request({
        uid: key,
        method: 'GET',
        pathAndQuery: '/api/assistant/preferences',
      })
      if (resp.status !== 200 || !isRecord(resp.data) || resp.data.ok !== true) {
        return { ok: false, sync: false }
      }
      const parsed = resp.data as Partial<AssistantPreferencesResponse>
      if (
        !isRecord(parsed.preferences) ||
        typeof parsed.preferences.chatAppsSyncEnabled !== 'boolean'
      ) {
        return { ok: false, sync: false }
      }
      // Do not let an in-flight preferences read undo a newer sync event.
      const fresh = cache.get(key)
      if (hit !== fresh)
        return fresh && fresh.exp > now()
          ? { ok: true, sync: fresh.sync }
          : { ok: false, sync: false }
      const sync = parsed.preferences.chatAppsSyncEnabled
      putCache(key, {
        sync,
        ...(sync && hit?.primaryId
          ? { primaryId: hit.primaryId, primaryTitle: hit.primaryTitle }
          : {}),
        exp: now() + ttlMs,
      })
      return { ok: true, sync }
    } catch {
      return { ok: false, sync: false }
    }
  }

  async function resolvePrimarySession(
    uid: string,
  ): Promise<{ ok: true; sessionId: string; agentId: 'main'; title: string } | { ok: false }> {
    const key = normalizeAssistantCanonicalUid(uid)
    if (!key) return { ok: false }
    const hit = cache.get(key)
    if (
      hit &&
      hit.exp > now() &&
      hit.sync &&
      hit.primaryId &&
      isAssistantPrimarySessionId(hit.primaryId)
    ) {
      return {
        ok: true,
        sessionId: hit.primaryId,
        agentId: 'main',
        title: hit.primaryTitle || '个人助理',
      }
    }
    try {
      const resp = await deps.requestContainer({
        uid: key,
        method: 'POST',
        pathAndQuery: '/api/assistant/primary-session',
      })
      if (resp.status !== 200 || !isRecord(resp.data) || resp.data.ok !== true) {
        return { ok: false }
      }
      const parsed = resp.data as Partial<AssistantPrimarySessionResponse>
      if (typeof parsed.sessionId !== 'string' || !isAssistantPrimarySessionId(parsed.sessionId)) {
        return { ok: false }
      }
      if (cache.get(key) !== hit && cache.get(key)?.sync !== true) return { ok: false }
      const title =
        typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim() : '个人助理'
      putCache(key, {
        sync: true,
        primaryId: parsed.sessionId,
        primaryTitle: title,
        exp: now() + ttlMs,
      })
      return { ok: true, sessionId: parsed.sessionId, agentId: 'main', title }
    } catch {
      return { ok: false }
    }
  }

  async function handleQuickConfirmation(
    input: ChatRequest,
    cmd: QuickConfirmationCommand,
  ): Promise<AssistantInboundOutcome> {
    const key = normalizeAssistantCanonicalUid(input.uid)
    const prefs = await getSyncEnabled(key)
    if (!prefs.ok) return { kind: 'reply', text: '暂时无法核对待确认事项，请稍后重新确认。' }
    let inflightResp: AssistantContainerReply | null = null
    try {
      inflightResp = await deps.requestContainer({
        uid: key,
        method: 'GET',
        pathAndQuery: '/api/assistant/inflight?includeCompleted=false',
      })
    } catch {
      inflightResp = null
    }
    const items =
      inflightResp &&
      inflightResp.status === 200 &&
      isRecord(inflightResp.data) &&
      inflightResp.data.ok === true &&
      Array.isArray(inflightResp.data.items)
        ? (inflightResp.data.items as readonly AssistantInflightItem[])
        : null
    if (!items) {
      if (prefs.sync || cmd.shortCode || cmd.action === 'confirm_light') {
        return { kind: 'reply', text: '暂时无法获取待确认事项，请稍后重试。' }
      }
      return { kind: 'turn', request: input }
    }

    const pending = items
      .filter(
        (item): item is AssistantInflightItem & { confirmationId: string } =>
          Boolean(item) &&
          item.state === 'needs_user' &&
          typeof item.confirmationId === 'string' &&
          item.confirmationId.length > 0,
      )
      .map((item) => ({
        item,
        code: deriveAssistantConfirmationShortCode(key, item.confirmationId),
      }))

    if (pending.length === 0) {
      if (prefs.sync || cmd.shortCode || cmd.action === 'confirm_light') {
        return { kind: 'reply', text: '当前没有待确认事项（可能已处理或已过期）。' }
      }
      return { kind: 'turn', request: input }
    }

    let target: { item: AssistantInflightItem & { confirmationId: string }; code: string }
    if (!cmd.shortCode) {
      if (pending.length > 1) {
        return { kind: 'reply', text: formatPendingListPrompt(pending, cmd.action) }
      }
      target = pending[0]!
    } else {
      const matched = pending.filter((p) => p.code === cmd.shortCode)
      if (matched.length === 0) {
        return { kind: 'reply', text: `未找到确认码 ${cmd.shortCode} 对应的待确认事项。` }
      }
      if (matched.length > 1) {
        return {
          kind: 'reply',
          text: `确认码 ${cmd.shortCode} 存在多项冲突，请在从简网页端确认。`,
        }
      }
      target = matched[0]!
    }

    if (cmd.action === 'confirm_light' && target.item.confirmationKind !== 'budget') {
      return {
        kind: 'reply',
        text: `该事项属于高风险操作，不支持轻量执行，请回复『确认 ${target.code}』或『取消 ${target.code}』。`,
      }
    }

    if (!SAFE_CONFIRMATION_ID_RE.test(target.item.confirmationId)) {
      return { kind: 'reply', text: '确认单标识异常，请在从简网页端处理。' }
    }

    try {
      const resolveResp = await deps.requestContainer({
        uid: key,
        method: 'POST',
        pathAndQuery: `/api/assistant/confirmations/${encodeURIComponent(target.item.confirmationId)}/resolve`,
        body: { action: cmd.action },
      })
      if (
        resolveResp.status === 200 &&
        isRecord(resolveResp.data) &&
        resolveResp.data.ok === true
      ) {
        return {
          kind: 'reply',
          text: formatResolveSuccess(
            cmd.action,
            target.code,
            target.item.title || '待确认操作',
            resolveResp.data,
          ),
        }
      }
      return { kind: 'reply', text: formatResolveError(resolveResp.status, resolveResp.data) }
    } catch {
      return { kind: 'reply', text: '确认操作请求超时或失败，请稍后重试或在从简网页端处理。' }
    }
  }

  function unavailable(input: ChatRequest): AssistantInboundOutcome {
    const action = input.onRouteUnavailable?.()
      ? '已保留问题 5 分钟，回复“重试上条”即可重试。'
      : '请稍后重新发送。'
    return { kind: 'reply', text: `暂时无法确认当前助手，未发送给其他助手。${action}` }
  }

  async function handleInbound(input: ChatRequest): Promise<AssistantInboundOutcome> {
    if (input.group) {
      return { kind: 'turn', request: input }
    }
    const cmd =
      input.hasContext || input.media?.length
        ? undefined
        : parseQuickConfirmationCommand(input.text)
    if (cmd) {
      return handleQuickConfirmation(input, cmd)
    }
    const prefs = await getSyncEnabled(input.uid)
    if (!prefs.ok) return unavailable(input)
    if (!prefs.sync) {
      return { kind: 'turn', request: input }
    }
    const primary = await resolvePrimarySession(input.uid)
    if (!primary.ok) {
      return unavailable(input)
    }
    return {
      kind: 'turn',
      request: {
        ...input,
        peer: primary.sessionId,
        agent: 'main',
        title: primary.title,
      },
    }
  }

  return {
    setSyncEnabled,
    invalidate,
    peekCache,
    readSync: async (uid) => {
      if (!deps.passiveRequest) return
      const result = await getSyncEnabled(uid, deps.passiveRequest)
      return result.ok ? result.sync : undefined
    },
    handleInbound,
  }
}
