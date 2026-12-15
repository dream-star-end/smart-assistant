import './fixtures/isolatedGatewayHome.js'
import { afterEach, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { _checkDelegateResourceGate } from '../delegateGuard.js'
import { PerTurnDelegationGuard } from '../delegatePolicy.js'
import { delegateConcurrencyCap } from '../delegateCapacity.js'
import { NativeRuns, nativeRuns } from '../nativeRuns.js'
import { NativeRunIndex } from '../nativeRunIndex.js'
import { bindCodexManagedAdmission, managedSpawnVerified } from '../engine/codexManagedAdmission.js'
import { CodexRelayEvidence, codexRelayEvidence } from '../engine/codexRelayEvidence.js'
import { handleV3CodexRelayLocal, V3_CODEX_RELAY_PREFIX } from '../v3CodexRelay.js'
import { CodexAppServerRunner } from '../engine/codexAppServerRunner.js'
import { unavailableNativeEffort } from '../engine/nativeAdmission.js'

const prior = process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS
beforeEach(() => { process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = '1' })
afterEach(() => {
  if (prior === undefined) delete process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS
  else process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = prior
})

const command = 'node /opt/gate.mjs'
const cwd = '/tmp/isolated'
const rule = { command, async: false, timeoutSec: 3, type: 'command', onFailure: 'block' }
const hook = { ...rule, handlerType: 'command', eventName: 'preToolUse', source: 'system', matcher: null,
  enabled: true, isManaged: true, trustStatus: 'managed', sourcePath: '/etc/codex/requirements.toml' }
const requirements = { hooks: { PreToolUse: [{ matcher: null, hooks: [rule] }] } }
const listing = { data: [{ cwd, hooks: [hook] }] }
const version = '0.177.3'

test('effective managed config, no ignored snake_case, missing, async, narrow or user-hook substitute', () => {
  assert.ok(managedSpawnVerified(version, command, cwd, requirements, listing))
  for (const delta of [{ onFailure: undefined, on_failure: 'block' }, { async: true }, { timeoutSec: 4 }]) {
    const config = { hooks: { PreToolUse: [{ matcher: null, hooks: [{ ...rule, ...delta }] }] } }
    assert.equal(managedSpawnVerified(version, command, cwd, config, listing), false)
  }
  for (const delta of [{ matcher: 'spawn_agent' }, { trustStatus: 'untrusted' }, { source: 'user' },
    { command: 'exit 0' }, { isManaged: false }, { enabled: false }]) {
    assert.equal(managedSpawnVerified(version, command, cwd, requirements,
      { data: [{ cwd, hooks: [{ ...hook, ...delta }] }] }), false)
  }
  assert.equal(managedSpawnVerified(version + '-untested', command, cwd, requirements, listing), false)
  assert.match(unavailableNativeEffort('ultra')!, /暂未开放/)
})

function harness() {
  const parent = 'agent:main:webchat:dm:' + randomUUID()
  const key = randomUUID()
  const model = 'gpt-6.3-astra'
  const session: any = { sessionKey: parent, userId: 'owner', agentId: 'main', _currentTurnKey: key,
    _runningClientMessageId: 'msg', _collabModeTurn: 'team', runner: { engineId: 'codex', model } }
  const host: any = { sessions: { getByKey: () => session }, _activeDelegations: 0,
    _checkDelegateResourceGate, _readDelegateMemoryPressure: () => null,
    _memberDelegateGuard: new PerTurnDelegationGuard(50) }
  const scope = { cwd, command, listing, requirements, version, turn: 'turn', thread: 'root', authorized: () => true }
  const gate = bindCodexManagedAdmission(host, parent, scope)!
  const call = (id: string, args = {}) => ({ cwd, hook_event_name: 'PreToolUse', tool_name: 'collaborationspawn_agent',
    session_id: 'root', turn_id: 'turn', model, tool_use_id: id,
    tool_input: { message: 'only-test', task_name: id, fork_turns: 'none', ...args } })
  return { parent, host, session, scope, gate, call, close() { nativeRuns.finish(parent, key) } }
}

test('scope pinned to owner, real turn, foreground mode and model; reject nested and cross-model launches', () => {
  const { parent, host, session, scope, gate, call, close } = harness()
  try {
    for (const field of [{ session_id: 'other' }, { turn_id: 'old' }, { agent_id: 'child' },
      { model: 'gpt-6.2-sol' }, { tool_name: 'spawn_agent' }, { tool_name: 'collaborationfollowup_task' }]) {
      assert.equal(gate({ ...call('a'), ...field }), false)
    }
    for (const args of [{ fork_turns: 'all' }, { model: 'gpt-6.3-astra' }, { role: 'auditor' }, { target: 'remote' }])
      assert.equal(gate(call('a', args)), false)
    for (const delta of [{ _collabModeTurn: 'solo' }, { _runningClientMessageId: 'later' }, { userId: 'other' },
      { parentSessionKey: 'parent' }, { _turnReadOnly: true }, { _advisorTurn: {} }, { _currentTurnKey: 'late' }]) {
      const backup = { ...session }
      Object.assign(session, delta)
      assert.equal(gate(call('a')), false)
      for (const k of Object.keys(delta)) session[k] = backup[k]
    }
    assert.equal(bindCodexManagedAdmission(host, parent, { ...scope, authorized: () => false })!(call('a')), false)
    for (const model of ['gpt-6.3-astra-1m', 'gpt-6.2-sol-remote', 'kimi-k3']) {
      session.runner.model = model
      assert.equal(bindCodexManagedAdmission(host, parent, scope), undefined)
    }
    session.runner.model = 'gpt-6.3-astra'
    assert.equal(nativeRuns.capacity(parent).spent, 0)
    assert.equal(gate(call('a')), true)
    assert.equal(gate(call('a')), false)
    assert.equal(gate(call('b', { task_name: 'a' })), false)
    nativeRuns.requestStop(parent)
    assert.equal(gate(call('c')), false)
    assert.equal(nativeRuns.capacity(parent).spent, 1)
  } finally { close() }
})

test('last shared slot, cumulative two-launch limit and no resurrection after finish', () => {
  const { parent, host, gate, call, close } = harness()
  try {
    const cap = delegateConcurrencyCap(false)
    host._activeDelegations = cap
    assert.equal(gate(call('a')), false)
    host._activeDelegations--
    assert.ok(gate(call('a')))
    assert.equal(host._checkDelegateResourceGate({ parentBucketKey: parent }).kind, 'concurrency')
    assert.equal(gate(call('b')), false)
    host._activeDelegations = 0
    assert.ok(gate(call('b')))
    assert.equal(gate(call('c')), false)
    assert.equal(nativeRuns.capacity(parent).spent, 2)
  } finally { close() }
  assert.equal(gate(call('c')), false)
  assert.equal(nativeRuns.recover(parent, 'msg')?.pending, 2)
})

test('cold owner cannot use an unconsumed slot after journal reopen', () => {
  const path = join(process.env.OPENCLAUDE_HOME ?? tmpdir(), randomUUID() + '.sqlite')
  const db = new NativeRunIndex(path)
  const launch = (id: string) => new NativeRuns(db).reserve('p', 'turn', 'msg', 'codex', id, () => true)
  try {
    assert.equal(launch('first'), true)
    db.close()
    assert.equal(launch('second'), false)
    assert.equal(new NativeRuns(db).recover('p', 'msg')?.pending, 1)
  } finally { db.close() }
})

const root = randomUUID(), turn = randomUUID(), child = randomUUID(), childTurn = randomUUID()
function headers(member: boolean) {
  return { 'thread-id': member ? child : root, ...(member ? { 'x-codex-parent-thread-id': root } : {}),
    'x-codex-turn-metadata': JSON.stringify({ session_id: root, thread_id: member ? child : root,
      turn_id: member ? childTurn : turn, root_turn_id: turn,
      ...(member ? { parent_thread_id: root, parent_turn_id: turn } : {}) }) }
}
test('only app-server-confirmed direct child links; untrusted ids and pre-header disconnect remain unpriced', () => {
  const proofs: any[] = []
  const evidence = new CodexRelayEvidence(row => proofs.push(row))
  const rid = 'f'.repeat(32)
  evidence.observe(headers(false), rid)
  evidence.observe(headers(true), 'a'.repeat(32))
  evidence.observe({ ...headers(true), 'x-codex-parent-thread-id': randomUUID() }, rid)
  assert.equal(proofs.length, 0)
  evidence.bound(root, turn, child, randomUUID(), 'running')
  assert.equal(proofs.filter(r => r.request && r.member).length, 0)
  evidence.bound(root, turn, child, childTurn, 'running')
  evidence.observe({ ...headers(true), 'x-request-id': rid }, rid)
  evidence.observe(headers(true), null)
  evidence.bound(root, turn, child, childTurn, 'interrupted')
  assert.equal(proofs.filter(r => r.request && r.member).length, 1)
  assert.equal(proofs.filter(r => r.request === null).length, 2)
  assert.equal(proofs.at(-1).cliTokens, null)
  assert.equal(proofs.at(-1).state, 'interrupted')
  for (const secret of [root, turn, child, childTurn, rid]) assert.ok(!JSON.stringify(proofs).includes(secret))
  const length = proofs.length
  delete process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS
  evidence.observe(headers(true), rid)
  evidence.bound(root, turn, child, childTurn, 'completed')
  assert.equal(proofs.length, length)
})

test('real loopback relay + runner: payload unchanged, in-process binding releases only matching digests', async () => {
  const proofs: any[] = []
  const saved = (codexRelayEvidence as any).report
  ;(codexRelayEvidence as any).report = (row: unknown) => proofs.push(row)
  const upstream = createServer((req, res) => {
    req.resume()
    res.writeHead(200, { 'x-openclaude-relay-request-id': 'b'.repeat(32) })
    res.end('unchanged')
  })
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const relay = createServer((req, res) => handleV3CodexRelayLocal(req, res, {
    masterBaseUrl: 'http://127.0.0.1:' + (upstream.address() as any).port, containerToken: 'offline' }))
  relay.listen(0, '127.0.0.1')
  await once(relay, 'listening')
  try {
    const response = await fetch('http://127.0.0.1:' + (relay.address() as any).port + V3_CODEX_RELAY_PREFIX + '/responses',
      { method: 'POST', headers: headers(true), body: 'offline' })
    assert.equal(await response.text(), 'unchanged')
    assert.equal(proofs.length, 0)
    const runner: any = new CodexAppServerRunner({ sessionKey: 'probe', agentId: 'main', cwd })
    Object.assign(runner, { threadId: root, activeTurnId: turn, currentTurnCompleter: {} })
    const feed = (method: string, params: object) => runner.handleLine(JSON.stringify({ jsonrpc: '2.0', method, params }))
    feed('turn/started', { threadId: child, turn: { id: childTurn, status: 'inProgress' } })
    assert.equal(proofs.length, 0)
    feed('item/started', { threadId: root, turnId: turn, item: { type: 'subAgentActivity', id: 'c',
      kind: 'started', agentThreadId: child } })
    feed('turn/completed', { threadId: child, turn: { id: childTurn, status: 'interrupted' } })
    assert.equal(proofs.filter(r => r.request?.length === 64).length, 1)
    assert.equal(proofs.at(-1).state, 'interrupted')
    assert.equal(proofs.at(-1).member, proofs[0].member)
  } finally {
    ;(codexRelayEvidence as any).report = saved
    relay.close(); upstream.close()
  }
})
