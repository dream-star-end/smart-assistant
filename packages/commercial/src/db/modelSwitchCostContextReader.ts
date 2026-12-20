import { createHash } from 'node:crypto'
import type { Pool } from 'pg'
import { resolveLogicalModelId } from '@openclaude/protocol'
import { readFailedStartSource } from './modelSwitchCostFailedStart.js'
import { decodeTapePayloadAsync } from './tapePayloadCodec.js'

export interface SwitchContext {
  revision: number
  fingerprint: string
  sourceModel: string | null
  sourceRequestedModel?: string | null
  sourceAgent: string
  tokens: number | null
  source: 'last-call' | 'unknown' | 'empty' | 'unchanged'
  warmRatio: number
  outputs: number[]
  calls: number
  lastOutputTokens: number
}
export class ModelSwitchCostError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'ModelSwitchCostError'
  }
}
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const count = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null

function isSameLogicalModel(a: string, b: string): boolean {
  try {
    return resolveLogicalModelId(a).logicalModel === resolveLogicalModelId(b).logicalModel
  } catch {
    return false
  }
}

function isUnroutableSameLogicalSource(
  sourceModel: string | null,
  targetModel: string,
  isSourceModelRoutable?: (model: string) => boolean,
): boolean {
  return (
    sourceModel !== null &&
    sourceModel !== targetModel &&
    isSameLogicalModel(sourceModel, targetModel) &&
    isSourceModelRoutable?.(sourceModel) === false
  )
}

function findUnroutableSameLogicalPeer(
  targetModel: string,
  isSourceModelRoutable?: (model: string) => boolean,
): string | null {
  if (!isSourceModelRoutable) return null
  try {
    const resolved = resolveLogicalModelId(targetModel)
    const peer = resolved.isLegacyRemoteAlias
      ? resolved.logicalModel
      : `${resolved.logicalModel}-remote`
    return isSourceModelRoutable(peer) === false ? peer : null
  } catch {
    return null
  }
}

function isUnchangedModelRoute(
  sourceModel: string | null,
  sourceRequestedModel: string | null,
  sourceAgent: string,
  options: {
    targetModel: string
    targetAgent?: string
    isSourceModelRoutable?: (model: string) => boolean
  },
): boolean {
  const modelMatches =
    sourceModel === options.targetModel ||
    (sourceRequestedModel !== null && sourceRequestedModel === options.targetModel) ||
    isUnroutableSameLogicalSource(sourceModel, options.targetModel, options.isSourceModelRoutable)
  return modelMatches && (options.targetAgent === undefined || sourceAgent === options.targetAgent)
}

/**
 * When a turn was automatically routed across execution pools for the exact same
 * logical model (e.g. `<model>-remote` fell back to local `<model>`), the tape
 * records the physical execution model while `turn_dispatches.model` holds the
 * user's requested model. Confirming that authoritative dispatch prevents false
 * "Switch model?" prompts on the next turn without waiving real manual switches.
 */
async function readCrossPoolFallbackRequestedModel(
  pool: Pool,
  uid: string,
  sessionId: string,
  sourceTape: { dispatch_id?: string | null; client_message_id: string | null; agent_id: string } | undefined,
  sourceModel: string | null,
  targetModel: string,
): Promise<{ model: string; dispatchId: string } | null> {
  if (!sourceTape || sourceModel === null || sourceModel === targetModel) return null
  if (!isSameLogicalModel(sourceModel, targetModel)) return null
  const lookupKey = sourceTape.dispatch_id ?? sourceTape.client_message_id
  if (!lookupKey) return null
  const row = (
    await pool.query<{ model: string | null; agent_id: string; dispatch_id: string }>(
      sourceTape.dispatch_id
        ? `SELECT /* model-switch-fallback-dispatch */ d.model,d.agent_id,d.dispatch_id
             FROM turn_dispatches d
            WHERE d.dispatch_id=$1::uuid AND d.user_id=$2::bigint AND d.session_id=$3
              AND d.accepted_at IS NOT NULL
            LIMIT 1`
        : `SELECT /* model-switch-fallback-dispatch */ d.model,d.agent_id,d.dispatch_id
             FROM turn_dispatches d
            WHERE d.user_id=$2::bigint AND d.session_id=$3 AND d.client_message_id=$1
              AND d.accepted_at IS NOT NULL
            ORDER BY d.attempt_no DESC,d.admitted_at DESC
            LIMIT 1`,
      [lookupKey, uid, sessionId],
    )
  ).rows[0]
  if (!row?.model || row.agent_id !== sourceTape.agent_id) return null
  if (!isSameLogicalModel(row.model, sourceModel)) return null
  return { model: row.model, dispatchId: row.dispatch_id }
}

/** Only reads small metadata/bounded immutable bytes. Unknown is never a zero quote. */
export async function readSwitchContext(
  pool: Pool,
  uid: string,
  sessionId: string,
  requestId: string,
  options: {
    targetModel: string
    targetAgent?: string
    previewStickyModel?: string
    isSourceModelRoutable?: (model: string) => boolean
  },
): Promise<SwitchContext> {
  const owner = `c:${uid}`
  const row = (
    await pool.query<{
      model_id: string | null
      history_revision: string
      timeline_generation: string
      has_content: boolean
      deleted_at: unknown
      archived: boolean
    }>(
      `SELECT /* model-switch-session-meta */ model_id,history_revision::text,timeline_generation::text,messages <> '[]' AS has_content,deleted_at,
       EXISTS(SELECT 1 FROM client_session_archive_chunks a WHERE a.session_id=cs.id AND a.user_id=cs.user_id) AS archived
       FROM client_sessions cs WHERE id=$1 AND user_id=$2`,
      [sessionId, owner],
    )
  ).rows[0]
  const empty: SwitchContext = {
    revision: 0,
    fingerprint: digest(['empty', sessionId]),
    sourceModel: null,
    sourceAgent: 'main',
    tokens: 0,
    source: 'empty',
    warmRatio: 0,
    outputs: [],
    calls: 1,
    lastOutputTokens: 0,
  }
  if (!row) return empty // Durable admission still verifies new/foreign session ownership.
  if (row.deleted_at != null)
    throw new ModelSwitchCostError('SESSION_GONE', '会话已删除，请新建会话')
  const revision = Number(row.history_revision)
  const tapes = (
    await pool.query<{
      tape_id: string
      tape_sha256: string
      agent_id: string
      status: string
      usage: Record<string, unknown>
      created_at: string
      finalized_at: string | null
      client_message_id: string | null
      dispatch_id?: string | null
    }>(
      `SELECT tape_id,tape_sha256,agent_id,status,usage,created_at::text,finalized_at::text,client_message_id,dispatch_id
       FROM client_session_turn_tapes WHERE session_id=$1 AND user_id=$2
         AND parent_turn_key IS NULL AND continuation_of_turn_key IS NULL
       ORDER BY created_at DESC,tape_id DESC LIMIT 6`,
      [sessionId, owner],
    )
  ).rows
  // Late delegate/continuation tapes may add model-visible history after the
  // last parent call. Read only one small header, never child payloads.
  const latest = (
    await pool.query<{
      tape_id: string
      tape_sha256: string
      parent_turn_key: string | null
      continuation_of_turn_key: string | null
    }>(
      `SELECT tape_id,tape_sha256,parent_turn_key,continuation_of_turn_key
     FROM client_session_turn_tapes /* model-switch-latest-tape */
     WHERE session_id=$1 AND user_id=$2 ORDER BY created_at DESC,tape_id DESC LIMIT 1`,
      [sessionId, owner],
    )
  ).rows[0]
  // Image-edit is a fixed-price external feature, not the ordinary chat model.
  const ordinary = tapes.filter((t) => t.usage?.model !== 'gpt-image-2')
  const executed = (t: (typeof tapes)[number]) =>
    ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreationTokens'].some(
      (k) => (count(t.usage?.[k]) ?? 0) > 0,
    )
  const root = ordinary[0]
  const sourceTape = ordinary.find(executed)
  const newestIsOrdinary = root !== undefined && root === tapes[0]
  const accepted =
    typeof sourceTape?.usage?.model === 'string'
      ? undefined
      : (
          await pool.query<{ model: string | null; agent_id: string; dispatch_id: string }>(
            `SELECT d.model,d.agent_id,d.dispatch_id FROM turn_dispatches d
       WHERE d.user_id=$1::bigint AND d.session_id=$2 AND d.accepted_at IS NOT NULL
         AND d.status='terminal' AND d.outcome='completed'
         AND EXISTS(SELECT 1 FROM usage_records u WHERE u.dispatch_id=d.dispatch_id AND u.user_id=d.user_id AND u.model<>'gpt-image-2')
       ORDER BY d.admitted_at DESC LIMIT 1`,
            [uid, sessionId],
          )
        ).rows[0]
  let sourceModel =
    typeof sourceTape?.usage?.model === 'string'
      ? sourceTape.usage.model
      : (accepted?.model ?? null)
  let sourceAgent = sourceTape?.agent_id ?? accepted?.agent_id ?? 'main'
  // A newer primary root racing the roots query invalidates even a same-model
  // assertion; child/continuation models never replace the parent's model.
  if (
    !latest ||
    (latest.tape_id !== tapes[0]?.tape_id &&
      !latest.parent_turn_key &&
      !latest.continuation_of_turn_key)
  )
    sourceModel = null
  // No completed/non-zero executed source: only then may a finalized failed/interrupted
  // first attempt (zero-token or empty `{}` usage backed by its authoritative terminal
  // dispatch) name its own route. The proof covers the whole session and never becomes
  // a numeric context, so a real switch still quotes risk and an empty session is never
  // claimed. An executed source keeps its priority over this fallback.
  const unroutablePeer = findUnroutableSameLogicalPeer(
    options.targetModel,
    options.isSourceModelRoutable,
  )
  const failedStart =
    !sourceTape && !accepted && root
      ? await readFailedStartSource(pool, uid, sessionId, requestId, {
          tapeId: root.tape_id,
          clientMessageId: root.client_message_id,
          equivalentModels: unroutablePeer ? [options.targetModel, unroutablePeer] : null,
        })
      : null
  if (
    failedStart &&
    (options.targetAgent === undefined || failedStart.agent === options.targetAgent) &&
    (failedStart.model === options.targetModel ||
      isUnroutableSameLogicalSource(
        failedStart.model,
        options.targetModel,
        options.isSourceModelRoutable,
      ))
  ) {
    sourceModel = failedStart.model
    sourceAgent = failedStart.agent
  }

  if (!root && !sourceModel) {
    if (!latest && !row.has_content && !row.archived) return { ...empty, revision }
    // A queue may already have admitted the first user row. Exclude exactly
    // this request; do not hydrate old tapes or unbounded legacy hot rows.
    const hot = (
      await pool.query<{ messages: string | null }>(
        `SELECT CASE WHEN octet_length(messages)<=4194304 THEN messages ELSE NULL END AS messages
       FROM client_sessions WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL`,
        [sessionId, owner],
      )
    ).rows[0]
    if (!latest && hot?.messages && !row.archived) {
      try {
        const messages: unknown = JSON.parse(hot.messages)
        if (
          Array.isArray(messages) &&
          !messages.some(
            (m) =>
              m &&
              typeof m === 'object' &&
              ['user', 'assistant', 'tool', 'agent-group'].includes(m.role) &&
              !(m.role === 'user' && (m.id === requestId || m._clientMessageId === requestId)),
          )
        ) {
          return { ...empty, revision }
        }
      } catch {
        /* Cannot attest empty: use B. */
      }
    }
  }
  const fallbackDispatch = isUnroutableSameLogicalSource(
    sourceModel,
    options.targetModel,
    options.isSourceModelRoutable,
  )
    ? null
    : await readCrossPoolFallbackRequestedModel(
        pool,
        uid,
        sessionId,
        sourceTape,
        sourceModel,
        options.targetModel,
      )
  const sourceRequestedModel = fallbackDispatch?.model ?? null
  const base: SwitchContext = {
    ...empty,
    revision,
    sourceModel,
    sourceRequestedModel,
    sourceAgent,
    tokens: null,
    source: 'unknown',
    fingerprint: digest([
      row.timeline_generation,
      root?.tape_id,
      root?.tape_sha256,
      tapes[0]?.tape_id,
      tapes[0]?.tape_sha256,
      latest?.tape_id,
      latest?.tape_sha256,
      latest?.parent_turn_key,
      latest?.continuation_of_turn_key,
      accepted?.dispatch_id,
      failedStart?.dispatchId,
      fallbackDispatch?.dispatchId,
      sourceModel,
      sourceRequestedModel,
    ]),
    outputs: ordinary
      .filter((t) => t.status === 'completed' && t.finalized_at !== null)
      .map((t) => count(t.usage.outputTokens))
      .filter((n): n is number => n !== null)
      .slice(0, 5),
  }
  // HTTP continuation only. Never infer a pin from the saved preference alone.
  if (
    options.previewStickyModel &&
    options.previewStickyModel === sourceModel &&
    sourceTape?.usage.model === sourceModel &&
    sourceAgent === options.targetAgent &&
    row.model_id === options.targetModel
  )
    return { ...base, source: 'unchanged' }
  if (isUnchangedModelRoute(sourceModel, sourceRequestedModel, sourceAgent, options))
    return { ...base, source: 'unchanged' }
  if (
    !root ||
    latest?.tape_id !== root.tape_id ||
    root.status !== 'completed' ||
    root.finalized_at === null ||
    !newestIsOrdinary
  )
    return base
  const active = (
    await pool.query<{ client_message_id: string }>(
      `SELECT client_message_id FROM turn_dispatches WHERE user_id=$1::bigint AND session_id=$2
      AND status<>'terminal' ORDER BY admitted_at DESC LIMIT 2`,
      [uid, sessionId],
    )
  ).rows
  if (active.some((d) => d.client_message_id !== requestId)) return base
  const records = (
    await pool.query<{
      ordinal: number
      payload: Buffer | null
      payload_encoding?: string | null
      cold_blob_ref?: string | null
    }>(
      `WITH tail AS (
       SELECT ordinal,payload,payload_encoding,cold_blob_ref,
              COALESCE(payload_bytes,octet_length(payload)) AS raw_size
         FROM client_session_turn_tape_records
        WHERE session_id=$1 AND user_id=$2 AND tape_id=$3
          AND role IN ('assistant','thinking','tool','plan','goal') ORDER BY ordinal DESC LIMIT 16
     ), sized AS (SELECT ordinal,payload,payload_encoding,cold_blob_ref,raw_size AS size,
       sum(raw_size) OVER(ORDER BY ordinal DESC) AS running FROM tail)
     SELECT ordinal,
            CASE WHEN size<=1048576 AND running<=8388608 THEN payload ELSE NULL END AS payload,
            CASE WHEN size<=1048576 AND running<=8388608 THEN payload_encoding ELSE NULL END AS payload_encoding,
            CASE WHEN size<=1048576 AND running<=8388608 THEN cold_blob_ref ELSE NULL END AS cold_blob_ref
       FROM sized ORDER BY ordinal DESC`,
      [sessionId, owner, root.tape_id],
    )
  ).rows
  let tokens: number | null = null
  let lastOutputTokens = 0
  let warmRatio = 0
  let latestCall: string | null = null
  let latestCallTotal: number | null = null
  const calls = new Set<string>()
  for (const record of records) {
    if (record.payload === null && record.payload_encoding !== 'cold_cas') {
      if (tokens === null) return base
      break
    }
    let message: Record<string, unknown>
    try {
      const decoded = await decodeTapePayloadAsync(record.payload, record.payload_encoding, {
        coldBlobRef: record.cold_blob_ref,
        field: 'payload',
      })
      message = JSON.parse(decoded.toString('utf8'))
    } catch {
      return base
    }
    const call = message._callUsage as
      | { callId?: unknown; usage?: Record<string, unknown> }
      | undefined
    if (!call) {
      if (tokens === null) return base
      continue
    }
    if (typeof call.callId !== 'string' || !call.usage) return base
    const input = count(call.usage.inputTokens)
    const output = count(call.usage.outputTokens)
    // Optional cache dimensions mean zero in the exact CallTokenUsageSnapshot
    // contract (CCB/Codex); this is never applied to a turn-wide provider report.
    const read = count(call.usage.cacheReadTokens ?? 0)
    const write = count(call.usage.cacheCreationTokens ?? 0)
    if (input === null || output === null || read === null || write === null) return base
    calls.add(call.callId)
    if (tokens === null) {
      tokens = input + read + write
      lastOutputTokens = output
      latestCall = call.callId
      latestCallTotal = count(call.usage.totalTokens) ?? tokens + output
      warmRatio = tokens ? (read + write) / tokens : 0
    }
  }
  if (tokens === null || !Number.isSafeInteger(tokens) || tokens <= 0) return base
  // Historical aggregate usage is only an uncertainty sentinel, never the
  // quoted context count. A native compact/reset can shrink the latest call
  // while the lossless history rebuilt by another model remains much larger.
  if (
    latestCallTotal === null ||
    !Number.isSafeInteger(latestCallTotal) ||
    latestCallTotal < tokens
  )
    return base
  const shape = (
    await pool.query<{
      peak_tokens: string | null
      has_unknown: boolean | null
      has_shrunk: boolean | null
    }>(
      `WITH headers AS ( /* model-switch-history-shape */
       SELECT created_at,tape_id,status,finalized_at,
         CASE WHEN jsonb_typeof(usage->'totalTokens')='number' AND (usage->>'totalTokens')~'^[0-9]+$'
           THEN (usage->>'totalTokens')::numeric ELSE NULL END AS tokens
       FROM client_session_turn_tapes WHERE session_id=$1 AND user_id=$2
         AND parent_turn_key IS NULL AND continuation_of_turn_key IS NULL
         AND (usage->>'model') IS DISTINCT FROM 'gpt-image-2'
     ), ordered AS (
       SELECT *,max(tokens) OVER(ORDER BY created_at,tape_id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS prior_peak FROM headers
     ) SELECT max(tokens)::text AS peak_tokens,
       bool_or(tokens IS NULL OR tokens<=0 OR status<>'completed' OR finalized_at IS NULL) AS has_unknown,
       bool_or(tokens<prior_peak) AS has_shrunk FROM ordered`,
      [sessionId, owner],
    )
  ).rows[0]
  if (
    !shape?.peak_tokens ||
    shape.has_unknown ||
    shape.has_shrunk ||
    BigInt(shape.peak_tokens) > BigInt(latestCallTotal)
  )
    return base
  return {
    ...base,
    tokens,
    source: 'last-call',
    lastOutputTokens,
    warmRatio,
    calls: Math.max(1, calls.size),
    fingerprint: digest([base.fingerprint, latestCall, tokens, lastOutputTokens]),
  }
}
