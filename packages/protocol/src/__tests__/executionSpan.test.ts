import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  EXECUTION_SPAN_HEADER,
  EXECUTION_SPAN_ROOT_TURN_HEADER,
  EXECUTION_SPAN_SHUTDOWN_CTX_KEY,
  EXECUTION_SPAN_SLOT_GROUP_HEADER,
  ORTHOGONAL_CAPSULE_RESUME_PREFIX,
  SlotYieldCoordinator,
  VERIFICATION_REQUEST_LIKE_ALL,
  buildVerificationRequestLikePattern,
  decodeExecutionSpanHeader,
  embedExecutionSpanInShutdownCtx,
  encodeExecutionSpanHeader,
  extractExecutionSpanFromShutdownCtx,
  extractVerificationRunId,
  formatOrthogonalCapsuleToken,
  formatRoundtableSlotGroupId,
  hasExtendableHeadlessLease,
  isHeadlessExecutionSpan,
  normalizeSlotGroupId,
  parseOrthogonalResumeToken,
  resolveExecutionSpan,
  shouldAutoPromoteHeadlessDispatch,
  type ExecutionSpanDescriptor,
} from '../collaboration.js'

describe('ExecutionSpan codec & legacy prefix compatibility (OCV5-1185 P1-1A)', () => {
  it('resolves explicit ExecutionSpanDescriptor from explicit, shutdownCtx, manifest, and HTTP headers', () => {
    const explicitSpan: ExecutionSpanDescriptor = {
      spanId: 'span-rt-seat-1',
      parentSpanId: 'span-parent-1',
      rootTurnId: 'root-turn-1',
      dispatchMode: 'roundtable_seat',
      timelineBinding: 'sideband_board',
      billingScope: 'user_turn',
      leasePolicy: 'extendable_headless',
      slotGroupId: 'sg-rt-alpha',
    }

    // 1. Direct explicit input overrides legacy prefixes
    const fromDirect = resolveExecutionSpan({
      explicit: explicitSpan,
      billingRequestId: 'rdv-legacy-ignored',
      sessionKey: 'agent:main:webchat:dm:chat12345',
    })
    assert.equal(fromDirect.source, 'explicit')
    assert.equal(fromDirect.spanId, 'span-rt-seat-1')
    assert.equal(fromDirect.parentSpanId, 'span-parent-1')
    assert.equal(fromDirect.rootTurnId, 'root-turn-1')
    assert.equal(fromDirect.dispatchMode, 'roundtable_seat')
    assert.equal(fromDirect.timelineBinding, 'sideband_board')
    assert.equal(fromDirect.billingScope, 'user_turn')
    assert.equal(fromDirect.leasePolicy, 'extendable_headless')
    assert.equal(fromDirect.slotGroupId, 'sg-rt-alpha')
    assert.equal(isHeadlessExecutionSpan(fromDirect), true)
    assert.equal(shouldAutoPromoteHeadlessDispatch(fromDirect), true)
    assert.equal(hasExtendableHeadlessLease(fromDirect), true)

    // 2. Zero-DDL shutdown_ctx embedding preserves existing shutdown markers
    const shutdownCtx = embedExecutionSpanInShutdownCtx(
      { gatewayExitedAt: '2026-12-10T00:00:00.000Z' },
      explicitSpan,
    )
    assert.equal(shutdownCtx.gatewayExitedAt, '2026-12-10T00:00:00.000Z')
    assert.deepEqual(extractExecutionSpanFromShutdownCtx(shutdownCtx), explicitSpan)

    const fromShutdown = resolveExecutionSpan({ shutdownCtx })
    assert.equal(fromShutdown.source, 'explicit')
    assert.equal(fromShutdown.timelineBinding, 'sideband_board')
    assert.equal(fromShutdown.slotGroupId, 'sg-rt-alpha')

    // 3. Manifest embedding
    const fromManifest = resolveExecutionSpan({
      manifest: { [EXECUTION_SPAN_SHUTDOWN_CTX_KEY]: explicitSpan },
    })
    assert.equal(fromManifest.source, 'explicit')
    assert.equal(fromManifest.dispatchMode, 'roundtable_seat')

    // 4. Wire header round-trip + supplemental slot-group / root-turn headers
    const encoded = encodeExecutionSpanHeader({ ...explicitSpan, slotGroupId: undefined })
    assert.equal(decodeExecutionSpanHeader(encoded)?.spanId, 'span-rt-seat-1')
    const fromHeaders = resolveExecutionSpan({
      headers: {
        [EXECUTION_SPAN_HEADER]: encoded,
        [EXECUTION_SPAN_SLOT_GROUP_HEADER]: 'sg-header-group',
        [EXECUTION_SPAN_ROOT_TURN_HEADER]: 'hdr-root-turn',
      },
    })
    assert.equal(fromHeaders.source, 'explicit')
    assert.equal(fromHeaders.slotGroupId, 'sg-header-group')
    assert.equal(fromHeaders.rootTurnId, 'root-turn-1')
  })

  it('falls back losslessly across legacy prefixes and internal sessionKey shapes', () => {
    const runUuid = '11111111-1111-4111-8111-111111111111'
    const verifySpan = resolveExecutionSpan({
      billingRequestId: `rdv-${runUuid}-g1-2`,
      sessionKey: 'agent:v4verify:codex:probe',
    })
    assert.equal(verifySpan.source, 'legacy_inferred')
    assert.equal(verifySpan.dispatchMode, 'verification')
    assert.equal(verifySpan.timelineBinding, 'headless_ephemeral')
    assert.equal(verifySpan.billingScope, 'verification_budget')
    assert.equal(verifySpan.leasePolicy, 'extendable_headless')
    assert.equal(verifySpan.verificationRunId, runUuid)
    assert.equal(extractVerificationRunId('rdv-compact42-turn1'), 'compact42')
    assert.equal(buildVerificationRequestLikePattern(runUuid), `rdv-${runUuid}-%`)
    assert.equal(buildVerificationRequestLikePattern(null), VERIFICATION_REQUEST_LIKE_ALL)

    const commissionSpan = resolveExecutionSpan({
      ownerId: 'commission-prof-9',
      sessionKey: 'agent:main:webchat:dm:commission_prof9',
    })
    assert.equal(commissionSpan.dispatchMode, 'commissioning')
    assert.equal(commissionSpan.timelineBinding, 'headless_ephemeral')
    assert.equal(commissionSpan.billingScope, 'system_exempt')
    assert.equal(commissionSpan.leasePolicy, 'extendable_headless')

    const delegateSpan = resolveExecutionSpan({
      clientMessageId: 'drl-msg-001',
      ownerId: 'delegate-remote:42:abcd1234',
      sessionKey: 'agent:main:delegate:subagent:1234567890',
      parentTurnKey: 'a'.repeat(64),
    })
    assert.equal(delegateSpan.dispatchMode, 'delegate')
    assert.equal(delegateSpan.timelineBinding, 'headless_ephemeral')
    assert.equal(delegateSpan.billingScope, 'user_turn')
    assert.equal(delegateSpan.leasePolicy, 'extendable_headless')
    assert.equal(delegateSpan.parentSpanId, 'a'.repeat(64))
    assert.equal(delegateSpan.rootTurnId, 'a'.repeat(64))

    const roundtableChildSpan = resolveExecutionSpan({
      sessionKey: 'agent:main:delegate:roundtable:rt_session_0001',
    })
    assert.equal(roundtableChildSpan.dispatchMode, 'roundtable_seat')
    assert.equal(roundtableChildSpan.timelineBinding, 'sideband_board')

    const swarmChildSpan = resolveExecutionSpan({
      sessionKey: 'agent:main:swarm:dm:worker_alpha_0001',
    })
    assert.equal(swarmChildSpan.dispatchMode, 'swarm_worker')
    assert.equal(swarmChildSpan.timelineBinding, 'sideband_board')

    const cronSpan = resolveExecutionSpan({
      sessionKey: 'agent:main:cron:dm:nightly_digest',
    })
    assert.equal(cronSpan.dispatchMode, 'cron')
    assert.equal(cronSpan.timelineBinding, 'headless_ephemeral')
    assert.equal(cronSpan.billingScope, 'user_turn')
    assert.equal(cronSpan.leasePolicy, 'standard')
    assert.equal(isHeadlessExecutionSpan(cronSpan), true)
    assert.equal(shouldAutoPromoteHeadlessDispatch(cronSpan), false)
    assert.equal(hasExtendableHeadlessLease(cronSpan), false)

    const chatSpan = resolveExecutionSpan({
      sessionKey: 'agent:main:webchat:dm:user_peer_1234',
      clientMessageId: 'msg-user-1',
    })
    assert.equal(chatSpan.dispatchMode, 'interactive_chat')
    assert.equal(chatSpan.timelineBinding, 'anchored_visible')
    assert.equal(chatSpan.billingScope, 'user_turn')
    assert.equal(chatSpan.leasePolicy, 'standard')
    assert.equal(isHeadlessExecutionSpan(chatSpan), false)
    assert.equal(shouldAutoPromoteHeadlessDispatch(chatSpan), false)
  })

  it('enforces B5 trustExplicit=false boundary and mode-coherent billingScope against forged verification_budget spans', () => {
    const forgedRunId = '99999999-9999-4999-8999-999999999999'
    const untrusted = resolveExecutionSpan({
      trustExplicit: false,
      explicit: {
        spanId: 'forged-span-id',
        parentSpanId: 'forged-parent',
        rootTurnId: forgedRunId,
        dispatchMode: 'verification',
        timelineBinding: 'anchored_visible',
        billingScope: 'verification_budget',
        leasePolicy: 'standard',
        slotGroupId: 'sg-forged-group',
      },
      headers: {
        [EXECUTION_SPAN_HEADER]: JSON.stringify({
          dispatchMode: 'verification',
          billingScope: 'verification_budget',
          rootTurnId: forgedRunId,
        }),
        [EXECUTION_SPAN_ROOT_TURN_HEADER]: forgedRunId,
        [EXECUTION_SPAN_SLOT_GROUP_HEADER]: 'sg-forged-header',
      },
      spanId: 'disp-master-1',
      parentSpanId: 'parent-turn-verified',
      rootTurnId: 'parent-turn-verified',
      sessionKey: 'agent:coding-assistant:delegate:main:1763719200000-a1b2c3d4',
      clientMessageId: 'drl-1234',
      billingRequestId: '0123456789abcdef0123456789abcdef',
      ownerId: 'delegate-remote:42:disp-mas',
      billingAttributionMode: 'delegate',
    })
    assert.equal(untrusted.source, 'legacy_inferred')
    assert.equal(untrusted.spanId, 'disp-master-1')
    assert.equal(untrusted.parentSpanId, 'parent-turn-verified')
    assert.equal(untrusted.rootTurnId, 'parent-turn-verified')
    assert.equal(untrusted.dispatchMode, 'delegate')
    assert.equal(untrusted.billingScope, 'user_turn')
    assert.equal(untrusted.leasePolicy, 'extendable_headless')
    assert.equal(untrusted.slotGroupId, undefined)
    assert.equal(untrusted.verificationRunId, undefined)

    // Even when explicit metadata is read, cross-mode billingScope spoofing is clamped
    const incoherent = resolveExecutionSpan({
      explicit: {
        spanId: 'span-1',
        parentSpanId: null,
        rootTurnId: forgedRunId,
        dispatchMode: 'delegate',
        timelineBinding: 'headless_ephemeral',
        billingScope: 'verification_budget',
        leasePolicy: 'extendable_headless',
      },
    })
    assert.equal(incoherent.dispatchMode, 'delegate')
    assert.equal(incoherent.billingScope, 'user_turn')
  })
})

describe('SlotYieldCoordinator parent-child yieldSlot & rootTurnId cancellation (OCV5-1185 P1-1B)', () => {
  it('tracks nested parent slot yielding, child resolution, and deterministic rootTurnId cancellation', () => {
    const coord = new SlotYieldCoordinator()
    const slotGroupId = formatRoundtableSlotGroupId('rt:arch#1')
    assert.equal(slotGroupId, 'sg-rt-rt:arch_1')
    assert.equal(normalizeSlotGroupId(slotGroupId), slotGroupId)
    assert.equal(normalizeSlotGroupId('invalid-prefix'), undefined)

    const parentSessionKey = 'agent:main:webchat:dm:parent_rt_1'
    const init = {
      parentSpanId: 'rt-span-1',
      rootTurnId: 'root-turn-xyz',
      sessionKey: parentSessionKey,
      slotGroupId,
    }

    const initial = coord.registerParentSpan(init)
    assert.equal(initial.parentSpanYielded, false)
    assert.equal(initial.activeYieldDepth, 0)

    const lease1 = coord.beginParentYield(init)
    assert.equal(coord.getSnapshotBySessionKey(parentSessionKey)?.parentSpanYielded, true)
    assert.equal(coord.getSnapshotBySlotGroupId(slotGroupId)?.activeYieldDepth, 1)

    const lease2 = coord.beginParentYield(init)
    assert.equal(coord.getSnapshotBySessionKey(parentSessionKey)?.activeYieldDepth, 2)

    const childCtx = coord.resolveChildSlotContext({ parentSessionKey })
    assert.deepEqual(childCtx, {
      slotGroupId,
      parentSpanId: 'rt-span-1',
      rootTurnId: 'root-turn-xyz',
      parentSpanYielded: true,
      cancelled: false,
    })

    // Idempotent release on lease1 keeps depth=1 until lease2 releases
    lease1.release()
    lease1.release()
    assert.equal(coord.getSnapshotBySessionKey(parentSessionKey)?.parentSpanYielded, true)
    assert.equal(coord.getSnapshotBySessionKey(parentSessionKey)?.activeYieldDepth, 1)

    lease2.release()
    assert.equal(coord.getSnapshotBySessionKey(parentSessionKey)?.parentSpanYielded, false)
    assert.equal(coord.getSnapshotBySessionKey(parentSessionKey)?.activeYieldDepth, 0)

    // Attach two child spans, detach one, and verify cancelRootTurn fans out to remaining active child
    const cancelledReasons: string[] = []
    const detachA = coord.attachChildSpan({
      childSpanId: 'child-seat-a',
      parentSessionKey,
      onCancel: (reason) => cancelledReasons.push(`a:${reason}`),
    })
    coord.attachChildSpan({
      childSpanId: 'child-seat-b',
      slotGroupId,
      onCancel: (reason) => cancelledReasons.push(`b:${reason}`),
    })
    assert.deepEqual(coord.getSnapshotBySessionKey(parentSessionKey)?.activeChildSpanIds, [
      'child-seat-a',
      'child-seat-b',
    ])

    detachA()
    const notified = coord.cancelRootTurn('root-turn-xyz', 'user_stopped_roundtable')
    assert.equal(notified, 1)
    assert.deepEqual(cancelledReasons, ['b:user_stopped_roundtable'])
    assert.equal(coord.resolveChildSlotContext({ slotGroupId })?.cancelled, true)
    assert.equal(
      coord.resolveChildSlotContext({ slotGroupId })?.cancelReason,
      'user_stopped_roundtable',
    )

    // Late child attaching after rootTurn cancellation is cancelled immediately
    const lateCancelled: string[] = []
    coord.attachChildSpan({
      childSpanId: 'child-seat-late',
      rootTurnId: 'root-turn-xyz',
      onCancel: (reason) => lateCancelled.push(reason),
    })
    assert.deepEqual(lateCancelled, ['user_stopped_roundtable'])

    coord.clearParentSpan(parentSessionKey)
    assert.equal(coord.getSnapshotBySessionKey(parentSessionKey), null)
    assert.equal(coord.getSnapshotBySlotGroupId(slotGroupId), null)
  })

  it('isolates B6 new execution generation after cancelRootTurn from stale callbacks, late cancelRootTurn, and late lease release', () => {
    const coord = new SlotYieldCoordinator()
    const sessionKey = 'agent:main:webchat:dm:rt_resume_b6'
    const slotGroupId = formatRoundtableSlotGroupId('rt_resume_b6')

    const gen1Init = {
      parentSpanId: 'rt-span-b6',
      rootTurnId: 'rt-root-b6',
      sessionKey,
      slotGroupId,
    }
    const staleLease = coord.beginParentYield(gen1Init)
    const gen1Cancels: string[] = []
    coord.attachChildSpan({
      childSpanId: 'gen1-child',
      parentSessionKey: sessionKey,
      rootTurnId: 'rt-root-b6',
      onCancel: (r) => gen1Cancels.push(r),
    })

    // User clicks stop on generation 1
    coord.cancelRootTurn('rt-root-b6', 'user_stop')
    assert.deepEqual(gen1Cancels, ['user_stop'])
    assert.equal(coord.isRootTurnCancelled('rt-root-b6'), true)
    assert.equal(coord.resolveChildSlotContext({ parentSessionKey: sessionKey })?.cancelled, true)

    // User replies in same session -> advances to generation 2
    const gen2Init = {
      parentSpanId: 'rt-span-b6:g2',
      rootTurnId: 'rt-root-b6:g2',
      sessionKey,
      slotGroupId,
    }
    coord.registerParentSpan(gen2Init)
    const gen2Lease = coord.beginParentYield(gen2Init)

    // Stale lease release from gen 1 MUST NOT decrement gen 2 activeYieldDepth
    staleLease.release()
    assert.equal(coord.getSnapshotBySessionKey(sessionKey)?.generation, 2)
    assert.equal(coord.getSnapshotBySessionKey(sessionKey)?.activeYieldDepth, 1)
    assert.equal(coord.getSnapshotBySessionKey(sessionKey)?.cancelled, false)
    assert.equal(coord.isRootTurnCancelled('rt-root-b6:g2'), false)

    const gen2Cancels: string[] = []
    coord.attachChildSpan({
      childSpanId: 'gen2-child',
      parentSessionKey: sessionKey,
      rootTurnId: 'rt-root-b6:g2',
      onCancel: (r) => gen2Cancels.push(r),
    })

    // Late cancelRootTurn or late child attach targeting gen 1 stays isolated to gen 1
    coord.cancelRootTurn('rt-root-b6', 'late_old_abort')
    const lateGen1ChildCancels: string[] = []
    coord.attachChildSpan({
      childSpanId: 'gen1-straggler',
      parentSessionKey: sessionKey,
      rootTurnId: 'rt-root-b6',
      onCancel: (r) => lateGen1ChildCancels.push(r),
    })
    assert.deepEqual(lateGen1ChildCancels, ['late_old_abort'])
    assert.deepEqual(gen2Cancels, [])
    assert.equal(coord.resolveChildSlotContext({ parentSessionKey: sessionKey })?.cancelled, false)
    assert.equal(coord.resolveChildSlotContext({ parentSessionKey: sessionKey })?.parentSpanYielded, true)

    gen2Lease.release()
    assert.equal(coord.getSnapshotBySessionKey(sessionKey)?.parentSpanYielded, false)
  })
})

describe('Orthogonal EngineStateCapsule resume token codec (OCV5-1185 P1-2A)', () => {
  it('parses pure nativeSessionId, orthocapsule:<64hex>:<id>, and legacy remotev4:<uuid>:<id> compatibly', () => {
    const pureId = 'sess_native_01HZY9ABCDEF'
    const digest = 'AB'.repeat(32)
    const opUuid = '22222222-2222-4222-8222-222222222222'

    assert.deepEqual(parseOrthogonalResumeToken(pureId), {
      kind: 'orthogonal',
      nativeSessionId: pureId,
      capsuleDigest: null,
      legacyOperationId: null,
    })

    const orthoToken = formatOrthogonalCapsuleToken(digest, pureId)
    assert.equal(
      orthoToken,
      `${ORTHOGONAL_CAPSULE_RESUME_PREFIX}${digest.toLowerCase()}:${pureId}`,
    )
    assert.deepEqual(parseOrthogonalResumeToken(orthoToken), {
      kind: 'orthogonal',
      nativeSessionId: pureId,
      capsuleDigest: digest.toLowerCase(),
      legacyOperationId: null,
    })

    const legacyToken = `remotev4:${opUuid.toUpperCase()}:${pureId}`
    assert.deepEqual(parseOrthogonalResumeToken(legacyToken), {
      kind: 'legacy_bound',
      nativeSessionId: pureId,
      capsuleDigest: null,
      legacyOperationId: opUuid,
    })

    // Rejects malformed / unsafe tokens
    assert.equal(parseOrthogonalResumeToken(''), null)
    assert.equal(parseOrthogonalResumeToken(null), null)
    assert.equal(parseOrthogonalResumeToken('../traversal'), null)
    assert.equal(parseOrthogonalResumeToken('remotev4:not-a-uuid:sess1'), null)
    assert.equal(parseOrthogonalResumeToken('orthocapsule:shortdigest:sess1'), null)
    assert.throws(() => formatOrthogonalCapsuleToken('bad', pureId), /ORTHOGONAL_CAPSULE_TOKEN_INVALID/)
  })
})
