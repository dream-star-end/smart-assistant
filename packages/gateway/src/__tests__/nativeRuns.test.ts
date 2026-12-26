import './fixtures/isolatedGatewayHome.js'
import { afterEach, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readFileSync, writeFileSync } from 'node:fs'
import type { OutboundContentBlock } from '@openclaude/protocol'
import { codexLeafRestrictions, denyNativeAtDepth, unavailableNativeEffort } from '../engine/nativeAdmission.js'
import { buildRunnerHarnessCliArgs } from '../subprocess/spawnEnvBuilder.js'
import { NativeMembers } from '../engine/nativeDelegation.js'
import { nativeKey, NativeRunIndex } from '../engine/nativeRunIndex.js'
import { NativeRuns, nativeRuns } from '../engine/nativeRuns.js'
import { issueDelegateContextToken } from '../delegateContext.js'
import { canDelegateAtDepth, delegateDepth } from '../contracts/delegateDepth.js'
import { _checkDelegateResourceGate, _interruptDelegationsForParent } from '../delegateGuard.js'
import { acquirePerTurnDelegateQuota } from '../delegate/preflightAndContext.js'
import { PerTurnDelegationGuard } from '../delegatePolicy.js'
import { delegateConcurrencyCap } from '../delegateCapacity.js'
import { executeTurnWithRetryLoop } from '../session/turnRetryLoop.js'
import { createTurnEventHandlers } from '../session/turnEvents.js'

const prev = process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS
beforeEach(() => { process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = '1' })
afterEach(() => {
  if (prev === undefined) delete process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS
  else process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = prev
})
const context = (id: string) => ({
  session: { sessionKey: id, _currentTurnKey: 't1', runner: { engineId: 'codex' } },
  turnKey: 't1', attemptOrdinal: 0, clientMessageId: 'private-mid',
})
function receipt(group: NativeMembers, blockId = 'private-call'): OutboundContentBlock {
  return { kind: 'tool_use', toolName: 'Agent', blockId, inputPreview: '', partial: false,
    inputJson: { description: 'private-prompt', nativeDelegation: group.snapshot() } }
}

test('personal leaf restrictions override native toggles, retain platform MCP and do not silently downgrade Ultra', () => {
  assert.equal(denyNativeAtDepth(undefined), false)
  assert.equal(denyNativeAtDepth(2), false)
  assert.ok(denyNativeAtDepth(3))
  assert.ok(denyNativeAtDepth(NaN))
  assert.deepEqual(codexLeafRestrictions(3).filter(a => a !== '-c'), [
    'agents.enabled=false', 'features.multi_agent=false', 'features.multi_agent_v2=false',
  ])
  assert.deepEqual(codexLeafRestrictions(0), [])
  for (const harness of ['ccb', 'official-cc']) {
    const args = buildRunnerHarnessCliArgs({ harness, opts: {}, learningContext: { mcpConfigFile: '/tmp/fixture' },
      denyNative: true, ccbRuntime: 'node', ccbEntry: 'ccb', effectiveAddDir: '/tmp' } as any)
    const index = args.indexOf('--disallowedTools')
    assert.ok(index > 0)
    assert.deepEqual(args.slice(index + 1, index + 3), ['Agent', 'Task'])
    assert.ok(args.includes('/tmp/fixture'))
  }
  assert.match(unavailableNativeEffort('ultra')!, /Ultra 暂未开放/)
  assert.equal(unavailableNativeEffort('max'), undefined)
  Reflect.deleteProperty(process.env, 'OC_SELFHOST_ENGINE_LOCAL_TURNS')
  assert.deepEqual(codexLeafRestrictions(3), [])
  assert.match(unavailableNativeEffort('ultra')!, /Ultra 暂未开放/)
})

test('depth rejects malformed values and honors signed depth, including invalid bindings', () => {
  for (const bad of ['0a', ' 1', '01', ['2'], '1.5', '-1', 'NaN', '3', '3e0', '', null]) {
    assert.equal(canDelegateAtDepth(delegateDepth(bad, null)), false)
  }
  assert.equal(delegateDepth(undefined, null), 0)
  assert.equal(delegateDepth('garbage', { depth: 2 }), 2)
  for (const depth of [-1, NaN, Infinity, 0.5]) {
    assert.throws(() => issueDelegateContextToken({ agentId: 'a', sessionKey: 'test', depth }), /invalid delegation depth/)
  }
  for (const depth of [3, -1, NaN, Infinity, 0.5]) {
    assert.equal(canDelegateAtDepth(delegateDepth('0', { depth })), false)
  }
})

test('live gateway handler: imported, nested, wrong engine and stale receipts cannot acquire/release', () => {
  const ctx = context('scope')
  const group = new NativeMembers('codex')
  group.update('a', 'running')
  const block = receipt(group)
  const route = createTurnEventHandlers({ turnBlockCount: 0 } as any, { ...ctx, onEvent() {} } as any, {} as any)
  const send = (b: any) => route.handleEngineEvent({ kind: 'block', block: b })
  send(structuredClone(block))
  send({ ...block, parentToolUseId: 'x' })
  send(receipt(new NativeMembers('ccb')))
  ctx.session._currentTurnKey = 'new'
  send(block)
  assert.equal(nativeRuns.has('scope', 't1'), false)
  ctx.session._currentTurnKey = 't1'
  send(block)
  send(block)
  try {
    assert.deepEqual(nativeRuns.capacity('scope'), { global: 1, active: 1, spent: 1 })
    group.update('a', 'completed')
    send(structuredClone(receipt(group)))
    assert.equal(nativeRuns.capacity('scope').active, 1)
    send(receipt(group))
    send(block)
    assert.deepEqual(nativeRuns.capacity('scope'), { global: 0, active: 0, spent: 1 })
  } finally { nativeRuns.finish('scope', 't1') }
})

test('shared global, review reserve, per-turn member debit and stop barrier without fake cancellation', () => {
  const ctx = context('mix')
  const group = new NativeMembers('codex')
  group.update('a', 'accepted')
  group.update('b', 'running')
  nativeRuns.observe(ctx, receipt(group))
  const host: any = { _activeDelegations: delegateConcurrencyCap(false) - 2, _readDelegateMemoryPressure: () => null,
    _activeDelegationsByParent: new Map(), _memberDelegateGuard: new PerTurnDelegationGuard(3), log: { warn() {} } }
  const acquire = (parentSessionKey: string) => acquirePerTurnDelegateQuota(host,
    { resolveMemberDelegationsPerTurn: () => 3 } as any, { targetAgentId: 'worker', parentSessionKey } as any, false)
  try {
    assert.deepEqual(_checkDelegateResourceGate.call(host), { kind: 'concurrency' })
    assert.equal(_checkDelegateResourceGate.call(host, { isReview: true }), null)
    assert.equal(acquire('mix').ok, true)
    assert.equal(acquire('mix').ok, false)
    assert.equal(acquire('other').ok, true)
    const signal = nativeRuns.stopSignal('mix')
    assert.equal(_interruptDelegationsForParent.call(host, 'mix'), false)
    assert.equal(signal?.aborted, true)
    assert.equal(nativeRuns.capacity('mix').active, 2)
    group.update('a', 'completed')
    group.update('b', 'interrupted')
    nativeRuns.observe(ctx, receipt(group))
    assert.equal(_checkDelegateResourceGate.call(host), null)
    assert.equal(acquire('mix').ok, false)
    nativeRuns.noteParent('mix', 't1', 703)
    nativeRuns.noteParent('mix', 't1', 703)
  } finally { nativeRuns.finish('mix', 't1') }
  const row = nativeRuns.recover('mix', ctx.clientMessageId)
  assert.equal(row?.stop_requested, 1)
  assert.equal(row?.pending, 0)
  assert.equal(row?.parent_tokens, 703)
  assert.equal(nativeRuns.recover('other', ctx.clientMessageId), undefined)
  assert.equal(nativeRuns.capacity('mix').spent, 0)
  let submits = 0
  return assert.rejects(executeTurnWithRetryLoop({ ...ctx, deps: { runOneTurn: () => { submits++ } } } as any),
    (err: Error) => submits === 0 && /NATIVE_DELEGATION_REPLAY/.test(err.message))
})

test('restart after lost acknowledgement: unknown stays pending, no prompt or fake zero cost; retry refuses before reserve', async () => {
  const path = join(process.env.OPENCLAUDE_HOME!, 'crash.db')
  const first = new NativeRunIndex(path)
  const runs = new NativeRuns(first)
  const ctx = context('private-session')
  const group = new NativeMembers('codex')
  runs.observe(ctx, receipt(group))
  group.update('private-id', 'unknown')
  runs.observe(ctx, receipt(group))
  runs.requestStop(ctx.session.sessionKey)
  first.close() // simulated process exit before turn finalizer
  const after = new NativeRunIndex(path)
  try {
    const row = after.recover(nativeKey(ctx.session.sessionKey, ctx.clientMessageId))
    assert.equal(row?.pending, 1)
    assert.equal(row?.calls, 1)
    assert.equal(row?.stop_requested, 1)
    assert.equal(row?.parent_tokens, null)
    assert.equal(after.recover(nativeKey('other', ctx.clientMessageId)), undefined)
  } finally { after.close() }
  assert.ok(!readFileSync(path).includes('private-'))
  nativeRuns.observe(ctx, receipt(group))
  nativeRuns.finish(ctx.session.sessionKey, 't1')
  await assert.rejects(executeTurnWithRetryLoop({ ...ctx, deps: {} } as any), /NATIVE_DELEGATION_UNCONFIRMED/)
})

test('unwritable journal does not kill a regular turn; in-memory replay fence survives', () => {
  const blocked = join(process.env.OPENCLAUDE_HOME!, 'not-a-dir')
  writeFileSync(blocked, 'fixture')
  const ledger = new NativeRuns(new NativeRunIndex(join(blocked, 'invalid.db')))
  const ctx = context('degraded')
  ledger.observe(ctx, receipt(new NativeMembers('codex')))
  assert.equal(ledger.has('degraded', 't1'), true)
  ledger.finish('degraded', 't1')
  assert.equal(ledger.recover('degraded', ctx.clientMessageId)?.pending, 1)
})
