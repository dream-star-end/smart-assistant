import type { Pool } from 'pg'
import type { VisibleOrphanAction } from './visibleOrphan.js'

/** Canonical empty-completed-turn notice (aligned with gateway EMPTY_COMPLETED_TURN_NOTICE). */
export const EMPTY_COMPLETED_TURN_NOTICE = '本轮未能产出可见回复，已结束，可重试或继续'

export type VisibleFallbackErrorCode = 'LIVENESS_TIMEOUT' | 'TURN_LIMIT'

export function resolveVisibleOrphanFallback(input: {
  outcome: 'completed' | 'interrupted'
  action: VisibleOrphanAction
  aggregated: string
}): {
  fallbackText: string
  fallbackErrorCode?: VisibleFallbackErrorCode
} {
  if (input.outcome === 'completed') {
    return {
      fallbackText: input.aggregated || EMPTY_COMPLETED_TURN_NOTICE,
    }
  }
  return {
    fallbackText: input.aggregated,
    fallbackErrorCode: input.action === 'interrupt_tapeless' ? 'LIVENESS_TIMEOUT' : 'TURN_LIMIT',
  }
}

function isRedundantEmptyTurnNotice(msg: Record<string, unknown>): boolean {
  if (msg.role === 'user') return false
  if (typeof msg._errorCode === 'string' && msg._errorCode.length > 0) return false
  const text = typeof msg.text === 'string' ? msg.text.trim() : ''
  return text === EMPTY_COMPLETED_TURN_NOTICE || msg._emptyTurn === true
}

/**
 * Builds the next `client_sessions.messages` array for a tapeless visible-fallback projection.
 * Returns `null` when `visible-fallback:<dispatchId>` is already present.
 * Deduplicates redundant same-turn empty-turn notices (matched either by `_clientMessageId`
 * or unanchored between the user message `id === clientMessageId` and the next `role === 'user'`).
 */
export function buildTapelessVisibleSessionMessages(
  messages: ReadonlyArray<Record<string, unknown>>,
  input: {
    dispatchId: string
    clientMessageId: string
    text: string
    nowMs: number
    errorCode?: VisibleFallbackErrorCode
  },
): Array<Record<string, unknown>> | null {
  const id = `visible-fallback:${input.dispatchId}`
  if (messages.some((message) => message.id === id)) return null

  const targetClientMsgId = input.clientMessageId
  const userIdx = targetClientMsgId
    ? messages.findIndex(
        (m) =>
          m.id === targetClientMsgId ||
          (m.role === 'user' && m._clientMessageId === targetClientMsgId),
      )
    : -1
  let nextUserIdx = messages.length
  if (userIdx >= 0) {
    for (let i = userIdx + 1; i < messages.length; i++) {
      if (messages[i]?.role === 'user') {
        nextUserIdx = i
        break
      }
    }
  }

  const next = messages.filter((m, idx) => {
    const sameAnchoredTurn = Boolean(targetClientMsgId) && m._clientMessageId === targetClientMsgId
    const hasClientMsgId = typeof m._clientMessageId === 'string' && m._clientMessageId.length > 0
    const sameWindowUnanchored =
      userIdx >= 0 && idx > userIdx && idx < nextUserIdx && !hasClientMsgId
    if (!sameAnchoredTurn && !sameWindowUnanchored) return true
    return !isRedundantEmptyTurnNotice(m)
  })

  next.push({
    id,
    role: 'assistant',
    text: input.text,
    ts: input.nowMs,
    _source: 'server',
    _clientMessageId: input.clientMessageId,
    ...(input.errorCode ? { _errorCode: input.errorCode } : {}),
  })
  return next
}

export async function projectTapelessVisibleToSession(
  client: { query: Pool['query'] },
  input: {
    sessionId: string
    userId: string
    dispatchId: string
    clientMessageId: string
    text: string
    nowMs: number
    errorCode?: VisibleFallbackErrorCode
  },
): Promise<void> {
  const session = await client.query<{ messages: string; next_seq: number | null }>(
    `SELECT messages, next_seq FROM client_sessions
      WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL FOR UPDATE`,
    [input.sessionId, input.userId],
  )
  const row = session.rows[0]
  if (!row) return
  let messages: Array<Record<string, unknown>> = []
  try {
    const parsed = JSON.parse(row.messages)
    if (Array.isArray(parsed)) messages = parsed as Array<Record<string, unknown>>
  } catch {
    return
  }
  const nextMessages = buildTapelessVisibleSessionMessages(messages, input)
  if (!nextMessages) return
  await client.query(
    `UPDATE client_sessions
        SET messages=$3, message_count=COALESCE(archived_count,0)+$4,
            last_at=$5, updated_at=GREATEST(updated_at+1, $5),
            history_revision=history_revision+1,
            timeline_generation=timeline_generation+1
      WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL`,
    [input.sessionId, input.userId, JSON.stringify(nextMessages), nextMessages.length, input.nowMs],
  )
}

export async function writeOrphanVisibleFallback(
  client: { query: Pool['query'] },
  input: {
    dispatchId: string
    userId: string
    sessionId: string
    clientMessageId: string
    fallbackText: string
    fallbackErrorCode?: VisibleFallbackErrorCode
    nowMs: number
  },
): Promise<void> {
  await client.query(
    `UPDATE turn_dispatches
        SET visible_head=$2::jsonb, visible_at=COALESCE(visible_at,$3)
      WHERE dispatch_id=$1::uuid`,
    [
      input.dispatchId,
      JSON.stringify({
        role: 'assistant',
        text: input.fallbackText,
        ts: input.nowMs,
        messageId: `visible-fallback:${input.dispatchId}`,
        clientMessageId: input.clientMessageId,
        ...(input.fallbackErrorCode ? { errorCode: input.fallbackErrorCode } : {}),
      }),
      input.nowMs,
    ],
  )
  await projectTapelessVisibleToSession(client, {
    sessionId: input.sessionId,
    userId: `c:${input.userId}`,
    dispatchId: input.dispatchId,
    clientMessageId: input.clientMessageId,
    text: input.fallbackText,
    nowMs: input.nowMs,
    ...(input.fallbackErrorCode ? { errorCode: input.fallbackErrorCode } : {}),
  })
}

export function emitClosedVisibleOrphanSideEffects(input: {
  dispatchId: string
  userId: string
  sessionId: string
  clientMessageId: string
  outcome: 'completed' | 'interrupted'
  action: VisibleOrphanAction
  projectFallback: boolean
  writeFriction: (event: {
    correlation: string
    userId: bigint
    surface: 'chat'
    stage: 'visible_fallback'
    code: 'completed' | 'interrupted'
    outcome: 'failed'
    path: 'reconciler'
    reason?: string
    sessionId: string
  }) => unknown
  nudgeClient?: (
    userId: bigint,
    sessionId: string,
    clientMessageId: string,
    reason: 'turn_completed' | 'interrupted',
  ) => void
}): void {
  const uid = BigInt(input.userId)
  if (input.projectFallback) {
    const reason = /^[a-z0-9_]{1,48}$/.test(input.action) ? input.action : undefined
    void Promise.resolve(
      input.writeFriction({
        correlation: input.dispatchId,
        userId: uid,
        surface: 'chat',
        stage: 'visible_fallback',
        code: input.outcome,
        outcome: 'failed',
        path: 'reconciler',
        reason,
        sessionId: input.sessionId,
      }),
    ).catch(() => undefined)
  }
  if (!input.nudgeClient) return
  try {
    input.nudgeClient(
      uid,
      input.sessionId,
      input.clientMessageId,
      input.outcome === 'completed' ? 'turn_completed' : 'interrupted',
    )
  } catch (err) {
    void err
  }
}
