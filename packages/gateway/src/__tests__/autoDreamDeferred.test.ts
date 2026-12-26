import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { sha256Hex } from '@openclaude/kernel'
import {
  deferredCapacity, deferredFilename, deferredLifetime, openDeferredPriority,
} from '../autoDreamDeferred.js'
import { tryEnhancedConsolidation } from '../autoDreamEnhanced.js'
import {
  runSemanticConsolidation, SEMANTIC_DAILY_INTERVAL_MS, type SemanticModelInvocation,
} from '../autoDreamSemanticConsolidator.js'

const model = 'deepseek-v4-flash'
const start = Date.UTC(2026, 10, 1)
const epoch = 'consent-version-1'
const noop = { merge_groups: [], archive_superseded: [] }

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'clarvy-defer-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const mem = join(dir, 'memory')
  await mkdir(mem)
  for (const [slug, type] of [['a1', 'user'], ['a2', 'user'], ['b1', 'feedback'], ['b2', 'feedback']]) {
    await writeFile(join(mem, `${slug}.md`),
      `---\nname: ${slug}\ndescription: secret-topic\ntype: ${type}\n---\nsecret-body-${slug}\n`)
  }
  return {
    agentDir: dir, skillsDir: join(dir, 'skills'), agentId: 'defer-agent',
    userId: 'private-owner', model, enhanced: true as const, authorizationEpoch: epoch,
    isStillAuthorized: async () => true, allowSharedSkillMaintenance: false,
  }
}

async function firstPass(t: TestContext) {
  const opts = await fixture(t)
  const phases: string[] = []
  const result = await runSemanticConsolidation({
    ...opts, nowMs: start,
    runModel: async (input) => {
      const output = await tryEnhancedConsolidation({ ...input, enhanced: true, authorizationEpoch: epoch }, {
        policy: { get: async () => ({
          enabled: true, mode: 'legacy_memory_v1', enhanced: true, authorizationEpoch: epoch,
          modelId: model, modelName: 'test', minIntervalHours: 24, minNewSessions: 1,
        }) },
        run: async (call) => {
          assert.equal(call.authorizationEpoch, epoch)
          phases.push(call.phase)
          if (call.phase === 'resolve') return { deferred: true }
          return { proposal: noop }
        },
      })
      assert.ok(output)
      return output
    },
  })
  assert.equal(result.ran, true)
  assert.deepEqual(result.errors, [])
  assert.deepEqual(phases, ['synthesize', 'resolve'])
  const rows = JSON.parse(await readFile(join(opts.agentDir, deferredFilename), 'utf8'))
  assert.equal(rows.length, 1)
  assert.deepEqual(Object.keys(rows[0]).sort(), ['key', 'since'])
  assert.match(rows[0].key, /^[a-f0-9]{64}$/)
  assert.equal(rows[0].since, start)
  return opts
}

test('deferred work changes order in the next eligible L2 run, preserving budget and applying once', async (t) => {
  const opts = await firstPass(t)
  const calls: string[] = []
  const runModel = async (input: SemanticModelInvocation) => {
    calls.push(input.memoryJob!)
    return JSON.stringify({ ...noop, ace_updates: [{ slug: 'b1', deltaHelpful: 1 }] })
  }
  const early = await runSemanticConsolidation({ ...opts, runModel, nowMs: start + 10 })
  assert.equal(early.ran, false)
  assert.deepEqual(calls, [])
  const resumed = await runSemanticConsolidation({
    ...opts, runModel, nowMs: start + SEMANTIC_DAILY_INTERVAL_MS, maxCallsPerRun: 1,
  })
  assert.deepEqual(calls, ['resolve'])
  assert.equal(resumed.aceMemoriesUpdated, 1)
  assert.deepEqual(JSON.parse(await readFile(join(opts.agentDir, deferredFilename), 'utf8')), [])
})

for (const variant of ['changed-version', 'rotated-epoch', 'missing-epoch', 'expired', 'revoked']) {
  test(`priority fails closed on ${variant}`, async (t) => {
    const opts = await firstPass(t)
    if (variant === 'changed-version') await appendFile(join(opts.agentDir, 'memory', 'b2.md'), 'revised')
    const calls: string[] = []
    await runSemanticConsolidation({
      ...opts,
      ...(variant === 'rotated-epoch' ? { authorizationEpoch: 'rotated' } : {}),
      ...(variant === 'missing-epoch' ? { authorizationEpoch: undefined } : {}),
      isStillAuthorized: async () => variant !== 'revoked',
      nowMs: start + (variant === 'expired' ? deferredLifetime : SEMANTIC_DAILY_INTERVAL_MS),
      maxCallsPerRun: 1,
      runModel: async (input) => { calls.push(input.memoryJob!); return JSON.stringify(noop) },
    })
    assert.deepEqual(calls, variant === 'revoked' ? [] : ['synthesize'])
    assert.deepEqual(JSON.parse(await readFile(join(opts.agentDir, deferredFilename), 'utf8')), [])
  })
}

test('queue claim precedes dispatch; an ambiguous error cannot requeue even by copying the error text', async (t) => {
  const opts = await firstPass(t)
  const queue = join(opts.agentDir, deferredFilename)
  let calls = 0
  await runSemanticConsolidation({
    ...opts, nowMs: start + SEMANTIC_DAILY_INTERVAL_MS, maxCallsPerRun: 1,
    runModel: async () => {
      calls++
      assert.deepEqual(JSON.parse(await readFile(queue, 'utf8')), [])
      throw new Error('AUTO_DREAM_ENHANCED_DEFERRED')
    },
  })
  assert.equal(calls, 1)
  assert.deepEqual(JSON.parse(await readFile(queue, 'utf8')), [])
})

test('persistent priority is bounded, consumes once and does not renew lifetime', async (t) => {
  const opts = await fixture(t)
  const keys = Array.from({ length: deferredCapacity + 1 }, (_, i) => sha256Hex(String(i)))
  const valid = new Set(keys)
  const first = await openDeferredPriority(opts, valid, start)
  for (const key of keys.slice(0, -1)) assert.equal(await first.defer(key), true)
  assert.equal(await first.defer(keys.at(-1)!), false)
  const recovered = await openDeferredPriority(opts, valid, start + 1)
  const competing = await openDeferredPriority(opts, valid, start + 2)
  assert.equal(await recovered.claim(keys[0]!), true)
  assert.equal(await competing.claim(keys[0]!), false)
  assert.equal(await recovered.defer(keys[0]!), true)
  const expired = await openDeferredPriority(opts, valid, start + deferredLifetime)
  assert.equal(expired.queued(keys[0]!), false)
})

test('a deferred oversized feedback note takes the next distillation slot before a larger fresh note', async (t) => {
  const opts = await fixture(t)
  const large = (slug: string, size: number) => writeFile(join(opts.agentDir, 'memory', `${slug}.md`),
    `---\nname: ${slug}\ndescription: lessons\ntype: feedback\n---\n${'x'.repeat(size)}`)
  await large('first', 14_000)
  const outcome = await runSemanticConsolidation({
    ...opts, nowMs: start, maxCallsPerRun: 1,
    runModel: async (input) => {
      const reply = await tryEnhancedConsolidation({ ...input, enhanced: true, authorizationEpoch: epoch }, {
        policy: { get: async () => ({
          enabled: true, mode: 'legacy_memory_v1', enhanced: true, authorizationEpoch: epoch,
          modelId: model, modelName: 'test', minIntervalHours: 24, minNewSessions: 1,
        }) },
        run: async () => ({ deferred: true }),
      })
      assert.ok(reply)
      return reply
    },
  })
  assert.deepEqual(outcome.errors, [])
  await large('largest', 18_000)
  const slugs: string[] = []
  await runSemanticConsolidation({
    ...opts, nowMs: start + SEMANTIC_DAILY_INTERVAL_MS, maxCallsPerRun: 1,
    runModel: async ({ evidence }) => {
      slugs.push((evidence as {slug: string}).slug)
      return JSON.stringify({ distill: [] })
    },
  })
  assert.deepEqual(slugs, ['first'])
})
