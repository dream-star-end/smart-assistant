import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Pool } from 'pg'
import type { RemoteProbeSnapshot } from '@openclaude/protocol'
import {
  createRemoteLaneCapacityExhaustedError,
  isRemoteLaneCapacityExhaustedError,
} from '../account-pool/remoteBrainPool.js'
import { selectSelfhostRemoteDriverViaUnifiedRouter } from '../account-pool/remotePool/remoteDriverRouterSelection.js'
import { CrossPoolInstallMigrationCas } from '../account-pool/remotePool/selfhostCrossPoolSelector.js'
import {
  EXECUTION_SPAN_SHUTDOWN_CTX_KEY,
  ExecutionSpanRegistry,
  deriveRemoteSlotGroupId,
  embedExecutionSpanInShutdownCtx,
  resolveDispatchRowExecutionSpan,
  stampDispatchExecutionSpan,
  type ExecutionSpanDescriptor,
} from '../dispatch/executionSpanRegistry.js'
import { isHeadlessInternalSession } from '../dispatch/visibleOrphan.js'

const PROFILE_PARENT = '33333333-3333-4333-8333-333333333331'
const NODE_PARENT = '44444444-4444-4444-8444-444444444441'

function makeCcProbeSnapshot(): RemoteProbeSnapshot {
  return {
    schemaVersion: 4,
    engineId: 'cc',
    driverId: 'cc',
    driverVersion: '4.0.0',
    source: 'cli:probe',
    freshness: 'cli-observed',
    authPresent: true,
    accountObserved: true,
    cliVersion: '1.0.0',
    cliSha256: 'a'.repeat(64),
    rawResponseSha256: 'b'.repeat(64),
    observedAt: '2026-01-01T00:00:00.000Z',
    models: [
      {
        upstreamModelId: 'claude-sonnet-5-5',
        displayName: 'claude-sonnet-5-5',
        supportedEfforts: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
        supportsAdaptiveThinking: true,
        supportsVision: true,
      },
    ],
  }
}

describe('ExecutionSpanRegistry, zero-DDL stamp, and visibleOrphan headless classification (OCV5-1185 P1-1A)', () => {
  it('registers parent/child spans by rootTurnId, stamps shutdown_ctx without DDL, and classifies dispatch rows', async () => {
    const registry = new ExecutionSpanRegistry()
    const rootSpan = registry.register({
      spanId: 'disp-root-1',
      parentSpanId: null,
      rootTurnId: 'turn-root-1',
      dispatchMode: 'interactive_chat',
      timelineBinding: 'anchored_visible',
      billingScope: 'user_turn',
      leasePolicy: 'standard',
      slotGroupId: 'sg-rt-session1',
    })
    assert.equal(rootSpan.source, 'explicit')

    const childSpan = registry.register({
      dispatchId: 'disp-child-1',
      parentSpanId: 'disp-root-1',
      rootTurnId: 'turn-root-1',
      sessionKey: 'agent:main:delegate:roundtable:rt_seat_1',
      slotGroupId: 'sg-rt-session1',
    })
    assert.equal(childSpan.dispatchMode, 'roundtable_seat')
    assert.equal(childSpan.timelineBinding, 'sideband_board')
    assert.equal(registry.listChildren('disp-root-1').length, 1)
    assert.equal(registry.listByRootTurn('turn-root-1').length, 2)

    assert.equal(registry.remove('disp-child-1'), true)
    assert.equal(registry.listChildren('disp-root-1').length, 0)
    assert.equal(registry.listByRootTurn('turn-root-1').length, 1)

    // Zero-DDL stamp query merges into turn_dispatches.shutdown_ctx
    const executedQueries: Array<{ sql: string; params: readonly unknown[] }> = []
    const fakeQueryable = {
      async query(sql: string, params: readonly unknown[] = []) {
        executedQueries.push({ sql, params })
        return { rows: [], rowCount: 1 }
      },
    } as unknown as Parameters<typeof stampDispatchExecutionSpan>[0]
    const spanToStamp: ExecutionSpanDescriptor = {
      spanId: '55555555-5555-4555-8555-555555555555',
      parentSpanId: 'disp-root-1',
      rootTurnId: 'turn-root-1',
      dispatchMode: 'delegate',
      timelineBinding: 'headless_ephemeral',
      billingScope: 'user_turn',
      leasePolicy: 'extendable_headless',
      slotGroupId: 'sg-abcdef0123456789',
    }
    const stamped = await stampDispatchExecutionSpan(
      fakeQueryable,
      spanToStamp.spanId,
      spanToStamp,
    )
    assert.equal(stamped, true)
    assert.equal(executedQueries.length, 1)
    assert.match(executedQueries[0]!.sql, /UPDATE turn_dispatches/)
    assert.equal(executedQueries[0]!.params[1], EXECUTION_SPAN_SHUTDOWN_CTX_KEY)

    // resolveDispatchRowExecutionSpan honors snake_case PG row shutdown_ctx over legacy session_id
    const rowResolved = resolveDispatchRowExecutionSpan({
      dispatch_id: spanToStamp.spanId,
      session_id: 'regular-looking-session-id',
      shutdown_ctx: embedExecutionSpanInShutdownCtx(null, spanToStamp),
    })
    assert.equal(rowResolved.source, 'explicit')
    assert.equal(rowResolved.dispatchMode, 'delegate')
    assert.equal(rowResolved.timelineBinding, 'headless_ephemeral')
    assert.equal(rowResolved.slotGroupId, 'sg-abcdef0123456789')

    // visibleOrphan.isHeadlessInternalSession respects explicit spanContext as well as legacy prefixes
    assert.equal(isHeadlessInternalSession('regular-session-id'), false)
    assert.equal(
      isHeadlessInternalSession('regular-session-id', {
        shutdownCtx: embedExecutionSpanInShutdownCtx(null, spanToStamp),
      }),
      true,
    )
    assert.equal(
      isHeadlessInternalSession('agent:main:delegate:sub:12345678', {
        explicit: {
          spanId: 'visible-override',
          parentSpanId: null,
          rootTurnId: 'visible-override',
          dispatchMode: 'interactive_chat',
          timelineBinding: 'anchored_visible',
          billingScope: 'user_turn',
          leasePolicy: 'standard',
        },
      }),
      false,
    )
  })
})

describe('Parent-child slotGroupId co-location & yielded slot discounting in UnifiedPlacementRouter (OCV5-1185 P1-1B)', () => {
  it('discounts parent active slot and co-locates child span onto saturated parent profile when parentSpanYielded=true', async () => {
    const parentSessionKey = 'agent:main:webchat:dm:rt_leader_01'
    const slotGroupId = deriveRemoteSlotGroupId(42, parentSessionKey)
    assert.match(slotGroupId, /^sg-[0-9a-f]{16}$/)
    assert.equal(deriveRemoteSlotGroupId(42, slotGroupId), slotGroupId)

    const probe = makeCcProbeSnapshot()
    const makeFakePool = (activeGroupMatches: boolean): Pool =>
      ({
        async query(sql: string) {
          if (sql.includes('FROM information_schema') || sql.includes('logical_model_pool_bindings')) {
            const missingErr = Object.assign(new Error('relation does not exist'), {
              code: '42P01',
            })
            throw missingErr
          }
          if (sql.includes('SELECT driver_id') && sql.includes('FROM remote_agent_bindings')) {
            return { rows: [], rowCount: 0 }
          }
          if (sql.includes('WITH active_model_offers AS')) {
            // Single profile at max capacity (active_slots = 1, max_concurrent_lanes = 1)
            return {
              rows: [
                {
                  driver_id: 'cc',
                  profile_id: PROFILE_PARENT,
                  node_id: NODE_PARENT,
                  execution_ready: true,
                  verified_fingerprint: 'fp-ok',
                  weight: 100,
                  max_concurrent_lanes: 1,
                  active_slots: 1,
                  probe_snapshot: probe,
                  upstream_model_id: 'claude-sonnet-5-5',
                  canonical_model_id: 'claude-sonnet-5-5-remote',
                  rtt_ms_p50: 18,
                  has_healthy_legacy_offer: false,
                },
              ],
              rowCount: 1,
            }
          }
          if (sql.includes('SELECT DISTINCT profile_id::text')) {
            return {
              rows: activeGroupMatches ? [{ profile_id: PROFILE_PARENT }] : [],
              rowCount: activeGroupMatches ? 1 : 0,
            }
          }
          return { rows: [], rowCount: 0 }
        },
      }) as unknown as Pool

    // Without slot-group co-location, active_slots=1 === max_concurrent_lanes=1 rejects in router
    const unrelated = await selectSelfhostRemoteDriverViaUnifiedRouter(makeFakePool(false), {
      remotePoolV4: true,
      uid: 42,
      sessionKey: 'agent:main:webchat:dm:other_user_chat',
      canonicalModel: 'claude-sonnet-5-5-remote',
      engine: 'ccb',
    })
    assert.notEqual(unrelated.source, 'unified_placement_router')

    // Child span sharing parent's slotGroupId with parentSpanYielded=true co-locates cleanly via router
    const childRouted = await selectSelfhostRemoteDriverViaUnifiedRouter(makeFakePool(true), {
      remotePoolV4: true,
      uid: 42,
      sessionKey: 'agent:main:delegate:roundtable:rt_seat_child',
      slotGroupSessionKey: parentSessionKey,
      slotGroupId,
      parentSpanYielded: true,
      canonicalModel: 'claude-sonnet-5-5-remote',
      engine: 'ccb',
    })
    assert.equal(childRouted.source, 'unified_placement_router')
    assert.equal(childRouted.driverId, 'cc')
    assert.equal(childRouted.selectedProfileId, PROFILE_PARENT)
    assert.equal(childRouted.slotGroupId, slotGroupId)
    assert.equal(childRouted.parentSpanYielded, true)
    assert.equal(childRouted.coLocatedWithParentSlot, true)
  })

  it('tracks CrossPoolInstallMigrationCas state transitions and structured RemoteLaneCapacityExhaustedError', () => {
    const cas = new CrossPoolInstallMigrationCas()
    assert.equal(cas.getPhase(7, 'sess:1', 2), 'none')

    // Stage -> rollbackStaged on beforeCommit failure returns to 'none'
    assert.deepEqual(
      cas.casStage({
        uid: 7,
        sessionKey: 'sess:1',
        targetEpoch: 2,
        migrationId: 'mig-a',
        targetPoolKind: 'local_container',
      }),
      { ok: true, phase: 'staged' },
    )
    cas.rollbackStaged(7, 'sess:1', 2, 'mig-a')
    assert.equal(cas.getPhase(7, 'sess:1', 2), 'none')

    // Stage -> Deliver -> Ack blocks stale duplicate redelivery
    cas.casStage({
      uid: 7,
      sessionKey: 'sess:1',
      targetEpoch: 2,
      migrationId: 'mig-b',
      targetPoolKind: 'local_container',
    })
    const delivered = cas.casDeliver({
      uid: 7,
      sessionKey: 'sess:1',
      targetEpoch: 2,
      migrationId: 'mig-b',
      targetPoolKind: 'local_container',
    })
    assert.equal(delivered.ok, true)
    assert.equal(delivered.phase, 'delivered')
    assert.equal(delivered.duplicateBlocked, false)

    const acked = cas.casAck({
      uid: 7,
      sessionKey: 'sess:1',
      targetEpoch: 2,
      migrationId: 'mig-b',
    })
    assert.deepEqual(acked, { ok: true, phase: 'acked' })

    const dupAfterAck = cas.casDeliver({
      uid: 7,
      sessionKey: 'sess:1',
      targetEpoch: 2,
      migrationId: 'mig-b',
      targetPoolKind: 'local_container',
    })
    assert.equal(dupAfterAck.ok, false)
    assert.equal(dupAfterAck.duplicateBlocked, true)

    // Structured RemoteLaneCapacityExhaustedError preserves sticky-full diagnostics
    const capErr = createRemoteLaneCapacityExhaustedError({
      profiles: [PROFILE_PARENT],
      stickyProfileId: PROFILE_PARENT,
      eligibleAlternativeProfileIds: ['prof-alt-2'],
    })
    assert.equal(isRemoteLaneCapacityExhaustedError(capErr), true)
    assert.equal(capErr.code, 'REMOTE_LANE_CAPACITY_EXHAUSTED')
    assert.equal(capErr.reason, 'sticky_profile_full')
    assert.equal(capErr.retryable, true)
    assert.deepEqual(capErr.eligibleAlternativeProfileIds, ['prof-alt-2'])
  })
})
