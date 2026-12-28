import { isAssistantPrimarySessionId } from '@openclaude/protocol'
import { readTapeRecordPayload, verifyClientSessionOwnership } from '@openclaude/storage'
import type { ChatTasks, ChatTaskTarget, ChatTaskResult } from '../chatApps/chatTaskTypes.js'
import { extractArtifacts } from '../chatApps/sendMedia.js'
import { UID_RE } from '../configRegistry/specs/helpers.js'
import { getPool } from '../db/index.js'
import { admitDurableControl } from '../dispatch/turnControlStore.js'
import { MASTER_USER_PREFIX } from '../wechat/userIds.js'
import { cardFiles, pairedStopFrame, visibleText } from '../ws/bridge/pairedAnswer.js'
import { chatPublicOrigin, validChatPeer } from './chatDeliveryLink.js'
import type { CommercialBootstrapContext } from './modules/context.js'

interface Row {
  status: string
  outcome?: string | null
  failure?: string | null
  approval?: boolean
  ended?: Date | null
  tape?: string | null
  sha?: string | null
  anchor?: string | null
  ordinal?: number | null
  body?: string | null
}

// A paired conversation can also receive Web turns. Never use the latest
// assistant message, a sibling/delegate tape, or an earlier attempt of the turn.
// Phase A can publish the final visible settlement ahead of materialization.
async function loadTask(
  target: ChatTaskTarget,
  pool: ReturnType<typeof getPool>,
): Promise<Row | undefined> {
  const result = await pool.query<Row>(
    `SELECT d.status, d.outcome, d.failure_code AS failure, d.terminal_at AS ended,
       EXISTS(SELECT 1 FROM turn_permission_requests p
        WHERE p.user_id=d.user_id AND p.session_id=d.session_id
          AND p.client_message_id=d.client_message_id
          AND p.status='pending' AND p.expires_at>NOW()) AS approval,
       t.tape_id AS tape, t.tape_sha256 AS sha, t.billing_anchor_id AS anchor, r.ordinal,
       CASE WHEN t.visible_head->>'role'='assistant'
          AND t.visible_head->>'messageId'=t.billing_anchor_id
          AND t.visible_head->>'clientMessageId'=d.client_message_id
          AND NULLIF(t.visible_head->>'errorCode','') IS NULL
          AND (t.visible_head->>'partial') IS DISTINCT FROM 'true'
          AND (t.visible_head->>'truncated') IS DISTINCT FROM 'true'
        THEN LEFT(t.visible_head->>'text',64000) END AS body
     FROM turn_dispatches d
     LEFT JOIN client_session_turn_tapes t
       ON t.session_id=d.session_id AND t.user_id=$4 AND t.agent_id=d.agent_id
      AND t.client_message_id=d.client_message_id AND t.dispatch_id=d.dispatch_id
      AND t.attempt_no=d.attempt_no AND t.status='completed'
      AND (t.visible_at IS NOT NULL OR t.finalized_at IS NOT NULL)
      AND t.parent_turn_key IS NULL AND t.continuation_of_turn_key IS NULL
     LEFT JOIN client_session_turn_tape_records r
       ON r.session_id=t.session_id AND r.user_id=t.user_id AND r.tape_id=t.tape_id
      AND r.msg_id=t.billing_anchor_id AND r.role='assistant' AND t.finalized_at IS NOT NULL
     WHERE d.user_id=$1::bigint AND d.session_id=$2 AND d.client_message_id=$3 LIMIT 2`,
    [target.uid, target.peer, target.message, MASTER_USER_PREFIX + target.uid],
  )
  return result.rows.length === 1 ? result.rows[0] : undefined
}

function describe(row: Row | undefined): ChatTaskResult['state'] {
  if (!row) return 'unknown'
  if (row.status === 'accepted' || row.status === 'admitted')
    return row.approval ? 'approval' : 'running'
  if (row.status !== 'terminal') return 'unknown'
  if (row.outcome === 'completed') return 'completed'
  if (row.outcome === 'interrupted' || row.failure === 'USER_CANCELLED') return 'stopped'
  return 'failed'
}

// The normal timeline reader returns a sanitized user-visible payload; only
// consume text from a verified assistant anchor. Do not decode raw tape bytes.
async function finalText(target: ChatTaskTarget, row: Row, payload: typeof readTapeRecordPayload) {
  if (row.body) return row.body
  if (!row.tape || !row.sha || !row.anchor || row.ordinal == null) return
  const result = await payload(
    target.peer,
    MASTER_USER_PREFIX + target.uid,
    row.tape,
    row.ordinal,
    0,
    1024 * 1024,
  )
  if (
    !result ||
    result.offset !== 0 ||
    result.totalBytes !== result.payload.length ||
    result.msgId !== row.anchor ||
    result.tapeSha256 !== row.sha ||
    result.role !== 'assistant'
  )
    return
  const record = JSON.parse(result.payload.toString('utf8'))
  if (
    record?.id !== row.anchor ||
    record.role !== 'assistant' ||
    record._errorCode ||
    record.parentToolUseId ||
    record._parentToolUseId ||
    (record._clientMessageId && record._clientMessageId !== target.message) ||
    typeof record.text !== 'string'
  )
    return
  return record.text.slice(0, 64000) as string
}

interface Dependencies {
  verify?: typeof verifyClientSessionOwnership
  load?: (target: ChatTaskTarget) => Promise<Row | undefined>
  payload?: typeof readTapeRecordPayload
  admit?: typeof admitDurableControl
  pool?: typeof getPool
}

export function createChatTasks(
  ctx: Pick<CommercialBootstrapContext, 'env' | 'userChatBridge'>,
  deps: Dependencies = {},
): ChatTasks {
  const base = chatPublicOrigin(ctx.env)
  const verify = deps.verify ?? verifyClientSessionOwnership
  const pool = deps.pool ?? getPool
  const load = deps.load ?? ((target: ChatTaskTarget) => loadTask(target, pool()))
  async function owns(target: ChatTaskTarget) {
    return (
      UID_RE.test(target.uid) &&
      validChatPeer(target.peer) &&
      /^im-[a-f0-9]{32}$/.test(target.message) &&
      !(target.group && isAssistantPrimarySessionId(target.peer)) &&
      (await verify(target.peer, MASTER_USER_PREFIX + target.uid)) === 'owner'
    )
  }
  return {
    async read(target) {
      if (!(await owns(target))) return { state: 'unknown' }
      const row = await load(target)
      const result: ChatTaskResult = { state: describe(row) }
      const answer =
        row && result.state === 'completed'
          ? await finalText(target, row, deps.payload ?? readTapeRecordPayload).catch(
              () => undefined,
            )
          : undefined
      // Only the session backend can decide ownership and soft deletion.
      // Recheck after all async reads, before exposing status, URL or files.
      if (!(await owns(target))) return { state: 'unknown' }
      // The Web router uses the assistant prefix to open the signed-in
      // owner's primary conversation. Never put an account ID in the link.
      if (base && target.group === false) {
        result.url = `${base}/s/${isAssistantPrimarySessionId(target.peer) ? 'web-assistant-primary' : target.peer}`
      }
      if (!row || result.state !== 'completed') return result
      const ended = row.ended?.getTime()
      if (ended && Number.isSafeInteger(ended) && ended > 0) result.completedAt = ended
      if (!answer) return result
      const visible = visibleText(answer, true)
      if (visible.startsWith('[error]')) return { ...result, state: 'failed' }
      const { text, files } = extractArtifacts(visible, cardFiles(answer))
      if (text) result.text = text
      if (files.length) result.files = files.map((file) => file.path)
      return result
    },
    async stop(target) {
      const frame = pairedStopFrame(target.uid, target.peer, target.message)
      if (!frame || !(await target.current()) || !(await owns(target))) return false
      const state = describe(await load(target))
      if (state !== 'running' && state !== 'approval') return false
      if (!(await owns(target)) || !(await target.current())) return false
      const userId = BigInt(target.uid)
      const accepted = await (deps.admit ?? admitDurableControl)(pool(), {
        controlId: frame.controlId,
        userId,
        sessionId: target.peer,
        rootClientMessageId: target.message,
        kind: 'stop',
        payload: frame,
      })
      if (accepted.status === 'applied') return true
      if (accepted.status !== 'pending' && accepted.status !== 'leased') return false
      // The durable queue is authoritative. Wakeup failure does not mean a
      // second stop should be enqueued or that the runtime has actually stopped.
      void ctx.userChatBridge?.drainControlsForUser?.(userId).catch(() => {})
      return true
    },
  }
}
