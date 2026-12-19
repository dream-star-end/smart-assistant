/**
 * Conformance Group 5 (`R5`) for `remote-driver-v4` (`OCV5-749`).
 * Zero driver-specific (`cc`/`codex`/`antigravity`) conditionals (`AC-2`, `AC-6`).
 */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import {
  type RemoteReceiptV4,
  buildRemoteReceiptV4,
  normalizeUsageWithPolicy,
  zeroCountersForUsagePolicy,
} from '@openclaude/protocol'
import {
  assertTurnFailed,
  assertTurnOk,
  computeExpectedCredits,
  greenEnvLabel,
} from './runnerHelpers.js'
import type { ConformanceHarness, GroupResult } from './types.js'

/**
 * Group 5: Multi-Turn Usage Delta, Duplicate Terminal Idempotency, Counter-Drop & Missing-Usage Rejection.
 */
export async function runGroup5(h: ConformanceHarness): Promise<GroupResult> {
  const t0 = Date.now()

  // 5.1 Multi-turn warm session reuse + normalized usage + exact PG ledger delta on REAL target node!
  const creditsBefore = await h.getUserCredits()
  const lane = await h.openLane({ writeOnlyTools: true })

  const s1 = join(lane.containerCwd, 'g5-turn1.txt')
  const s2 = join(lane.containerCwd, 'g5-turn2.txt')

  const t1 = await lane.submitTurn(h.buildWritePrompt(s1, 'G5_T1'))
  assertTurnOk(await t1.run.summary, lane, 'Group 5 turn 1')

  const t2 = await lane.submitTurn(h.buildWritePrompt(s2, 'G5_T2'))
  assertTurnOk(await t2.run.summary, lane, 'Group 5 turn 2')

  assert.equal(lane.settledReceipts.length, 2, 'Both warm-session turns must produce ReceiptV4')
  const r1 = lane.settledReceipts[0]!
  const r2 = lane.settledReceipts[1]!
  assert.equal(r1.nativeSessionId, r2.nativeSessionId, 'Warm turns must share nativeSessionId')

  if (h.usagePolicy.mode === 'per_turn') {
    assert.equal(r1.countersBaseline, null)
    assert.equal(r2.countersBaseline, null)
  } else {
    assert.deepEqual(r1.countersBaseline, zeroCountersForUsagePolicy(h.usagePolicy))
    assert.deepEqual(r2.countersBaseline, r1.countersFinal)
  }

  const norm1 = normalizeUsageWithPolicy(h.usagePolicy, r1.countersFinal, r1.countersBaseline)
  const norm2 = normalizeUsageWithPolicy(h.usagePolicy, r2.countersFinal, r2.countersBaseline)
  assert.deepEqual(r1.usage, norm1.usage)
  assert.deepEqual(r2.usage, norm2.usage)

  const expectedCost1 = computeExpectedCredits(norm1.usage)
  const expectedCost2 = computeExpectedCredits(norm2.usage)
  assert.ok(
    expectedCost1 > 0n && expectedCost2 > 0n,
    'Real turns must incur positive normalized token cost',
  )

  const db1 = (
    await h.pool.query('SELECT cost_credits::text FROM usage_records WHERE request_id = $1', [
      t1.requestId,
    ])
  ).rows
  const db2 = (
    await h.pool.query('SELECT cost_credits::text FROM usage_records WHERE request_id = $1', [
      t2.requestId,
    ])
  ).rows
  assert.equal(db1.length, 1)
  assert.equal(db2.length, 1)
  assert.equal(BigInt(db1[0]!.cost_credits), expectedCost1)
  assert.equal(BigInt(db2[0]!.cost_credits), expectedCost2)

  const creditsAfterTwo = await h.getUserCredits()
  assert.equal(
    creditsBefore - creditsAfterTwo,
    expectedCost1 + expectedCost2,
    'User PG credits delta must exactly equal sum of normalized turn costs',
  )
  await lane.closeLane()
  const g5StopProof = lane.getStopEvidence()

  // 5.2..5.5 Synthetic malformed/duplicate terminal & counter-drop wire tests run on `openFaultInjectionLane`.
  const dupSameLane = await h.openFaultInjectionLane()
  let dupSameRowCount = 0
  try {
    const tDupSame = await dupSameLane.submitTurn('DUPLICATE_TERMINAL:SAME')
    assertTurnOk(await tDupSame.run.summary, dupSameLane, 'Group 5 duplicate same terminal')
    await new Promise((r) => setTimeout(r, 100))
    assert.equal(dupSameLane.relay.fenceReason, undefined)
    const dupSameRows = (
      await h.pool.query('SELECT 1 FROM usage_records WHERE request_id = $1', [tDupSame.requestId])
    ).rows
    dupSameRowCount = dupSameRows.length
    assert.equal(dupSameRowCount, 1, 'Duplicate identical terminal must settle once')
  } finally {
    await dupSameLane.closeLane()
  }

  let conflictFenceReason: string | undefined
  let dropRowCount = 0
  let missingRowCount = 0

  await Promise.all([
    (async () => {
      const conflictLane = await h.openFaultInjectionLane()
      try {
        const tConflict = await conflictLane.submitTurn('DUPLICATE_TERMINAL:CONFLICT')
        await tConflict.run.summary
        const conflictDeadline = Date.now() + 5_000
        while (!conflictLane.relay.fenceReason && Date.now() < conflictDeadline) {
          await new Promise((r) => setTimeout(r, 20))
        }
        conflictFenceReason = conflictLane.relay.fenceReason
        assert.equal(conflictFenceReason, 'REMOTE_TERMINAL_CONFLICT')
        const conflictRows = (
          await h.pool.query('SELECT 1 FROM usage_records WHERE request_id = $1', [
            tConflict.requestId,
          ])
        ).rows
        assert.ok(conflictRows.length <= 1, 'Conflicting terminal must never double-settle')
      } finally {
        await conflictLane.closeLane()
      }
    })(),
    (async () => {
      const dropLane = await h.openFaultInjectionLane()
      try {
        if (h.usagePolicy.mode === 'cumulative') {
          const warm = await dropLane.submitTurn(
            `SENTINEL_WRITE:${join(dropLane.containerCwd, 'g5-warm.txt')}:W`,
          )
          assertTurnOk(await warm.run.summary, dropLane, 'Group 5 warm cumulative turn')
        }
        const tDrop = await dropLane.submitTurn('NEGATIVE_OR_DROP_USAGE')
        assertTurnFailed(await tDrop.run.summary, 'Group 5 counter drop must fail')
        const dropRows = (
          await h.pool.query('SELECT 1 FROM usage_records WHERE request_id = $1', [tDrop.requestId])
        ).rows
        dropRowCount = dropRows.length
        assert.equal(dropRowCount, 0, 'Dropped/negative usage counter must charge 0 rows')
      } finally {
        await dropLane.closeLane()
      }
    })(),
  ])

  {
    const missingLane = await h.openFaultInjectionLane()
    try {
      const tMissing = await missingLane.submitTurn('MISSING_USAGE_TERMINAL')
      assertTurnFailed(await tMissing.run.summary, 'Group 5 missing usage must fail')
      const missingRows = (
        await h.pool.query('SELECT 1 FROM usage_records WHERE request_id = $1', [
          tMissing.requestId,
        ])
      ).rows
      missingRowCount = missingRows.length
      assert.equal(missingRowCount, 0, 'Missing usage terminal must charge 0 rows')
    } finally {
      await missingLane.closeLane()
    }
  }

  // --- RED CONTROL: Drive real settlement pipeline with baseline-reset / cumulative-as-per-turn defect + conflicting receipt ---
  let redCaught = false
  let expectedRedTotal = 0n
  let defectiveCredits = 0n
  let conflictReceiptCode = ''
  {
    const redCreditsBefore = await h.getUserCredits()
    let redTurnSeq = 0
    let savedRedTurn1: RemoteReceiptV4 | undefined
    let trueRedTurn2Usage:
      | {
          inputTokens: number
          outputTokens: number
          cacheReadTokens: number
          cacheWriteTokens: number
        }
      | undefined

    const redBillingLane = await h.openFaultInjectionLane({
      faultTransformTerminalReceipt: async (rcpt) => {
        redTurnSeq += 1
        if (redTurnSeq === 1) {
          savedRedTurn1 = rcpt
          return rcpt
        }
        if (h.usagePolicy.mode === 'cumulative') {
          trueRedTurn2Usage = normalizeUsageWithPolicy(
            h.usagePolicy,
            rcpt.countersFinal,
            savedRedTurn1!.countersFinal,
          ).usage
          return rcpt
        }
        // `per_turn` defect injection: feed un-subtracted cumulative counters into `per_turn` settlement.
        trueRedTurn2Usage = rcpt.usage
        const inflatedCounters: Record<string, number> = {}
        for (const [k, v] of Object.entries(rcpt.countersFinal)) {
          inflatedCounters[k] = v + Number(savedRedTurn1!.countersFinal[k] ?? 0)
        }
        return buildRemoteReceiptV4({
          engineId: rcpt.engineId,
          driverId: rcpt.driverId,
          driverVersion: rcpt.driverVersion,
          driverDigest: rcpt.driverDigest,
          uid: rcpt.uid,
          containerDbId: rcpt.containerDbId,
          dockerId: rcpt.dockerId,
          operationId: rcpt.operationId,
          runId: rcpt.runId,
          sessionKey: rcpt.sessionKey,
          canonicalModel: rcpt.canonicalModel,
          upstreamModel: rcpt.upstreamModel,
          profileId: rcpt.profileId,
          authEpoch: rcpt.authEpoch,
          authorityTurnId: rcpt.authorityTurnId,
          turnKey: rcpt.turnKey,
          requestId: rcpt.requestId,
          nativeSessionId: rcpt.nativeSessionId,
          terminalId: rcpt.terminalId,
          policy: h.usagePolicy,
          countersBaseline: null,
          countersFinal: inflatedCounters,
          nativeStatus: rcpt.nativeStatus,
          rawEvidenceDigest: rcpt.rawEvidenceDigest,
          provenance: rcpt.provenance,
        })
      },
      faultOnAfterTerminalSettled: async (innerTurn, settledRcpt) => {
        if (redTurnSeq !== 2) return
        const mutatedCounters: Record<string, number> = {
          ...settledRcpt.countersFinal,
          [h.usagePolicy.inputField]:
            Number(settledRcpt.countersFinal[h.usagePolicy.inputField] ?? 0) + 77,
        }
        const conflictingRcpt = buildRemoteReceiptV4({
          engineId: settledRcpt.engineId,
          driverId: settledRcpt.driverId,
          driverVersion: settledRcpt.driverVersion,
          driverDigest: settledRcpt.driverDigest,
          uid: settledRcpt.uid,
          containerDbId: settledRcpt.containerDbId,
          dockerId: settledRcpt.dockerId,
          operationId: settledRcpt.operationId,
          runId: settledRcpt.runId,
          sessionKey: settledRcpt.sessionKey,
          canonicalModel: settledRcpt.canonicalModel,
          upstreamModel: settledRcpt.upstreamModel,
          profileId: settledRcpt.profileId,
          authEpoch: settledRcpt.authEpoch,
          authorityTurnId: settledRcpt.authorityTurnId,
          turnKey: settledRcpt.turnKey,
          requestId: settledRcpt.requestId,
          nativeSessionId: settledRcpt.nativeSessionId,
          terminalId: settledRcpt.terminalId,
          policy: h.usagePolicy,
          countersBaseline: settledRcpt.countersBaseline,
          countersFinal: mutatedCounters,
          nativeStatus: settledRcpt.nativeStatus,
          rawEvidenceDigest: settledRcpt.rawEvidenceDigest,
          provenance: settledRcpt.provenance,
        })
        try {
          await innerTurn.terminal(conflictingRcpt)
        } catch (err) {
          conflictReceiptCode = err instanceof Error ? err.message : String(err)
        }
      },
    })
    try {
      const redT1 = await redBillingLane.submitTurn(
        `SENTINEL_WRITE:${join(redBillingLane.containerCwd, 'g5-red-t1.txt')}:R5_1`,
      )
      assertTurnOk(await redT1.run.summary, redBillingLane, 'Group 5 red turn 1')
      assert.ok(savedRedTurn1, 'Group 5 red turn 1 must settle')

      if (h.usagePolicy.mode === 'cumulative') {
        // Inject baseline-reset defect into PG thread boundary before Turn 2 binds!
        await h.pool.query(
          `UPDATE remote_native_threads
              SET total = $4::jsonb
            WHERE uid = $1 AND operation_id = $2 AND native_thread_id = $3`,
          [
            h.uid,
            redBillingLane.placed.binding.operationId,
            savedRedTurn1.nativeSessionId,
            JSON.stringify(zeroCountersForUsagePolicy(h.usagePolicy)),
          ],
        )
      }

      const redT2 = await redBillingLane.submitTurn(
        `SENTINEL_WRITE:${join(redBillingLane.containerCwd, 'g5-red-t2.txt')}:R5_2`,
      )
      assertTurnOk(await redT2.run.summary, redBillingLane, 'Group 5 red turn 2')
      assert.ok(trueRedTurn2Usage, 'Group 5 red turn 2 must capture true delta usage')

      const redUsageRows = (
        await h.pool.query<{ cost_credits: string }>(
          'SELECT cost_credits::text FROM usage_records WHERE request_id = ANY($1::text[])',
          [[redT1.requestId, redT2.requestId]],
        )
      ).rows
      assert.equal(redUsageRows.length, 2, 'Both red fault turns must settle into PG usage_records')
      const redUsageSum = redUsageRows.reduce((acc, r) => acc + BigInt(r.cost_credits), 0n)
      const redCreditsAfter = await h.getUserCredits()
      defectiveCredits = redCreditsBefore - redCreditsAfter
      assert.equal(defectiveCredits, redUsageSum, 'PG ledger delta must match usage_records sum')

      expectedRedTotal =
        computeExpectedCredits(savedRedTurn1.usage) + computeExpectedCredits(trueRedTurn2Usage)
      if (
        defectiveCredits > expectedRedTotal &&
        conflictReceiptCode === 'REMOTE_RECEIPT_CONFLICT'
      ) {
        redCaught = true
      }
    } finally {
      await redBillingLane.closeLane()
    }
  }
  assert.equal(
    redCaught,
    true,
    `Group 5 red control MUST catch PG ledger overcharge (${defectiveCredits} vs ${expectedRedTotal}) and REMOTE_RECEIPT_CONFLICT (${conflictReceiptCode})`,
  )

  const durationMs = Date.now() - t0
  return {
    group: 5,
    name: 'usage_delta_and_ledger_accuracy',
    status: 'PASS',
    passed: true,
    skipped: false,
    durationMs,
    requirements: [
      {
        requirementId: 'R5',
        title:
          'Multi-turn usage normalization, PG ledger delta, duplicate terminal dedupe, and drop/missing rejection',
        status: 'PASS',
        greenEnvironment: greenEnvLabel(h),
        redEnvironment: 'local-sandbox-fault-injection',
        greenPassed: true,
        redControlCaught: redCaught,
        skipped: false,
        durationMs,
        greenDetails: {
          targetHost: h.targetHost,
          sshMode: h.sshMode,
          nativeSessionId: r1.nativeSessionId,
          usageMode: h.usagePolicy.mode,
          turn1Usage: norm1.usage,
          turn2Usage: norm2.usage,
          turn1Credits: expectedCost1.toString(),
          turn2Credits: expectedCost2.toString(),
          receipt1Digests: {
            rawEvidenceDigest: r1.rawEvidenceDigest,
            semanticDigest: r1.semanticDigest,
            receiptDigest: r1.receiptDigest,
          },
          receipt2Digests: {
            rawEvidenceDigest: r2.rawEvidenceDigest,
            semanticDigest: r2.semanticDigest,
            receiptDigest: r2.receiptDigest,
          },
          remoteNodeStopProof: g5StopProof,
          malformedWireSubcasesEnvironment: 'local-sandbox-fault-injection',
          duplicateSameRows: dupSameRowCount,
          conflictFence: conflictFenceReason,
          counterDropRows: dropRowCount,
          missingUsageRows: missingRowCount,
        },
        redDetails: {
          environment: 'local-sandbox-fault-injection',
          injectedFault:
            h.usagePolicy.mode === 'cumulative'
              ? 'pg_thread_baseline_reset_on_turn2_plus_conflicting_terminal_receipt'
              : 'inflated_unsubtracted_counters_on_turn2_plus_conflicting_terminal_receipt',
          expectedTotalCredits: expectedRedTotal.toString(),
          defectiveSettledLedgerCredits: defectiveCredits.toString(),
          conflictingTerminalRejectedWith: conflictReceiptCode,
        },
      },
    ],
  }
}
