/** BoxDurableJournal cancel intent, first-round failure/rejection/completion, and tool handoff recording. */
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import {
  selectUsageRecordExists,
  updateFirstRoundHandoffStoppedFailure,
  updateFirstRoundRejectedStream,
  updateFirstRoundUnbilledStoppedFailure,
  updateJournalCancelIntent,
  updateJournalComplete,
  updateJournalRecordToolHandoff,
} from '../../billing/boxBillingStore.js'
import type { BoxToolHandoffCandidate, BoxToolHandoffProof } from './boxCliToolHandoff.js'
import {
  ACTIVE,
  type BoxJournalPool,
  UUID_V4,
  matchingReplayPointer,
  rollbackQuietly,
  stoppedRunMode,
  validCancelIntent,
} from './boxDurableJournalTypes.js'
import {
  BoxDurableJournalError,
  type BoxJournalAdmission,
  type BoxUsageEvidence,
  lock,
  validUsageEvidence,
} from './boxJournalPrimitives.js'
import type { BoxReplayMessagePointer } from './boxReplayMessageFile.js'
import { parseBoxStoredToolHandoff } from './boxStoredToolHandoff.js'
import { type BoxTerminalProof, parseBoxTerminalProof } from './boxTerminalProof.js'
import { BOX_TOOL_MAX_ROUNDS, BOX_TOOL_SPOOL_MAX_BYTES } from './boxToolCapacity.js'
import { BOX_MCP_TOOL_NAME } from './boxToolCatalog.js'
import { type BoxToolUseDigest, hashBoxToolInput } from './boxToolInputHash.js'

/** A user stop is durable intent, not a terminal or release event. The
 * original keeper must still prove all descendants stopped. */
export async function recordBoxUserCancelIntent(
  pool: BoxJournalPool,
  input: Pick<BoxJournalAdmission, 'requestId' | 'uid' | 'accountId' | 'runNonce' | 'leaseEpoch'>,
): Promise<void> {
  if (
    !/^[A-Za-z0-9_-]{1,64}$/.test(input.requestId) ||
    input.uid <= 0n ||
    input.accountId <= 0n ||
    !/^[a-f0-9]{24}$/.test(input.runNonce) ||
    !/^[a-f0-9]{32}$/.test(input.leaseEpoch)
  ) {
    throw new BoxDurableJournalError('BOX_CANCEL_IDENTITY_INVALID')
  }
  const client = await pool.connect()
  let committed = false
  try {
    await client.query('BEGIN')
    const peek = await client.query<{ ctx: Record<string, unknown> }>(
      'SELECT ctx FROM request_finalize_journal WHERE request_id=$1 AND user_id=$2',
      [input.requestId, input.uid.toString()],
    )
    const sessionId = peek.rows[0]?.ctx?.boxSessionId
    if (
      peek.rowCount !== 1 ||
      typeof sessionId !== 'string' ||
      !/^[A-Za-z0-9._:-]{1,256}$/.test(sessionId)
    ) {
      throw new BoxDurableJournalError('BOX_CANCEL_IDENTITY_INVALID')
    }
    await lock(client, [`box:session:${input.uid}:${sessionId}`])
    const found = await client.query<{ state: string; ctx: Record<string, unknown> }>(
      `SELECT state,ctx FROM request_finalize_journal
        WHERE request_id=$1 AND user_id=$2 FOR UPDATE`,
      [input.requestId, input.uid.toString()],
    )
    const row = found.rows[0]
    const ctx = row?.ctx
    if (
      found.rowCount !== 1 ||
      !row ||
      !ctx ||
      ctx.boxInvocationRecovery !== 'v1' ||
      !stoppedRunMode(ctx) ||
      ctx.boxAccountId !== input.accountId.toString() ||
      ctx.boxRunNonce !== input.runNonce ||
      ctx.boxLeaseEpoch !== input.leaseEpoch ||
      ctx.boxSessionId !== sessionId ||
      typeof ctx.boxTurnKey !== 'string' ||
      !/^[a-f0-9]{64}$/.test(ctx.boxTurnKey) ||
      typeof ctx.model !== 'string'
    ) {
      throw new BoxDurableJournalError('BOX_CANCEL_IDENTITY_INVALID')
    }
    const prior = ctx.boxCancelIntent
    if (prior !== undefined && !validCancelIntent(prior)) {
      throw new BoxDurableJournalError('BOX_CANCEL_CONFLICT')
    }
    if (
      prior === undefined &&
      (!['inflight', 'finalizing', 'committed'].includes(row.state) ||
        !ACTIVE.includes(String(ctx.boxState)) ||
        ctx.boxTerminalProof !== undefined)
    ) {
      throw new BoxDurableJournalError('BOX_CANCEL_NOT_ACTIVE')
    }
    const active = await client.query<{
      request_id: string
      state: string
      ctx: Record<string, unknown>
    }>(
      `SELECT request_id,state,ctx FROM request_finalize_journal
        WHERE user_id=$1 AND ctx->>'boxAccountId'=$2
          AND ctx->>'boxRunNonce'=$3 AND ctx->>'boxLeaseEpoch'=$4
          AND ctx->>'boxState'=ANY($5::text[])
        ORDER BY request_id FOR UPDATE`,
      [input.uid.toString(), input.accountId.toString(), input.runNonce, input.leaseEpoch, ACTIVE],
    )
    const intent = prior ?? {
      v: 1,
      reason: 'user_cancel',
      requestId: input.requestId,
      atMs: Date.now(),
    }
    for (const current of active.rows) {
      const linked = current.ctx
      if (
        linked.boxInvocationRecovery !== 'v1' ||
        !stoppedRunMode(linked) ||
        linked.boxInvocationMode !== ctx.boxInvocationMode ||
        linked.boxSessionId !== sessionId ||
        linked.boxTurnKey !== ctx.boxTurnKey ||
        linked.model !== ctx.model ||
        !['inflight', 'finalizing', 'committed'].includes(current.state) ||
        linked.boxTerminalProof !== undefined ||
        (linked.boxCancelIntent !== undefined &&
          (!validCancelIntent(linked.boxCancelIntent) ||
            !isDeepStrictEqual(linked.boxCancelIntent, intent)))
      ) {
        throw new BoxDurableJournalError('BOX_CANCEL_CHAIN_INVALID')
      }
      if (linked.boxCancelIntent !== undefined) continue
      const changed = await updateJournalCancelIntent(client, {
        requestId: current.request_id,
        uid: input.uid,
        runNonce: input.runNonce,
        leaseEpoch: input.leaseEpoch,
        intentPatchJson: JSON.stringify({ boxCancelIntent: intent }),
        activeStates: ACTIVE,
      })
      if (!changed) throw new BoxDurableJournalError('BOX_CANCEL_FENCE_LOST')
    }
    if (active.rowCount === 0 && prior === undefined) {
      throw new BoxDurableJournalError('BOX_CANCEL_FENCE_LOST')
    }
    await client.query('COMMIT')
    committed = true
  } finally {
    if (!committed) await rollbackQuietly(client)
    client.release()
  }
}

/** A failed first detached round may release capacity only after the exact
 * keeper proves every descendant stopped. No usage or success is inferred. */
export async function markBoxFirstRoundStoppedFailure(
  pool: BoxJournalPool,
  input: Pick<BoxJournalAdmission, 'requestId' | 'uid' | 'leaseEpoch'> & {
    proof: BoxTerminalProof
  },
): Promise<void> {
  if (
    !/^[A-Za-z0-9_-]{1,64}$/.test(input.requestId) ||
    input.uid <= 0n ||
    !/^[a-f0-9]{32}$/.test(input.leaseEpoch) ||
    !input.proof ||
    input.proof.reason === 'worker_complete'
  ) {
    throw new BoxDurableJournalError('BOX_FAILED_STOP_EVIDENCE_INVALID')
  }
  try {
    parseBoxTerminalProof(`${JSON.stringify(input.proof)}\n`, {
      runNonce: input.proof.runNonce,
      leaseEpoch: input.leaseEpoch,
    })
  } catch {
    throw new BoxDurableJournalError('BOX_FAILED_STOP_EVIDENCE_INVALID')
  }
  const client = await pool.connect()
  let committed = false
  try {
    await client.query('BEGIN')
    const found = await client.query<{ state: string; ctx: Record<string, unknown> }>(
      `SELECT state,ctx FROM request_finalize_journal
        WHERE request_id=$1 AND user_id=$2 FOR UPDATE`,
      [input.requestId, input.uid.toString()],
    )
    const row = found.rows[0]
    const ctx = row?.ctx
    if (
      found.rowCount !== 1 ||
      !row ||
      !ctx ||
      ctx.boxInvocationRecovery !== 'v1' ||
      !stoppedRunMode(ctx) ||
      ctx.boxRunNonce !== input.proof.runNonce ||
      ctx.boxLeaseEpoch !== input.leaseEpoch ||
      typeof ctx.boxAccountId !== 'string' ||
      !/^[1-9][0-9]{0,19}$/.test(ctx.boxAccountId) ||
      ctx.boxOwnerRequestId !== undefined ||
      ctx.boxResumeRequestId !== undefined
    ) {
      throw new BoxDurableJournalError('BOX_FAILED_STOP_CHAIN_INVALID')
    }
    const handoff =
      ctx.boxToolHandoff === undefined ? null : parseBoxStoredToolHandoff(ctx.boxToolHandoff)
    if (
      ctx.boxToolHandoff !== undefined &&
      (!handoff ||
        handoff.roundNo !== 1 ||
        typeof ctx.boxHandoffRevision !== 'string' ||
        !UUID_V4.test(ctx.boxHandoffRevision))
    ) {
      throw new BoxDurableJournalError('BOX_FAILED_STOP_CHAIN_INVALID')
    }
    if (
      (handoff
        ? ['inflight', 'finalizing', 'committed'].includes(row.state)
        : row.state === 'aborted') &&
      ctx.boxState === 'failed_stopped' &&
      isDeepStrictEqual(ctx.boxTerminalProof, input.proof)
    ) {
      await client.query('COMMIT')
      committed = true
      return
    }
    if (handoff) {
      if (
        !['inflight', 'finalizing', 'committed'].includes(row.state) ||
        !['handoff', 'unknown'].includes(String(ctx.boxState))
      ) {
        throw new BoxDurableJournalError('BOX_FAILED_STOP_FENCE_LOST')
      }
      const changed = await updateFirstRoundHandoffStoppedFailure(client, {
        requestId: input.requestId,
        uid: input.uid,
        leaseEpoch: input.leaseEpoch,
        patchJson: JSON.stringify({
          boxState: 'failed_stopped',
          boxTerminalProof: input.proof,
          boxStopOutcome: 'failed',
        }),
        runNonce: input.proof.runNonce,
      })
      if (!changed) throw new BoxDurableJournalError('BOX_FAILED_STOP_FENCE_LOST')
      await client.query('COMMIT')
      committed = true
      return
    }
    if (row.state !== 'inflight' || !['running', 'unknown'].includes(String(ctx.boxState))) {
      throw new BoxDurableJournalError('BOX_FAILED_STOP_FENCE_LOST')
    }
    if (await selectUsageRecordExists(client, input.requestId, input.uid)) {
      throw new BoxDurableJournalError('BOX_FAILED_STOP_USAGE_CONFLICT')
    }
    const changed = await updateFirstRoundUnbilledStoppedFailure(client, {
      requestId: input.requestId,
      uid: input.uid,
      leaseEpoch: input.leaseEpoch,
      patchJson: JSON.stringify({
        boxState: 'failed_stopped',
        boxTerminalProof: input.proof,
        boxStopOutcome: 'failed',
      }),
      runNonce: input.proof.runNonce,
    })
    if (!changed) throw new BoxDurableJournalError('BOX_FAILED_STOP_FENCE_LOST')
    await client.query('COMMIT')
    committed = true
  } finally {
    if (!committed) await rollbackQuietly(client)
    client.release()
  }
}

/** OCV5-300: settle a launched first round whose output stream egress itself
 * rejected once the remote keeper has written its terminal proof. */
export async function markBoxFirstRoundRejectedStream(
  pool: BoxJournalPool,
  input: Pick<BoxJournalAdmission, 'requestId' | 'uid' | 'leaseEpoch'> & {
    proof: BoxTerminalProof
  },
): Promise<void> {
  if (
    !/^[A-Za-z0-9_-]{1,64}$/.test(input.requestId) ||
    input.uid <= 0n ||
    !/^[a-f0-9]{32}$/.test(input.leaseEpoch) ||
    !input.proof ||
    typeof input.proof.runNonce !== 'string' ||
    !/^[a-f0-9]{24}$/.test(input.proof.runNonce)
  ) {
    throw new BoxDurableJournalError('BOX_REJECTED_STREAM_EVIDENCE_INVALID')
  }
  try {
    parseBoxTerminalProof(`${JSON.stringify(input.proof)}\n`, {
      runNonce: input.proof.runNonce,
      leaseEpoch: input.leaseEpoch,
    })
  } catch {
    throw new BoxDurableJournalError('BOX_REJECTED_STREAM_EVIDENCE_INVALID')
  }
  const client = await pool.connect()
  let committed = false
  try {
    await client.query('BEGIN')
    const found = await client.query<{ state: string; ctx: Record<string, unknown> }>(
      `SELECT state,ctx FROM request_finalize_journal
        WHERE request_id=$1 AND user_id=$2 FOR UPDATE`,
      [input.requestId, input.uid.toString()],
    )
    const row = found.rows[0]
    const ctx = row?.ctx
    if (
      found.rowCount !== 1 ||
      !row ||
      !ctx ||
      ctx.boxInvocationRecovery !== 'v1' ||
      ctx.boxInvocationMode !== 'detached_tool' ||
      ctx.boxRunNonce !== input.proof.runNonce ||
      ctx.boxLeaseEpoch !== input.leaseEpoch ||
      typeof ctx.boxAccountId !== 'string' ||
      !/^[1-9][0-9]{0,19}$/.test(ctx.boxAccountId) ||
      ctx.boxToolHandoff !== undefined ||
      ctx.boxOwnerRequestId !== undefined ||
      ctx.boxResumeRequestId !== undefined
    ) {
      throw new BoxDurableJournalError('BOX_REJECTED_STREAM_CHAIN_INVALID')
    }
    if (
      row.state === 'aborted' &&
      ctx.boxState === 'failed_stopped' &&
      ctx.boxStopOutcome === 'rejected_stream' &&
      isDeepStrictEqual(ctx.boxTerminalProof, input.proof)
    ) {
      await client.query('COMMIT')
      committed = true
      return
    }
    if (row.state !== 'inflight' || !['running', 'unknown'].includes(String(ctx.boxState))) {
      throw new BoxDurableJournalError('BOX_REJECTED_STREAM_FENCE_LOST')
    }
    if (await selectUsageRecordExists(client, input.requestId, input.uid)) {
      throw new BoxDurableJournalError('BOX_REJECTED_STREAM_USAGE_CONFLICT')
    }
    const changed = await updateFirstRoundRejectedStream(client, {
      requestId: input.requestId,
      uid: input.uid,
      leaseEpoch: input.leaseEpoch,
      patchJson: JSON.stringify({
        boxState: 'failed_stopped',
        boxTerminalProof: input.proof,
        boxStopOutcome: 'rejected_stream',
      }),
      runNonce: input.proof.runNonce,
    })
    if (!changed) throw new BoxDurableJournalError('BOX_REJECTED_STREAM_FENCE_LOST')
    await client.query('COMMIT')
    committed = true
  } finally {
    if (!committed) await rollbackQuietly(client)
    client.release()
  }
}

export async function completeBoxJournal(
  pool: BoxJournalPool,
  input: Pick<BoxJournalAdmission, 'requestId' | 'uid' | 'leaseEpoch'> & {
    proof: BoxTerminalProof
    usage: BoxUsageEvidence
    messagePointer?: BoxReplayMessagePointer
  },
): Promise<void> {
  const u = input.usage
  const pointer =
    input.messagePointer === undefined
      ? undefined
      : matchingReplayPointer(input.messagePointer, {
          uid: input.uid,
          requestId: input.requestId,
          runNonce: input.proof.runNonce,
          leaseEpoch: input.leaseEpoch,
          roundNo: 1,
        })
  if (
    input.proof.leaseEpoch !== input.leaseEpoch ||
    input.proof.reason !== 'worker_complete' ||
    !validUsageEvidence(u) ||
    (input.messagePointer !== undefined && !pointer)
  ) {
    throw new BoxDurableJournalError('BOX_JOURNAL_EVIDENCE_INVALID')
  }
  const changed = await updateJournalComplete(pool, {
    requestId: input.requestId,
    uid: input.uid,
    leaseEpoch: input.leaseEpoch,
    patchJson: JSON.stringify({
      boxState: 'terminal',
      boxUsage: u,
      boxTerminalProof: input.proof,
      ...(pointer ? { boxReplayMessage: pointer } : {}),
    }),
    runNonce: input.proof.runNonce,
    hasPointer: pointer !== undefined,
  })
  if (!changed) throw new BoxDurableJournalError('BOX_JOURNAL_COMPLETE_FENCE_LOST')
}

/** The full model set and exact round usage must commit before the first
 * tool-use terminal SSE. */
export async function recordBoxToolHandoff(
  pool: BoxJournalPool,
  input: Pick<BoxJournalAdmission, 'requestId' | 'uid' | 'leaseEpoch'> & {
    candidate: BoxToolHandoffCandidate
    roundNo?: number
    spoolOffset: number
    detachedRunnerHash: string
    catalogHash: string
    verifiedPendingToolUseIds: readonly string[]
    messagePointer?: BoxReplayMessagePointer
  },
): Promise<BoxToolHandoffProof> {
  const candidate = input.candidate
  const roundNo = input.roundNo ?? 1
  const pointer =
    input.messagePointer === undefined
      ? undefined
      : matchingReplayPointer(input.messagePointer, {
          uid: input.uid,
          requestId: input.requestId,
          runNonce: input.messagePointer.runNonce,
          leaseEpoch: input.leaseEpoch,
          roundNo,
        })
  const toolUses = candidate && Array.isArray(candidate.toolUses) ? candidate.toolUses : []
  const ids = toolUses.map((use) => use?.id ?? '')
  const rejected =
    candidate?.rejectedToolUses === undefined
      ? undefined
      : Array.isArray(candidate.rejectedToolUses)
        ? candidate.rejectedToolUses.map((use) => ({ id: use?.id, name: use?.name }))
        : null
  const pending = input.verifiedPendingToolUseIds
  const usage = {
    inputTokens: candidate?.inputTokens,
    outputTokens: candidate?.outputTokens,
    cacheReadTokens: candidate?.cacheReadTokens,
    cacheWriteTokens: candidate?.cacheWriteTokens,
  }
  if (
    !Number.isSafeInteger(roundNo) ||
    roundNo < 1 ||
    roundNo > BOX_TOOL_MAX_ROUNDS ||
    (input.messagePointer !== undefined && !pointer) ||
    !candidate ||
    typeof candidate.messageId !== 'string' ||
    candidate.messageId.length < 1 ||
    candidate.messageId.length > 128 ||
    typeof candidate.assistantContentHash !== 'string' ||
    !/^[a-f0-9]{64}$/.test(candidate.assistantContentHash) ||
    (candidate.assistantEchoHash !== undefined &&
      (typeof candidate.assistantEchoHash !== 'string' ||
        !/^[a-f0-9]{64}$/.test(candidate.assistantEchoHash))) ||
    typeof candidate.assistantNoCallerHash !== 'string' ||
    !/^[a-f0-9]{64}$/.test(candidate.assistantNoCallerHash) ||
    rejected === null ||
    (rejected !== undefined && rejected.length < 1) ||
    ids.length < 1 ||
    ids.length > 32 ||
    new Set(ids).size !== ids.length ||
    ids.some((id) => typeof id !== 'string' || !/^toolu_[A-Za-z0-9_-]{1,120}$/.test(id)) ||
    Array.from({ length: toolUses.length }, (_, index) => index).some(
      (index) => !Object.hasOwn(toolUses, index),
    ) ||
    toolUses.some(
      (use) =>
        !use ||
        typeof use.boxName !== 'string' ||
        !BOX_MCP_TOOL_NAME.test(use.boxName) ||
        typeof use.clientName !== 'string' ||
        use.clientName.length < 1 ||
        !use.input ||
        typeof use.input !== 'object' ||
        Array.isArray(use.input),
    ) ||
    !Array.isArray(pending) ||
    pending.length < 1 ||
    pending.length > ids.length ||
    new Set(pending).size !== pending.length ||
    !Number.isSafeInteger(input.spoolOffset) ||
    input.spoolOffset < 1 ||
    input.spoolOffset > BOX_TOOL_SPOOL_MAX_BYTES ||
    typeof input.detachedRunnerHash !== 'string' ||
    !/^[a-f0-9]{64}$/.test(input.detachedRunnerHash) ||
    typeof input.catalogHash !== 'string' ||
    !/^[a-f0-9]{64}$/.test(input.catalogHash) ||
    Array.from({ length: pending.length }, (_, index) => index).some(
      (index) =>
        !Object.hasOwn(pending, index) ||
        typeof pending[index] !== 'string' ||
        !ids.includes(pending[index]!),
    ) ||
    Object.values(usage).some((n) => !Number.isSafeInteger(n) || Number(n) < 0)
  ) {
    throw new BoxDurableJournalError('BOX_TOOL_HANDOFF_EVIDENCE_INVALID')
  }
  const pendingIds = [...pending]
  let digests: BoxToolUseDigest[]
  try {
    digests = toolUses.map((use) => ({
      id: use.id,
      boxName: use.boxName,
      clientName: use.clientName,
      inputHash: hashBoxToolInput(use.input),
      ...(use.cliInput === undefined ? {} : { cliInputHash: hashBoxToolInput(use.cliInput) }),
    }))
  } catch {
    throw new BoxDurableJournalError('BOX_TOOL_HANDOFF_EVIDENCE_INVALID')
  }
  const frozen = {
    version: 1,
    roundNo,
    messageId: candidate.messageId,
    assistantContentHash: candidate.assistantContentHash,
    ...(candidate.assistantEchoHash === undefined
      ? {}
      : { assistantEchoHash: candidate.assistantEchoHash }),
    assistantNoCallerHash: candidate.assistantNoCallerHash,
    spoolOffset: input.spoolOffset,
    detachedRunnerHash: input.detachedRunnerHash,
    catalogHash: input.catalogHash,
    toolUses: digests,
    ...(rejected ? { rejectedToolUses: rejected } : {}),
    verifiedPendingToolUseIds: pendingIds,
    usage,
  }
  if (!parseBoxStoredToolHandoff(frozen)) {
    throw new BoxDurableJournalError('BOX_TOOL_HANDOFF_EVIDENCE_INVALID')
  }
  let encoded: string
  try {
    encoded = JSON.stringify(frozen)
  } catch {
    throw new BoxDurableJournalError('BOX_TOOL_HANDOFF_EVIDENCE_INVALID')
  }
  if (Buffer.byteLength(encoded) > 8 * 1024 * 1024) {
    throw new BoxDurableJournalError('BOX_TOOL_HANDOFF_TOO_LARGE')
  }
  const durableRevision = randomUUID()
  const changed = await updateJournalRecordToolHandoff(pool, {
    requestId: input.requestId,
    uid: input.uid,
    leaseEpoch: input.leaseEpoch,
    patchJson: JSON.stringify({
      boxState: 'handoff',
      boxHandoffRevision: durableRevision,
      boxToolHandoff: frozen,
      ...(pointer ? { boxReplayMessage: pointer } : {}),
    }),
    roundNo,
    catalogHash: input.catalogHash,
    detachedRunnerHash: input.detachedRunnerHash,
    messageId: candidate.messageId,
    spoolOffset: input.spoolOffset,
    pointerRunNonce: pointer?.runNonce ?? null,
  })
  if (!changed) throw new BoxDurableJournalError('BOX_TOOL_HANDOFF_FENCE_LOST')
  return {
    durableRevision,
    journaledToolUseIds: ids,
    verifiedPendingToolUseIds: pendingIds,
  }
}
