/** Native cache lookup/attach/GC, prelaunch recovery discovery/claim, and remote cleanup lifecycle. */
import { isDeepStrictEqual } from 'node:util'
import {
  selectNativeCandidateRow,
  selectNativeGcCandidateRows,
  selectNativeTranscriptSourceRows,
  selectPrelaunchCleanupDoneRow,
  selectPrelaunchRecoveryCandidateRows,
  selectRemoteCleanedAlreadyExists,
  selectRemoteCleanupCandidateRows,
  selectRemoteCleanupDoneRow,
  selectRemoteCleanupStatusRow,
  updateAttachNativePointer,
  updateClaimNativeGc,
  updateClaimPrelaunchRecovery,
  updateClaimRemoteCleanup,
  updateFinishNativeGc,
  updateMarkRemoteCleaned,
  updateQuarantinePrelaunchRecovery,
  updateQuarantineRemoteCleanup,
} from '../../billing/boxBillingStore.js'
import {
  ACTIVE,
  type BoxJournalPool,
  type BoxNativeCandidate,
  type BoxNativeGcCandidate,
  type BoxPrelaunchRecoveryCandidate,
  type BoxRemoteCleanupCandidate,
  cleanupProofMatchesState,
  rollbackQuietly,
  validatePrelaunchReceipt,
} from './boxDurableJournalTypes.js'
import { BoxDurableJournalError, type BoxJournalAdmission, lock } from './boxJournalPrimitives.js'
import { type BoxNativePointer, parseBoxNativePointer } from './boxNativePointer.js'
import { type BoxPrelaunchReceipt, parseBoxPrelaunchBootstrap } from './boxPrelaunchControl.js'
import { type BoxTerminalProof, parseBoxTerminalProof } from './boxTerminalProof.js'

export async function findBoxNativeCandidate(
  pool: BoxJournalPool,
  input: { uid: bigint; sessionId: string; currentRequestId: string; canonicalModel: string },
): Promise<BoxNativeCandidate | null> {
  if (
    input.uid <= 0n ||
    !/^[A-Za-z0-9._:-]{1,256}$/.test(input.sessionId) ||
    !/^[A-Za-z0-9_-]{1,64}$/.test(input.currentRequestId) ||
    !/^(?:box-(?:api-)?)?claude-[a-z0-9-]{3,64}$/.test(input.canonicalModel)
  ) {
    return null
  }
  const found = await selectNativeCandidateRow(pool, input)
  const row = found.row
  if (
    found.rowCount !== 1 ||
    !row ||
    !row.ctx ||
    row.ctx.boxState !== 'terminal' ||
    row.ctx.boxNativeClaimRequestId !== undefined ||
    !/^[A-Za-z0-9_-]{1,64}$/.test(row.request_id)
  ) {
    return null
  }
  const pointer = parseBoxNativePointer(row.ctx.boxNativePointer)
  if (
    !pointer ||
    row.ctx.boxAccountId !== pointer.accountId ||
    row.ctx.boxSessionId !== input.sessionId ||
    row.ctx.model !== input.canonicalModel
  ) {
    return null
  }
  const proof = row.ctx.boxTerminalProof
  if (
    !proof ||
    typeof proof !== 'object' ||
    Array.isArray(proof) ||
    (proof as { reason?: unknown }).reason !== 'worker_complete'
  ) {
    return null
  }
  return { ownerRequestId: row.request_id, pointer }
}

/** OCV5-384: native transcripts Box runs of this session and model wrote, oldest first then newest. */
export async function findBoxNativeTranscriptSources(
  pool: BoxJournalPool,
  input: { uid: bigint; sessionId: string; currentRequestId: string; canonicalModel: string },
): Promise<{ cliCwd: string; nativeSessionId: string; cliVersion: string }[]> {
  if (
    input.uid <= 0n ||
    !/^[A-Za-z0-9._:-]{1,256}$/.test(input.sessionId) ||
    !/^[A-Za-z0-9_-]{1,64}$/.test(input.currentRequestId) ||
    !/^(?:box-api-|box-)?claude-[a-z0-9-]{3,64}$/.test(input.canonicalModel)
  ) {
    return []
  }
  const found = await selectNativeTranscriptSourceRows(pool, input)
  const out: { cliCwd: string; nativeSessionId: string; cliVersion: string }[] = []
  for (const row of found) {
    if (
      typeof row.cwd !== 'string' ||
      !/^\/tmp\/ocv5-289-run-[a-f0-9]{24}$/.test(row.cwd) ||
      typeof row.sid !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(row.sid) ||
      typeof row.version !== 'string' ||
      !/^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}$/.test(row.version) ||
      out.some((item) => item.nativeSessionId === row.sid)
    ) {
      continue
    }
    out.push({ cliCwd: row.cwd, nativeSessionId: row.sid, cliVersion: row.version })
  }
  return out
}

/** At most one latest expired pointer per native project. */
export async function listBoxNativeGcCandidates(
  pool: BoxJournalPool,
  limit = 10,
): Promise<BoxNativeGcCandidate[]> {
  const found = await selectNativeGcCandidateRows(
    pool,
    Math.max(1, Math.min(10, Number.isSafeInteger(limit) ? limit : 10)),
  )
  const out: BoxNativeGcCandidate[] = []
  for (const row of found) {
    const ctx = row.ctx
    const pointer = parseBoxNativePointer(ctx?.boxNativePointer, Date.now(), true)
    if (
      !pointer ||
      pointer.expiresAtMs > Date.now() ||
      typeof ctx.boxSessionId !== 'string' ||
      !/^[A-Za-z0-9._:-]{1,256}$/.test(ctx.boxSessionId) ||
      ctx.boxAccountId !== pointer.accountId ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(row.request_id)
    ) {
      continue
    }
    out.push({
      requestId: row.request_id,
      uid: BigInt(row.user_id),
      sessionId: ctx.boxSessionId,
      accountId: BigInt(pointer.accountId),
      pointer,
    })
  }
  return out
}

/** Same account/session locks as admit. All rows sharing the project are
 * re-read under row locks before a durable claim authorizes remote deletion. */
export async function claimBoxNativeGc(
  pool: BoxJournalPool,
  input: BoxNativeGcCandidate,
): Promise<boolean> {
  if (
    input.uid <= 0n ||
    input.accountId <= 0n ||
    !/^[A-Za-z0-9_-]{1,64}$/.test(input.requestId) ||
    !/^[A-Za-z0-9._:-]{1,256}$/.test(input.sessionId) ||
    !parseBoxNativePointer(input.pointer, Date.now(), true) ||
    input.pointer.accountId !== input.accountId.toString()
  ) {
    return false
  }
  const client = await pool.connect()
  let committed = false
  try {
    await client.query('BEGIN')
    await lock(client, [
      `box:account:${input.accountId}`,
      `box:session:${input.uid}:${input.sessionId}`,
    ])
    const found = await client.query<{ request_id: string; ctx: Record<string, unknown> }>(
      `SELECT request_id,ctx FROM request_finalize_journal
        WHERE user_id=$1 AND ctx->>'boxAccountId'=$2
          AND ctx->>'boxNativeCliCwd'=$3
        ORDER BY request_id FOR UPDATE`,
      [input.uid.toString(), input.accountId.toString(), input.pointer.cliCwd],
    )
    const rows = found.rows
    const owner = rows.find((row) => row.request_id === input.requestId)
    if (
      !owner ||
      owner.ctx.boxSessionId !== input.sessionId ||
      !isDeepStrictEqual(owner.ctx.boxNativePointer, input.pointer) ||
      input.pointer.expiresAtMs > Date.now() ||
      owner.ctx.boxNativeGcQuarantine !== undefined ||
      owner.ctx.boxNativeGcStatus === 'done'
    ) {
      return false
    }
    const retry = owner.ctx.boxNativeGcRetryAfterMs
    if (
      owner.ctx.boxNativeGcStatus === 'claimed' &&
      (typeof retry !== 'number' || !Number.isSafeInteger(retry) || retry > Date.now())
    ) {
      return false
    }
    const group = rows.filter((row) => row.ctx.boxNativeSessionId === input.pointer.nativeSessionId)
    if (group.length === 0 || group.length !== rows.length) return false
    const pointers = group.flatMap((row) => {
      const parsed =
        row.ctx.boxNativePointer === undefined
          ? null
          : parseBoxNativePointer(row.ctx.boxNativePointer, Date.now(), true)
      return parsed ? [{ row, pointer: parsed }] : []
    })
    if (
      pointers.length === 0 ||
      pointers.some(
        ({ pointer }) =>
          pointer.cliCwd !== input.pointer.cliCwd || pointer.accountId !== input.pointer.accountId,
      )
    ) {
      return false
    }
    const latest = pointers.sort(
      (a, b) =>
        b.pointer.expiresAtMs - a.pointer.expiresAtMs ||
        b.row.request_id.localeCompare(a.row.request_id),
    )[0]
    if (latest?.row.request_id !== input.requestId) return false
    const byId = new Map(group.map((row) => [row.request_id, row]))
    if (
      group.some(
        (row) =>
          ACTIVE.includes(String(row.ctx.boxState)) ||
          row.ctx.boxSessionId !== input.sessionId ||
          (row.ctx.boxNativePointer !== undefined &&
            !parseBoxNativePointer(row.ctx.boxNativePointer, Date.now(), true)) ||
          (typeof row.ctx.boxNativeClaimRequestId === 'string' &&
            !byId.has(row.ctx.boxNativeClaimRequestId)),
      )
    ) {
      return false
    }
    const proven = group.some(
      (row) =>
        row.ctx.boxState === 'terminal' &&
        row.ctx.boxTerminalProof &&
        typeof row.ctx.boxTerminalProof === 'object' &&
        (row.ctx.boxTerminalProof as { reason?: unknown }).reason === 'worker_complete' &&
        row.ctx.boxUsage !== undefined &&
        (row.ctx.boxInvocationMode === 'detached_tool'
          ? row.ctx.boxRemoteCleanup === 'done'
          : row.ctx.boxInvocationMode === 'text'),
    )
    if (!proven) return false
    const changed = await updateClaimNativeGc(client, {
      requestId: input.requestId,
      uid: input.uid,
      pointerJson: JSON.stringify(input.pointer),
      updateJson: JSON.stringify({
        boxNativeGcStatus: 'claimed',
        boxNativeGcRetryAfterMs: Date.now() + 120_000,
      }),
    })
    if (!changed) return false
    await client.query('COMMIT')
    committed = true
    return true
  } finally {
    if (!committed) await rollbackQuietly(client)
    client.release()
  }
}

export async function finishBoxNativeGc(
  pool: BoxJournalPool,
  input: BoxNativeGcCandidate,
  outcome: 'done' | 'blocked',
): Promise<boolean> {
  const update =
    outcome === 'done'
      ? { boxNativeGcStatus: 'done' }
      : { boxNativeGcQuarantine: 'remote_project_not_exclusive' }
  return updateFinishNativeGc(pool, {
    requestId: input.requestId,
    uid: input.uid,
    pointerJson: JSON.stringify(input.pointer),
    updateJson: JSON.stringify(update),
  })
}

/** Optional text cache publication AFTER exact terminal proof and billable usage are durable. */
export async function attachBoxNativePointer(
  pool: BoxJournalPool,
  input: {
    requestId: string
    uid: bigint
    accountId: bigint
    proof: BoxTerminalProof
    pointer: BoxNativePointer
  },
): Promise<boolean> {
  const pointer = parseBoxNativePointer(input.pointer)
  if (
    !/^[A-Za-z0-9_-]{1,64}$/.test(input.requestId) ||
    input.uid <= 0n ||
    input.accountId <= 0n ||
    !pointer ||
    pointer.accountId !== input.accountId.toString() ||
    input.proof.reason !== 'worker_complete'
  ) {
    return false
  }
  const ownerCwd = `/tmp/ocv5-289-run-${input.proof.runNonce}`
  return updateAttachNativePointer(pool, {
    requestId: input.requestId,
    uid: input.uid,
    accountId: input.accountId,
    proofJson: JSON.stringify(input.proof),
    pointerPatchJson: JSON.stringify({ boxNativePointer: pointer }),
    cliCwd: pointer.cliCwd,
    runNonce: input.proof.runNonce,
    nativeSessionId: pointer.nativeSessionId,
    contextHashBeforeFinal: pointer.contextHashBeforeFinal,
    catalogHash: pointer.catalogHash,
    ownerCwd,
  })
}

/** Restart takeover only for runs that have never received a durable paid launch permit. */
export async function listBoxPrelaunchRecoveryCandidates(
  pool: BoxJournalPool,
  limit = 10,
): Promise<BoxPrelaunchRecoveryCandidate[]> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new BoxDurableJournalError('BOX_PRELAUNCH_LIMIT_INVALID')
  }
  const found = await selectPrelaunchRecoveryCandidateRows(pool, {
    limit,
    nowMs: Date.now(),
  })
  const out: BoxPrelaunchRecoveryCandidate[] = []
  for (const row of found) {
    const ctx = row.ctx
    try {
      const uid = BigInt(row.user_id)
      if (typeof ctx.boxAccountId !== 'string' || !/^[1-9][0-9]{0,19}$/.test(ctx.boxAccountId)) {
        throw new Error('noncanonical account')
      }
      const accountId = BigInt(ctx.boxAccountId)
      const receipt = ctx.boxPrelaunchControl as BoxPrelaunchReceipt
      if (
        !/^[A-Za-z0-9_-]{1,64}$/.test(row.request_id) ||
        uid <= 0n ||
        accountId <= 0n ||
        !receipt ||
        receipt.runNonce !== ctx.boxRunNonce ||
        receipt.leaseEpoch !== ctx.boxLeaseEpoch ||
        receipt.accountId !== accountId.toString()
      ) {
        throw new Error('identity')
      }
      const sorted = Object.fromEntries(
        Object.entries(receipt).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      )
      parseBoxPrelaunchBootstrap(JSON.stringify(sorted), receipt)
      out.push({
        requestId: row.request_id,
        uid,
        accountId,
        runNonce: receipt.runNonce,
        leaseEpoch: receipt.leaseEpoch,
        receipt,
      })
    } catch {
      // A malformed row is held, not promoted or retried on every tick.
      await updateQuarantinePrelaunchRecovery(pool, {
        requestId: row.request_id,
        userId: row.user_id,
      })
    }
  }
  return out
}

/** Cross-worker backoff/claim for prelaunch cleanup. */
export async function claimBoxPrelaunchRecovery(
  pool: BoxJournalPool,
  input: BoxPrelaunchRecoveryCandidate,
): Promise<boolean> {
  validatePrelaunchReceipt(input)
  const now = Date.now()
  return updateClaimPrelaunchRecovery(pool, {
    requestId: input.requestId,
    uid: input.uid,
    accountId: input.accountId,
    runNonce: input.runNonce,
    leaseEpoch: input.leaseEpoch,
    receiptJson: JSON.stringify(input.receipt),
    patchJson: JSON.stringify({
      boxState: 'unknown',
      boxPrelaunchLastAttemptMs: now,
      boxPrelaunchRetryAfterMs: now + 60_000,
    }),
    nowMs: now,
  })
}

export async function listBoxRemoteCleanupCandidates(
  pool: BoxJournalPool,
  limit = 10,
): Promise<BoxRemoteCleanupCandidate[]> {
  const found = await selectRemoteCleanupCandidateRows(
    pool,
    Math.max(1, Math.min(20, Number.isSafeInteger(limit) ? limit : 10)),
  )
  const candidates: BoxRemoteCleanupCandidate[] = []
  for (const row of found) {
    const ctx = row.ctx
    const quarantine = async (): Promise<void> => {
      await updateQuarantineRemoteCleanup(pool, {
        requestId: row.request_id,
        userId: row.user_id,
        terminalProofJson: JSON.stringify(ctx?.boxTerminalProof),
      })
    }
    if (
      !ctx ||
      typeof ctx.boxRunNonce !== 'string' ||
      !/^[a-f0-9]{24}$/.test(ctx.boxRunNonce) ||
      typeof ctx.boxLeaseEpoch !== 'string' ||
      !/^[a-f0-9]{32}$/.test(ctx.boxLeaseEpoch) ||
      typeof ctx.boxAccountId !== 'string' ||
      !/^[1-9][0-9]{0,19}$/.test(ctx.boxAccountId) ||
      !/^[1-9][0-9]{0,19}$/.test(row.user_id)
    ) {
      await quarantine()
      continue
    }
    try {
      const proof = parseBoxTerminalProof(`${JSON.stringify(ctx.boxTerminalProof)}\n`, {
        runNonce: ctx.boxRunNonce,
        leaseEpoch: ctx.boxLeaseEpoch,
      })
      if (!cleanupProofMatchesState(ctx.boxState, proof)) {
        await quarantine()
        continue
      }
      const pointer =
        ctx.boxNativePointer === undefined
          ? undefined
          : parseBoxNativePointer(ctx.boxNativePointer, Date.now(), true)
      if (
        ctx.boxNativePointer !== undefined &&
        (!pointer || pointer.accountId !== ctx.boxAccountId)
      ) {
        await quarantine()
        continue
      }
      candidates.push({
        requestId: row.request_id,
        uid: BigInt(row.user_id),
        accountId: BigInt(ctx.boxAccountId),
        runNonce: ctx.boxRunNonce,
        leaseEpoch: ctx.boxLeaseEpoch,
        proof,
        ...(pointer ? { nativePointer: pointer } : {}),
      })
    } catch {
      await quarantine() /* Corrupt proof is manual, never automatic cleanup. */
    }
  }
  return candidates
}

/** Move a proven detached run to the back of the queue before a network attempt. */
export async function claimBoxRemoteCleanup(
  pool: BoxJournalPool,
  input: BoxRemoteCleanupCandidate,
): Promise<boolean> {
  if (
    !/^[A-Za-z0-9_-]{1,64}$/.test(input.requestId) ||
    input.uid <= 0n ||
    input.accountId <= 0n ||
    !/^[a-f0-9]{24}$/.test(input.runNonce) ||
    !/^[a-f0-9]{32}$/.test(input.leaseEpoch)
  ) {
    throw new BoxDurableJournalError('BOX_CLEANUP_IDENTITY_INVALID')
  }
  try {
    parseBoxTerminalProof(`${JSON.stringify(input.proof)}\n`, input)
  } catch {
    throw new BoxDurableJournalError('BOX_CLEANUP_IDENTITY_INVALID')
  }
  if (
    input.nativePointer &&
    (parseBoxNativePointer(input.nativePointer, Date.now(), true) === null ||
      input.nativePointer.accountId !== input.accountId.toString())
  ) {
    throw new BoxDurableJournalError('BOX_CLEANUP_IDENTITY_INVALID')
  }
  return updateClaimRemoteCleanup(pool, {
    requestId: input.requestId,
    uid: input.uid,
    accountId: input.accountId,
    runNonce: input.runNonce,
    leaseEpoch: input.leaseEpoch,
    proofJson: JSON.stringify(input.proof),
    nativePointerJson: input.nativePointer ? JSON.stringify(input.nativePointer) : null,
  })
}

/** A losing worker may close only its local ProxyAgent after another worker
 * has durably marked the exact same proven remote run cleaned. */
export async function getBoxRemoteCleanupStatus(
  pool: BoxJournalPool,
  input: BoxRemoteCleanupCandidate,
): Promise<'done' | 'pending' | 'invalid'> {
  try {
    parseBoxTerminalProof(`${JSON.stringify(input.proof)}\n`, input)
  } catch {
    return 'invalid'
  }
  const found = await selectRemoteCleanupStatusRow(pool, {
    requestId: input.requestId,
    uid: input.uid,
    accountId: input.accountId,
    runNonce: input.runNonce,
    leaseEpoch: input.leaseEpoch,
    proofJson: JSON.stringify(input.proof),
  })
  if (found.rowCount !== 1) return 'invalid'
  return found.status === 'done' ? 'done' : 'pending'
}

/** Only this exact proven/done row permits disposing that local handle; does not touch remote Box. */
export async function isBoxRemoteCleanupDoneByRunIdentity(
  pool: BoxJournalPool,
  input: Pick<BoxJournalAdmission, 'uid' | 'accountId' | 'runNonce' | 'leaseEpoch'>,
): Promise<boolean> {
  if (
    input.uid <= 0n ||
    input.accountId <= 0n ||
    !/^[a-f0-9]{24}$/.test(input.runNonce) ||
    !/^[a-f0-9]{32}$/.test(input.leaseEpoch)
  ) {
    return false
  }
  const found = await selectRemoteCleanupDoneRow(pool, input)
  const ctx = found.ctx
  if (found.rowCount !== 1 || !ctx) return false
  try {
    const proof = parseBoxTerminalProof(`${JSON.stringify(ctx.boxTerminalProof)}\n`, {
      runNonce: input.runNonce,
      leaseEpoch: input.leaseEpoch,
    })
    return cleanupProofMatchesState(ctx.boxState, proof)
  } catch {
    return false
  }
}

/** Exact durable proof for a still-live egress process to release its old local target after prelaunch cleanup. */
export async function isBoxPrelaunchCleanupDoneByRunIdentity(
  pool: BoxJournalPool,
  input: Pick<BoxJournalAdmission, 'uid' | 'accountId' | 'runNonce' | 'leaseEpoch'>,
): Promise<boolean> {
  if (
    input.uid <= 0n ||
    input.accountId <= 0n ||
    !/^[a-f0-9]{24}$/.test(input.runNonce) ||
    !/^[a-f0-9]{32}$/.test(input.leaseEpoch)
  ) {
    return false
  }
  const found = await selectPrelaunchCleanupDoneRow(pool, input)
  const ctx = found.ctx
  if (found.rowCount !== 1 || !ctx) return false
  try {
    const receipt = ctx.boxPrelaunchControl as BoxPrelaunchReceipt
    const sorted = Object.fromEntries(
      Object.entries(receipt).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    )
    parseBoxPrelaunchBootstrap(JSON.stringify(sorted), receipt)
    const cleanup = ctx.boxPrelaunchCleanup as Record<string, unknown>
    return (
      receipt.accountId === input.accountId.toString() &&
      receipt.runNonce === input.runNonce &&
      receipt.leaseEpoch === input.leaseEpoch &&
      cleanup.v === 1 &&
      cleanup.receipt === `cleaned:${receipt.identityHash}`
    )
  } catch {
    return false
  }
}

export async function markBoxRemoteCleaned(
  pool: BoxJournalPool,
  input: BoxRemoteCleanupCandidate,
): Promise<void> {
  if (
    !/^[A-Za-z0-9_-]{1,64}$/.test(input.requestId) ||
    input.uid <= 0n ||
    input.accountId <= 0n ||
    !/^[a-f0-9]{24}$/.test(input.runNonce) ||
    !/^[a-f0-9]{32}$/.test(input.leaseEpoch)
  ) {
    throw new BoxDurableJournalError('BOX_CLEANUP_IDENTITY_INVALID')
  }
  try {
    parseBoxTerminalProof(`${JSON.stringify(input.proof)}\n`, input)
  } catch {
    throw new BoxDurableJournalError('BOX_CLEANUP_IDENTITY_INVALID')
  }
  if (
    input.nativePointer &&
    (parseBoxNativePointer(input.nativePointer, Date.now(), true) === null ||
      input.nativePointer.accountId !== input.accountId.toString())
  ) {
    throw new BoxDurableJournalError('BOX_CLEANUP_IDENTITY_INVALID')
  }
  const args = {
    requestId: input.requestId,
    uid: input.uid,
    accountId: input.accountId,
    runNonce: input.runNonce,
    leaseEpoch: input.leaseEpoch,
    proofJson: JSON.stringify(input.proof),
    nativePointerJson: input.nativePointer ? JSON.stringify(input.nativePointer) : null,
  }
  if (await updateMarkRemoteCleaned(pool, args)) return
  if (!(await selectRemoteCleanedAlreadyExists(pool, args))) {
    throw new BoxDurableJournalError('BOX_CLEANUP_FENCE_LOST')
  }
}
