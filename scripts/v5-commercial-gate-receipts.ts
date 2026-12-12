#!/usr/bin/env tsx
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import {
  BASE_REF,
  loadPolicyInputs,
  makeReceipt,
  mergeJobGateOutcomes,
  resolveTreeSha,
  verifyReceipt,
  type GateJobNeed,
  type GateOutcome,
} from './lib/commercialGateReceipt.js'

try {
  const [mode, root, sha, extra] = process.argv.slice(2)
  assert.ok(root && sha)
  if (mode === 'issue') {
    assert.equal(process.env.GITHUB_EVENT_NAME, 'push')
    assert.equal(process.env.GITHUB_REF, BASE_REF)
    assert.equal(process.env.GITHUB_SHA, sha)
    assert.equal(
      execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      sha,
    )
    const treeSha = resolveTreeSha(root, sha)
    let outcomes: Record<string, GateOutcome>
    if (process.env.GATE_JOB_RESULTS) {
      outcomes = mergeJobGateOutcomes(
        JSON.parse(process.env.GATE_JOB_RESULTS) as Record<string, GateJobNeed>,
      )
    } else {
      const raw = JSON.parse(process.env.GATE_RESULTS!) as Record<string, GateOutcome>
      outcomes = Object.fromEntries(
        Object.entries(raw).map(([id, step]) => [
          id,
          { outcome: step.outcome, conclusion: step.conclusion },
        ]),
      )
    }
    const receipt = makeReceipt(
      {
        repository: process.env.GITHUB_REPOSITORY!,
        headSha: sha,
        treeSha,
        ref: process.env.GITHUB_REF!,
        runId: Number(process.env.GITHUB_RUN_ID),
        runAttempt: Number(process.env.GITHUB_RUN_ATTEMPT),
      },
      loadPolicyInputs(root),
      outcomes,
    )
    writeFileSync(extra!, `${JSON.stringify(receipt)}\n`, { flag: 'wx' })
  } else {
    assert.ok(mode === 'verify' || mode === 'fetch', 'mode must be issue|verify|fetch')
    assert.equal(process.env.OC_V5_CI_GATE_RECEIPTS, '1')
    const data = loadPolicyInputs(root)
    if (process.env.OC_V5_CI_GATE_RECEIPT_REPO) {
      assert.equal(
        process.env.OC_V5_CI_GATE_RECEIPT_REPO,
        data.repository,
        'env repository override cannot deviate from pinned policy repository',
      )
    }
    const receipt = verifyReceipt(root, data.repository, sha, extra!)
    process.stdout.write(`${JSON.stringify(receipt)}\n`)
  }
} catch {
  // Never echo raw stderr or upstream payloads (may contain GitHub tokens).
  console.error('[commercial-gate-receipt] unavailable or invalid; local gates required')
  process.exitCode = 1
}
