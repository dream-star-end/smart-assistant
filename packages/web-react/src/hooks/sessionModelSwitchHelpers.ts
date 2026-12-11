import { useSyncExternalStore } from 'react'
import type { ChatMessage, ChatSession } from '../lib/chat/model'
import type { Session } from '../lib/types'

const DRAFT_SESSION_KEY = '__draft__'
const UNHYDRATED_TOKENS_PER_MESSAGE = 600
const MEDIA_FALLBACK_TOKENS = 1600

function estimateTextTokens(text: string | null | undefined): number {
  if (!text) return 0
  let nonAscii = 0
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0x7f) nonAscii += 1
  }
  const ascii = text.length - nonAscii
  return nonAscii * 0.75 + ascii * 0.3
}

function estimateSingleMessageTokens(msg: ChatMessage): number {
  const chars =
    estimateTextTokens(msg.text) +
    estimateTextTokens(msg.output) +
    estimateTextTokens(msg.inputPreview)
  const media = Array.isArray(msg._media) ? msg._media.length * MEDIA_FALLBACK_TOKENS : 0
  return chars + media
}

/**
 * 估算会话当前真实上下文 Token 水位（供切换模型压缩/新建会话门禁使用）：
 * 1. 优先取引擎实时上报的 `_contextPressure`（`usedTokens` 或 `usedRatio * windowTokens`）；
 * 2. 其次取本轮实时 `_liveTurnUsage` 或最近一条压缩回执 / 模型调用 `usage`（叠加其后新增消息估算）；
 * 3. 最后按已加载消息字符与附件数估算；若历史尚未注水则按 `messageCount` 保守估算。
 */
export function estimateSessionContextTokens(
  chatSession: ChatSession | undefined,
  messages: readonly ChatMessage[],
  sessionMeta: Pick<Session, 'messageCount'> | undefined,
): number {
  const pressure = chatSession?._contextPressure
  if (pressure) {
    if (
      typeof pressure.usedTokens === 'number' &&
      Number.isFinite(pressure.usedTokens) &&
      pressure.usedTokens > 0
    ) {
      return Math.ceil(pressure.usedTokens)
    }
    if (
      typeof pressure.usedRatio === 'number' &&
      Number.isFinite(pressure.usedRatio) &&
      pressure.usedRatio > 0 &&
      typeof pressure.windowTokens === 'number' &&
      Number.isFinite(pressure.windowTokens) &&
      pressure.windowTokens > 0
    ) {
      return Math.ceil(pressure.usedRatio * pressure.windowTokens)
    }
  }

  const liveUsage = (
    chatSession as
      | (ChatSession & {
          _liveTurnUsage?: {
            usage?: {
              inputTokens?: number
              outputTokens?: number
              cacheReadTokens?: number
              cacheCreationTokens?: number
            }
          }
        })
      | undefined
  )?._liveTurnUsage?.usage
  if (liveUsage) {
    const liveTotal =
      (liveUsage.inputTokens ?? 0) +
      (liveUsage.cacheReadTokens ?? 0) +
      (liveUsage.cacheCreationTokens ?? 0) +
      (liveUsage.outputTokens ?? 0)
    if (Number.isFinite(liveTotal) && liveTotal > 0) {
      return Math.ceil(liveTotal)
    }
  }

  let trailingTokens = 0
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!
    const compactedAfter = msg._contextCompaction?.afterTokens
    if (typeof compactedAfter === 'number' && Number.isFinite(compactedAfter) && compactedAfter > 0) {
      return Math.ceil(compactedAfter + trailingTokens)
    }
    if (msg._callUsage?.usage) {
      const cu = msg._callUsage.usage
      const callTotal =
        (cu.inputTokens ?? 0) +
        (cu.cacheReadTokens ?? 0) +
        (cu.cacheCreationTokens ?? 0) +
        (cu.outputTokens ?? 0)
      if (Number.isFinite(callTotal) && callTotal > 0) {
        return Math.ceil(callTotal + trailingTokens)
      }
      if (Number.isFinite(cu.totalTokens) && cu.totalTokens > 0) {
        return Math.ceil(cu.totalTokens + trailingTokens)
      }
    }
    if (msg.usage) {
      const turns = typeof msg.usage.turn === 'number' && msg.usage.turn > 1 ? msg.usage.turn : 1
      const promptSum =
        (msg.usage.inputTokens ?? 0) +
        (msg.usage.cacheReadTokens ?? 0) +
        (msg.usage.cacheCreationTokens ?? 0)
      const usageTokens =
        promptSum > 0
          ? promptSum / turns + (msg.usage.outputTokens ?? 0)
          : typeof msg.usage.totalTokens === 'number' && msg.usage.totalTokens > 0
            ? msg.usage.totalTokens / turns
            : 0
      if (Number.isFinite(usageTokens) && usageTokens > 0) {
        return Math.ceil(usageTokens + trailingTokens)
      }
    }
    trailingTokens += estimateSingleMessageTokens(msg)
  }

  if (messages.length > 0) {
    return Math.max(1, Math.ceil(trailingTokens))
  }

  const count = sessionMeta?.messageCount ?? 0
  return count > 0 ? count * UNHYDRATED_TOKENS_PER_MESSAGE : 0
}

// ── 轻量模型切换询价态（消除 /api/model-switch-cost 1-3s 点击黑洞）──────────────

let nextQuoteToken = 1
const activeQuotes = new Map<number, string>()
let suspendedDialogCount = 0
const listeners = new Set<() => void>()

function emitQuotingChange() {
  for (const listener of listeners) listener()
}

function subscribeQuoting(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function isModelSwitchQuoting(sessionId: string | undefined): boolean {
  if (suspendedDialogCount > 0 || activeQuotes.size === 0) return false
  const key = sessionId ?? DRAFT_SESSION_KEY
  for (const activeKey of activeQuotes.values()) {
    if (activeKey === key) return true
  }
  return false
}

export function beginModelSwitchQuoting(sessionId: string | undefined): () => void {
  const token = nextQuoteToken++
  activeQuotes.set(token, sessionId ?? DRAFT_SESSION_KEY)
  emitQuotingChange()
  let released = false
  return () => {
    if (released) return
    released = true
    if (activeQuotes.delete(token)) emitQuotingChange()
  }
}

export async function suspendModelSwitchQuoting<T>(fn: () => Promise<T>): Promise<T> {
  suspendedDialogCount += 1
  emitQuotingChange()
  try {
    return await fn()
  } finally {
    suspendedDialogCount = Math.max(0, suspendedDialogCount - 1)
    emitQuotingChange()
  }
}

export function useModelSwitchQuoting(sessionId: string | undefined): boolean {
  return useSyncExternalStore(
    subscribeQuoting,
    () => isModelSwitchQuoting(sessionId),
    () => false,
  )
}
