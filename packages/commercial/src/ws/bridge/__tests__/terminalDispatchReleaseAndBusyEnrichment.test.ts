import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { DEFAULT_CODEX_ENGINE_MODEL } from '@openclaude/protocol'
import type { Pool } from 'pg'
import { WebSocket } from 'ws'
import { handleTurnDispatchReceipt } from '../../turnDispatchReceipt.js'
import {
  releaseTerminalDispatch,
  releaseTerminalDispatchForConnection,
} from '../connectionCodexState.js'
import { beginCronOriginClaim, trackEnrichmentDispatch } from '../connectionDispatch.js'
import { reserveCodexTurnSlotOrReject } from '../laneCodex.js'
import { executeAdmittedTurn } from '../turnExecution.js'
import type {
  ActiveCodexTurnState,
  AdmittedDispatch,
  BridgeConnectionCtx,
  BridgeSharedState,
  CodexTurnSnapshot,
} from '../types.js'
import { codexPeerKey } from '../wireHelpers.js'

function makeAdmittedRecord(overrides: Partial<AdmittedDispatch> = {}): AdmittedDispatch {
  return {
    clientMessageId: 'cm-busy-1',
    sessionId: 'sess-codex-1',
    agentId: 'main',
    dispatchId: 'disp-busy-1',
    billingRequestId: 'br-busy-1',
    attemptNo: 1,
    leaseEpoch: 1,
    leaseOwnerId: 'bridge-1',
    anchorSeq: 1n,
    requestHash: 'hash-1',
    ...overrides,
  }
}

function makeActiveCodexState(overrides: Partial<ActiveCodexTurnState> = {}): ActiveCodexTurnState {
  const peerId = overrides.peerId ?? 'sess-codex-1'
  return {
    stateId: 'state-1',
    peerKey: codexPeerKey(peerId),
    peerId,
    clientMessageId: 'cm-ghost-1',
    promptQueueGrantId: null,
    engine: 'codex',
    acquireInflight: false,
    acquiredAccountId: 7n,
    acquiredSlotId: 'slot-7',
    apiRelayRouteToken: null,
    billingRequestId: 'br-ghost-1',
    turnForwarded: true,
    releaseTimer: null,
    slotHeartbeat: null,
    ...overrides,
  }
}

function makeBridgeCtx(
  opts: {
    uid?: bigint
    pgPool?: Pool
    codexReleaseCalls?: Array<{ accountId: bigint; slotId: string }>
    sentFrames?: string[]
    onCheckDrainComplete?: () => void
  } = {},
): { ctx: BridgeConnectionCtx; shared: BridgeSharedState } {
  const uid = opts.uid ?? 42n
  const activeBridgesByUid = new Map<string, Set<BridgeConnectionCtx>>()
  const shared = {
    deps: {
      pgPool: opts.pgPool,
      codexBinding: {
        acquire: async () => null,
        release: (accountId: bigint, slotId: string) => {
          opts.codexReleaseCalls?.push({ accountId, slotId })
        },
      },
    },
    adapters: {
      inboundSessionKey: () => 'agent:main:webchat:dm:sess-codex-1',
      observeUserContentReview: () => {},
      stripClientCreditBudget: () => {},
      runTrackedPreparation: () => {},
    },
    config: {
      maxFrameBytes: 65_536,
      maxBufferedBytes: 65_536,
      promptQueuePreparationTimeoutMs: 35_000,
    },
    activeBridgesByUid,
    registerUserWsSession: () => {},
    broadcastToUser: () => 0,
    releaseTerminalDispatch: (input: Parameters<typeof releaseTerminalDispatch>[1]) =>
      releaseTerminalDispatch(shared, input),
  } as unknown as BridgeSharedState

  const ctx = {
    shared,
    uid,
    containerId: 101,
    cleaned: false,
    authorityOn: false,
    attestState: 'ok',
    userDetached: false,
    endpoint: {},
    bridgeLog: null,
    modelCheckerHandle: null,
    agentModelResolverHandle: null,
    firstUserFrameAtMs: null,
    lastSeenModelId: null,
    clientBuildForConnection: null,
    turnActiveUntil: 0,
    userWs: {
      readyState: WebSocket.OPEN,
      send: (payload: string) => {
        opts.sentFrames?.push(payload)
      },
    },
    responseMilestoneTracker: { begin: () => {} },
    activeCodexTurnsByPeer: new Map<string, ActiveCodexTurnState>(),
    promptQueueDispatchCancellations: new Map(),
    pendingGrokLeaseReleases: new Map(),
    inflightCodexTurns: new Map<string, CodexTurnSnapshot>(),
    admittedDispatches: new Map<string, AdmittedDispatch>(),
    enrichmentDispatches: new Map(),
    enrichmentDeadlineChecks: new WeakMap(),
    cronOriginClaimWaiters: new Map(),
    refusedRecoveryJobs: new Map(),
    identityPreparations: new Map(),
    identityPreparationBytes: 0,
    forwardInboundFrame: () => true,
    checkDrainComplete: () => {
      opts.onCheckDrainComplete?.()
    },
    cleanup: () => {},
  } as unknown as BridgeConnectionCtx

  activeBridgesByUid.set(uid.toString(), new Set([ctx]))
  return { ctx, shared }
}

describe('OCV5-1536 — CODEX_TURN_BUSY enrichment cleanup & terminal dispatch release', () => {
  it('immediately terminalizes pretrackedEnrichment and settles cronOriginClaimWaiters on CODEX_TURN_BUSY', async () => {
    const terminalUpdates: unknown[][] = []
    const pgPool = {
      query: async (sql: string, params?: unknown[]) => {
        if (sql.includes("SET status = 'terminal'")) {
          terminalUpdates.push(params ?? [])
          return {
            rows: [
              {
                dispatch_id: 'disp-busy-1',
                user_id: '42',
                session_id: 'sess-codex-1',
                client_message_id: 'cm-busy-1',
                agent_id: 'main',
                model: DEFAULT_CODEX_ENGINE_MODEL,
                request_hash: 'hash-1',
                billing_request_id: 'br-busy-1',
                attempt_no: 1,
                status: 'terminal',
                outcome: 'executed_error',
                failure_code: 'codex_turn_busy',
                conflict_reason: null,
                resolution: null,
                resolved_at: null,
                client_notified: false,
                owner_id: 'bridge-1',
                lease_epoch: '1',
                lease_until: null,
                anchor_seq: '1',
                admitted_at: new Date(),
                accepted_at: null,
                terminal_at: new Date(),
                last_attempt_at: new Date(),
                visible_head: null,
                visible_at: null,
                producer_fenced_at: null,
                shutdown_ctx: null,
                agent_container_id: 101,
                runtime_kind: 'docker',
                trace_id: null,
              },
            ],
            rowCount: 1,
          }
        }
        return { rows: [], rowCount: 0 }
      },
    } as unknown as Pool

    const sentFrames: string[] = []
    const { ctx } = makeBridgeCtx({ pgPool, sentFrames })
    // Occupy the codex turn slot with an existing turn on the same session.
    ctx.activeCodexTurnsByPeer.set(codexPeerKey('sess-codex-1'), makeActiveCodexState())

    const record = makeAdmittedRecord()
    ctx.admittedDispatches.set(record.clientMessageId, record)
    const pretracked = trackEnrichmentDispatch(ctx, record)
    const claimPromise = beginCronOriginClaim(ctx, record.dispatchId)

    const frame = Buffer.from(
      JSON.stringify({
        type: 'inbound.message',
        channel: 'webchat',
        peer: { kind: 'dm', id: 'sess-codex-1' },
        agentId: 'main',
        model: DEFAULT_CODEX_ENGINE_MODEL,
        clientMessageId: record.clientMessageId,
        content: { text: 'cron follow-up' },
      }),
      'utf8',
    )

    executeAdmittedTurn(
      ctx,
      frame,
      false,
      'cron_origin',
      undefined,
      undefined,
      Date.now(),
      pretracked,
    )

    const claimResult = await claimPromise
    assert.deepEqual(claimResult, { kind: 'delivery_unknown' })
    assert.equal(pretracked.phase, 'terminalizing')
    assert.equal(pretracked.timer, null)
    assert.equal(ctx.enrichmentDispatches.has(record.clientMessageId), false)
    assert.equal(ctx.admittedDispatches.has(record.clientMessageId), false)
    assert.equal(ctx.cronOriginClaimWaiters.has(record.dispatchId), false)
    assert.equal(terminalUpdates.length, 1)
    assert.equal(terminalUpdates[0]?.[0], record.dispatchId)
    assert.equal(terminalUpdates[0]?.[2], 'codex_turn_busy')
    assert.ok(sentFrames.some((f) => f.includes('"CODEX_TURN_BUSY"')))
  })

  it('releases matching ghost codex slot, inflight turn, and admitted dispatch without touching another live clientMessageId', () => {
    const releasedSlots: Array<{ accountId: bigint; slotId: string }> = []
    let drainChecks = 0
    const { ctx, shared } = makeBridgeCtx({
      codexReleaseCalls: releasedSlots,
      onCheckDrainComplete: () => {
        drainChecks += 1
      },
    })

    const ghostState = makeActiveCodexState({
      clientMessageId: 'cm-ghost-1',
      billingRequestId: 'br-ghost-1',
      acquiredAccountId: 7n,
      acquiredSlotId: 'slot-7',
    })
    ctx.activeCodexTurnsByPeer.set(ghostState.peerKey, ghostState)
    ctx.inflightCodexTurns.set('br-ghost-1', {
      requestId: 'br-ghost-1',
      dispatchId: 'disp-ghost-1',
    } as unknown as CodexTurnSnapshot)
    ctx.admittedDispatches.set(
      'cm-ghost-1',
      makeAdmittedRecord({
        clientMessageId: 'cm-ghost-1',
        dispatchId: 'disp-ghost-1',
        billingRequestId: 'br-ghost-1',
      }),
    )

    // Non-matching clientMessageId must NOT release the live slot.
    const untouched = shared.releaseTerminalDispatch({
      uid: 42n,
      sessionId: 'sess-codex-1',
      clientMessageId: 'cm-other-turn',
      billingRequestId: 'br-other-turn',
      reason: 'reconciler_not_accepted',
    })
    assert.equal(untouched, 0)
    assert.equal(ctx.activeCodexTurnsByPeer.get(ghostState.peerKey), ghostState)
    assert.equal(ctx.inflightCodexTurns.has('br-ghost-1'), true)
    assert.equal(ctx.admittedDispatches.has('cm-ghost-1'), true)

    // Matching clientMessageId releases all ghost state and unblocks subsequent turns.
    const released = shared.releaseTerminalDispatch({
      uid: 42n,
      sessionId: 'sess-codex-1',
      clientMessageId: 'cm-ghost-1',
      billingRequestId: 'br-ghost-1',
      reason: 'reconciler_not_accepted',
    })
    assert.equal(released, 1)
    assert.equal(ctx.activeCodexTurnsByPeer.has(ghostState.peerKey), false)
    assert.equal(ctx.inflightCodexTurns.has('br-ghost-1'), false)
    assert.equal(ctx.admittedDispatches.has('cm-ghost-1'), false)
    assert.deepEqual(releasedSlots, [{ accountId: 7n, slotId: 'slot-7' }])
    assert.ok(drainChecks >= 1)

    // A new turn on the same session can now reserve the codex slot immediately.
    const nextReserved = reserveCodexTurnSlotOrReject({
      ctx,
      peerId: 'sess-codex-1',
      parsedFrame: { clientMessageId: 'cm-next-2' },
      turnLog: null,
      isPromptQueueDispatch: false,
      dispatchRequest: undefined,
      rejectPromptQueueDispatch: () => {},
    })
    assert.ok(nextReserved !== null)
    assert.equal(nextReserved.clientMessageId, 'cm-next-2')
  })

  it('invokes onDispatchRejected for follow-up rejected receipts so bridge clears active slot immediately', () => {
    const { ctx } = makeBridgeCtx()
    const ghostState = makeActiveCodexState({
      clientMessageId: 'cm-followup-rej',
      billingRequestId: 'br-followup-rej',
    })
    ctx.activeCodexTurnsByPeer.set(ghostState.peerKey, ghostState)
    ctx.inflightCodexTurns.set('br-followup-rej', {
      requestId: 'br-followup-rej',
      dispatchId: 'disp-followup-rej',
    } as unknown as CodexTurnSnapshot)

    const receiptFrame = JSON.stringify({
      type: 'outbound.control.turn_dispatch_receipt',
      dispatchId: 'disp-followup-rej',
      attemptNo: 1,
      sessionId: 'sess-codex-1',
      clientMessageId: 'cm-followup-rej',
      state: 'rejected',
      outcome: 'not_accepted',
    })

    const handled = handleTurnDispatchReceipt(receiptFrame, {
      pool: null,
      uid: 42n,
      admittedDispatches: ctx.admittedDispatches,
      enrichmentDispatches: ctx.enrichmentDispatches,
      claimEnrichmentTerminalization: () => true,
      acceptEnrichmentReceipt: () => true,
      dropAdmittedDispatch: () => {},
      settleCronOriginClaim: () => {},
      hasCronOriginClaim: () => false,
      noteDispatchStreamFrame: () => {},
      onDispatchRejected: (r) => {
        releaseTerminalDispatchForConnection(
          ctx,
          r.sessionId,
          r.clientMessageId,
          null,
          'receipt_rejected',
          r.dispatchId,
        )
      },
      broadcast: () => {},
      warn: () => {},
    })

    assert.equal(handled, true)
    assert.equal(ctx.activeCodexTurnsByPeer.has(ghostState.peerKey), false)
    assert.equal(ctx.inflightCodexTurns.has('br-followup-rej'), false)
  })
})
