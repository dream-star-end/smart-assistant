import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import type { AutoDreamModelRun } from '../autoDream.js'
import { tryEnhancedConsolidation, withEnhancedConsolidation } from '../autoDreamEnhanced.js'
import { parseAutoDreamPolicy } from '../autoDreamPolicy.js'
import { buildAceClusterEvidence } from '../autoDreamAcePlaybook.js'
import {
  L2_MEMORY_MERGE_SCHEMA, L2_OVERSIZED_DISTILL_SCHEMA, L2_SKILL_DEDUP_SCHEMA,
} from '../autoDreamSemanticConsolidator.js'

const input: AutoDreamModelRun = {
  model: 'deepseek-v4-flash', agentId: 'main', userId: 'test',
  attemptId: randomUUID(), prompt: 'fixture', enhanced: true,
  memoryJob: 'synthesize', outputSchema: L2_MEMORY_MERGE_SCHEMA,
  evidence: buildAceClusterEvidence(['first', 'second'].map(slug => ({
    slug, name: 'name', type: 'user', body: 'fixture note', description: 'hint',
    ace: { status: 'active', helpfulCount: 0, harmfulCount: 0 },
  }))),
}
const policy = {
  enabled: true as const, mode: 'legacy_memory_v1' as const, modelId: input.model, modelName: 'DS',
  enhanced: true as const, minIntervalHours: 24, minNewSessions: 5,
}
const merge = { merge_groups: [], archive_superseded: [] }
const baseline = { policy: { get: async () => policy }, run: async () => ({ proposal: merge }) }

test('enhanced authorization is explicit; raw excerpts and skills never leave their original route', async () => {
  assert.deepEqual(parseAutoDreamPolicy(policy), policy)
  const untrusted = parseAutoDreamPolicy({ ...policy, enhanced: 'true' })
  assert.ok(untrusted.enabled && !untrusted.enhanced)
  const fail = async (): Promise<never> => { throw new Error('unexpected dispatch') }
  for (const patch of [
    { enhanced: undefined }, { memoryJob: 'extract' as const }, { outputSchema: L2_SKILL_DEDUP_SCHEMA },
  ]) assert.equal(await tryEnhancedConsolidation({ ...input, ...patch }, { policy: { get: fail }, run: fail }), null)
})

test('validated terminal JSON only; scope and eligibility rechecked after inference', async () => {
  assert.equal(await tryEnhancedConsolidation(input, {
    ...baseline, run: async call => {
      assert.deepEqual(Object.keys(call).sort(), ['attemptId', 'evidence', 'phase'])
      assert.deepEqual(call.evidence, input.evidence)
      return { proposal: merge }
    },
  }), JSON.stringify(merge))
  await assert.rejects(tryEnhancedConsolidation({ ...input, evidence: undefined }, baseline), /INVALID_EVIDENCE/)
  for (const bad of [null, {}, { ...merge, instructions: 'extra' }, JSON.stringify(merge)]) {
    await assert.rejects(tryEnhancedConsolidation(input, {
      ...baseline, run: async () => ({ proposal: bad }),
    }), /INVALID_ENHANCED_PROPOSAL/)
  }
  let voted = false
  await assert.rejects(tryEnhancedConsolidation(input, {
    policy: { get: async () => voted ? { enabled: false } : policy },
    run: async () => { voted = true; return { proposal: merge } },
  }), /REVOKED/)
  const controller = new AbortController()
  await assert.rejects(tryEnhancedConsolidation({ ...input, signal: controller.signal }, {
    ...baseline, run: async () => { controller.abort(); return { proposal: merge } },
  }), /abort/i)
})

test('only pre-dispatch deferral permits ordinary re-routing; no duplicate on unknown completion', async () => {
  const defer = { ...baseline, run: async () => ({ deferred: true as const }) }
  const ordinary = { ...input, evidence: { slug: 'first' }, outputSchema: L2_OVERSIZED_DISTILL_SCHEMA, memoryJob: 'organize' as const }
  assert.equal(await tryEnhancedConsolidation(ordinary, defer), null)
  for (const memoryJob of ['synthesize','resolve'] as const) {
    await assert.rejects(tryEnhancedConsolidation({ ...input, memoryJob }, defer), /DEFERRED/)
  }
  let sent = 0
  await assert.rejects(tryEnhancedConsolidation(ordinary, {
    ...baseline, run: async () => { sent++; throw new Error('ambiguous') },
  }), /ambiguous/)
  assert.equal(sent, 1)
})

test('model selection keeps raw evidence local and never retries an ambiguous paid attempt', async () => {
  let ordinary = 0
  let paid = 0
  const local = async () => { ordinary++; return 'local' }
  const select = withEnhancedConsolidation(local, {
    policy: baseline.policy,
    run: async () => { paid++; throw new Error('outcome unknown') },
  })
  assert.equal(await select({ ...input, enhanced: undefined }), 'local')
  assert.equal(await select({ ...input, memoryJob: 'extract' }), 'local')
  assert.equal(paid, 0)
  await assert.rejects(select(input), /outcome unknown/)
  assert.equal(paid, 1)
  assert.equal(await withEnhancedConsolidation(local, baseline)(input), JSON.stringify(merge))
  assert.equal(ordinary, 2)
})

test('revocation followed by fresh consent cannot dispatch or accept an old epoch', async () => {
  for (const changeBeforeDispatch of [true, false]) {
    let calls = 0
    await assert.rejects(tryEnhancedConsolidation({ ...input, authorizationEpoch: 'old' }, {
      policy: { get: async () => ({
        ...policy, authorizationEpoch: changeBeforeDispatch || calls ? 'new' : 'old',
      }) },
      run: async (call) => {
        calls++
        assert.equal(call.authorizationEpoch, 'old')
        return { proposal: merge }
      },
    }), /REVOKED/)
    assert.equal(calls, changeBeforeDispatch ? 0 : 1)
  }
})
