/** Stopped-failure probe discovery, detached-unknown recovery read, cancel leaf/run lookup, and idle proof. */
import { boxApiUpstreamModelFor, isBoxApiModel } from '@openclaude/protocol'
import {
  type BoxIdleQueryRow,
  selectCancelLeafRow,
  selectCancelableRunRow,
  selectIdleProofExpiredRows,
  selectIdleProofOpenRows,
  selectIdleProofTurnRows,
  selectStoppedFailureProbeCandidateRows,
  updateClaimStoppedFailureProbe,
  updateRecordStaleResumeStop,
} from '../../billing/boxBillingStore.js'
import {
  BOX_ABANDONED_HANDOFF_GRACE_MS,
  BOX_RUN_EXPIRED_AFTER_MS,
  type BoxDetachedUnknownRecovery,
  type BoxJournalPool,
  type BoxRecoveryRejectReason,
  type BoxRecoveryWinner,
  type BoxStaleResumePhase,
  type BoxStoppedFailureProbeCandidate,
  nativeKeeperCwd,
  parseRecoveryResultHashes,
  recoveryProgress,
  rollbackQuietly,
  validCancelIntent,
} from './boxDurableJournalTypes.js'
import { BOX_EXPIRED_UNPROVEN_STATE, isBoxUnknownPhase } from './boxExpiredClose.js'
import {
  type BoxIdleProof,
  type IdleChainRow,
  capsuleSummaryText,
  idleSetLeafIds,
  projectBoxIdleChain,
  validExpiredChainIds,
  withVerifiedCapsule,
} from './boxIdleChain.js'
import { BoxDurableJournalError, type BoxJournalAdmission } from './boxJournalPrimitives.js'
import { supersededUnsentResumeSql } from './boxOrphanRecovery.js'
import {
  type BoxReplayMessagePointer,
  parseBoxReplayMessagePointer,
} from './boxReplayMessageFile.js'
import { parseBoxStoredToolHandoff } from './boxStoredToolHandoff.js'
import { parseBoxTerminalProof } from './boxTerminalProof.js'
import { BOX_TOOL_MAX_ROUNDS, BOX_TOOL_SPOOL_MAX_BYTES } from './boxToolCapacity.js'
import { retiredToolRolloverSql } from './boxToolRollover.js'

/** Bounded, shared-leader discovery only. These rows are unknown until a
 * pinned Box read returns a valid terminal marker; no paid call is retried. */
export async function listBoxStoppedFailureProbeCandidates(
  pool: BoxJournalPool,
  limit = 10,
): Promise<BoxStoppedFailureProbeCandidate[]> {
  const found = await selectStoppedFailureProbeCandidateRows(pool, {
    limit: Math.max(1, Math.min(20, Number.isSafeInteger(limit) ? limit : 10)),
    expiredAfterSec: BOX_RUN_EXPIRED_AFTER_MS / 1000,
  })
  const candidates: BoxStoppedFailureProbeCandidate[] = []
  for (const row of found) {
    const ctx = row.ctx
    if (
      !ctx ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(row.request_id) ||
      !/^[1-9][0-9]{0,19}$/.test(row.user_id) ||
      typeof ctx.boxAccountId !== 'string' ||
      !/^[1-9][0-9]{0,19}$/.test(ctx.boxAccountId) ||
      typeof ctx.boxRunNonce !== 'string' ||
      !/^[a-f0-9]{24}$/.test(ctx.boxRunNonce) ||
      typeof ctx.boxLeaseEpoch !== 'string' ||
      !/^[a-f0-9]{32}$/.test(ctx.boxLeaseEpoch) ||
      (ctx.boxOwnerRequestId !== undefined &&
        (typeof ctx.boxOwnerRequestId !== 'string' ||
          !/^[A-Za-z0-9_-]{1,64}$/.test(ctx.boxOwnerRequestId)))
    ) {
      continue
    }
    const unknownForMs = Number(row.unknown_for_ms)
    const staleResume =
      row.state === 'inflight' &&
      ctx.boxState === 'unknown' &&
      ctx.boxInvocationMode === 'detached_tool' &&
      ctx.boxToolHandoff === undefined &&
      // A first round is stoppable only once its launch permit was granted;
      // before that no keeper exists and prelaunch recovery owns the row.
      (ctx.boxOwnerRequestId !== undefined || ctx.boxLaunchPermit === true) &&
      isBoxUnknownPhase(ctx.boxUnknownPhase) &&
      Number.isSafeInteger(unknownForMs)
        ? { phase: ctx.boxUnknownPhase, unknownForMs }
        : undefined
    // OCV5-488: a leaf parked on a tool handoff whose turn ran in a container
    // that is no longer the user's active one can never be answered.
    const abandonedHandoff =
      row.owner_gone === true &&
      ctx.boxState === 'handoff' &&
      ctx.boxToolHandoff !== undefined &&
      Number.isSafeInteger(unknownForMs) &&
      unknownForMs >= BOX_ABANDONED_HANDOFF_GRACE_MS
    const cliCwd = nativeKeeperCwd(ctx, ctx.boxRunNonce)
    candidates.push({
      requestId: row.request_id,
      uid: BigInt(row.user_id),
      accountId: BigInt(ctx.boxAccountId),
      runNonce: ctx.boxRunNonce,
      leaseEpoch: ctx.boxLeaseEpoch,
      linked: ctx.boxOwnerRequestId !== undefined,
      ...(cliCwd ? { cliCwd } : {}),
      ...(staleResume ? { staleResume } : {}),
      ...(abandonedHandoff ? { abandonedHandoff: true as const } : {}),
      ...(row.expired === true ? { expired: true } : {}),
    })
  }
  return candidates
}

/** OCV5-323: durable intent before the worker asks the original keeper to
 * stop an abandoned resume leaf. */
export async function recordBoxStaleResumeStop(
  pool: BoxJournalPool,
  input: BoxStoppedFailureProbeCandidate & { phase: BoxStaleResumePhase },
): Promise<boolean> {
  if (
    !/^[A-Za-z0-9_-]{1,64}$/.test(input.requestId) ||
    input.uid <= 0n ||
    input.accountId <= 0n ||
    !/^[a-f0-9]{24}$/.test(input.runNonce) ||
    !/^[a-f0-9]{32}$/.test(input.leaseEpoch) ||
    !isBoxUnknownPhase(input.phase)
  ) {
    throw new BoxDurableJournalError('BOX_STALE_RESUME_IDENTITY_INVALID')
  }
  return updateRecordStaleResumeStop(pool, {
    requestId: input.requestId,
    uid: input.uid,
    accountId: input.accountId,
    runNonce: input.runNonce,
    leaseEpoch: input.leaseEpoch,
    phase: input.phase,
  })
}

/** Cross-worker CAS with a durable retry clock; never changes billing age. */
export async function claimBoxStoppedFailureProbe(
  pool: BoxJournalPool,
  input: BoxStoppedFailureProbeCandidate,
): Promise<boolean> {
  if (
    !/^[A-Za-z0-9_-]{1,64}$/.test(input.requestId) ||
    input.uid <= 0n ||
    input.accountId <= 0n ||
    !/^[a-f0-9]{24}$/.test(input.runNonce) ||
    !/^[a-f0-9]{32}$/.test(input.leaseEpoch)
  ) {
    throw new BoxDurableJournalError('BOX_STOP_PROBE_IDENTITY_INVALID')
  }
  return updateClaimStoppedFailureProbe(pool, {
    requestId: input.requestId,
    uid: input.uid,
    accountId: input.accountId,
    runNonce: input.runNonce,
    leaseEpoch: input.leaseEpoch,
    linked: input.linked,
  })
}

/** Read-only chain evidence for one already selected unknown leaf.
 * Does not admit, launch, or copy prompt bytes. resultHashes come from the
 * direct parent row, never from the leaf. */
export async function readBoxDetachedUnknownRecovery(
  pool: BoxJournalPool,
  input: BoxStoppedFailureProbeCandidate,
): Promise<
  | { ok: true; evidence: BoxDetachedUnknownRecovery }
  | { ok: false; reason: BoxRecoveryRejectReason }
> {
  if (
    !/^[A-Za-z0-9_-]{1,64}$/.test(input.requestId) ||
    input.uid <= 0n ||
    input.accountId <= 0n ||
    !/^[a-f0-9]{24}$/.test(input.runNonce) ||
    !/^[a-f0-9]{32}$/.test(input.leaseEpoch)
  ) {
    return { ok: false, reason: 'BOX_RECOVERY_EVIDENCE_MISSING' }
  }
  type Row = { request_id: string; state: string; ctx: Record<string, unknown> }
  const load = async (requestId: string): Promise<Row | null> => {
    const found = await pool.query<Row>(
      `SELECT request_id,state,ctx FROM request_finalize_journal
        WHERE request_id=$1 AND user_id=$2`,
      [requestId, input.uid.toString()],
    )
    return found.rowCount === 1 ? (found.rows[0] ?? null) : null
  }
  const leaf = await load(input.requestId)
  if (!leaf?.ctx) return { ok: false, reason: 'BOX_RECOVERY_NOT_UNKNOWN_LEAF' }
  const ctx = leaf.ctx
  if (
    ctx.boxAccountId !== input.accountId.toString() ||
    ctx.boxRunNonce !== input.runNonce ||
    ctx.boxLeaseEpoch !== input.leaseEpoch
  ) {
    return { ok: false, reason: 'BOX_RECOVERY_CHAIN_INVALID' }
  }
  if (
    leaf.state !== 'inflight' ||
    ctx.boxInvocationMode !== 'detached_tool' ||
    ctx.boxState !== 'unknown' ||
    ctx.boxInvocationRecovery !== 'v1' ||
    ctx.boxResumeRequestId !== undefined ||
    ctx.boxToolHandoff !== undefined ||
    ctx.boxReplayMessage !== undefined ||
    ctx.boxTerminalProof !== undefined
  ) {
    return { ok: false, reason: 'BOX_RECOVERY_NOT_UNKNOWN_LEAF' }
  }
  const recoveryUpstream = boxApiUpstreamModelFor(ctx.model)
  if (
    !isBoxApiModel(ctx.model) ||
    recoveryUpstream === undefined ||
    (ctx.boxUpstreamModel !== undefined && ctx.boxUpstreamModel !== recoveryUpstream)
  ) {
    return { ok: false, reason: 'BOX_RECOVERY_MODEL_UNMAPPED' }
  }
  if (
    typeof ctx.boxSessionId !== 'string' ||
    ctx.boxSessionId.length < 1 ||
    typeof ctx.boxTurnKey !== 'string' ||
    !/^[a-f0-9]{64}$/.test(ctx.boxTurnKey) ||
    typeof ctx.boxCatalogHash !== 'string' ||
    !/^[a-f0-9]{64}$/.test(ctx.boxCatalogHash) ||
    typeof ctx.boxDetachedRunnerHash !== 'string' ||
    !/^[a-f0-9]{64}$/.test(ctx.boxDetachedRunnerHash)
  ) {
    return { ok: false, reason: 'BOX_RECOVERY_EVIDENCE_MISSING' }
  }
  const rows: Row[] = []
  const seen = new Set<string>()
  let cursor: string | null = leaf.request_id
  while (cursor !== null) {
    if (rows.length >= BOX_TOOL_MAX_ROUNDS || seen.has(cursor)) {
      return { ok: false, reason: 'BOX_RECOVERY_CHAIN_INVALID' }
    }
    seen.add(cursor)
    const row: Row | null = cursor === leaf.request_id ? leaf : await load(cursor)
    if (
      !row?.ctx ||
      row.ctx.boxInvocationRecovery !== 'v1' ||
      row.ctx.boxInvocationMode !== 'detached_tool' ||
      row.ctx.boxAccountId !== ctx.boxAccountId ||
      row.ctx.boxRunNonce !== ctx.boxRunNonce ||
      row.ctx.boxLeaseEpoch !== ctx.boxLeaseEpoch ||
      row.ctx.boxSessionId !== ctx.boxSessionId ||
      row.ctx.boxTurnKey !== ctx.boxTurnKey ||
      row.ctx.model !== ctx.model ||
      (row.ctx.boxUpstreamModel !== undefined && row.ctx.boxUpstreamModel !== recoveryUpstream)
    ) {
      return {
        ok: false,
        reason:
          row?.ctx?.model !== undefined && row.ctx.model !== ctx.model
            ? 'BOX_RECOVERY_MODEL_UNMAPPED'
            : 'BOX_RECOVERY_CHAIN_INVALID',
      }
    }
    rows.push(row)
    const owner: unknown = row.ctx.boxOwnerRequestId
    if (owner === undefined) cursor = null
    else if (typeof owner === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(owner)) cursor = owner
    else return { ok: false, reason: 'BOX_RECOVERY_CHAIN_INVALID' }
  }
  const root = rows[rows.length - 1]!
  if (root.ctx.boxLaunchPermit !== true) {
    return { ok: false, reason: 'BOX_RECOVERY_ROOT_PERMIT_MISSING' }
  }
  const roundNo =
    ctx.boxRoundNo === undefined ? (rows.length === 1 ? 1 : Number.NaN) : ctx.boxRoundNo
  if (
    !Number.isSafeInteger(roundNo) ||
    Number(roundNo) < 1 ||
    Number(roundNo) > BOX_TOOL_MAX_ROUNDS ||
    rows.length !== Number(roundNo)
  ) {
    return { ok: false, reason: 'BOX_RECOVERY_CHAIN_INVALID' }
  }
  const spoolOffset = Number(roundNo) === 1 ? 0 : ctx.boxResumeSpoolOffset
  if (
    !Number.isSafeInteger(spoolOffset) ||
    Number(spoolOffset) < 0 ||
    Number(spoolOffset) > BOX_TOOL_SPOOL_MAX_BYTES ||
    (Number(roundNo) === 1 && spoolOffset !== 0) ||
    (Number(roundNo) > 1 && Number(spoolOffset) < 1)
  ) {
    return { ok: false, reason: 'BOX_RECOVERY_EVIDENCE_MISSING' }
  }
  let resultHashes: BoxDetachedUnknownRecovery['resultHashes'] = null
  if (Number(roundNo) > 1) {
    const parent = rows[1]!
    const parsed = parseRecoveryResultHashes(parent.ctx.boxResumeResultHashes)
    if (!parsed) return { ok: false, reason: 'BOX_RECOVERY_PARENT_HASHES_MISSING' }
    resultHashes = parsed
  }
  for (let index = 1; index < rows.length; index++) {
    const child = rows[index - 1]!
    const parent = rows[index]!
    const handoff = parseBoxStoredToolHandoff(parent.ctx.boxToolHandoff)
    if (
      !handoff ||
      handoff.roundNo !== Number(roundNo) - index ||
      handoff.catalogHash !== ctx.boxCatalogHash ||
      handoff.detachedRunnerHash !== ctx.boxDetachedRunnerHash
    ) {
      return { ok: false, reason: 'BOX_RECOVERY_CHAIN_INVALID' }
    }
    if (
      parent.ctx.boxResumeRequestId !== child.request_id ||
      typeof parent.ctx.boxResumeRevision !== 'string' ||
      typeof child.ctx.boxParentResumeRevision !== 'string' ||
      parent.ctx.boxResumeRevision !== child.ctx.boxParentResumeRevision
    ) {
      return { ok: false, reason: 'BOX_RECOVERY_REVISION_MISMATCH' }
    }
  }
  return {
    ok: true,
    evidence: {
      requestId: leaf.request_id,
      uid: input.uid,
      accountId: input.accountId,
      runNonce: input.runNonce,
      leaseEpoch: input.leaseEpoch,
      sessionId: ctx.boxSessionId as string,
      turnKey: ctx.boxTurnKey as string,
      model: ctx.model,
      upstreamModel: recoveryUpstream,
      roundNo: Number(roundNo),
      spoolOffset: Number(spoolOffset),
      catalogHash: ctx.boxCatalogHash as string,
      detachedRunnerHash: ctx.boxDetachedRunnerHash as string,
      rootRequestId: root.request_id,
      rootLaunchPermit: true,
      resultHashes,
      ...recoveryProgress(
        rows,
        Number(roundNo),
        Number(spoolOffset),
        ctx.boxCatalogHash,
        ctx.boxDetachedRunnerHash,
      ),
    },
  }
}

/** Same-identity reread after a lost CAS. Not a second admission.
 * request_finalize_journal.state is settlement, not the Box terminal. */
export async function readBoxRecoveryWinner(
  pool: BoxJournalPool,
  input: Pick<
    BoxDetachedUnknownRecovery,
    | 'requestId'
    | 'uid'
    | 'accountId'
    | 'runNonce'
    | 'leaseEpoch'
    | 'sessionId'
    | 'turnKey'
    | 'model'
    | 'roundNo'
  >,
): Promise<BoxRecoveryWinner | null> {
  const found = await pool.query<{ state: string; ctx: Record<string, unknown> }>(
    `SELECT state,ctx FROM request_finalize_journal
      WHERE request_id=$1 AND user_id=$2`,
    [input.requestId, input.uid.toString()],
  )
  const row = found.rows[0]
  if (
    found.rowCount !== 1 ||
    !row?.ctx ||
    row.ctx.boxAccountId !== input.accountId.toString() ||
    row.ctx.boxRunNonce !== input.runNonce ||
    row.ctx.boxLeaseEpoch !== input.leaseEpoch ||
    row.ctx.boxSessionId !== input.sessionId ||
    row.ctx.boxTurnKey !== input.turnKey ||
    row.ctx.model !== input.model ||
    !isBoxApiModel(input.model) ||
    row.ctx.boxInvocationRecovery !== 'v1' ||
    row.ctx.boxInvocationMode !== 'detached_tool'
  ) {
    return null
  }
  const storedRound = row.ctx.boxRoundNo === undefined ? 1 : row.ctx.boxRoundNo
  if (storedRound !== input.roundNo) return null
  let proofReason: string | null = null
  if (row.ctx.boxTerminalProof !== undefined) {
    try {
      proofReason = parseBoxTerminalProof(`${JSON.stringify(row.ctx.boxTerminalProof)}\n`, {
        runNonce: input.runNonce,
        leaseEpoch: input.leaseEpoch,
      }).reason
    } catch {
      proofReason = null
    }
  }
  const boxState = typeof row.ctx.boxState === 'string' ? row.ctx.boxState : ''
  return { state: row.state, boxState, proofReason }
}

/** After a durable user stop, locate the one current HTTP leaf. */
export async function getBoxCancelLeaf(
  pool: BoxJournalPool,
  input: Pick<BoxJournalAdmission, 'uid' | 'accountId' | 'runNonce' | 'leaseEpoch'>,
): Promise<BoxStoppedFailureProbeCandidate> {
  if (
    input.uid <= 0n ||
    input.accountId <= 0n ||
    !/^[a-f0-9]{24}$/.test(input.runNonce) ||
    !/^[a-f0-9]{32}$/.test(input.leaseEpoch)
  ) {
    throw new BoxDurableJournalError('BOX_CANCEL_IDENTITY_INVALID')
  }
  const found = await selectCancelLeafRow(pool, input)
  const row = found.row
  const ctx = row?.ctx
  if (
    found.rowCount !== 1 ||
    !row ||
    !ctx ||
    !/^[A-Za-z0-9_-]{1,64}$/.test(row.request_id) ||
    typeof ctx.boxAccountId !== 'string' ||
    typeof ctx.boxRunNonce !== 'string' ||
    typeof ctx.boxLeaseEpoch !== 'string' ||
    !validCancelIntent(ctx.boxCancelIntent) ||
    (ctx.boxOwnerRequestId !== undefined &&
      (typeof ctx.boxOwnerRequestId !== 'string' ||
        !/^[A-Za-z0-9_-]{1,64}$/.test(ctx.boxOwnerRequestId)))
  ) {
    throw new BoxDurableJournalError('BOX_CANCEL_LEAF_UNKNOWN')
  }
  const cliCwd = nativeKeeperCwd(ctx, input.runNonce)
  return {
    requestId: row.request_id,
    uid: input.uid,
    accountId: input.accountId,
    runNonce: input.runNonce,
    leaseEpoch: input.leaseEpoch,
    linked: ctx.boxOwnerRequestId !== undefined,
    ...(cliCwd ? { cliCwd } : {}),
  }
}

/** Resolve a stop only from the currently authenticated user container's active turn. */
export async function findBoxCancelableRun(
  pool: BoxJournalPool,
  input: { uid: bigint; containerId: bigint; sessionId: string; turnKey: string },
): Promise<
  Pick<BoxJournalAdmission, 'requestId' | 'uid' | 'accountId' | 'runNonce' | 'leaseEpoch'>
> {
  if (
    input.uid <= 0n ||
    input.containerId <= 0n ||
    !/^[A-Za-z0-9._:-]{1,256}$/.test(input.sessionId) ||
    !/^[a-f0-9]{64}$/.test(input.turnKey)
  ) {
    throw new BoxDurableJournalError('BOX_CANCEL_IDENTITY_INVALID')
  }
  const found = await selectCancelableRunRow(pool, input)
  const row = found.row
  const ctx = row?.ctx
  if (
    found.rowCount !== 1 ||
    !row ||
    !ctx ||
    !/^[A-Za-z0-9_-]{1,64}$/.test(row.request_id) ||
    typeof ctx.boxAccountId !== 'string' ||
    !/^[1-9][0-9]{0,19}$/.test(ctx.boxAccountId) ||
    typeof ctx.boxRunNonce !== 'string' ||
    !/^[a-f0-9]{24}$/.test(ctx.boxRunNonce) ||
    typeof ctx.boxLeaseEpoch !== 'string' ||
    !/^[a-f0-9]{32}$/.test(ctx.boxLeaseEpoch)
  ) {
    throw new BoxDurableJournalError('BOX_CANCEL_RUN_UNKNOWN')
  }
  return {
    requestId: row.request_id,
    uid: input.uid,
    accountId: BigInt(ctx.boxAccountId),
    runNonce: ctx.boxRunNonce,
    leaseEpoch: ctx.boxLeaseEpoch,
  }
}

/** Read-only chain projection for idle. Does not settle, stop, or touch a remote run. */
export async function readBoxIdleProof(
  pool: BoxJournalPool,
  input: { uid: bigint; containerId: bigint; sessionId: string; turnKey: string },
  readCapsule?: (pointer: BoxReplayMessagePointer) => Promise<unknown>,
): Promise<BoxIdleProof> {
  if (
    input.uid <= 0n ||
    input.containerId <= 0n ||
    !/^[A-Za-z0-9._:-]{1,256}$/.test(input.sessionId) ||
    !/^[a-f0-9]{64}$/.test(input.turnKey)
  ) {
    throw new BoxDurableJournalError('BOX_CANCEL_IDENTITY_INVALID')
  }
  const client = await pool.connect()
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    const idleRow = (row: BoxIdleQueryRow): IdleChainRow => ({
      requestId: row.request_id,
      state: row.state,
      ctx: row.ctx,
      finalCredits: row.final_credits,
      failureCode: row.failure_code,
    })
    const foundRows = await selectIdleProofTurnRows(client, {
      uid: input.uid,
      containerId: input.containerId,
      sessionId: input.sessionId,
      turnKey: input.turnKey,
      retiredRolloverSql: retiredToolRolloverSql('current_row'),
      supersededUnsentSql: supersededUnsentResumeSql('current_row'),
    })
    const openRows = await selectIdleProofOpenRows(client, {
      uid: input.uid,
      containerId: input.containerId,
      sessionId: input.sessionId,
    })
    // OCV5-313: a run closed as expired_unproven stops holding the session,
    // but only as a whole, structurally valid chain.
    const expiredRows = await selectIdleProofExpiredRows(client, {
      uid: input.uid,
      containerId: input.containerId,
      sessionId: input.sessionId,
      expiredState: BOX_EXPIRED_UNPROVEN_STATE,
    })
    await client.query('COMMIT')
    const released = validExpiredChainIds(expiredRows.map(idleRow))
    const rows: IdleChainRow[] = foundRows.map(idleRow)
    const proof = projectBoxIdleChain({
      sessionId: input.sessionId,
      turnKey: input.turnKey,
      rows,
      otherOpenRequestIds: openRows.map((row) => row.request_id).filter((id) => !released.has(id)),
    })
    if (!readCapsule) return proof
    if (proof.status === 'terminal') {
      const leaf = foundRows.find((row) => row.request_id === proof.requestId)
      return withVerifiedCapsule(proof, leaf?.ctx.boxReplayMessage, readCapsule)
    }
    if (proof.status !== 'terminal_set') return proof
    for (const id of idleSetLeafIds(rows, proof.requestIds)) {
      const row = rows.find((item) => item.requestId === id)
      const parsed = parseBoxReplayMessagePointer(row?.ctx.boxReplayMessage)
      if (!parsed) return { status: 'pending', reason: 'capsule' }
      try {
        if (!capsuleSummaryText(await readCapsule(parsed))) {
          return { status: 'pending', reason: 'capsule' }
        }
      } catch {
        return { status: 'pending', reason: 'capsule' }
      }
    }
    return proof
  } catch (error) {
    await rollbackQuietly(client)
    throw error
  } finally {
    client.release()
  }
}
