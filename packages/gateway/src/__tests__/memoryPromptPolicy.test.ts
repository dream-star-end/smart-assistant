import assert from 'node:assert/strict'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import './fixtures/isolatedGatewayHome.js'
import {
  MemoryDir, paths, setPersonalMemoryRecallEnabled, type FrozenProjectContext,
} from '@openclaude/storage'
import { beginMemoryPromptScope, invalidateMemoryHints, memoryPromptMode } from '../engine/memoryPromptPolicy.js'
import { LocalTurnHints } from '../engine/localTurnHints.js'
import { AstraTurnRecall } from '../engine/astraTurnRecall.js'
import type { EngineAdapter } from '../engine/engineAdapter.js'
import type { EngineCreateOpts } from '../engine/registry.js'
import { buildMemorySlotParts, memoryInstructionsFingerprint } from '../promptSlotIdentityAndMemory.js'
import { buildProjectMemorySlot } from '../promptSlots.js'

const ctx = { sessionKey: 'agent:main:webchat:dm:scope', agentId: 'main' }
const query = '上次云端审计的方案'
const row = '- [云端审计](memory/cloud.md) — 成本记录'
const catalog = { skills: [{ name: 'cloud-audit', description: '云端审计' }], directory: '' }

test('global off skips personal reads without suppressing project agreements; explicit denial suppresses both', async t => {
  const prior = process.env.OC_PROJECT_CONTEXT
  process.env.OC_PROJECT_CONTEXT = '1'
  t.after(async () => {
    if (prior == null) delete process.env.OC_PROJECT_CONTEXT
    else process.env.OC_PROJECT_CONTEXT = prior
    await setPersonalMemoryRecallEnabled(true)
  })
  let reads = 0
  t.mock.method(MemoryDir.prototype, 'renderForInjectionReadonly', async () => { reads++; return row })
  const project = { ...ctx, frozenProjectContext: {
    bound: true, officialMemoryIndex: '- [发布约定](memory/project.md) — 仅本项目',
  } as FrozenProjectContext }
  const fingerprint = () => memoryInstructionsFingerprint(ctx.agentId, ctx.sessionKey)
  const full = fingerprint()
  await setPersonalMemoryRecallEnabled(false)
  const withoutCore = fingerprint()
  assert.notEqual(full, withoutCore)
  assert.equal((await buildMemorySlotParts(ctx)).index, null)
  assert.match((await buildProjectMemorySlot(project))!.content, /发布约定/)
  const first = beginMemoryPromptScope(ctx.sessionKey, ctx.agentId, false, false)
  const second = beginMemoryPromptScope(ctx.sessionKey, ctx.agentId, false, false)
  first.end()
  try {
    await setPersonalMemoryRecallEnabled(true)
    assert.notEqual(fingerprint(), withoutCore)
    assert.equal((await buildMemorySlotParts(ctx)).index, null)
    assert.equal(await buildProjectMemorySlot(project), null)
    assert.equal(reads, 0)
  } finally { second.end() }
  assert.match((await buildMemorySlotParts(ctx)).index!, /成本记录/)
  assert.equal(reads, 1)
  assert.equal(fingerprint(), full)
})

test('management edits revoke reads across aliases, including retries, but keep unrelated skills', async t => {
  const scope = beginMemoryPromptScope(ctx.sessionKey, ctx.agentId, true, false)
  t.after(scope.end)
  const recall = new AstraTurnRecall()
  let count = 0
  const close = await recall.bind(query, true, async () => row, {
    narrow: false, current: scope.current, onProvided: n => { count = n },
  })
  assert.equal(count, 0)
  const initial = recall.append('request', catalog)
  assert.equal(count, 1)
  assert.match(initial, /cloud.md/)
  assert.equal(recall.append('request', catalog), initial)
  const prior = memoryInstructionsFingerprint(ctx.agentId, ctx.sessionKey)
  invalidateMemoryHints('alias')
  assert.equal(scope.current(), false)
  const retry = recall.append('request', catalog)
  assert.equal(count, 0)
  assert.doesNotMatch(retry, /cloud.md/)
  assert.match(retry, /cloud-audit/)
  close?.()
  scope.end()
  assert.notEqual(memoryInstructionsFingerprint(ctx.agentId, ctx.sessionKey), prior)
  assert.equal((await stat(join(paths.home, '.memory-hints-revision'))).size, 0)
})

test('inline-only scoped hints decline restricted modes and over-limit launches', async t => {
  const scope = beginMemoryPromptScope(ctx.sessionKey, ctx.agentId, true, true)
  t.after(scope.end)
  const hints = new LocalTurnHints()
  let reads = 0
  let count = 0
  const read = async () => { reads++; return row }
  const opts = ctx as EngineCreateOpts
  const delivery = { narrow: true, current: scope.current, onProvided: (n: number) => { count = n } }
  assert.equal(memoryPromptMode(ctx.agentId, ctx.sessionKey), 'narrow')
  assert.equal((await buildMemorySlotParts(ctx)).index, null)
  assert.equal(await hints.bind(opts, query, true, read, { ...delivery, narrow: false }), undefined)
  for (const patch of [{ hermeticNoTools: true }, { projectId: 'bound' }, { delegationDepth: 1 }, { agentId: 'advisor' }])
    assert.equal(await hints.bind({ ...opts, ...patch }, query, true, read, delivery), undefined)
  assert.equal(reads, 0)
  const close = await hints.bind(opts, query, true, read, delivery)
  assert.equal(hints.append('raw', { readOnly: true }), 'raw')
  assert.equal(hints.append('raw', {}, () => false), 'raw')
  assert.equal(count, 0)
  close?.()
  const end = await hints.bind(opts, query, true, read, delivery)
  assert.match(hints.append('raw', {}), /cloud.md/)
  assert.equal(count, 1)
  end?.()
  assert.equal(hints.append('raw', {}), 'raw')
})

test('idle prewarmed processes are retired on policy transitions, not every turn', async () => {
  const runner = { isRunning: false, hasWarmProcess: true }
  let stops = 0
  const run = async (allowed: boolean, stop = true, narrow = false) => {
    const scope = beginMemoryPromptScope(ctx.sessionKey, ctx.agentId, allowed, narrow)
    try {
      await scope.prepareRunner(runner as EngineAdapter, async () => {
        stops++
        if (stop) runner.hasWarmProcess = false
      })
      runner.hasWarmProcess = true
    } finally { scope.end() }
  }
  await run(false)
  await run(false)
  assert.equal(stops, 1)
  await assert.rejects(run(true, false), /本轮未发送/)
  await run(true)
  assert.equal(stops, 3)
  await run(true)
  assert.equal(stops, 3)
})

test('full <-> narrow switches keep warm runner alive, while none / project-only / revision changes still restart', async t => {
  t.after(async () => { await setPersonalMemoryRecallEnabled(true) })
  const runner = { isRunning: false, hasWarmProcess: true }
  let stops = 0
  const run = async (allowed: boolean, narrow: boolean) => {
    const scope = beginMemoryPromptScope(ctx.sessionKey, ctx.agentId, allowed, narrow)
    try {
      await scope.prepareRunner(runner as EngineAdapter, async () => {
        stops++
        runner.hasWarmProcess = false
      })
      runner.hasWarmProcess = true
    } finally { scope.end() }
  }
  // Sync warm runner to current revision first (earlier tests may have bumped revision).
  await run(true, false)
  const baseStops = stops

  // Switching full <-> narrow within the same authorization class must not kill the warm process.
  await run(true, true)
  await run(true, false)
  await run(true, true)
  assert.equal(stops, baseStops)

  // Disabling personal recall transitions to project-only and must restart.
  await setPersonalMemoryRecallEnabled(false)
  await run(true, true)
  assert.equal(stops, baseStops + 1)

  // Re-enabling transitions back to personal and restarts once.
  await setPersonalMemoryRecallEnabled(true)
  await run(true, false)
  assert.equal(stops, baseStops + 2)
  await run(true, true)
  assert.equal(stops, baseStops + 2)

  // Revision bump invalidates the warm process envelope and must restart.
  invalidateMemoryHints(ctx.agentId)
  await run(true, true)
  assert.equal(stops, baseStops + 3)

  // Explicit none still restarts.
  await run(false, false)
  assert.equal(stops, baseStops + 4)
})
