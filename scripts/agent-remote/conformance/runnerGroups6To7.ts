/**
 * Conformance Groups 6–7 (`R6`, `R7`) for `remote-driver-v4` (`OCV5-749`).
 * Zero driver-specific (`cc`/`codex`/`antigravity`) conditionals (`AC-2`, `AC-6`).
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  placeRemoteDriverLane,
  recordRemoteDriverLaneState,
} from '../../../packages/commercial/src/account-pool/remotePool/index.js'
import {
  assertTurnFailed,
  assertTurnOk,
  createAsyncBarrier,
  greenEnvLabel,
  waitForPromiseWithTimeout,
} from './runnerHelpers.js'
import type { ConformanceHarness, GroupResult } from './types.js'

/**
 * Group 6: Same-Account 2-Session Overlap & Independent `(node, engine, profile)` Cap=5.
 */
export async function runGroup6(h: ConformanceHarness): Promise<GroupResult> {
  const t0 = Date.now()

  // 6.1 Rendezvous-barrier proof of simultaneous execution on the SAME account (`profileId` + `authEpoch`).
  const syncA = createAsyncBarrier()
  const syncB = createAsyncBarrier()
  let releaseBoth!: () => void
  const sharedRelease = new Promise<void>((r) => {
    releaseBoth = r
  })
  const [laneA, laneB] = await Promise.all([
    h.openLane({
      sessionIndex: 61,
      dedicatedToolHost: true,
      writeOnlyTools: true,
      toolExecutionBarrier: {
        onArrive: () => syncA.barrier.onArrive(),
        waitRelease: sharedRelease,
      },
    }),
    h.openLane({
      sessionIndex: 62,
      dedicatedToolHost: true,
      writeOnlyTools: true,
      toolExecutionBarrier: {
        onArrive: () => syncB.barrier.onArrive(),
        waitRelease: sharedRelease,
      },
    }),
  ])
  assert.equal(laneA.placed.binding.profileId, laneB.placed.binding.profileId)
  assert.equal(laneA.placed.binding.authEpoch, laneB.placed.binding.authEpoch)
  assert.notEqual(laneA.placed.spec.manifest.root, laneB.placed.spec.manifest.root)

  const sentA = join(laneA.containerCwd, 'g6-sentinel-a.txt')
  const sentB = join(laneB.containerCwd, 'g6-sentinel-b.txt')

  const [turnA, turnB] = await Promise.all([
    laneA.submitTurn(h.buildWritePrompt(sentA, 'OVERLAP_A')),
    laneB.submitTurn(h.buildWritePrompt(sentB, 'OVERLAP_B')),
  ])

  const [aArrived, bArrived] = await Promise.all([
    waitForPromiseWithTimeout(syncA.waitArrived, h.barrierTimeoutMs),
    waitForPromiseWithTimeout(syncB.waitArrived, h.barrierTimeoutMs),
  ])
  releaseBoth()
  assert.equal(
    aArrived && bArrived,
    true,
    'Both same-account sessions MUST execute simultaneously at barrier',
  )

  const [sumA, sumB] = await Promise.all([turnA.run.summary, turnB.run.summary])
  assertTurnOk(sumA, laneA, 'Group 6 session A')
  assertTurnOk(sumB, laneB, 'Group 6 session B')
  assert.equal(readFileSync(sentA, 'utf8'), 'OVERLAP_A')
  assert.equal(readFileSync(sentB, 'utf8'), 'OVERLAP_B')
  assert.notEqual(laneA.adapter.nativeSessionId, laneB.adapter.nativeSessionId)

  // 6.2 Fill remaining 3 slots (`slots 3, 4, 5`) on `(nodeId, engineId, profileId)` -> 6th rejects -> peer engine admits!
  const extraPlacements = await Promise.all(
    [3, 4, 5].map((slotIdx) =>
      placeRemoteDriverLane(
        {
          uid: h.uid,
          containerDbId: '7',
          dockerId: 'd'.repeat(64),
          sessionKey: `agent:main:webchat:dm:g6_cap_${h.driverId}_${slotIdx}_${randomUUID().slice(0, 6)}`,
          canonicalModel: h.canonicalModel,
          driverId: h.driverId,
        },
        h.placeLaneOptions(),
      ),
    ),
  )

  await assert.rejects(
    placeRemoteDriverLane(
      {
        uid: h.uid,
        containerDbId: '7',
        dockerId: 'd'.repeat(64),
        sessionKey: `agent:main:webchat:dm:g6_cap_${h.driverId}_6_${randomUUID().slice(0, 6)}`,
        canonicalModel: h.canonicalModel,
        driverId: h.driverId,
      },
      h.placeLaneOptions(),
    ),
    /REMOTE_LANE_CAPACITY_EXHAUSTED/,
  )

  // Cross-engine profile on the SAME `nodeId` MUST still admit while `h.driverId` is 5/5 full!
  const peerPlaced = await placeRemoteDriverLane(
    {
      uid: h.uid,
      containerDbId: '7',
      dockerId: 'd'.repeat(64),
      sessionKey: `agent:main:webchat:dm:g6_peer_${h.peerDriverId}_${randomUUID().slice(0, 6)}`,
      canonicalModel: h.peerCanonicalModel,
      driverId: h.peerDriverId,
    },
    h.placeLaneOptions(),
  )
  assert.ok(peerPlaced.binding.operationId)

  await recordRemoteDriverLaneState(
    peerPlaced.binding.operationId,
    peerPlaced.generation,
    'released',
    h.pool,
  )
  for (const p of extraPlacements) {
    await recordRemoteDriverLaneState(p.binding.operationId, p.generation, 'released', h.pool)
  }
  await laneA.closeLane()
  await laneB.closeLane()

  // --- RED CONTROL: Inject real sandbox placement faults (`account_mutex` & `shared_node_cap_5`) into `placeRemoteDriverLane` ---
  let redOverlapCaught = false
  let posSimultaneousRendezvous = false
  let mutexBlockedAttempts = 0
  let bPlacedWhileAActive = false
  let aReleasedAtPerfMs = 0
  let bArrivedAtPerfMs = 0
  let redSharedCapCaught = false
  let redSharedCapError = ''
  {
    // (1a) Positive sandbox baseline (no fault): prove A and B achieve simultaneous barrier rendezvous!
    const posSyncA = createAsyncBarrier()
    const posSyncB = createAsyncBarrier()
    let releasePosBoth!: () => void
    const posSharedRelease = new Promise<void>((r) => {
      releasePosBoth = r
    })
    const [posLaneA, posLaneB] = await Promise.all([
      h.openFaultInjectionLane({
        sessionIndex: 599,
        dedicatedToolHost: true,
        writeOnlyTools: true,
        toolExecutionBarrier: {
          onArrive: () => posSyncA.barrier.onArrive(),
          waitRelease: posSharedRelease,
        },
      }),
      h.openFaultInjectionLane({
        sessionIndex: 600,
        dedicatedToolHost: true,
        writeOnlyTools: true,
        toolExecutionBarrier: {
          onArrive: () => posSyncB.barrier.onArrive(),
          waitRelease: posSharedRelease,
        },
      }),
    ])
    const posSentA = join(posLaneA.containerCwd, 'g6-pos-a.txt')
    const posSentB = join(posLaneB.containerCwd, 'g6-pos-b.txt')
    const [posTurnA, posTurnB] = await Promise.all([
      posLaneA.submitTurn(`SENTINEL_WRITE:${posSentA}:POS_A`),
      posLaneB.submitTurn(`SENTINEL_WRITE:${posSentB}:POS_B`),
    ])
    const [posAArrived, posBArrived] = await Promise.all([
      waitForPromiseWithTimeout(posSyncA.waitArrived, 25_000),
      waitForPromiseWithTimeout(posSyncB.waitArrived, 25_000),
    ])
    posSimultaneousRendezvous = posAArrived && posBArrived
    releasePosBoth()
    assert.equal(
      posSimultaneousRendezvous,
      true,
      'Sandbox baseline must achieve simultaneous barrier rendezvous',
    )
    const [posSumA, posSumB] = await Promise.all([posTurnA.run.summary, posTurnB.run.summary])
    assertTurnOk(posSumA, posLaneA, 'Group 6 sandbox baseline A')
    assertTurnOk(posSumB, posLaneB, 'Group 6 sandbox baseline B')
    await Promise.all([posLaneA.closeLane(), posLaneB.closeLane()])

    // (1b) `testFaultSandboxMode: 'account_mutex'` serializes same-account placement (`cap = 1`).
    const mutexSyncA = createAsyncBarrier()
    const mutexSyncB = createAsyncBarrier()
    const redMutexA = await h.openFaultInjectionLane({
      sessionIndex: 601,
      dedicatedToolHost: true,
      writeOnlyTools: true,
      testFaultSandboxMode: 'account_mutex',
      toolExecutionBarrier: mutexSyncA.barrier,
    })
    const redSentA = join(redMutexA.containerCwd, 'g6-red-mutex-a.txt')
    const redTurnA = await redMutexA.submitTurn(`SENTINEL_WRITE:${redSentA}:MUTEX_A`)
    assert.equal(await waitForPromiseWithTimeout(mutexSyncA.waitArrived, 25_000), true)

    let aStillActive = true
    let resolveMinBlocks!: () => void
    const minBlocksReached = new Promise<void>((res) => {
      resolveMinBlocks = res
    })
    const redMutexBTask = (async () => {
      const lane = await h.openFaultInjectionLane({
        sessionIndex: 602,
        dedicatedToolHost: true,
        writeOnlyTools: true,
        testFaultSandboxMode: 'account_mutex',
        onAccountMutexBlocked: (attempt) => {
          mutexBlockedAttempts = attempt
          if (attempt >= 3) resolveMinBlocks()
        },
        toolExecutionBarrier: mutexSyncB.barrier,
      })
      if (aStillActive) {
        bPlacedWhileAActive = true
      }
      const sentB = join(lane.containerCwd, 'g6-red-mutex-b.txt')
      const turn = await lane.submitTurn(`SENTINEL_WRITE:${sentB}:MUTEX_B`)
      return { lane, turn }
    })()

    assert.equal(
      await waitForPromiseWithTimeout(minBlocksReached, 5_000),
      true,
      'Session B placement must be blocked >= 3 times while Session A holds account_mutex',
    )
    const bArrivedWhileAHeld = await waitForPromiseWithTimeout(mutexSyncB.waitArrived, 100)
    mutexSyncA.release()
    assertTurnOk(await redTurnA.run.summary, redMutexA, 'Group 6 red mutex session A')
    aReleasedAtPerfMs = performance.now()
    aStillActive = false
    await redMutexA.closeLane()

    const { lane: redMutexB, turn: redTurnB } = await redMutexBTask
    assert.equal(await waitForPromiseWithTimeout(mutexSyncB.waitArrived, 25_000), true)
    bArrivedAtPerfMs = performance.now()
    mutexSyncB.release()
    assertTurnOk(await redTurnB.run.summary, redMutexB, 'Group 6 red mutex session B')
    await redMutexB.closeLane()

    if (
      posSimultaneousRendezvous &&
      mutexBlockedAttempts >= 3 &&
      !bPlacedWhileAActive &&
      !bArrivedWhileAHeld &&
      bArrivedAtPerfMs > aReleasedAtPerfMs
    ) {
      redOverlapCaught = true
    }

    // (2) `testFaultSandboxMode: 'shared_node_cap_5'` counts node-wide active bindings (`cap = 5`),
    //     causing cross-engine `placeRemoteDriverLane` for `h.peerDriverId` to fail!
    const sbxCanonical = h.mode === 'live-node' ? h.faultCanonicalModel : h.canonicalModel
    const sbxPeerCanonical =
      h.mode === 'live-node' ? h.faultPeerCanonicalModel : h.peerCanonicalModel
    const sbxNodeSlots = await Promise.all(
      [1, 2, 3, 4, 5].map((slotIdx) =>
        placeRemoteDriverLane(
          {
            uid: h.uid,
            containerDbId: '7',
            dockerId: 'd'.repeat(64),
            sessionKey: `agent:main:webchat:dm:g6_red_shared_${h.driverId}_${slotIdx}_${randomUUID().slice(0, 6)}`,
            canonicalModel: sbxCanonical,
            driverId: h.driverId,
          },
          {
            pool: h.pool,
            registryPath: h.registryPath,
            localSandboxDir: h.sandbox,
          },
        ),
      ),
    )
    try {
      await placeRemoteDriverLane(
        {
          uid: h.uid,
          containerDbId: '7',
          dockerId: 'd'.repeat(64),
          sessionKey: `agent:main:webchat:dm:g6_red_peer_${h.peerDriverId}_${randomUUID().slice(0, 6)}`,
          canonicalModel: sbxPeerCanonical,
          driverId: h.peerDriverId,
        },
        {
          pool: h.pool,
          registryPath: h.registryPath,
          localSandboxDir: h.sandbox,
          allowTestFaultsInSandbox: true,
          testFaultSandboxMode: 'shared_node_cap_5',
        },
      )
    } catch (err) {
      redSharedCapError = err instanceof Error ? err.message : String(err)
      if (/REMOTE_LANE_CAPACITY_EXHAUSTED/.test(redSharedCapError)) {
        redSharedCapCaught = true
      }
    } finally {
      for (const p of sbxNodeSlots) {
        await recordRemoteDriverLaneState(p.binding.operationId, p.generation, 'released', h.pool)
      }
    }
  }
  assert.equal(redOverlapCaught && redSharedCapCaught, true)

  const durationMs = Date.now() - t0
  return {
    group: 6,
    name: 'same_account_concurrency_and_independent_slots',
    status: 'PASS',
    passed: true,
    skipped: false,
    durationMs,
    requirements: [
      {
        requirementId: 'R6',
        title:
          'Same-account 2-session simultaneous overlap and independent (node, engine, profile) cap=5',
        status: 'PASS',
        greenEnvironment: greenEnvLabel(h),
        redEnvironment: 'local-sandbox-fault-injection',
        greenPassed: true,
        redControlCaught: redOverlapCaught && redSharedCapCaught,
        skipped: false,
        durationMs,
        greenDetails: {
          targetHost: h.targetHost,
          sshMode: h.sshMode,
          sharedProfileId: laneA.placed.binding.profileId,
          sharedAuthEpoch: laneA.placed.binding.authEpoch,
          distinctNativeSessions: [laneA.adapter.nativeSessionId, laneB.adapter.nativeSessionId],
          laneAStopProof: laneA.getStopEvidence(),
          laneBStopProof: laneB.getStopEvidence(),
          sixthSameEngineRejected: 'REMOTE_LANE_CAPACITY_EXHAUSTED',
          peerEngineAdmittedWhileFull: peerPlaced.binding.driverId,
        },
        redDetails: {
          environment: 'local-sandbox-fault-injection',
          injectedFaults: ['account_mutex', 'shared_node_cap_5'],
          positiveSandboxSimultaneousRendezvous: posSimultaneousRendezvous,
          accountExclusiveLockCaught: redOverlapCaught,
          accountMutexBlockedRetries: mutexBlockedAttempts,
          bPlacedWhileAActive,
          bArrivedAfterAReleasedDeltaMs: Number((bArrivedAtPerfMs - aReleasedAtPerfMs).toFixed(2)),
          sharedNodeCap5Caught: redSharedCapCaught,
          sharedNodeCap5RejectedWith: redSharedCapError,
        },
      },
    ],
  }
}

/**
 * Group 7: Memory Exhaustion Rejects New While Preserving In-Flight Old Session.
 */
export async function runGroup7(h: ConformanceHarness): Promise<GroupResult> {
  const t0 = Date.now()

  // 1. Start `oldLane` with healthy memory budget on real target node and hold it mid-turn at barrier.
  const oldSync = createAsyncBarrier()
  const oldLane = await h.openLane({
    sessionIndex: 71,
    dedicatedToolHost: true,
    writeOnlyTools: true,
    memAvailableBytes: 4096 * 1024 * 1024,
    toolExecutionBarrier: oldSync.barrier,
  })
  const sentOld = join(oldLane.containerCwd, 'g7-old-sentinel.txt')
  const oldTurn = await oldLane.submitTurn(h.buildWritePrompt(sentOld, 'OLD_SESSION_INTACT'))
  assert.equal(
    await waitForPromiseWithTimeout(oldSync.waitArrived, h.barrierTimeoutMs),
    true,
    'Old session must be actively running in its remote systemd scope',
  )

  // 2. Constrain memory budget (`64 MiB` `maxSliceMemoryBytes` + `memAvailableBytes`) for `newLane` on the SAME node
  //    while `oldLane` is active -> `resources.admit()` on the remote node rejects BEFORE spawning `APP-SCOPE.json`!
  const newLane = await h.openLane({
    sessionIndex: 72,
    memAvailableBytes: 64 * 1024 * 1024,
    maxSliceMemoryBytes: 64 * 1024 * 1024,
  })
  const newSent = join(newLane.containerCwd, 'g7-new-sentinel.txt')
  const newTurn = await newLane.submitTurn(h.buildWritePrompt(newSent, 'SHOULD_NOT_RUN'))
  const newSummary = await newTurn.run.summary
  assertTurnFailed(newSummary, 'Memory-exhausted new session must be rejected')
  assert.equal(
    await h.taskFileExists(newLane.placed.spec.manifest.root, 'APP-SCOPE.json'),
    false,
    'Memory-rejected lane must NOT spawn APP-SCOPE.json / native CLI on remote node',
  )
  assert.equal(newLane.executedCalls.length, 0)
  const newUsageRows = (
    await h.pool.query('SELECT 1 FROM usage_records WHERE request_id = $1', [newTurn.requestId])
  ).rows
  assert.equal(newUsageRows.length, 0, 'Memory-rejected new session must charge 0 credits')
  await newLane.closeLane()

  // 3. Release `oldLane` -> must complete its real tool execution and settle `RemoteReceiptV4` in PG!
  oldSync.release()
  const oldSummary = await oldTurn.run.summary
  assertTurnOk(oldSummary, oldLane, 'In-flight old session must complete unharmed')
  assert.equal(readFileSync(sentOld, 'utf8'), 'OLD_SESSION_INTACT')
  const oldUsageRows = (
    await h.pool.query('SELECT cost_credits::text FROM usage_records WHERE request_id = $1', [
      oldTurn.requestId,
    ])
  ).rows
  assert.equal(oldUsageRows.length, 1, 'Old session must settle 1 usage_records row')
  await oldLane.closeLane()
  const oldStopProof = oldLane.getStopEvidence()

  // --- RED CONTROL: Inject `testFaultBypassAdmit: true` under identical constrained 64 MiB budget ---
  //     `resources.admit()` bypasses the memory check in `/tmp/oc-drvtest-*` and spawns `APP-SCOPE.json`!
  let redBypassCaught = false
  const redBypassLane = await h.openFaultInjectionLane({
    sessionIndex: 73,
    memAvailableBytes: 64 * 1024 * 1024,
    maxSliceMemoryBytes: 64 * 1024 * 1024,
    extraDriverContext: { testFaultBypassAdmit: true },
  })
  try {
    const redTurn = await redBypassLane.submitTurn(
      `SENTINEL_WRITE:${join(redBypassLane.containerCwd, 'g7-red.txt')}:SPAWNED`,
    )
    await redTurn.run.summary
    if (existsSync(join(redBypassLane.placed.spec.manifest.root, 'APP-SCOPE.json'))) {
      redBypassCaught = true
    }
  } finally {
    await redBypassLane.closeLane()
  }
  assert.equal(
    redBypassCaught,
    true,
    'Group 7 red control MUST detect bypassed 64 MiB memory admission',
  )

  const durationMs = Date.now() - t0
  return {
    group: 7,
    name: 'memory_exhaustion_rejects_new_preserves_old',
    status: 'PASS',
    passed: true,
    skipped: false,
    durationMs,
    requirements: [
      {
        requirementId: 'R7',
        title:
          'Constrained slice/node memory rejects new session with zero CLI spawn while active old session finishes and settles',
        status: 'PASS',
        greenEnvironment: greenEnvLabel(h),
        redEnvironment: 'local-sandbox-fault-injection',
        greenPassed: true,
        redControlCaught: redBypassCaught,
        skipped: false,
        durationMs,
        greenDetails: {
          targetHost: h.targetHost,
          sshMode: h.sshMode,
          newSessionRemoteRoot: newLane.placed.spec.manifest.root,
          newSessionAppScopeSpawned: false,
          newSessionStopNotification: newLane.stopNotifications[0] ?? null,
          newSessionCreditsCharged: 0,
          oldSessionRemoteRoot: oldLane.placed.spec.manifest.root,
          oldSessionCompleted: true,
          oldSessionSettledCredits: oldUsageRows[0]!.cost_credits,
          oldSessionStopProof: oldStopProof,
        },
        redDetails: {
          environment: 'local-sandbox-fault-injection',
          injectedFault: 'testFaultBypassAdmit_under_64MiB_budget_spawns_app_scope',
          constrainedBudgetBytes: 64 * 1024 * 1024,
          appScopeDetected: redBypassCaught,
        },
      },
    ],
  }
}
