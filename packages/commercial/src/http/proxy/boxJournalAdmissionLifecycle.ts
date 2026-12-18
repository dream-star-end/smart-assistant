/** BoxDurableJournal admission and prelaunch/launch/unknown state transitions. */
import { isDeepStrictEqual } from 'node:util'
import { isBoxApiModelPair, isBoxApiUpstreamModel } from '@openclaude/protocol'
import {
  selectAdmitCapacityUsage,
  selectAdmitDuplicateExists,
  selectLatestNativeOwnerForAdmit,
  updateAdmitJournalRow,
  updateClaimNativeOwnerForAdmit,
  updateJournalArmGuardedLaunch,
  updateJournalArmTextLaunch,
  updateJournalGuardedPrestartStopped,
  updateJournalMarkPrestartStopped,
  updateJournalMarkRunning,
  updateJournalMarkUnknown,
  updateJournalPrelaunchControl,
} from '../../billing/boxBillingStore.js'
import { parseBillingPricing } from '../../billing/persistedBillingPricing.js'
import { parseBoxBillingContext } from './boxBillingContext.js'
import { deriveBoxCallFingerprint, deriveBoxFallbackAlias } from './boxCallFingerprint.js'
import { BOX_RUNS_CEILING, type BoxRunCapacity, validRunCapacity } from './boxCapacityPolicy.js'
import {
  ACTIVE,
  BOX_RUN_EXPIRED_AFTER_MS,
  type BoxCapacityResolver,
  type BoxJournalPool,
  goodId,
  journalLog,
  rollbackQuietly,
  validatePrelaunchReceipt,
} from './boxDurableJournalTypes.js'
import { deriveBoxImageIdentity } from './boxImageIdentity.js'
import { BoxDurableJournalError, type BoxJournalAdmission, lock } from './boxJournalPrimitives.js'
import { parseBoxNativePointer } from './boxNativePointer.js'
import type { BoxPrelaunchReceipt } from './boxPrelaunchControl.js'
import { assertToolRolloverLaunch, withToolRolloverLaunchFence } from './boxToolRollover.js'

export async function admitBoxJournal(
  pool: BoxJournalPool,
  capacity: BoxCapacityResolver,
  input: BoxJournalAdmission,
): Promise<void> {
  goodId(input)
  const detachedText =
    (input.invocationMode ?? 'text') === 'text' && input.detachedRunnerHash !== undefined
  if (
    detachedText
      ? typeof input.detachedRunnerHash !== 'string' ||
        !/^[a-f0-9]{64}$/.test(input.detachedRunnerHash) ||
        !isBoxApiModelPair(input.model, input.upstreamModel) ||
        input.catalogHash !== undefined
      : input.upstreamModel !== undefined
  ) {
    throw new BoxDurableJournalError('BOX_TEXT_DETACHED_BINDING_INVALID')
  }
  if (input.replayRequired === true && !input.canonicalBody) {
    throw new BoxDurableJournalError('BOX_JOURNAL_IDENTITY_INVALID')
  }
  let fallbackAlias: string | undefined
  if (input.canonicalBody) {
    try {
      const derived = deriveBoxCallFingerprint(input.uid, input.canonicalBody)
      if (
        !isDeepStrictEqual(derived, input.fingerprint) ||
        input.canonicalBody.model !== input.model
      ) {
        throw new Error('fingerprint mismatch')
      }
      fallbackAlias = deriveBoxFallbackAlias(input.uid, input.canonicalBody)
    } catch {
      throw new BoxDurableJournalError('BOX_JOURNAL_IDENTITY_INVALID')
    }
  }
  const imageIdentity = input.canonicalBody
    ? deriveBoxImageIdentity(input.canonicalBody)
    : undefined
  const native = input.nativeClaim
  if (
    native &&
    (!/^[A-Za-z0-9_-]{1,64}$/.test(native.ownerRequestId) ||
      native.ownerRequestId === input.requestId ||
      parseBoxNativePointer(native.pointer) === null ||
      native.pointer.accountId !== input.accountId.toString() ||
      native.pointer.upstreamModel !== native.upstreamModel)
  ) {
    throw new BoxDurableJournalError('BOX_NATIVE_CLAIM_INVALID')
  }
  const client = await pool.connect()
  let committed = false
  try {
    await client.query('BEGIN')
    await lock(client, [
      `box:account:${input.accountId}`,
      `box:fingerprint:${input.fingerprint.replayFingerprint}`,
      `box:session:${input.uid}:${input.fingerprint.sessionId}`,
      `box:user:${input.uid}`,
    ])
    const duplicate = await selectAdmitDuplicateExists(client, {
      replayFingerprint: input.fingerprint.replayFingerprint,
      fallbackAlias: fallbackAlias ?? null,
      uid: input.uid,
    })
    if (duplicate) throw new BoxDurableJournalError('BOX_CALL_AMBIGUOUS')
    const policy = capacity(input.uid, input.accountId)
    const caps: BoxRunCapacity =
      typeof policy === 'number'
        ? { maxRunsPerAccount: policy, maxRunsPerUser: BOX_RUNS_CEILING }
        : policy
    if (!validRunCapacity(caps.maxRunsPerAccount) || !validRunCapacity(caps.maxRunsPerUser)) {
      throw new BoxDurableJournalError('BOX_CAPACITY_POLICY_INVALID')
    }
    const usage = await selectAdmitCapacityUsage(client, {
      activeStates: ACTIVE,
      accountId: input.accountId,
      uid: input.uid,
      sessionId: input.fingerprint.sessionId,
      expiredAfterSec: BOX_RUN_EXPIRED_AFTER_MS / 1000,
      requestId: input.requestId,
    })
    if (!usage || usage.same_session) throw new BoxDurableJournalError('BOX_CAPACITY_HELD')
    if (usage.malformed_ids?.length) {
      journalLog.warn('box_capacity_malformed_active_rows', {
        uid: input.uid.toString(),
        accountId: input.accountId.toString(),
        requestIds: usage.malformed_ids,
      })
    }
    if (
      Number(usage.account_occupied) >= caps.maxRunsPerAccount ||
      Number(usage.user_occupied) >= caps.maxRunsPerUser
    ) {
      throw new BoxDurableJournalError('BOX_CAPACITY_HELD')
    }
    if (native) {
      if (!parseBoxNativePointer(native.pointer, Date.now())) {
        throw new BoxDurableJournalError('BOX_NATIVE_CLAIM_LOST')
      }
      const latest = await selectLatestNativeOwnerForAdmit(client, {
        uid: input.uid,
        sessionId: input.fingerprint.sessionId,
        model: input.model,
        requestId: input.requestId,
      })
      if (latest.rowCount !== 1 || latest.requestId !== native.ownerRequestId) {
        throw new BoxDurableJournalError('BOX_NATIVE_CLAIM_LOST')
      }
      const prior = await client.query<{ ctx: Record<string, unknown> }>(
        `SELECT ctx FROM request_finalize_journal
          WHERE request_id=$1 AND user_id=$2 FOR UPDATE`,
        [native.ownerRequestId, input.uid.toString()],
      )
      const ctx = prior.rows[0]?.ctx
      if (
        prior.rowCount !== 1 ||
        !ctx ||
        ctx.boxState !== 'terminal' ||
        ctx.boxInvocationRecovery !== 'v1' ||
        ctx.boxAccountId !== input.accountId.toString() ||
        ctx.boxSessionId !== input.fingerprint.sessionId ||
        ctx.model !== input.model ||
        ctx.boxNativeClaimRequestId !== undefined ||
        !isDeepStrictEqual(ctx.boxNativePointer, native.pointer) ||
        !ctx.boxTerminalProof ||
        typeof ctx.boxTerminalProof !== 'object' ||
        (ctx.boxTerminalProof as { reason?: unknown }).reason !== 'worker_complete'
      ) {
        throw new BoxDurableJournalError('BOX_NATIVE_CLAIM_LOST')
      }
      const claimed = await updateClaimNativeOwnerForAdmit(client, {
        ownerRequestId: native.ownerRequestId,
        uid: input.uid,
        claimRequestId: input.requestId,
      })
      if (!claimed) throw new BoxDurableJournalError('BOX_NATIVE_CLAIM_LOST')
    }
    const rolloverChild = await client.query<{ ctx: Record<string, unknown> }>(
      'SELECT ctx FROM request_finalize_journal WHERE user_id=$1 AND request_id=$2 FOR UPDATE',
      [input.uid.toString(), input.requestId],
    )
    if (rolloverChild.rowCount !== 1) throw new BoxDurableJournalError('BOX_JOURNAL_NOT_INFLIGHT')
    await assertToolRolloverLaunch(client, input.uid, input.requestId, rolloverChild.rows[0]!.ctx, {
      model: input.model,
      sessionId: input.fingerprint.sessionId,
      turnKey: input.fingerprint.turnKey,
      contextHash: input.contextHash,
    })
    const identity = {
      boxInvocationRecovery: 'v1',
      boxState: 'reserved',
      ...(input.replayRequired === true ? { boxReplayRequired: true } : {}),
      boxInvocationMode: input.invocationMode ?? 'text',
      boxAccountId: input.accountId.toString(),
      boxReplayFingerprint: input.fingerprint.replayFingerprint,
      ...(fallbackAlias ? { boxFallbackAlias: fallbackAlias } : {}),
      boxRequestHash: input.fingerprint.requestHash,
      ...(imageIdentity ? { boxImageIdentity: imageIdentity } : {}),
      boxTurnKey: input.fingerprint.turnKey,
      boxSessionId: input.fingerprint.sessionId,
      ...(input.invocationMode === 'detached_tool'
        ? {
            boxContextHash: input.contextHash,
            ...(input.detachedRunnerHash
              ? { boxDetachedRunnerHash: input.detachedRunnerHash }
              : {}),
            ...(input.catalogHash ? { boxCatalogHash: input.catalogHash } : {}),
          }
        : {}),
      ...(detachedText
        ? {
            boxDetachedRunnerHash: input.detachedRunnerHash,
            boxUpstreamModel: input.upstreamModel,
          }
        : {}),
      boxRunNonce: input.runNonce,
      boxLeaseEpoch: input.leaseEpoch,
      ...(native
        ? {
            boxNativeOwnerRequestId: native.ownerRequestId,
            boxNativeSessionId: native.pointer.nativeSessionId,
            boxNativeCliCwd: native.pointer.cliCwd,
            boxNativeCliVersion: native.pointer.cliVersion,
            ...(native.pointer.promptLayout
              ? { boxNativePromptLayout: native.pointer.promptLayout }
              : {}),
          }
        : {}),
      ...(input.nativeStart
        ? {
            boxNativeSessionId: input.nativeStart.sessionId,
            boxNativeCliCwd: input.nativeStart.cliCwd,
            ...(input.nativeStart.cliVersion
              ? { boxNativeCliVersion: input.nativeStart.cliVersion }
              : {}),
            ...(input.nativeStart.promptLayout
              ? { boxNativePromptLayout: input.nativeStart.promptLayout }
              : {}),
          }
        : {}),
    }
    const updated = await updateAdmitJournalRow(client, {
      requestId: input.requestId,
      uid: input.uid,
      model: input.model,
      identityJson: JSON.stringify(identity),
    })
    if (updated.rowCount !== 1) throw new BoxDurableJournalError('BOX_JOURNAL_NOT_INFLIGHT')
    const ctx = updated.ctx
    const billingContext = parseBoxBillingContext(ctx?.boxBillingContext)
    if (
      !parseBillingPricing(ctx?.billingPricing, input.model) ||
      !billingContext ||
      billingContext.turnKey !== input.fingerprint.turnKey
    ) {
      throw new BoxDurableJournalError('BOX_JOURNAL_BASIS_INVALID')
    }
    await client.query('COMMIT')
    committed = true
  } finally {
    if (!committed) await rollbackQuietly(client)
    client.release()
  }
}

export async function markBoxJournalRunning(
  pool: BoxJournalPool,
  input: Pick<BoxJournalAdmission, 'requestId' | 'uid' | 'leaseEpoch'>,
): Promise<void> {
  const changed = await updateJournalMarkRunning(pool, input)
  if (!changed) throw new BoxDurableJournalError('BOX_JOURNAL_START_FENCE_LOST')
}

/** One durable text launch permit. Once committed, a missing/ambiguous
 * detached-runner acknowledgement is unknown, never prestart cleanup. */
export async function armBoxTextLaunch(
  pool: BoxJournalPool,
  input: Pick<
    BoxJournalAdmission,
    'requestId' | 'uid' | 'accountId' | 'runNonce' | 'leaseEpoch'
  > & {
    detachedRunnerHash: string
    upstreamModel: string
  },
): Promise<void> {
  if (
    !/^[A-Za-z0-9_-]{1,64}$/.test(input.requestId) ||
    input.uid <= 0n ||
    input.accountId <= 0n ||
    !/^[a-f0-9]{24}$/.test(input.runNonce) ||
    !/^[a-f0-9]{32}$/.test(input.leaseEpoch) ||
    !/^[a-f0-9]{64}$/.test(input.detachedRunnerHash) ||
    !isBoxApiUpstreamModel(input.upstreamModel)
  ) {
    throw new BoxDurableJournalError('BOX_TEXT_LAUNCH_IDENTITY_INVALID')
  }
  const changed = await updateJournalArmTextLaunch(pool, input)
  if (!changed) {
    throw new BoxDurableJournalError('BOX_TEXT_LAUNCH_FENCE_LOST')
  }
}

/** Only the caller that has not invoked plan.run may use this transition. */
export async function markBoxPrestartStopped(
  pool: BoxJournalPool,
  input: Pick<BoxJournalAdmission, 'requestId' | 'uid' | 'leaseEpoch'>,
): Promise<void> {
  const changed = await updateJournalMarkPrestartStopped(pool, input)
  if (!changed) throw new BoxDurableJournalError('BOX_JOURNAL_PRESTART_FENCE_LOST')
}

/** Persist the exact remote lock/control identity before the first private stage Exec. */
export async function recordBoxPrelaunchControl(
  pool: BoxJournalPool,
  input: Pick<
    BoxJournalAdmission,
    'requestId' | 'uid' | 'accountId' | 'runNonce' | 'leaseEpoch'
  > & {
    receipt: BoxPrelaunchReceipt
  },
): Promise<void> {
  validatePrelaunchReceipt(input)
  const changed = await updateJournalPrelaunchControl(pool, {
    requestId: input.requestId,
    uid: input.uid,
    accountId: input.accountId,
    runNonce: input.runNonce,
    leaseEpoch: input.leaseEpoch,
    receiptJson: JSON.stringify({ boxPrelaunchControl: input.receipt }),
  })
  if (!changed) {
    throw new BoxDurableJournalError('BOX_PRELAUNCH_CONTROL_FENCE_LOST')
  }
}

/** The unique durable launch permit. Recovery must not run prelaunch cleanup after this CAS. */
export async function armBoxGuardedLaunch(
  pool: BoxJournalPool,
  input: Pick<
    BoxJournalAdmission,
    'requestId' | 'uid' | 'accountId' | 'runNonce' | 'leaseEpoch'
  > & {
    receipt: BoxPrelaunchReceipt
  },
): Promise<void> {
  validatePrelaunchReceipt(input)
  await withToolRolloverLaunchFence(pool, input.uid, input.requestId, async (query) => {
    const changed = await updateJournalArmGuardedLaunch(
      { query },
      {
        requestId: input.requestId,
        uid: input.uid,
        accountId: input.accountId,
        runNonce: input.runNonce,
        leaseEpoch: input.leaseEpoch,
        receiptJson: JSON.stringify(input.receipt),
      },
    )
    if (!changed) {
      throw new BoxDurableJournalError('BOX_PRELAUNCH_ARM_FENCE_LOST')
    }
  })
}

/** Remote CLEANED is necessary but not sufficient: this CAS also proves no paid launch was armed. */
export async function markBoxGuardedPrestartStopped(
  pool: BoxJournalPool,
  input: Pick<
    BoxJournalAdmission,
    'requestId' | 'uid' | 'accountId' | 'runNonce' | 'leaseEpoch'
  > & {
    receipt: BoxPrelaunchReceipt
    cleanedReceipt: string
  },
): Promise<void> {
  validatePrelaunchReceipt(input)
  if (input.cleanedReceipt !== `cleaned:${input.receipt.identityHash}`) {
    throw new BoxDurableJournalError('BOX_PRELAUNCH_CLEAN_EVIDENCE_INVALID')
  }
  const changed = await updateJournalGuardedPrestartStopped(pool, {
    requestId: input.requestId,
    uid: input.uid,
    accountId: input.accountId,
    runNonce: input.runNonce,
    leaseEpoch: input.leaseEpoch,
    receiptJson: JSON.stringify(input.receipt),
    cleanupPatchJson: JSON.stringify({
      boxState: 'prestart_stopped',
      boxPrelaunchCleanup: { v: 1, receipt: input.cleanedReceipt },
    }),
  })
  if (!changed) {
    throw new BoxDurableJournalError('BOX_PRELAUNCH_STOP_FENCE_LOST')
  }
}

export async function markBoxUnknown(
  pool: BoxJournalPool,
  input: Pick<BoxJournalAdmission, 'requestId' | 'uid' | 'leaseEpoch'> & { phase: string },
): Promise<void> {
  const changed = await updateJournalMarkUnknown(pool, {
    requestId: input.requestId,
    uid: input.uid,
    leaseEpoch: input.leaseEpoch,
    patchJson: JSON.stringify({ boxState: 'unknown', boxUnknownPhase: input.phase.slice(0, 80) }),
    activeStates: ['reserved', 'starting', 'running', 'linked', 'resuming', 'unknown'],
  })
  if (changed) return
  const found = await pool.query<{ ctx: Record<string, unknown> }>(
    `SELECT ctx FROM request_finalize_journal WHERE request_id=$1 AND user_id=$2
      AND ctx->>'boxLeaseEpoch'=$3`,
    [input.requestId, input.uid.toString(), input.leaseEpoch],
  )
  const ctx = found.rows[0]?.ctx
  if (
    found.rowCount === 1 &&
    ctx &&
    ((ctx.boxState === 'handoff' && ctx.boxToolHandoff !== undefined) ||
      (ctx.boxState === 'terminal' &&
        ctx.boxTerminalProof !== undefined &&
        ctx.boxUsage !== undefined) ||
      (ctx.boxState === 'failed_stopped' && ctx.boxTerminalProof !== undefined))
  ) {
    return
  }
  throw new BoxDurableJournalError('BOX_JOURNAL_UNKNOWN_FENCE_LOST')
}
