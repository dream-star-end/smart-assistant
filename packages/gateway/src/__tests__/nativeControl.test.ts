import './fixtures/isolatedGatewayHome.js'
import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import { join } from 'node:path'
import { writeFileSync } from 'node:fs'
import { CcbMessageParser } from '../ccbMessageParser.js'
import { NATIVE_MEMBER_LIMIT } from '@openclaude/protocol/teamCards'
import { CodexAppServerRunner } from '../engine/codexAppServerRunner.js'
import { CodexChildTurns } from '../engine/codexChildTurns.js'
import { NativeMembers } from '../engine/nativeDelegation.js'
import { NativeRuns, nativeRuns } from '../engine/nativeRuns.js'
import { nativeKey, NativeRunIndex } from '../engine/nativeRunIndex.js'
import { bindNativeHookAdmission } from '../nativeHookAdmission.js'
import { reconcileNativeUsage } from '../engine/nativeUsage.js'
import { createGatewayToolBrokerRuntime } from '../remoteSwarmLocal.js'
import { PerTurnDelegationGuard } from '../delegatePolicy.js'
import { _checkDelegateResourceGate } from '../delegateGuard.js'
import { delegateConcurrencyCap } from '../delegateCapacity.js'
import { buildCcbEfficiencySettings } from '../efficiencyHookConfig.js'
import { _releaseDelegateSlot, _tryReserveDelegateSlot } from '../delegateCapacityRuntime.js'

const prior = process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS
beforeEach(() => { process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = '1' })
afterEach(() => {
  if (prior === undefined) delete process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS
  else process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = prior
})

const parent = 'agent:main:webchat:dm:reserve'
function brokerHarness(turn = 't', message = 'm', engineId = 'antigravity') {
  const session: any = { sessionKey: parent, agentId: 'main', _currentTurnKey: turn, _collabModeTurn: 'team',
    _runningClientMessageId: message, runner: { engineId,
      model: engineId === 'ccb' ? 'deepseek-v4-flash' : 'antigravity-gemini-4-hydrogen' } }
  const host: any = {
    sessions: { getByKey: () => session }, _activeDelegations: 0,
    _memberDelegateGuard: new PerTurnDelegationGuard(50),
    _checkDelegateResourceGate, _readDelegateMemoryPressure: () => null,
  }
  const runtime = createGatewayToolBrokerRuntime({ homeDir: process.env.OPENCLAUDE_HOME,
    bindNativeAdmission: (key) => bindNativeHookAdmission(host, key) })
  const ticket = runtime.issueTurnHookToken({ sessionKey: parent, mode: 'normal' })
  const run = (id: string, args = { TypeName: 'self' }, token = ticket.token) =>
    runtime.handleHookEvaluate(token, { toolName: 'invoke_subagent', arguments: args, callId: id, engine: 'antigravity' })
  return { session, host, run, ticket, runtime, cleanup() { runtime.dispose(); nativeRuns.finish(parent, turn) } }
}

test('broker: token and both policy checks precede a synchronous reservation shared with platform slots', async () => {
  const { host, session, run, ticket, cleanup } = brokerHarness()
  const cap = delegateConcurrencyCap(false)
  host._activeDelegations = cap - 1
  try {
    assert.equal((await run('a', undefined, 'invalid')).body.decision, 'deny')
    assert.equal((await run('a', { TypeName: 'custom' })).body.decision, 'deny')
    session._collabModeTurn = 'solo'
    assert.equal((await run('a')).body.decision, 'deny')
    session._collabModeTurn = 'team'
    session._turnReadOnly = true
    assert.equal((await run('a')).body.decision, 'deny')
    session._turnReadOnly = false
    session._advisorTurn = {}
    assert.equal((await run('a')).body.decision, 'deny')
    session._advisorTurn = undefined
    session.parentSessionKey = 'nested'
    assert.equal((await run('a')).body.decision, 'deny')
    session.parentSessionKey = undefined
    session._currentTurnKey = 'new'
    assert.equal((await run('a')).body.decision, 'deny')
    session._currentTurnKey = 't'
    session.runner.model = 'antigravity-gemini-4-neon'
    assert.equal((await run('a')).body.decision, 'deny')
    session.runner.model = 'antigravity-gemini-4-hydrogen'
    session.runner.executionBackend = {}
    assert.equal((await run('a')).body.decision, 'deny')
    session.runner.executionBackend = undefined
    assert.equal(nativeRuns.capacity(parent).spent, 0)
    const opts = { parentBucketKey: parent }
    assert.equal(_tryReserveDelegateSlot.call(host, opts), null)
    assert.equal((await run('a')).body.decision, 'deny')
    _releaseDelegateSlot.call(host, opts)
    const pair = await Promise.all([run('a'), run('b')])
    assert.deepEqual(pair.map(x => x.body.decision).sort(), ['allow', 'deny'])
    assert.equal(_tryReserveDelegateSlot.call(host, opts)?.kind, 'concurrency')
    assert.equal(_checkDelegateResourceGate.call(host, { isReview: true }), null)
    assert.equal(nativeRuns.recover(parent, 'm')?.pending, 1)
    host._activeDelegations = 0
    assert.equal((await run(pair[0]!.body.decision === 'allow' ? 'a' : 'b')).body.decision, 'deny')
    assert.deepEqual(nativeRuns.capacity(parent), { active: 1, global: 1, spent: 1 })
    nativeRuns.requestStop(parent)
    assert.equal((await run('new')).body.decision, 'deny')
    ticket.revoke()
    assert.equal((await run('new')).status, 401)
  } finally { cleanup() }
  assert.equal(nativeRuns.recover(parent, 'm')?.pending, 1)
})

test('replay, unavailable journal, member exhaustion, exact matching receipt and no refund on mere acknowledgement', () => {
  const path = join(process.env.OPENCLAUDE_HOME!, 'hold.db')
  const index = new NativeRunIndex(path)
  const ledger = new NativeRuns(index)
  const reserve = (runs: NativeRuns, key = 't') => runs.reserve('p', key, 'msg', 'ccb', 'call', () => true)
  assert.equal(reserve(ledger), true)
  assert.equal(reserve(ledger), false)
  const second = new NativeRunIndex(path)
  assert.equal(reserve(new NativeRuns(second)), false)
  assert.equal(reserve(new NativeRuns(second), 'new'), false)
  second.close()
  const members = new NativeMembers('ccb')
  const receipt = () => ledger.observe({ session: { sessionKey: 'p', _currentTurnKey: 't', runner: { engineId: 'ccb' } },
    turnKey: 't', clientMessageId: 'msg', attemptOrdinal: 0 }, {
    kind: 'tool_use', toolName: 'Agent', partial: false, blockId: 'call', inputPreview: '',
    inputJson: { nativeDelegation: members.snapshot() },
  })
  members.update('child', 'running')
  receipt()
  assert.deepEqual(ledger.capacity('p'), { active: 1, global: 1, spent: 1 })
  ledger.requestStop('p')
  assert.equal(ledger.capacity('p').active, 1)
  members.update('child', 'completed')
  receipt()
  assert.deepEqual(ledger.capacity('p'), { active: 0, global: 0, spent: 1 })
  assert.equal(ledger.recover('p', 'msg')?.pending, 0)
  ledger.finish('p', 't')
  index.close()
  const bad = join(process.env.OPENCLAUDE_HOME!, 'not-directory')
  writeFileSync(bad, 'fixture')
  assert.equal(reserve(new NativeRuns(new NativeRunIndex(join(bad, 'test.db')))), false)
  const { host, cleanup } = brokerHarness('quota', 'quota-message')
  try {
    host._memberDelegateGuard.countFor = () => Number.MAX_SAFE_INTEGER
    assert.equal(bindNativeHookAdmission(host, parent)!('invoke_subagent', 'c'), false)
    host._memberDelegateGuard.countFor = () => 0
    assert.equal(bindNativeHookAdmission(host, parent)!('invoke_subagent', 'c'), true)
  } finally { cleanup() }
})

test('CCB broker: only Agent/Task match; pre-hook tool_use and hold acquire the last slot exactly once', async () => {
  const brokerHook = { brokerUrl: 'http://127.0.0.1:1', hookTokenFile: '/unused' }
  const settings = buildCcbEfficiencySettings('off', false, { brokerHook }) as any
  const match = new RegExp(settings.hooks.PreToolUse[0].matcher)
  for (const name of ['Bash', 'Shell', 'Agent', 'Task']) assert.ok(match.test(name))
  for (const name of ['TaskCreate', 'ListAgents', 'mcp__Task']) assert.ok(!match.test(name))
  const { session, host, runtime, ticket, cleanup } = brokerHarness('cc', 'early', 'ccb')
  try {
    const attempt = (callId?: string) => runtime.handleHookEvaluate(ticket.token, { toolName: 'Agent', callId, arguments: {} })
    assert.equal((await attempt()).body.decision, 'deny')
    assert.equal((await runtime.handleHookEvaluate(ticket.token,
      { toolName: 'Task', callId: 'other', arguments: { model: 'k3.1-pro' } })).body.decision, 'deny')
    const placeholder = new NativeMembers('ccb')
    nativeRuns.observe({ session, turnKey: 'cc', attemptOrdinal: 0 }, {
      kind: 'tool_use', toolName: 'Agent', partial: false, blockId: 'same', inputPreview: '',
      inputJson: { nativeDelegation: placeholder.snapshot() },
    })
    const cap = delegateConcurrencyCap(false)
    host._activeDelegations = cap
    assert.equal((await attempt('same')).body.decision, 'deny')
    host._activeDelegations--
    assert.equal((await attempt('other')).body.decision, 'deny')
    assert.equal((await attempt('same')).body.decision, 'allow')
    assert.equal((await attempt('same')).body.decision, 'deny')
    assert.equal(nativeRuns.recover(parent, 'early')?.pending, 1)
    assert.deepEqual(nativeRuns.capacity(parent), { active: 1, global: 1, spent: 1 })
  } finally { cleanup() }
})

test('Codex wire: child interrupt targets the exact pair; no parent/sibling attribution; late terminal reconciles once', async () => {
  const index = new NativeRunIndex(join(process.env.OPENCLAUDE_HOME!, 'child.db'))
  const ledger = new NativeRuns(index)
  const ctx = { session: { sessionKey: 's', _currentTurnKey: 't', runner: { engineId: 'codex' } },
    turnKey: 't', clientMessageId: 'msg', attemptOrdinal: 0 }
  const sent: unknown[] = []
  const parser = new CcbMessageParser({ toolUseIdToName: new Map(), onEvent(e) {
    if (e.kind === 'block') ledger.observe(ctx, e.block)
  }, onToolUse() {}, onFinish() {}, sessionTotals: { totalCostUSD: 0, turns: 0, _lastCcbCumulativeCost: 0 } })
  const runner = new CodexAppServerRunner({ sessionKey: 's', agentId: 'main', cwd: '/tmp' })
  runner.on('message', m => parser.parse(m))
  const host = runner as any
  Object.assign(host, { threadId: 'parent', activeTurnId: 'pturn', currentTurnCompleter: {},
    proc: { killed: false }, sendRequest: async (method: string, target: unknown) => { sent.push([method, target]) } })
  const feed = (method: string, threadId: string, params: object) =>
    host.handleLine(JSON.stringify({ jsonrpc: '2.0', method, params: { threadId, ...params } }))
  const bind = (id: string) => feed('item/started', 'parent', { turnId: 'pturn',
    item: { type: 'subAgentActivity', id: 'call-' + id, kind: 'started', agentThreadId: id } })
  const start = (id: string) => feed('turn/started', id, { turn: { id: id + '-turn', status: 'inProgress' } })
  const finish = (id: string, status: string, turn = id + '-turn') =>
    feed('turn/completed', id, { turn: { id: turn, status } })
  const usage = (n: number) => feed('thread/tokenUsage/updated', 'b',
    { turnId: 'b-turn', tokenUsage: { total: { totalTokens: n } } })
  try {
    start('unbound')
    start('a')
    bind('a')
    bind('b')
    start('b')
    assert.equal(ledger.capacity('s').active, 2)
    assert.equal(host.nativeDelegation.children.interrupt('a', (p: unknown) => host.sendRequest('turn/interrupt', p)), true)
    assert.deepEqual(sent, [['turn/interrupt', { threadId: 'a', turnId: 'a-turn' }]])
    finish('a', 'interrupted', 'stale')
    assert.equal(ledger.capacity('s').active, 2)
    usage(305); usage(307); usage(307); usage(1)
    assert.equal(host.activeTurnTotal, null)
    assert.equal(runner.interrupt(), true)
    assert.deepEqual(sent.slice(1), [
      ['turn/interrupt', { threadId: 'b', turnId: 'b-turn' }],
      ['turn/interrupt', { threadId: 'parent', turnId: 'pturn' }],
    ])
    finish('b', 'completed')
    finish('b', 'interrupted')
    assert.equal(ledger.capacity('s').active, 1)
    host.emitResult({ ok: false, durationMs: 1 })
    ledger.noteParent('s', 't', 204)
    ledger.finish('s', 't')
    assert.equal(ledger.recover('s', 'msg')?.pending, 1)
    finish('a', 'interrupted')
    assert.equal(ledger.recover('s', 'msg')?.pending, 0)
    assert.equal(parser.completedTools.length, 2)
    assert.deepEqual(index.usage(nativeKey('s', 't')), {
      parentTokens: 204, childTokens: null, missing: 1, coverage: 'unknown', total: null,
    })
    feed('thread/tokenUsage/updated', 'a', { turnId: 'a-turn', tokenUsage: { total: { totalTokens: 12 } } })
    assert.equal(index.usage(nativeKey('s', 't'), 'independent')?.total, 204 + 307 + 12)
  } finally { index.close() }
})

test('usage: explicit coverage only, unknown or contradictory statements never become a bill', () => {
  assert.equal(reconcileNativeUsage(500, [50, 100], 'parent_inclusive').total, 500)
  assert.equal(reconcileNativeUsage(500, [50, 100], 'independent').total, 650)
  assert.equal(reconcileNativeUsage(500, [50, 100]).total, null)
  assert.equal(reconcileNativeUsage(500, [50, null], 'independent').total, null)
  assert.equal(reconcileNativeUsage(500, [550], 'parent_inclusive').total, null)
  assert.equal(reconcileNativeUsage(null, [0], 'independent').total, null)
})

test('all projected slots metered does not settle a truncated group; terminal replay cannot launch again', () => {
  const index = new NativeRunIndex(join(process.env.OPENCLAUDE_HOME!, 'truncated.db'))
  const ledger = new NativeRuns(index)
  const members = new NativeMembers('codex')
  const ctx = { session: { sessionKey: 'cut', _currentTurnKey: 't', runner: { engineId: 'codex' } },
    turnKey: 't', clientMessageId: 'request', attemptOrdinal: 0 }
  try {
    for (let i = 0; i <= NATIVE_MEMBER_LIMIT; i++) members.update(String(i), 'completed')
    ledger.observe(ctx, { kind: 'tool_use', toolName: 'Agent', partial: false, blockId: 'many',
      inputPreview: '', inputJson: { nativeDelegation: members.snapshot() } })
    for (let i = 0; i < NATIVE_MEMBER_LIMIT; i++) members.report(String(i), 100)
    assert.equal(ledger.reserve('cut', 't', 'request', 'codex', 'many', () => true), false)
    ledger.noteParent('cut', 't', 200)
    ledger.finish('cut', 't')
    assert.equal(ledger.recover('cut', 'request')?.pending, 1)
    assert.equal(index.usage(nativeKey('cut', 't'), 'independent')?.total, null)
    assert.equal(ledger.reserve('cut', 't', 'request', 'codex', 'other', () => true), false)
  } finally { index.close() }
})

test('an injected but missing turn grant cannot fall back to an unrestricted broker', async () => {
  const runtime = createGatewayToolBrokerRuntime({ homeDir: process.env.OPENCLAUDE_HOME,
    bindNativeAdmission: () => undefined })
  const ticket = runtime.issueTurnHookToken({ sessionKey: parent, mode: 'normal' })
  try {
    const denied = await runtime.handleHookEvaluate(ticket.token, { toolName: 'Agent', arguments: {}, callId: 'x' })
    assert.equal(denied.body.code, 'NATIVE_LAUNCH_DENIED')
    const regular = await runtime.handleHookEvaluate(ticket.token, { toolName: 'Read', arguments: { file_path: 'x' } })
    assert.equal(regular.body.decision, 'allow')
  } finally { runtime.dispose() }
})

test('a broken child transport cannot interrupt a sibling twice or target already closed or unowned threads', () => {
  const children = new CodexChildTurns(() => {})
  const calls: string[] = []
  for (const threadId of ['unbound', 'closed', 'broken', 'sibling', 'late']) {
    children.receive('turn/started', { threadId, turn: { id: 'turn-' + threadId, status: 'inProgress' } })
    if (threadId !== 'unbound' && threadId !== 'late') children.bind(threadId)
  }
  children.settle('closed')
  const send = ({ threadId }: { threadId: string }) => {
    calls.push(threadId)
    if (threadId === 'broken') throw new Error('transport closed')
    return Promise.resolve()
  }
  children.stopAll(send)
  children.bind('late')
  children.stopAll(send)
  assert.deepEqual(calls, ['broken', 'sibling', 'late'])
})
