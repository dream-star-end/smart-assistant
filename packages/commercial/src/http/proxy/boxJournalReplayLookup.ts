/** Read-only replay/failure lookup and detached text-unknown candidate discovery. */
import {
  type BoxApiUpstreamModelId,
  isBoxApiModelPair,
  isBoxApiUpstreamModel,
} from '@openclaude/protocol'
import {
  selectTextUnknownCandidateRows,
  updateClaimTextUnknownCandidate,
} from '../../billing/boxBillingStore.js'
import type { BoxCallFingerprint } from './boxCallFingerprint.js'
import {
  ACTIVE,
  type BoxJournalPool,
  type BoxRemoteCleanupCandidate,
  UUID_V4,
  matchingReplayPointer,
  rollbackQuietly,
} from './boxDurableJournalTypes.js'
import type { BoxFirstFailure } from './boxFailureEvidence.js'
import {
  type BoxFailureLookupInput,
  assertBoxFailureTerminal,
  requireBoxFirstFailure,
  selectBoxReadOnlyCandidate,
} from './boxJournalFailure.js'
import { BoxDurableJournalError, type BoxReplayIdentity, lock } from './boxJournalPrimitives.js'
import {
  type AuthorityProjection,
  type PreparedConsumption,
  PreparedConsumptionError,
  type PreparedContinuation,
  authorityFromJournalCtx,
  consumePrepared,
  trustedIdentitiesBind,
} from './boxPreparedContinuation.js'
import { parseBoxStoredToolHandoff } from './boxStoredToolHandoff.js'
import { type BoxTerminalProof, parseBoxTerminalProof } from './boxTerminalProof.js'
import { BOX_TOOL_MAX_ROUNDS, BOX_TOOL_SPOOL_MAX_BYTES } from './boxToolCapacity.js'
import { projectRootCliSession } from './boxToolProgress.js'
import type { ProxyBody } from './shared.js'

/** Both lookups consume the same prepared identity and verify the same full
 * owner chain. Only the candidate predicate and returned safe evidence vary. */
export async function findBoxReadOnlyIdentity(
  pool: BoxJournalPool,
  input: BoxFailureLookupInput,
  includeFailure: boolean,
): Promise<(BoxReplayIdentity & { firstFailure?: BoxFirstFailure }) | null> {
  const stream = (input.canonicalBody as { stream?: boolean }).stream
  if (
    input.uid <= 0n ||
    input.canonicalBody.model !== input.canonicalModel ||
    (stream !== true && stream !== false)
  ) {
    throw new BoxDurableJournalError('BOX_REPLAY_IDENTITY_INVALID')
  }
  let view: PreparedConsumption
  let fingerprint: BoxCallFingerprint
  let key: string
  try {
    view = consumePrepared({
      uid: input.uid,
      canonicalModel: input.canonicalModel,
      canonicalBody: input.canonicalBody,
      prepared: input.prepared,
      trustedAuthority: input.trustedAuthority,
      allowPrepareOnce: input.prepared === undefined,
      replayAlias: true,
    })
    fingerprint = view.fingerprint
    key = stream === false ? view.fallbackAlias : fingerprint.replayFingerprint
  } catch (error) {
    if (
      error instanceof PreparedConsumptionError &&
      (error.code === 'BOX_AUTHORITY_MALFORMED' ||
        error.code === 'BOX_AUTHORITY_REJECTED' ||
        error.code === 'BOX_PREPARED_STALE')
    ) {
      throw new BoxDurableJournalError(error.code)
    }
    throw new BoxDurableJournalError('BOX_REPLAY_IDENTITY_INVALID')
  }
  const client = await pool.connect()
  let committed = false
  try {
    await client.query('BEGIN')
    await lock(client, [`box:session:${input.uid}:${fingerprint.sessionId}`])
    type Row = { request_id: string; ctx: Record<string, unknown> }
    const candidate = await selectBoxReadOnlyCandidate(
      client,
      {
        uid: input.uid,
        canonicalModel: input.canonicalModel,
        fingerprint,
        stream,
        key,
        includeFailure,
        legacyUnsigned: view.prepared.authority.kind === 'legacy_unsigned',
      },
      BoxDurableJournalError,
    )
    if (!candidate) {
      await client.query('COMMIT')
      committed = true
      return null
    }
    const { row: matched, failureOnly } = candidate
    const original = matched.ctx
    const firstFailure = failureOnly
      ? requireBoxFirstFailure(original.boxFirstFailure, BoxDurableJournalError)
      : null
    const accountId = original.boxAccountId
    const runNonce = original.boxRunNonce
    const leaseEpoch = original.boxLeaseEpoch
    const mode = original.boxInvocationMode
    const roundNo = original.boxRoundNo ?? 1
    const spoolOffset = original.boxResumeSpoolOffset ?? 0
    const detachedRunnerHash = original.boxDetachedRunnerHash
    const catalogHash = original.boxCatalogHash
    const upstreamModel = original.boxUpstreamModel
    let resultHashes: BoxReplayIdentity['resultHashes']
    const messagePointer =
      original.boxReplayMessage === undefined
        ? undefined
        : matchingReplayPointer(original.boxReplayMessage, {
            uid: input.uid,
            requestId: matched.request_id,
            runNonce: String(runNonce),
            leaseEpoch: String(leaseEpoch),
            roundNo: Number(roundNo),
          })
    if (
      original.boxInvocationRecovery !== 'v1' ||
      typeof accountId !== 'string' ||
      !/^[1-9][0-9]{0,19}$/.test(accountId) ||
      typeof runNonce !== 'string' ||
      !/^[a-f0-9]{24}$/.test(runNonce) ||
      typeof leaseEpoch !== 'string' ||
      !/^[a-f0-9]{32}$/.test(leaseEpoch) ||
      (mode !== 'text' && mode !== 'detached_tool') ||
      !Number.isSafeInteger(roundNo) ||
      Number(roundNo) < 1 ||
      Number(roundNo) > BOX_TOOL_MAX_ROUNDS ||
      !Number.isSafeInteger(spoolOffset) ||
      Number(spoolOffset) < 0 ||
      Number(spoolOffset) > BOX_TOOL_SPOOL_MAX_BYTES ||
      (original.boxReplayMessage !== undefined && !messagePointer) ||
      (detachedRunnerHash !== undefined &&
        (typeof detachedRunnerHash !== 'string' || !/^[a-f0-9]{64}$/.test(detachedRunnerHash))) ||
      (catalogHash !== undefined &&
        (typeof catalogHash !== 'string' || !/^[a-f0-9]{64}$/.test(catalogHash))) ||
      (mode === 'detached_tool' && Number(roundNo) > 1 && (!detachedRunnerHash || !catalogHash)) ||
      (mode === 'text' &&
        (detachedRunnerHash !== undefined || original.boxLaunchPermit !== undefined) &&
        !isBoxApiModelPair(original.model, upstreamModel)) ||
      ![...ACTIVE, 'terminal', 'failed_stopped', 'prestart_stopped'].includes(
        String(original.boxState),
      )
    ) {
      throw new BoxDurableJournalError('BOX_REPLAY_EVIDENCE_INVALID')
    }
    if (failureOnly) {
      assertBoxFailureTerminal(original, { runNonce, leaseEpoch }, BoxDurableJournalError)
    }
    let row = matched
    const seen = new Set<string>()
    let priorToolUses: BoxReplayIdentity['priorToolUses']
    let priorRejectedToolUses: BoxReplayIdentity['priorRejectedToolUses']
    const descendantSessions: unknown[] = []
    for (let hop = 0; hop < BOX_TOOL_MAX_ROUNDS; hop++) {
      if (
        seen.has(row.request_id) ||
        row.ctx.boxInvocationRecovery !== 'v1' ||
        row.ctx.boxInvocationMode !== mode ||
        row.ctx.boxAccountId !== accountId ||
        row.ctx.boxRunNonce !== runNonce ||
        row.ctx.boxLeaseEpoch !== leaseEpoch ||
        row.ctx.boxSessionId !== fingerprint.sessionId ||
        row.ctx.boxTurnKey !== fingerprint.turnKey ||
        row.ctx.model !== input.canonicalModel
      ) {
        throw new BoxDurableJournalError('BOX_REPLAY_EVIDENCE_INVALID')
      }
      const bound = trustedIdentitiesBind(
        {
          uid: view.prepared.uid,
          sessionId: fingerprint.sessionId,
          canonicalModel: view.prepared.canonicalModel,
          turnKey: fingerprint.turnKey,
          authority: view.prepared.authority,
        },
        {
          uid: input.uid,
          sessionId: String(row.ctx.boxSessionId ?? ''),
          canonicalModel: String(row.ctx.model ?? ''),
          turnKey: String(row.ctx.boxTurnKey ?? ''),
          authority: authorityFromJournalCtx(row.ctx),
        },
      )
      if (!bound.ok) throw new BoxDurableJournalError(bound.code)
      seen.add(row.request_id)
      const owner = row.ctx.boxOwnerRequestId
      if (owner === undefined) {
        // sast-ignore: SEC-SAST-UNBOUNDED-LOOP-AWAIT -- terminal commit returns immediately out of parent-chain loop
        await client.query('COMMIT')
        committed = true
        const nativeSessionId = projectRootCliSession(
          row.ctx.boxNativeSessionId,
          descendantSessions,
        )
        return {
          requestId: matched.request_id,
          rootRequestId: row.request_id,
          uid: input.uid,
          accountId: BigInt(accountId),
          runNonce,
          leaseEpoch,
          invocationMode: mode,
          state: original.boxState as string,
          roundNo: Number(roundNo),
          spoolOffset: Number(spoolOffset),
          rootLaunchPermit: row.ctx.boxLaunchPermit === true,
          ...(messagePointer ? { messagePointer } : {}),
          ...(detachedRunnerHash ? { detachedRunnerHash } : {}),
          ...(catalogHash ? { catalogHash } : {}),
          ...(typeof upstreamModel === 'string' ? { upstreamModel } : {}),
          ...(resultHashes ? { resultHashes } : {}),
          ...(priorToolUses ? { priorToolUses } : {}),
          ...(priorRejectedToolUses ? { priorRejectedToolUses } : {}),
          ...(nativeSessionId ? { nativeSessionId } : {}),
          ...(firstFailure ? { firstFailure } : {}),
        }
      }
      if (Object.hasOwn(row.ctx, 'boxNativeSessionId')) {
        descendantSessions.push(row.ctx.boxNativeSessionId)
      }
      if (typeof owner !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(owner)) {
        throw new BoxDurableJournalError('BOX_REPLAY_EVIDENCE_INVALID')
      }
      // sast-ignore: SEC-SAST-UNBOUNDED-LOOP-AWAIT -- sequential parent-chain walk (next owner id comes from child ctx)
      const parent = await client.query<Row>(
        'SELECT request_id,ctx FROM request_finalize_journal WHERE request_id=$1 AND user_id=$2',
        [owner, input.uid.toString()],
      )
      if (parent.rowCount !== 1 || !parent.rows[0]) {
        throw new BoxDurableJournalError('BOX_REPLAY_EVIDENCE_INVALID')
      }
      if (hop === 0) {
        const parentCtx = parent.rows[0].ctx
        const raw = parentCtx.boxResumeResultHashes
        if (
          parentCtx.boxResumeRequestId !== matched.request_id ||
          parentCtx.boxResumeRevision !== original.boxParentResumeRevision ||
          !Array.isArray(raw) ||
          raw.length < 1 ||
          raw.length > 32 ||
          Array.from({ length: raw.length }, (_, i) => i).some((i) => !Object.hasOwn(raw, i)) ||
          raw.some(
            (item) =>
              !item ||
              typeof item !== 'object' ||
              Array.isArray(item) ||
              Object.keys(item).sort().join(',') !== 'contentHash,isError,modelToolUseId' ||
              typeof item.modelToolUseId !== 'string' ||
              !/^toolu_[A-Za-z0-9_-]{1,120}$/.test(item.modelToolUseId) ||
              typeof item.contentHash !== 'string' ||
              !/^[a-f0-9]{64}$/.test(item.contentHash) ||
              typeof item.isError !== 'boolean',
          ) ||
          new Set(raw.map((item) => item.modelToolUseId)).size !== raw.length
        ) {
          throw new BoxDurableJournalError('BOX_REPLAY_EVIDENCE_INVALID')
        }
        resultHashes = raw.map((item) => ({
          modelToolUseId: item.modelToolUseId,
          contentHash: item.contentHash,
          isError: item.isError,
        }))
        if (
          mode === 'detached_tool' &&
          Number(roundNo) > 1 &&
          typeof catalogHash === 'string' &&
          typeof detachedRunnerHash === 'string'
        ) {
          const stored = parseBoxStoredToolHandoff(parentCtx.boxToolHandoff)
          if (
            stored &&
            stored.catalogHash === catalogHash &&
            stored.detachedRunnerHash === detachedRunnerHash &&
            stored.roundNo + 1 === Number(roundNo) &&
            stored.spoolOffset === Number(spoolOffset)
          ) {
            priorToolUses = stored.toolUses
            priorRejectedToolUses = stored.rejectedToolUses
          }
        }
      }
      row = parent.rows[0]
    }
    throw new BoxDurableJournalError('BOX_REPLAY_EVIDENCE_INVALID')
  } finally {
    if (!committed) await rollbackQuietly(client)
    client.release()
  }
}

/** A non-streaming fallback may explain an already settled failure, never
 * resurrect it. Deliberately separate from admission / replay exclusions. */
export async function findBoxSettledFailure(
  pool: BoxJournalPool,
  input: {
    uid: bigint
    canonicalModel: string
    canonicalBody: ProxyBody
    trustedAuthority?: AuthorityProjection
    prepared?: PreparedContinuation
  },
): Promise<BoxRemoteCleanupCandidate | null> {
  if ((input.canonicalBody as { stream?: boolean }).stream !== false) return null
  if (input.uid <= 0n || input.canonicalBody.model !== input.canonicalModel) {
    throw new BoxDurableJournalError('BOX_REPLAY_IDENTITY_INVALID')
  }
  let view: PreparedConsumption
  try {
    view = consumePrepared({
      ...input,
      allowPrepareOnce: input.prepared === undefined,
      replayAlias: true,
    })
  } catch (error) {
    if (
      error instanceof PreparedConsumptionError &&
      ['BOX_AUTHORITY_MALFORMED', 'BOX_AUTHORITY_REJECTED', 'BOX_PREPARED_STALE'].includes(
        error.code,
      )
    ) {
      throw new BoxDurableJournalError(error.code)
    }
    throw new BoxDurableJournalError('BOX_REPLAY_IDENTITY_INVALID')
  }
  const fp = view.fingerprint
  const invalid = (): never => {
    throw new BoxDurableJournalError('BOX_REPLAY_EVIDENCE_INVALID')
  }
  const client = await pool.connect()
  let committed = false
  try {
    await client.query('BEGIN')
    await lock(client, [`box:session:${input.uid}:${fp.sessionId}`])
    type Row = { request_id: string; state: string; ctx: Record<string, unknown> }
    const found = await client.query<Row>(
      `SELECT request_id,state,ctx FROM request_finalize_journal
        WHERE user_id=$1 AND ctx->>'boxSessionId'=$2 AND ctx->>'boxTurnKey'=$3
          AND ctx->>'model'=$4 AND ctx->>'boxFallbackAlias'=$5 LIMIT 2`,
      [input.uid.toString(), fp.sessionId, fp.turnKey, input.canonicalModel, view.fallbackAlias],
    )
    if (found.rows.length > 1) throw new BoxDurableJournalError('BOX_CALL_AMBIGUOUS')
    const leaf = found.rows[0]
    if (
      !leaf ||
      leaf.state !== 'aborted' ||
      leaf.ctx.boxState !== 'failed_stopped' ||
      Object.hasOwn(leaf.ctx, 'boxReplayMessage')
    ) {
      await client.query('COMMIT')
      committed = true
      return null
    }
    const basis = leaf.ctx
    const accountId = basis.boxAccountId
    const runNonce = basis.boxRunNonce
    const leaseEpoch = basis.boxLeaseEpoch
    const mode = basis.boxInvocationMode
    const round = basis.boxRoundNo ?? 1
    if (
      typeof accountId !== 'string' ||
      !/^[1-9][0-9]{0,19}$/.test(accountId) ||
      typeof runNonce !== 'string' ||
      !/^[a-f0-9]{24}$/.test(runNonce) ||
      typeof leaseEpoch !== 'string' ||
      !/^[a-f0-9]{32}$/.test(leaseEpoch) ||
      (mode !== 'text' && mode !== 'detached_tool') ||
      !Number.isSafeInteger(round) ||
      Number(round) < 1 ||
      Number(round) > BOX_TOOL_MAX_ROUNDS ||
      (mode === 'text' && round !== 1) ||
      (Number(round) > 1 &&
        (typeof basis.boxCatalogHash !== 'string' ||
          !/^[a-f0-9]{64}$/.test(basis.boxCatalogHash) ||
          typeof basis.boxDetachedRunnerHash !== 'string' ||
          !/^[a-f0-9]{64}$/.test(basis.boxDetachedRunnerHash))) ||
      Object.hasOwn(basis, 'boxToolHandoff') ||
      Object.hasOwn(basis, 'boxResumeRequestId')
    ) {
      invalid()
    }
    let proof: BoxTerminalProof
    try {
      proof = parseBoxTerminalProof(`${JSON.stringify(basis.boxTerminalProof)}\n`, {
        runNonce: runNonce as string,
        leaseEpoch: leaseEpoch as string,
      })
    } catch {
      return invalid()
    }
    if ((proof.reason === 'worker_complete') !== (basis.boxStopOutcome === 'rejected_stream')) {
      invalid()
    }
    const rows: Row[] = []
    const seen = new Set<string>()
    let row: Row | undefined = leaf
    while (row) {
      const ctx = row.ctx
      if (
        rows.length >= BOX_TOOL_MAX_ROUNDS ||
        seen.has(row.request_id) ||
        !/^[A-Za-z0-9_-]{1,64}$/.test(row.request_id) ||
        ctx.boxInvocationRecovery !== 'v1' ||
        ctx.boxInvocationMode !== mode ||
        ctx.boxAccountId !== accountId ||
        ctx.boxRunNonce !== runNonce ||
        ctx.boxLeaseEpoch !== leaseEpoch ||
        ctx.boxSessionId !== fp.sessionId ||
        ctx.boxTurnKey !== fp.turnKey ||
        ctx.model !== input.canonicalModel ||
        (ctx.boxUpstreamModel !== undefined && !isBoxApiModelPair(ctx.model, ctx.boxUpstreamModel))
      ) {
        invalid()
      }
      const bound = trustedIdentitiesBind(
        {
          uid: view.prepared.uid,
          sessionId: fp.sessionId,
          canonicalModel: view.prepared.canonicalModel,
          turnKey: fp.turnKey,
          authority: view.prepared.authority,
        },
        {
          uid: input.uid,
          sessionId: String(ctx.boxSessionId),
          canonicalModel: String(ctx.model),
          turnKey: String(ctx.boxTurnKey),
          authority: authorityFromJournalCtx(ctx),
        },
      )
      if (!bound.ok) throw new BoxDurableJournalError(bound.code)
      seen.add(row.request_id)
      rows.push(row)
      const child = rows[rows.length - 2]
      if (child) {
        const handoff = parseBoxStoredToolHandoff(ctx.boxToolHandoff)
        const hashes = ctx.boxResumeResultHashes
        if (
          !Array.isArray(hashes) ||
          hashes.length < 1 ||
          hashes.length > 32 ||
          hashes.some(
            (item) =>
              !item ||
              typeof item !== 'object' ||
              Array.isArray(item) ||
              Object.keys(item).sort().join(',') !== 'contentHash,isError,modelToolUseId' ||
              typeof item.modelToolUseId !== 'string' ||
              !/^toolu_[A-Za-z0-9_-]{1,120}$/.test(item.modelToolUseId) ||
              typeof item.contentHash !== 'string' ||
              !/^[a-f0-9]{64}$/.test(item.contentHash) ||
              typeof item.isError !== 'boolean',
          ) ||
          new Set(hashes.map((item) => item.modelToolUseId)).size !== hashes.length
        ) {
          invalid()
        }
        if (
          !handoff ||
          handoff.roundNo !== Number(round) - rows.length + 1 ||
          handoff.catalogHash !== basis.boxCatalogHash ||
          handoff.detachedRunnerHash !== basis.boxDetachedRunnerHash ||
          !['inflight', 'finalizing', 'committed'].includes(row.state) ||
          ctx.boxState !== 'failed_stopped' ||
          ctx.boxResumeRequestId !== child.request_id ||
          typeof ctx.boxResumeRevision !== 'string' ||
          !UUID_V4.test(ctx.boxResumeRevision) ||
          ctx.boxResumeRevision !== child.ctx.boxParentResumeRevision
        ) {
          invalid()
        }
      }
      const owner: unknown = ctx.boxOwnerRequestId
      if (owner === undefined) break
      if (typeof owner !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(owner)) invalid()
      // sast-ignore: SEC-SAST-UNBOUNDED-LOOP-AWAIT -- sequential parent-chain walk (next owner id comes from child ctx)
      const parent = await client.query<Row>(
        'SELECT request_id,state,ctx FROM request_finalize_journal WHERE request_id=$1 AND user_id=$2',
        [owner, input.uid.toString()],
      )
      if (parent.rowCount !== 1) invalid()
      row = parent.rows[0]
    }
    if (rows.length !== round) invalid()
    await client.query('COMMIT')
    committed = true
    return {
      uid: input.uid,
      requestId: leaf.request_id,
      accountId: BigInt(accountId as string),
      runNonce: runNonce as string,
      leaseEpoch: leaseEpoch as string,
      proof,
    }
  } finally {
    if (!committed) await rollbackQuietly(client)
    client.release()
  }
}

/** Background takeover of only armed, unknown detached text. */
export async function listBoxTextUnknownCandidates(
  pool: BoxJournalPool,
  limit = 10,
): Promise<BoxReplayIdentity[]> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20) {
    throw new BoxDurableJournalError('BOX_TEXT_OBSERVER_LIMIT_INVALID')
  }
  const found = await selectTextUnknownCandidateRows(pool, limit)
  return found.flatMap((row): BoxReplayIdentity[] => {
    const ctx = row.ctx
    if (
      !/^[A-Za-z0-9_-]{1,64}$/.test(row.request_id) ||
      !/^[1-9][0-9]{0,19}$/.test(row.user_id) ||
      !ctx ||
      typeof ctx.boxAccountId !== 'string' ||
      typeof ctx.boxRunNonce !== 'string' ||
      typeof ctx.boxLeaseEpoch !== 'string' ||
      typeof ctx.boxDetachedRunnerHash !== 'string' ||
      !isBoxApiModelPair(ctx.model, ctx.boxUpstreamModel)
    ) {
      return []
    }
    return [
      {
        requestId: row.request_id,
        rootRequestId: row.request_id,
        uid: BigInt(row.user_id),
        accountId: BigInt(ctx.boxAccountId),
        runNonce: ctx.boxRunNonce,
        leaseEpoch: ctx.boxLeaseEpoch,
        invocationMode: 'text',
        state: 'unknown',
        roundNo: 1,
        spoolOffset: 0,
        rootLaunchPermit: true,
        detachedRunnerHash: ctx.boxDetachedRunnerHash,
        upstreamModel: ctx.boxUpstreamModel as BoxApiUpstreamModelId,
      },
    ]
  })
}

export async function claimBoxTextUnknownCandidate(
  pool: BoxJournalPool,
  input: BoxReplayIdentity,
): Promise<boolean> {
  if (
    input.invocationMode !== 'text' ||
    input.state !== 'unknown' ||
    !input.rootLaunchPermit ||
    input.requestId !== input.rootRequestId ||
    input.roundNo !== 1 ||
    input.uid <= 0n ||
    input.accountId <= 0n ||
    !/^[A-Za-z0-9_-]{1,64}$/.test(input.requestId) ||
    !/^[a-f0-9]{24}$/.test(input.runNonce) ||
    !/^[a-f0-9]{32}$/.test(input.leaseEpoch) ||
    typeof input.detachedRunnerHash !== 'string' ||
    !/^[a-f0-9]{64}$/.test(input.detachedRunnerHash) ||
    !isBoxApiUpstreamModel(input.upstreamModel)
  ) {
    throw new BoxDurableJournalError('BOX_TEXT_OBSERVER_IDENTITY_INVALID')
  }
  return updateClaimTextUnknownCandidate(pool, {
    requestId: input.requestId,
    uid: input.uid,
    accountId: input.accountId,
    runNonce: input.runNonce,
    leaseEpoch: input.leaseEpoch,
    detachedRunnerHash: input.detachedRunnerHash,
    upstreamModel: input.upstreamModel,
  })
}
