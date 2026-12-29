import { formatMessageReplyPrompt } from '@openclaude/protocol/messageReplyTypes'
import type { ChatSession } from '../model'
import type { AuthorizeSwitchLike, OfflineItem, SwitchAuthorizationLike } from '../socket/types'
import { syncSessionTurnPhase } from '../turnLifecycle'

export interface QueueCostDeps {
  queue: OfflineItem[]
  slots: Map<string, string>
  sessions: Map<string, ChatSession>
  clear: (sid: string, id: string) => unknown
  notice: (
    sid: string,
    text: string,
    meta?: { reason?: string; sourceClientMessageId?: string },
  ) => void
  persist?: (sid: string) => unknown
  notify: () => void
  /** Web's compatibility entry point accepts only errors produced by its API client. */
  refusalCode?: (error: unknown) => string | undefined
  formatError?: (error: unknown, fallback: string) => string
}

function clientRefusalCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const candidate = error as Record<string, unknown>
  return (
    typeof candidate.status === 'number' &&
    candidate.status >= 400 &&
    candidate.status < 500 &&
    typeof candidate.code === 'string' &&
    candidate.code.length > 0
  ) ? candidate.code : undefined
}

function defaultFormatSwitchError(error: unknown, fallback: string): string {
  if (error instanceof Error && /[\u4e00-\u9fff]/.test(error.message)) {
    return error.message
  }
  return fallback
}

function applyQueuedSwitchRefusal(
  item: OfflineItem,
  refusalCode: string,
  refusalMessage: string,
  deps: QueueCostDeps,
): void {
  const sess = deps.sessions.get(item.sessId)
  deps.clear(item.sessId, item.msgId)
  if (deps.slots.get(item.sessId) === item.msgId) deps.slots.delete(item.sessId)
  if (!sess) return
  if (sess._activeClientMessageId === item.msgId) {
    sess._sendingInFlight = false
    sess._activeClientMessageId = undefined
    syncSessionTurnPhase(sess, {
      type: 'finish',
      clientMessageId: item.msgId,
      outcome: 'error',
      settledAt: Date.now(),
    })
  }
  sess._dispatchPaused = true
  sess._dispatchPauseEpoch = (sess._dispatchPauseEpoch ?? 0) + 1
  const user = sess.messages.find((m) => m.id === item.msgId && m.role === 'user')
  if (user) {
    user.status = 'error'
    user._errorCode = refusalCode
    user._errorDetail = refusalMessage
  }
  const sourceClientMessageId =
    typeof user?._recoveryOfClientMessageId === 'string' && user._recoveryOfClientMessageId
      ? user._recoveryOfClientMessageId
      : item.msgId
  deps.notice(sess.id, refusalMessage, { reason: refusalCode, sourceClientMessageId })
  deps.persist?.(sess.id)
  deps.notify()
}

function restoreQueuedSwitch(item: OfflineItem, deps: QueueCostDeps): void {
  if (!deps.queue.includes(item) || item.state !== 'persisting') return
  item.state = 'queued'
  const row = deps.sessions.get(item.sessId)?.messages.find(m => m.id === item.msgId && m.role === 'user')
  if (row?.status === 'sending') row.status = 'queued'
  if (deps.slots.get(item.sessId) === item.msgId) deps.slots.delete(item.sessId)
  deps.notice(item.sessId, '费用信息暂不可用，消息已保留，恢复连接后重试')
}

/** Reconnection must never open a modal, lose the queued payload, or strand its slot. */
export async function authorizeQueuedModelSwitch(
  item: OfflineItem,
  authorize: AuthorizeSwitchLike,
  deps: QueueCostDeps,
): Promise<boolean> {
  const p = item.payload
  let permit: SwitchAuthorizationLike | null = null
  let refusalCode = 'MODEL_SWITCH_CONFIRMATION_REQUIRED'
  let refusalMessage = '切换后的首轮费用需要重新确认，请点击重试'
  try {
    permit = await authorize(
      {
        sessionId: item.sessId,
        requestId: item.msgId,
        targetModel: p.model!,
        agentId: p.agentId ?? 'main',
        text: formatMessageReplyPrompt(p.content.text ?? '', p.content.replyTo),
        mediaCount: p.content.media?.length ?? 0,
        teamMode: p.teamMode,
        ...(p.collabMode ? { collabMode: p.collabMode } : {}),
        ...(p.advisorModel ? { advisorModel: p.advisorModel } : {}),
        ...(p.contextTier ? { contextTier: p.contextTier } : {}),
        ...(p.serviceTier ? { serviceTier: p.serviceTier } : {}),
      },
      { interactive: false, consent: p.modelSwitchConsent },
    )
  } catch (error) {
    const code = (deps.refusalCode ?? clientRefusalCode)(error)
    if (code && code !== 'MODEL_SWITCH_UNAVAILABLE') {
      refusalCode = code
      const formatErr = deps.formatError ?? defaultFormatSwitchError
      refusalMessage =
        code === 'MODEL_SWITCH_INSUFFICIENT_BALANCE'
          ? '可用余额不足以覆盖切换后的首轮预估，请充值后重试'
          : formatErr(error, '发送未获授权，消息已保留，请重试')
    } else {
      restoreQueuedSwitch(item, deps)
      return false
    }
  }
  if (!deps.queue.includes(item) || item.state !== 'persisting') return false
  if (permit) {
    p.modelSwitchConsent = permit.consent
    return true
  }
  applyQueuedSwitchRefusal(item, refusalCode, refusalMessage, deps)
  return false
}

/** Journal failure keeps the existing in-memory delivery fallback, after cost authorization. */
export function commitAuthorizedModelSwitchDispatch(
  item: OfflineItem,
  queue: readonly OfflineItem[],
  commit: () => Promise<void> | undefined,
  ready: () => void,
  failed: () => void,
): void {
  if (!queue.includes(item) || item.state !== 'persisting') return
  const committed = commit()
  if (committed) void committed.then(ready, failed)
  else ready()
}

export const MODEL_SWITCH_CANCELLED_MESSAGE = '已取消切换，仍保留原模型'
