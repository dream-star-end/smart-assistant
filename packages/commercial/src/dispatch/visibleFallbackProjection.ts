import type { Pool } from 'pg'
import {
  type TraceFirstVisibleRow,
  type VisibleOrphanAction,
  isHeadlessInternalSession,
} from './visibleOrphan.js'

/** Canonical empty-completed-turn notice (aligned with gateway EMPTY_COMPLETED_TURN_NOTICE). */
export const EMPTY_COMPLETED_TURN_NOTICE = '本轮未能产出可见回复，已结束，可重试或继续'

export type VisibleFallbackErrorCode = 'LIVENESS_TIMEOUT' | 'TURN_LIMIT'

export async function aggregateDispatchLiveText(
  pool: Pool,
  dispatchId: string,
): Promise<string> {
  const frames = await pool.query<{ payload: Buffer }>(
    `SELECT f.payload
       FROM client_session_live_streams s
       JOIN client_session_live_frames f ON f.stream_key=s.stream_key
      WHERE s.dispatch_id=$1::uuid
      ORDER BY f.created_at`,
    [dispatchId],
  )
  const chunks: string[] = []
  for (const row of frames.rows) {
    try {
      const parsed = JSON.parse(row.payload.toString('utf8')) as {
        type?: string
        blocks?: Array<{ kind?: string; text?: string }>
        text?: string
      }
      if (parsed.type && parsed.type !== 'outbound.message') continue
      if (typeof parsed.text === 'string' && parsed.text) chunks.push(parsed.text)
      for (const block of parsed.blocks ?? []) {
        if (block.kind === 'text' && typeof block.text === 'string') chunks.push(block.text)
      }
    } catch (err) {
      void err
    }
  }
  return chunks.join('')
}

/**
 * OCV5-57 r3 W2 / r5 W1: one prefetch per tick instead of a correlated subquery
 * per open dispatch; NULL-dispatch arm filters this page's (user_id, session_id, admitted_at)
 * pairs in SQL via exact suffix (equality / right(), no LIKE, no LIMIT).
 */
export async function prefetchFirstVisibleTraces(
  pool: Pool,
  dispatches: ReadonlyArray<{
    dispatch_id: string
    user_id: string
    session_id: string
    admitted_at: Date
  }>,
): Promise<TraceFirstVisibleRow[] | null> {
  if (dispatches.length === 0) return []
  const dispatchIds = [...new Set(dispatches.map((d) => d.dispatch_id))]
  const pairByKey = new Map<string, { userId: string; sessionId: string; admittedAt: Date }>()
  for (const d of dispatches) {
    const key = `${d.user_id}\t${d.session_id}`
    const prev = pairByKey.get(key)
    if (!prev || d.admitted_at < prev.admittedAt) {
      pairByKey.set(key, { userId: d.user_id, sessionId: d.session_id, admittedAt: d.admitted_at })
    }
  }
  const pairs = [...pairByKey.values()]
  const userIds = pairs.map((p) => p.userId)
  const sessionIds = pairs.map((p) => p.sessionId)
  const admittedAts = pairs.map((p) => p.admittedAt)
  try {
    const result = await pool.query<{
      dispatch_id: string | null
      user_id: string
      session_key: string
      first_visible_at: Date | null
    }>(
      `SELECT -- firstVisiblePrefetch
              tr.dispatch_id::text AS dispatch_id,
              tr.user_id::text AS user_id,
              tr.session_key,
              tr.first_visible_at
         FROM turn_traces tr
        WHERE tr.first_visible_at IS NOT NULL
          AND tr.dispatch_id = ANY($1::uuid[])
        UNION ALL
        SELECT tr.dispatch_id::text,
               tr.user_id::text,
               tr.session_key,
               tr.first_visible_at
          FROM turn_traces tr
         WHERE tr.first_visible_at IS NOT NULL
           AND tr.dispatch_id IS NULL
           AND EXISTS (
             SELECT 1
               FROM unnest($2::bigint[], $3::text[], $4::timestamptz[])
                 AS cand(user_id, session_id, admitted_at)
              WHERE tr.user_id = cand.user_id
                AND (
                  tr.session_key = cand.session_id
                  OR right(tr.session_key, char_length(cand.session_id) + 1)
                     = ':' || cand.session_id
                )
                AND tr.first_visible_at >= cand.admitted_at
           )`,
      [dispatchIds, userIds, sessionIds, admittedAts],
    )
    return result.rows.map((row) => ({
      dispatchId: row.dispatch_id,
      userId: row.user_id,
      sessionKey: row.session_key,
      firstVisibleAtMs: row.first_visible_at ? row.first_visible_at.getTime() : null,
    }))
  } catch {
    return null
  }
}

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

export type TapelessSessionSqlProjector = (
  client: { query: Pool['query'] },
  sessionId: string,
  userId: string,
  nowMs: number,
  transform: (rawMessagesJson: string) => Array<Record<string, unknown>> | null,
) => Promise<void>

export function parseAndAppendTapelessFallback(
  rawMessagesJson: string,
  input: {
    dispatchId: string
    clientMessageId: string
    text: string
    nowMs: number
    errorCode?: VisibleFallbackErrorCode
  },
): Array<Record<string, unknown>> | null {
  let messages: Array<Record<string, unknown>> = []
  try {
    const parsed = JSON.parse(rawMessagesJson)
    if (Array.isArray(parsed)) messages = parsed as Array<Record<string, unknown>>
    else return null
  } catch {
    return null
  }
  return buildTapelessVisibleSessionMessages(messages, input)
}

export async function writeOrphanVisibleFallback(
  client: { query: Pool['query'] },
  projectSessionSql: TapelessSessionSqlProjector,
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
  await projectSessionSql(
    client,
    input.sessionId,
    `c:${input.userId}`,
    input.nowMs,
    (rawJson) =>
      parseAndAppendTapelessFallback(rawJson, {
        dispatchId: input.dispatchId,
        clientMessageId: input.clientMessageId,
        text: input.fallbackText,
        nowMs: input.nowMs,
        ...(input.fallbackErrorCode ? { errorCode: input.fallbackErrorCode } : {}),
      }),
  )
}

export function emitClosedVisibleOrphanSideEffects(input: {
  dispatchId: string
  userId: string
  sessionId: string
  clientMessageId: string
  outcome: 'completed' | 'interrupted'
  action: VisibleOrphanAction
  projectFallback: boolean
  headlessInternal?: boolean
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
  const headlessInternal = input.headlessInternal ?? isHeadlessInternalSession(input.sessionId)
  if (headlessInternal) return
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
