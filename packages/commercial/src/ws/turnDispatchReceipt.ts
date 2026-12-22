import { isClientMessageId, type OutboundAck } from '@openclaude/protocol'
import { bindActiveDispatchTurnKey, TURN_KEY_RE } from '../billing/openTurnAttribution.js'
import { rejectedDispatchFailureCode } from '../dispatch/attachmentTotalFailure.js'
import { isRemoteCarrierFault, markContainerCrashFenced } from '../dispatch/containerStopFence.js'
import type { Pool } from 'pg'
import { casAdmittedToAccepted, casToTerminal, getDispatchByLogicalKey } from '../dispatch/turnDispatchStore.js'
import {
  isRemoteCarrierDispatch,
  markRecoveryContainerReceipt,
  type ClaimedRecoveryJob,
} from '../dispatch/turnRecoveryStore.js'
import { recoveryRunningFrame } from './recoveryPresentation.js'
import { clearRemoteNativeErrorFrameDebounce } from './userErrorFrames.js'

const ACTIVE_RECEIPT_STATES = new Set([
  'queued',
  'running',
  'recovery_pending',
  'sink_staged',
  'sink_stage_failed',
])

type Receipt = {
  clientMessageId?: unknown; dispatchId?: unknown; attemptNo?: unknown
  sessionId?: unknown; state?: unknown; outcome?: unknown
  userFailureCode?: unknown; turnKey?: unknown
}
type ReceiptRecord = {
  clientMessageId: string; sessionId: string; dispatchId: string; attemptNo: number
  leaseEpoch: number; leaseOwnerId: string; recoveryJob?: ClaimedRecoveryJob
  remoteLane?: boolean
}
type ClaimResult = { kind: 'claimed' } | { kind: 'rejected' } | { kind: 'delivery_unknown' }
type ReceiptContext<R extends ReceiptRecord, E extends { record: R }> = {
  pool: Pool | null | undefined
  uid: bigint
  agentContainerId?: number | null
  runtimeKind?: string | null
  isRemoteExecution?(ref: {
    dispatchId?: string
    clientMessageId?: string
    sessionId?: string
  }): boolean
  admittedDispatches: ReadonlyMap<string, R>
  enrichmentDispatches: Map<string, E>
  claimEnrichmentTerminalization(state: E): boolean
  acceptEnrichmentReceipt(record: R): boolean
  dropAdmittedDispatch(clientMessageId: string): void
  settleCronOriginClaim(dispatchId: string, result: ClaimResult): void
  hasCronOriginClaim(dispatchId: string): boolean
  noteDispatchStreamFrame(sessionId: string, clientMessageId: string, final: boolean): void
  onDispatchAccepted?(
    record: R,
    receiptState?: unknown,
    receiptOutcome?: 'completed' | 'interrupted' | 'crashed' | null,
  ): void
  onFollowupActiveReceipt?(receipt: {
    clientMessageId: string
    dispatchId: string
    attemptNo: number
    sessionId: string
    state: 'running' | 'terminal'
    outcome?: 'completed' | 'interrupted' | 'crashed' | null
  }): void
  onDispatchRejected?(receipt: {
    clientMessageId: string
    dispatchId: string
    sessionId: string
  }): void
  broadcast(frame: unknown): void
  warn(message: string, meta: Record<string, unknown>): void
}

export function classifyTurnDispatchReceipt(
  receipt: Receipt,
  expected: Pick<ReceiptRecord, 'dispatchId' | 'attemptNo' | 'sessionId' | 'clientMessageId'>,
): 'accepted' | 'rejected' | 'invalid' {
  if (receipt.dispatchId !== expected.dispatchId || receipt.attemptNo !== expected.attemptNo ||
    receipt.sessionId !== expected.sessionId || receipt.clientMessageId !== expected.clientMessageId) return 'invalid'
  if (receipt.state === 'rejected') {
    return receipt.outcome === 'not_accepted' || receipt.outcome === null ? 'rejected' : 'invalid'
  }
  if (receipt.state === 'terminal') {
    return receipt.outcome === 'completed' || receipt.outcome === 'interrupted' || receipt.outcome === 'crashed'
      ? 'accepted' : 'invalid'
  }
  return receipt.outcome === null && ['queued', 'running', 'recovery_pending', 'sink_staged', 'sink_stage_failed'].includes(receipt.state as string)
    ? 'accepted' : 'invalid'
}

function maybeFenceCrashedContainerOnReceipt<R extends ReceiptRecord, E extends { record: R }>(
  receipt: Receipt,
  rec: R | undefined,
  verifiedContainerId: number | undefined,
  context: ReceiptContext<R, E>,
): void {
  if (
    verifiedContainerId === undefined ||
    context.runtimeKind === 'desktop' ||
    receipt.state !== 'terminal' ||
    receipt.outcome !== 'crashed'
  ) {
    return
  }
  const receiptDispatchId = typeof receipt.dispatchId === 'string' ? receipt.dispatchId : undefined
  const receiptClientMessageId = isClientMessageId(receipt.clientMessageId)
    ? receipt.clientMessageId
    : undefined
  const receiptSessionId = typeof receipt.sessionId === 'string' ? receipt.sessionId : undefined
  const receiptFailureCode =
    typeof receipt.userFailureCode === 'string' ? receipt.userFailureCode : undefined
  const knownRemote =
    isRemoteCarrierFault(receiptFailureCode) ||
    rec?.remoteLane === true ||
    context.isRemoteExecution?.({
      dispatchId: receiptDispatchId,
      clientMessageId: receiptClientMessageId,
      sessionId: receiptSessionId,
    }) === true
  if (knownRemote) return
  if (context.pool && receiptDispatchId) {
    void isRemoteCarrierDispatch(context.pool, receiptDispatchId)
      .then((isRemote) => {
        if (!isRemote) {
          markContainerCrashFenced(verifiedContainerId, 'receipt_crashed')
        }
      })
      .catch(() => {
        // Never crash-fence a live container when remote/local attribution lookup fails.
      })
    return
  }
  markContainerCrashFenced(verifiedContainerId, 'receipt_crashed')
}

/** Consume the internal inbox receipt. Only a committed admission CAS emits
 * browser acceptance; transport receipt parsing itself never confirms it. */
export function handleTurnDispatchReceipt<R extends ReceiptRecord, E extends { record: R }>(
  text: string | null, context: ReceiptContext<R, E>,
): boolean {
  if (text === null || !text.includes('"outbound.control.turn_dispatch_receipt"')) return false
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { return false }
  if (!parsed || typeof parsed !== 'object' ||
    (parsed as { type?: unknown }).type !== 'outbound.control.turn_dispatch_receipt') return false
  const receipt = parsed as Receipt
  const receiptTurnKey =
    typeof receipt.turnKey === 'string' && TURN_KEY_RE.test(receipt.turnKey)
      ? receipt.turnKey
      : undefined
  const verifiedContainerId =
    typeof context.agentContainerId === 'number' &&
    Number.isSafeInteger(context.agentContainerId) &&
    context.agentContainerId > 0
      ? context.agentContainerId
      : undefined
  const rec = isClientMessageId(receipt.clientMessageId) ? context.admittedDispatches.get(receipt.clientMessageId) : undefined
  maybeFenceCrashedContainerOnReceipt(receipt, rec, verifiedContainerId, context)
  const bindReceiptTurnKey = (
    targetPool: Pool,
    target: { dispatchId: string; attemptNo: number; sessionId: string; clientMessageId: string },
    turnKey: string,
  ): Promise<void> => {
    // BLOCKER 3 (OCV5-898 R2): never bind turn_key without verified container ownership.
    if (verifiedContainerId === undefined) return Promise.resolve()
    return bindActiveDispatchTurnKey(targetPool, {
      dispatchId: target.dispatchId,
      userId: context.uid,
      containerId: verifiedContainerId,
      attemptNo: target.attemptNo,
      sessionId: target.sessionId,
      clientMessageId: target.clientMessageId,
      turnKey,
    }).then(() => undefined).catch((err) => {
      context.warn('user-chat-bridge: dispatch receipt turnKey bind failed', {
        dispatchId: target.dispatchId,
        err,
      })
    })
  }
  if (!rec) {
    // Follow-up `running` receipt carrying `turnKey` normally arrives after the
    // initial `queued` receipt has already moved the dispatch to `accepted` and
    // dropped `admittedDispatches`. Require verified containerId + exact
    // dispatch/attempt/session/clientMessageId identity before writing PG.
    if (
      context.pool &&
      verifiedContainerId !== undefined &&
      receiptTurnKey &&
      isClientMessageId(receipt.clientMessageId) &&
      typeof receipt.dispatchId === 'string' &&
      typeof receipt.sessionId === 'string' &&
      receipt.sessionId.length > 0 &&
      typeof receipt.attemptNo === 'number' &&
      Number.isInteger(receipt.attemptNo) &&
      receipt.attemptNo > 0 &&
      receipt.outcome === null &&
      typeof receipt.state === 'string' &&
      ACTIVE_RECEIPT_STATES.has(receipt.state)
    ) {
      void bindReceiptTurnKey(
        context.pool,
        {
          dispatchId: receipt.dispatchId,
          attemptNo: receipt.attemptNo,
          sessionId: receipt.sessionId,
          clientMessageId: receipt.clientMessageId,
        },
        receiptTurnKey,
      )
    }
    if (
      context.onFollowupActiveReceipt &&
      isClientMessageId(receipt.clientMessageId) &&
      typeof receipt.dispatchId === 'string' &&
      typeof receipt.sessionId === 'string' &&
      receipt.sessionId.length > 0 &&
      typeof receipt.attemptNo === 'number' &&
      Number.isInteger(receipt.attemptNo) &&
      receipt.attemptNo > 0 &&
      ((receipt.state === 'running' && receipt.outcome === null) ||
        (receipt.state === 'terminal' &&
          (receipt.outcome === 'completed' ||
            receipt.outcome === 'interrupted' ||
            receipt.outcome === 'crashed')))
    ) {
      context.onFollowupActiveReceipt({
        clientMessageId: receipt.clientMessageId,
        dispatchId: receipt.dispatchId,
        attemptNo: receipt.attemptNo,
        sessionId: receipt.sessionId,
        state: receipt.state,
        outcome:
          receipt.outcome === 'completed' ||
          receipt.outcome === 'interrupted' ||
          receipt.outcome === 'crashed'
            ? receipt.outcome
            : null,
      })
    }
    if (
      context.onDispatchRejected &&
      isClientMessageId(receipt.clientMessageId) &&
      typeof receipt.dispatchId === 'string' &&
      typeof receipt.sessionId === 'string' &&
      receipt.sessionId.length > 0 &&
      receipt.state === 'rejected' &&
      (receipt.outcome === 'not_accepted' || receipt.outcome === null)
    ) {
      context.onDispatchRejected({
        clientMessageId: receipt.clientMessageId,
        dispatchId: receipt.dispatchId,
        sessionId: receipt.sessionId,
      })
    }
    return true
  }
  const disposition = classifyTurnDispatchReceipt(receipt, rec)
  if (disposition === 'invalid') {
    context.warn('user-chat-bridge: invalid dispatch receipt ignored', {
      dispatchId: receipt.dispatchId, clientMessageId: receipt.clientMessageId,
      attemptNo: receipt.attemptNo, state: receipt.state,
    })
    return true
  }
  const pool = context.pool
  if (disposition === 'rejected') {
    const enrichment = context.enrichmentDispatches.get(rec.clientMessageId)
    if (enrichment?.record === rec && !context.claimEnrichmentTerminalization(enrichment)) return true
    const cleanup = () => {
      if (context.enrichmentDispatches.get(rec.clientMessageId) === enrichment) {
        context.enrichmentDispatches.delete(rec.clientMessageId)
      }
      context.onDispatchRejected?.({
        clientMessageId: rec.clientMessageId,
        dispatchId: rec.dispatchId,
        sessionId: rec.sessionId,
      })
      context.dropAdmittedDispatch(rec.clientMessageId)
    }
    if (!pool) {
      context.settleCronOriginClaim(rec.dispatchId, { kind: 'delivery_unknown' })
      cleanup()
      return true
    }
    void (async () => {
      let persisted = false
      try {
        // A rejected inbox identity is an irreversible container tombstone.
        // Keep the commercial terminal handoff so recovery selects a new cmid.
        persisted = await casToTerminal(pool, {
          dispatchId: rec.dispatchId, outcome: 'not_accepted',
          failureCode: rejectedDispatchFailureCode({ kind: 'ok', userFailureCode: receipt.userFailureCode }),
          clientNotified: false, fromStatuses: ['admitted'], expectedEpoch: rec.leaseEpoch,
        }) !== null
        context.warn('user-chat-bridge: dispatch rejected by container receipt', {
          dispatchId: rec.dispatchId,
          sessionId: rec.sessionId,
          clientMessageId: rec.clientMessageId,
          attemptNo: rec.attemptNo,
          failureCode: rejectedDispatchFailureCode({ kind: 'ok', userFailureCode: receipt.userFailureCode }),
          ...(typeof receipt.userFailureCode === 'string' && receipt.userFailureCode.length > 0
            ? { containerUserFailureCode: receipt.userFailureCode }
            : {}),
          receiptState: receipt.state,
          receiptOutcome: receipt.outcome ?? null,
          persisted,
        })
      } catch (err) {
        context.warn('user-chat-bridge: rejected receipt convergence failed', { dispatchId: rec.dispatchId, err })
      } finally {
        context.settleCronOriginClaim(rec.dispatchId, { kind: persisted ? 'rejected' : 'delivery_unknown' })
        cleanup()
      }
    })()
    return true
  }
  // Claim the enrichment fence synchronously, before the PG await or a close.
  if (!context.acceptEnrichmentReceipt(rec)) return true
  clearRemoteNativeErrorFrameDebounce(rec.sessionId)
  context.noteDispatchStreamFrame(rec.sessionId, rec.clientMessageId, false)
  const acceptedFrame = (): OutboundAck => ({
    type: 'outbound.ack', peer: { id: rec.sessionId, kind: 'dm' },
    clientMessageId: rec.clientMessageId, accepted: true,
  })
  const terminalReceiptOutcome: 'completed' | 'interrupted' | 'crashed' | null =
    receipt.outcome === 'completed' ||
    receipt.outcome === 'interrupted' ||
    receipt.outcome === 'crashed'
      ? receipt.outcome
      : null
  if (!pool) {
    context.settleCronOriginClaim(rec.dispatchId, { kind: 'delivery_unknown' })
    context.dropAdmittedDispatch(rec.clientMessageId)
  } else if (rec.recoveryJob) {
    void markRecoveryContainerReceipt(pool, {
      dispatchId: rec.dispatchId, dispatchAttemptNo: rec.attemptNo,
      expectedDispatchLeaseEpoch: rec.leaseEpoch,
    }).then((accepted) => {
      // The atomic recovery statement verifies this exact attempt/epoch is
      // accepted before it commits forwarded; duplicate receipts cannot win it.
      if (accepted) {
        context.onDispatchAccepted?.(rec, receipt.state, terminalReceiptOutcome)
        context.broadcast(acceptedFrame())
        context.broadcast(recoveryRunningFrame(rec.recoveryJob!))
      }
      if (receiptTurnKey) {
        void bindReceiptTurnKey(pool, rec, receiptTurnKey)
      }
    }).catch(() => {})
    context.dropAdmittedDispatch(rec.clientMessageId)
  } else {
    void (async () => {
      let claimed = false
      const mustConfirmCronClaim = context.hasCronOriginClaim(rec.dispatchId)
      try {
        const accepted = await casAdmittedToAccepted(pool, {
          dispatchId: rec.dispatchId, expectedEpoch: rec.leaseEpoch,
          ...(context.agentContainerId !== undefined ? { agentContainerId: context.agentContainerId } : {}),
          ...(context.runtimeKind !== undefined ? { runtimeKind: context.runtimeKind } : {}),
        })
        if (accepted !== null) {
          claimed = true
          context.onDispatchAccepted?.(rec, receipt.state, terminalReceiptOutcome)
          context.broadcast(acceptedFrame())
        } else if (mustConfirmCronClaim) {
          const durable = await getDispatchByLogicalKey(pool, {
            userId: context.uid, sessionId: rec.sessionId, clientMessageId: rec.clientMessageId,
          })
          claimed = durable?.dispatchId === rec.dispatchId && durable.attemptNo === rec.attemptNo && durable.status === 'accepted'
          if (claimed) context.onDispatchAccepted?.(rec, receipt.state, terminalReceiptOutcome)
        }
        if (receiptTurnKey) {
          await bindReceiptTurnKey(pool, rec, receiptTurnKey)
        }
      } catch (err) {
        context.warn('user-chat-bridge: dispatch receipt CAS failed', { dispatchId: rec.dispatchId, err })
      } finally {
        context.settleCronOriginClaim(rec.dispatchId, { kind: claimed ? 'claimed' : 'delivery_unknown' })
        context.dropAdmittedDispatch(rec.clientMessageId)
      }
    })()
  }
  return true
}
