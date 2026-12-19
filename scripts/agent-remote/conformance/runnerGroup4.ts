/**
 * Conformance Group 4 (`R4a`, `R4b`) for `remote-driver-v4` (`OCV5-749`).
 * Zero driver-specific (`cc`/`codex`/`antigravity`) conditionals (`AC-2`, `AC-6`).
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { recordRemoteDriverLaneState } from '../../../packages/commercial/src/account-pool/remotePool/index.js'
import {
  assertTurnFailed,
  assertTurnOk,
  createAsyncBarrier,
  greenEnvLabel,
  pause,
  waitForPromiseWithTimeout,
} from './runnerHelpers.js'
import type { ConformanceHarness, GroupResult } from './types.js'

/**
 * Group 4: Cancel / Disconnect No-Replay (`R4a`) + Strict Stop Proof & Unknown Slot Retention (`R4b`).
 */
export async function runGroup4(h: ConformanceHarness): Promise<GroupResult> {
  const t0 = Date.now()

  // ==================== R4a: Cancel & Disconnect No-Replay ====================
  const r4aStart = Date.now()

  // 4a.1 Cancel BEFORE dispatch (`waived_zero`, 0 tool executions, 0 usage rows)
  {
    const preCancelLane = await h.openLane()
    try {
      const preTarget = join(preCancelLane.containerCwd, 'g4-precancel.txt')
      const preTurn = await preCancelLane.submitTurn(h.buildWritePrompt(preTarget, 'NEVER'))
      preCancelLane.adapter.interrupt('user')
      await preTurn.run.summary
      assert.equal(preCancelLane.executedCalls.length, 0)
      assert.equal(existsSync(preTarget), false)
      const preUsage = (
        await h.pool.query('SELECT 1 FROM usage_records WHERE request_id = $1', [preTurn.requestId])
      ).rows
      assert.equal(preUsage.length, 0)
    } finally {
      await preCancelLane.closeLane()
    }
  }

  let cachedReplayStatus = 0
  let inflightDuplicateStatus = 0
  let ackDropExecutions = 0
  let midRequestId = ''
  let ackRequestId = ''

  // 4a.2 Cancel DURING active dispatch (toolExecutionBarrier -> interrupt + closeLane, 0 side effects)
  {
    let cancelTriggered = false
    const midSync = createAsyncBarrier(() => cancelTriggered)
    const midCancelLane = await h.openLane({
      dedicatedToolHost: true,
      toolExecutionBarrier: midSync.barrier,
    })
    try {
      const midTarget = join(midCancelLane.containerCwd, 'g4-midcancel.txt')
      const midTurn = await midCancelLane.submitTurn(h.buildWritePrompt(midTarget, 'NEVER_MID'))
      midRequestId = midTurn.requestId
      assert.equal(
        await waitForPromiseWithTimeout(midSync.waitArrived, h.barrierTimeoutMs),
        true,
        'Turn must reach active dispatch before cancel',
      )
      cancelTriggered = true
      midCancelLane.adapter.interrupt('user')
      midSync.release()
      await midCancelLane.closeLane()
      await Promise.allSettled([midTurn.run.summary])
      assert.equal(midCancelLane.executedCalls.length, 0)
      assert.equal(existsSync(midTarget), false)
    } finally {
      midSync.release()
      await midCancelLane.closeLane()
    }
  }

  // 4a.3 Disconnect AFTER tool execution BEFORE container `/tool/ack` + real remote `tool-attempts` WAL proof
  {
    let walCheckDone: Promise<void> | undefined
    const ackDropLane = await h.openLane({
      dedicatedToolHost: true,
      writeOnlyTools: true,
      callInterceptor: async (path, body, defaultCall) => {
        if (path === '/tool/ack') {
          walCheckDone = (async () => {
            const walRes = await h.verifyTaskWalReplay(
              ackDropLane.placed.spec.manifest.root,
              String(body.callId),
            )
            cachedReplayStatus = walRes.cachedReplayStatus
            inflightDuplicateStatus = walRes.inflightDuplicateStatus
          })()
          await walCheckDone
          throw new Error('SIMULATED_CONTAINER_DISCONNECT_BEFORE_ACK')
        }
        return await defaultCall(path, body)
      },
    })
    try {
      const ackTarget = join(ackDropLane.containerCwd, 'g4-ackdrop.txt')
      const ackTurn = await ackDropLane.submitTurn(h.buildWritePrompt(ackTarget, 'ONCE_ONLY'))
      ackRequestId = ackTurn.requestId
      const ackSummary = await ackTurn.run.summary
      await walCheckDone
      assertTurnFailed(ackSummary, 'Disconnect before ack must fail turn')
      ackDropExecutions = ackDropLane.executedCalls.length
      assert.equal(ackDropExecutions, 1, 'Tool side effect must happen AT MOST ONCE')
      assert.equal(
        cachedReplayStatus,
        200,
        'Persisted .result.json must replay cleanly over tool.sock',
      )
      assert.equal(
        inflightDuplicateStatus,
        403,
        'Attempt without result must fail closed (403) without replay',
      )
    } finally {
      await ackDropLane.closeLane()
    }
  }

  // Drain prior fault-injected dead null-receipt journals (aborted since OCV5-777) before 4a.4 spool test.
  await h.recoverSpool()

  // 4a.4 Disconnect AFTER terminal BEFORE PG commit -> recovered via `0000000N-native-terminal.json` spool!
  const failOnce = { active: true }
  const spoolLane = await h.openLane({ failTurnInsertOnce: failOnce, writeOnlyTools: true })
  const spoolTarget = join(spoolLane.containerCwd, 'g4-verify-note.txt')
  const spoolTurn = await spoolLane.submitTurn(h.buildWritePrompt(spoolTarget, 'G4_VERIFY_NOTE_OK'))
  const spoolSum = await spoolTurn.run.summary
  assertTurnFailed(spoolSum, 'Crash before PG receipt commit must fail turn cleanly')
  assert.equal(spoolLane.executedCalls.length, 1)
  const beforeRecRows = (
    await h.pool.query('SELECT 1 FROM usage_records WHERE request_id = $1', [spoolTurn.requestId])
  ).rows
  assert.equal(beforeRecRows.length, 0, 'Before spool recovery, crashed commit has 0 usage rows')
  await spoolLane.closeLane()

  const recovered1 = await h.recoverSpool()
  assert.equal(recovered1.proven, 1, 'Spool recovery must prove and settle the spooled ReceiptV4')
  const spoolJournal = (
    await h.pool.query('SELECT state FROM request_finalize_journal WHERE request_id = $1', [
      spoolTurn.requestId,
    ])
  ).rows[0]
  assert.equal(
    spoolJournal?.state,
    'committed',
    'Spooled turn journal must transition to committed',
  )
  const afterRecRows = (
    await h.pool.query('SELECT cost_credits::text FROM usage_records WHERE request_id = $1', [
      spoolTurn.requestId,
    ])
  ).rows
  assert.equal(afterRecRows.length, 1)
  const recovered2 = await h.recoverSpool()
  assert.equal(recovered2.proven, 0, 'Second spool recovery pass must prove 0 additional rows')
  const afterRecRows2 = (
    await h.pool.query('SELECT 1 FROM usage_records WHERE request_id = $1', [spoolTurn.requestId])
  ).rows
  assert.equal(afterRecRows2.length, 1)
  const unchargedAborts = (
    await h.pool.query('SELECT 1 FROM usage_records WHERE request_id = ANY($1::text[])', [
      [midRequestId, ackRequestId],
    ])
  ).rows
  assert.equal(
    unchargedAborts.length,
    0,
    'Mid-cancel and pre-ACK disconnect turns must remain unbilled',
  )

  // 4a RED CONTROL: Disable attempt WAL (`mcp_socket.py`) + duplicate claim guard in isolated sandbox,
  // replay the exact pre-ACK tool call over real `tool.sock`, and prove `Cc5ToolHost.execute` runs twice (`2 > 1`).
  let r4aRedCaught = false
  let r4aRedExecutions = 0
  let r4aRedAttemptWalAbsent = false
  {
    let ackInterceptedOnce = false
    let replayRoundtripPromise:
      | Promise<
          | { readonly ok: true; readonly res: { status: number; body: string } }
          | { readonly ok: false; readonly err: unknown }
        >
      | undefined
    const redAckLane = await h.openFaultInjectionLane({
      dedicatedToolHost: true,
      writeOnlyTools: true,
      extraDriverContext: { testFaultDisableAttemptWal: true },
      observationOptions: { testFaultAllowDuplicateClaim: true, allowTestBypassInTmp: true },
      containerObservationOptions: {
        testFaultAllowDuplicateClaim: true,
        allowTestBypassInTmp: true,
      },
      callInterceptor: async (path, body, defaultCall) => {
        if (path === '/tool/ack' && !ackInterceptedOnce) {
          ackInterceptedOnce = true
          const callId = String(body.callId)
          const callKey = createHash('sha256').update(callId).digest('hex')
          r4aRedAttemptWalAbsent = !existsSync(
            join(redAckLane.placed.spec.manifest.root, 'tool-attempts', `${callKey}.attempt.json`),
          )
          const attemptJournal = readdirSync(redAckLane.journalDir)
            .sort()
            .find((f) => f.endsWith('-tool-attempt.json'))
          assert.ok(attemptJournal, 'First tool-attempt journal must exist')
          const rawWireBytes = readFileSync(join(redAckLane.journalDir, attemptJournal))
          replayRoundtripPromise = h
            .postTaskToolSockRoundtrip(redAckLane.placed.spec.manifest.root, rawWireBytes)
            .then(
              (res) => ({ ok: true as const, res }),
              (err: unknown) => ({ ok: false as const, err }),
            )
          const deadline = Date.now() + 8_000
          while (Date.now() < deadline) {
            const count = readdirSync(redAckLane.journalDir).filter((f) =>
              f.endsWith('-tool-attempt.json'),
            ).length
            if (count >= 2) break
            await pause(15)
          }
        }
        return await defaultCall(path, body)
      },
    })
    try {
      const redAckTarget = join(redAckLane.containerCwd, 'g4-red-waldisabled.txt')
      const redAckTurn = await redAckLane.submitTurn(
        `SENTINEL_WRITE:${redAckTarget}:WAL_DISABLED_RETRY`,
      )
      assertTurnOk(await redAckTurn.run.summary, redAckLane, 'Group 4a red fault-injected turn')
      if (replayRoundtripPromise) {
        const replayOutcome = await replayRoundtripPromise
        if (!replayOutcome.ok) throw replayOutcome.err
        assert.equal(replayOutcome.res.status, 200)
      }
      r4aRedExecutions = redAckLane.executedCalls.length
      if (r4aRedAttemptWalAbsent && r4aRedExecutions === 2) {
        r4aRedCaught = true
      }
    } finally {
      await redAckLane.closeLane()
    }
  }
  assert.equal(
    r4aRedCaught,
    true,
    `Expected WAL-disabled retry to execute twice, got ${r4aRedExecutions}`,
  )
  const r4aDurationMs = Date.now() - r4aStart

  // ==================== R4b: Strict Stop Proof & Unknown Slot Retention ====================
  const r4bStart = Date.now()

  // 4b.1 Prove real cgroup + bootId + socket unlink + late generation request rejection
  const stopLane = await h.openLane()
  const stopTarget = join(stopLane.containerCwd, 'g4-stop.txt')
  const stopTurn = await stopLane.submitTurn(h.buildWritePrompt(stopTarget, 'STOP_OK'))
  assertTurnOk(await stopTurn.run.summary, stopLane, 'Group 4b stop turn')
  const stopTaskRoot = stopLane.placed.spec.manifest.root
  await stopLane.closeLane()

  const verifiedStop = stopLane.getStopEvidence() as {
    proof?: {
      bootId?: string
      remoteStopped?: boolean
      scopes?: Array<{
        unit: string
        cgroup: string
        dev: number
        inode: number
        populated: number
      }>
    }
  } | null
  assert.ok(
    verifiedStop?.proof?.remoteStopped === true,
    'Verified cgroup/bootId stop proof required',
  )
  assert.equal(
    verifiedStop?.proof?.scopes?.length,
    2,
    'Both app and socket scopes must be proven stopped',
  )
  if (h.mode === 'live-node') {
    for (const sc of verifiedStop!.proof!.scopes!) {
      assert.ok(
        sc.cgroup.startsWith('/user.slice/'),
        `Expected real systemd user slice cgroup, got ${sc.cgroup}`,
      )
      assert.equal(sc.populated, 0)
    }
  }

  assert.equal(await h.taskFileExists(stopTaskRoot, 'STOPPING.json'), true)
  await assert.rejects(
    h.postTaskToolSockRoundtrip(stopTaskRoot, Buffer.from('{}')),
    /ENOENT|ECONNREFUSED/,
    'tool.sock must be unlinked or dead/non-listening on stop',
  )
  const dbStopState = (
    await h.pool.query('SELECT state FROM remote_agent_bindings WHERE operation_id = $1', [
      stopLane.placed.binding.operationId,
    ])
  ).rows[0]?.state
  assert.equal(dbStopState, 'released')

  let lateLaunchRejected = false
  try {
    const lateChild = stopLane.host.open('launch')
    lateChild.kill('SIGKILL')
  } catch (err) {
    assert.ok(err !== undefined)
    lateLaunchRejected = true
  }
  assert.equal(lateLaunchRejected, true, 'Stopped host port must reject late open(launch)')

  // 4b.2 Unknown stop retains capacity slot; stale generation release cannot free it!
  const unknownLane = await h.openFaultInjectionLane({ autoRecordStopState: false })
  await recordRemoteDriverLaneState(
    unknownLane.placed.binding.operationId,
    unknownLane.placed.generation,
    'unknown',
    h.pool,
  )
  await recordRemoteDriverLaneState(
    unknownLane.placed.binding.operationId,
    '999',
    'released',
    h.pool,
  )
  const stillUnknown = (
    await h.pool.query('SELECT state FROM remote_agent_bindings WHERE operation_id = $1', [
      unknownLane.placed.binding.operationId,
    ])
  ).rows[0]?.state
  assert.equal(stillUnknown, 'unknown', 'Stale generation release must not free unknown slot')

  // 4b RED CONTROL: Forged `bootId` in `APP-SCOPE.json` rejected by `host.stop()` (isolated sandbox)
  let r4bRedCaught = false
  let r4bRejectReason = ''
  const redStopLane = await h.openFaultInjectionLane({ autoRecordStopState: false })
  const redStopTurn = await redStopLane.submitTurn(
    `SENTINEL_WRITE:${join(redStopLane.containerCwd, 'g4-redstop.txt')}:R4B`,
  )
  await redStopTurn.run.summary
  const redRoot = redStopLane.placed.spec.manifest.root
  const appScopePath = join(redRoot, 'APP-SCOPE.json')
  const origAppScope = readFileSync(appScopePath, 'utf8')
  try {
    const tampered = JSON.parse(origAppScope) as Record<string, unknown>
    tampered.bootId = 'forged-boot-id-0000'
    writeFileSync(appScopePath, JSON.stringify(tampered), { mode: 0o600 })
    try {
      await redStopLane.host.stop()
    } catch (err) {
      r4bRedCaught = true
      r4bRejectReason = err instanceof Error ? err.message : String(err)
    }
  } finally {
    writeFileSync(appScopePath, origAppScope, { mode: 0o600 })
    await Promise.allSettled([redStopLane.closeLane()])
    await recordRemoteDriverLaneState(
      redStopLane.placed.binding.operationId,
      redStopLane.placed.generation,
      'released',
      h.pool,
    )
    await Promise.allSettled([unknownLane.closeLane()])
    await recordRemoteDriverLaneState(
      unknownLane.placed.binding.operationId,
      unknownLane.placed.generation,
      'released',
      h.pool,
    )
  }
  assert.equal(r4bRedCaught, true, 'Group 4b red control MUST reject forged stop proof')
  const r4bDurationMs = Date.now() - r4bStart

  const durationMs = Date.now() - t0
  return {
    group: 4,
    name: 'cancel_disconnect_no_replay_and_stop_proof',
    status: 'PASS',
    passed: true,
    skipped: false,
    durationMs,
    requirements: [
      {
        requirementId: 'R4a',
        title:
          'Cancel before/during dispatch and disconnect before ACK / PG commit never replay side effects or double-settle',
        status: 'PASS',
        greenEnvironment: greenEnvLabel(h),
        redEnvironment: 'local-sandbox-fault-injection',
        greenPassed: true,
        redControlCaught: r4aRedCaught,
        skipped: false,
        durationMs: r4aDurationMs,
        greenDetails: {
          targetHost: h.targetHost,
          sshMode: h.sshMode,
          cancelBeforeDispatchCost: 0,
          cancelDuringDispatchExecutions: 0,
          disconnectBeforeAckExecutions: ackDropExecutions,
          walCachedReplayHttpStatus: cachedReplayStatus,
          walInflightDuplicateHttpStatus: inflightDuplicateStatus,
          spoolRecoveredCredits: afterRecRows[0]!.cost_credits,
        },
        redDetails: {
          environment: 'local-sandbox-fault-injection',
          injectedFault: 'testFaultDisableAttemptWal_and_testFaultAllowDuplicateClaim',
          defenseLayerNote:
            'Compound fault disables both defense-in-depth layers: (1) relay in-memory claim set (which blocks same-connection wire duplicates when WAL alone is disabled) and (2) node mcp_socket.py disk WAL (which blocks duplicate execution across relay/socket reconnects or in-memory state loss).',
          attemptWalSkippedOnNode: r4aRedAttemptWalAbsent,
          observedToolHostExecutions: r4aRedExecutions,
          doubleExecutionDetected: r4aRedExecutions > 1,
        },
      },
      {
        requirementId: 'R4b',
        title:
          'Strict cgroup/bootId/socket stop proof required before slot release; unknown retains slot',
        status: 'PASS',
        greenEnvironment: greenEnvLabel(h),
        redEnvironment: 'local-sandbox-fault-injection',
        greenPassed: true,
        redControlCaught: r4bRedCaught,
        skipped: false,
        durationMs: r4bDurationMs,
        greenDetails: {
          targetHost: h.targetHost,
          sshMode: h.sshMode,
          stoppingFencePresent: true,
          toolSockUnlinked: true,
          lateLaunchRejected,
          unknownSlotRetainedAgainstStaleRelease: stillUnknown === 'unknown',
          verifiedStopEvidence: verifiedStop,
        },
        redDetails: {
          environment: 'local-sandbox-fault-injection',
          injectedFault: 'forged_boot_cgroup_stop_proof',
          caughtError: r4bRejectReason,
        },
      },
    ],
  }
}
