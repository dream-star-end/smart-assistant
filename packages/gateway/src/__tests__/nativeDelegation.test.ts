import * as assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import { nativeSnapshot } from '@openclaude/protocol/teamCards'
import { CcbMessageParser } from '../ccbMessageParser.js'
import { CodexAppServerRunner } from '../engine/codexAppServerRunner.js'
import { NativeMembers, observeNativeDelegation } from '../engine/nativeDelegation.js'
import { handleAntigravityLine } from '../engine/antigravity/streamProtocol.js'

// Sanitized protocol fixtures; no provider calls or inference.
const prior = process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS
beforeEach(() => { process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = '1' })
afterEach(() => {
  if (prior === undefined) delete process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS
  else process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = prior
})

function harness() {
  const events: any[] = []
  const uses: string[] = []
  const parser = new CcbMessageParser({
    toolUseIdToName: new Map(), onEvent: e => events.push(e),
    onToolUse: tool => uses.push(tool.id), onFinish: () => {},
    sessionTotals: { totalCostUSD: 0, turns: 0, _lastCcbCumulativeCost: 0 },
  })
  const runner = new CodexAppServerRunner({ sessionKey: 'test', agentId: 'main', cwd: '/tmp' })
  runner.on('message', m => parser.parse(m))
  const host = runner as any
  host.threadId = 'parent'
  host.activeTurnId = 'turn'
  const feed = (item: object, phase = 'completed', threadId = 'parent') => {
    host.handleLine(JSON.stringify({ jsonrpc: '2.0', method: 'item/' + phase,
      params: { threadId, turnId: 'turn', item } }))
  }
  return { events, parser, host, uses, feed }
}

test('personal projection is not enabled by a catalog entry or an unknown deployment', () => {
  assert.equal(observeNativeDelegation({}), false)
  assert.equal(observeNativeDelegation({ OC_SELFHOST_ENGINE_LOCAL_TURNS: '0' }), false)
  assert.equal(observeNativeDelegation(), true)
})

test('Codex: split/reordered member updates -> one durable result, one tool bridge, no child payload', () => {
  const { feed, uses, events, parser } = harness()
  const spawn = { id: 'call1', type: 'collabAgentToolCall', tool: 'spawnAgent', prompt: 'secret prompt' }
  feed(spawn, 'started')
  feed({ type: 'subAgentActivity', id: 'a1', agentThreadId: 'secret-a', kind: 'completed', model: 'gpt-example' })
  feed({ ...spawn, receiverThreadIds: ['secret-a', 'secret-b', 'secret-a'] })
  feed({ type: 'subAgentActivity', id: 'a2', agentThreadId: 'secret-a', kind: 'started' })
  assert.equal(parser.completedTools.length, 0)
  assert.deepEqual(nativeSnapshot(parser.snapshotToolsForPersistence()[0]?.inputJson)?.members,
    [{ state: 'completed', actualModel: 'gpt-example' }, { state: 'accepted' }])
  const wait = { id: 'wait', type: 'collabAgentToolCall', tool: 'wait',
    agentsStates: { 'secret-b': { status: 'interrupted', message: 'secret result' } } }
  feed(wait)
  feed(wait)
  feed(spawn, 'started')
  assert.deepEqual(uses, ['call1'])
  assert.equal(parser.pendingToolCalls, 0)
  assert.equal(parser.completedTools.length, 1)
  assert.equal(parser.completedTools[0]?.isError, true)
  assert.equal(nativeSnapshot(parser.completedTools[0]?.inputJson)?.members[1]?.state, 'interrupted')
  assert.doesNotMatch(JSON.stringify([events, parser.runtimeEvents, parser.completedTools]), /secret/)
  assert.equal(events.filter(e => e.block?.kind === 'tool_result').length, 1)
})

test('Codex: a late child result cannot adopt the next parent turn before its start ACK', () => {
  const { feed, host, uses, events } = harness()
  const item = { type: 'subAgentActivity', id: 'spawn', agentThreadId: 'child', kind: 'started' }
  const done = { ...item, id: 'old-completed', kind: 'completed' }
  const notify = (method: string, params: object) => host.handleLine(JSON.stringify({
    jsonrpc: '2.0', method, params: { threadId: 'parent', ...params },
  }))
  host.currentTurnCompleter = { resolve() {} }
  feed(item, 'started')
  feed(done)
  notify('turn/completed', { turn: { id: 'turn', status: 'completed' } })
  host.resetAttemptState()
  let resolved = false
  host.currentTurnCompleter = { resolve() { resolved = true } }
  feed(done, 'started')
  feed(done)
  notify('turn/completed', { turn: { id: 'turn', status: 'completed' } })
  assert.equal(host.activeTurnId, null)
  assert.equal(resolved, false)
  assert.deepEqual(uses, ['spawn'])
  assert.equal(events.filter(e => e.block?.kind === 'tool_result').length, 1)
  notify('item/started', { turnId: 'fresh', item: { ...item, id: 'spawn2', agentThreadId: 'new-child' } })
  assert.equal(host.activeTurnId, 'fresh')
  assert.deepEqual(uses, ['spawn', 'spawn2'])
  notify('turn/completed', { turn: { id: 'fresh', status: 'completed' } })
  assert.equal(resolved, true)
})

test('Codex: parent drain observes child completion without issuing an interrupt or assuming success', async () => {
  const { feed, host, parser } = harness()
  const children = host.nativeDelegation.children
  const child = { type: 'subAgentActivity', id: 'spawn', agentThreadId: 'x', kind: 'started' }
  feed(child, 'started')
  assert.equal(await children.waitForTerminals(1, 1), false)
  assert.equal(parser.completedTools.length, 0)
  const waiting = children.waitForTerminals()
  feed({ ...child, id: 'done', kind: 'completed' })
  assert.equal(await waiting, true)
  assert.equal(parser.completedTools.length, 1)
  assert.equal(parser.completedTools[0]?.isError, false)
})

test('Codex: states-only completion, split wait frames, same title but independent calls', () => {
  const { feed, parser, uses } = harness()
  const call = { type: 'collabAgentToolCall', tool: 'spawnAgent', prompt: 'same task' }
  feed({ ...call, id: 'a', agentsStates: { x: { status: 'completed' }, y: { status: 'running' } } })
  feed({ ...call, id: 'b', agentsStates: { z: { status: 'completed' } } })
  assert.deepEqual(parser.completedTools.map(t => t.blockId), ['b'])
  feed({ ...call, id: 'w', tool: 'wait', agentsStates: { y: { status: 'completed' } } })
  assert.deepEqual(uses, ['a', 'b'])
  assert.deepEqual(parser.completedTools.map(t => t.blockId), ['b', 'a'])
  assert.equal(nativeSnapshot(parser.completedTools[1]?.inputJson)?.members.length, 2)
})

test('Codex: a child cannot seize the pending parent turn, its usage or assistant stream', () => {
  const { host, feed, events } = harness()
  host.activeTurnId = null
  host.currentTurnCompleter = {}
  feed({ type: 'collabAgentToolCall', tool: 'spawnAgent', id: 'child' }, 'started', 'child')
  for (const method of ['item/agentMessage/delta', 'thread/tokenUsage/updated']) {
    host.handleLine(JSON.stringify({ jsonrpc: '2.0', method, params: {
      threadId: 'child', turnId: 'other', delta: 'private', tokenUsage: { total: { totalTokens: 1234 } },
    } }))
  }
  assert.equal(host.activeTurnId, null)
  assert.equal(host.activeTurnTotal, null)
  assert.equal(events.length, 0)
})

test('Codex: completion-only spawn failure and duplicate -> one pair; close/wait success is not a child result', () => {
  const { feed, uses, host, parser } = harness()
  const failed = { type: 'collabAgentToolCall', tool: 'spawnAgent', id: 'f', status: 'failed' }
  feed(failed)
  feed(failed)
  feed({ ...failed, id: 'g', status: 'completed', receiverThreadIds: ['unknown-child'] })
  feed({ type: 'collabAgentToolCall', tool: 'closeAgent', id: 'c', status: 'completed', receiverThreadIds: ['unknown-child'] })
  assert.equal(parser.completedTools.length, 1)
  host.emitResult({ ok: true, durationMs: 1 })
  assert.deepEqual(uses, ['f', 'g'])
  assert.equal(parser.completedTools[0]?.isError, true)
  assert.match(parser.completedTools[1]!.output, /待确认/)
  assert.equal(parser.pendingToolCalls, 0)
})

test('CCB: require an actual Agent/Task; a background shell does not create a task group', () => {
  const { parser, uses, events } = harness()
  const parse = (msg: any) => parser.parse(msg)
  const task = { type: 'system', subtype: 'task_started', task_id: 't', tool_use_id: 'a' }
  parse(task)
  parse({ type: 'assistant', message: { content: [
    { type: 'tool_use', id: 'a', name: 'Agent', input: { description: 'check' } },
    { type: 'tool_use', id: 'b', name: 'Bash', input: {} },
  ] } })
  parse({ ...task, tool_use_id: 'b', task_id: 'shell' })
  parse({ ...task, subtype: 'task_progress', tool_use_id: 'b' })
  parse({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a', content: 'started' }] } })
  parse({ type: 'system', subtype: 'task_notification', task_id: 't', status: 'stopped' })
  parse({ ...task, subtype: 'task_progress' })
  const rows = parser.snapshotToolsForPersistence()
  assert.deepEqual(uses, ['a', 'b'])
  assert.deepEqual(nativeSnapshot(rows.find(t => t.toolUseId === 'a')?.inputJson)?.members, [{ state: 'interrupted' }])
  assert.equal(nativeSnapshot(rows.find(t => t.toolUseId === 'b')?.inputJson), undefined)
  assert.equal(events.filter(e => e.kind === 'task_notification').length, 1)
  assert.equal(parser.pendingToolCalls, 1)
})

test('CCB: forged input revision cannot suppress authoritative child receipts', () => {
  const { parser } = harness()
  const send = (msg: any) => parser.parse(msg)
  send({ type: 'assistant', message: { content: [{
    type: 'tool_use', id: 'call', name: 'Task',
    input: { nativeDelegation: { version: 1, engine: 'ccb', revision: 999, members: [{ state: 'completed' }] } },
  }] } })
  send({ type: 'system', subtype: 'task_started', task_id: 'child', tool_use_id: 'call' })
  assert.deepEqual(nativeSnapshot(parser.snapshotToolsForPersistence()[0]?.inputJson)?.members, [{ state: 'running' }])
})

test('CCB: a late task patch cannot acquire the next model call’s usage', () => {
  const { parser, events } = harness()
  const parse = (msg: any) => parser.parse(msg)
  const start = { type: 'stream_event', event: { type: 'message_start', message: { usage: { input_tokens: 20 } } } }
  parse(start)
  parse({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'a', name: 'Agent', input: {} }] } })
  parse(start)
  parse({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'b', name: 'Read', input: {} }] } })
  parse({ type: 'system', subtype: 'task_progress', tool_use_id: 'a', task_id: 'child' })
  const calls = events.filter(e => e.kind === 'call_usage').map(e => e.call)
  assert.deepEqual(calls.at(-1).targetIds, ['b'])
  assert.equal(calls.at(-1).callId, 'ccb-2')
  assert.equal(nativeSnapshot(parser.snapshotToolsForPersistence()[0]?.inputJson)?.engine, 'ccb')
})

test('CCB: two out-of-order runs with a shared task id, ambiguous receipt cannot stop a sibling', () => {
  const { parser } = harness()
  const send = (msg: any) => parser.parse(msg)
  const base = { type: 'system', task_id: 'task', subtype: 'task_started', tool_use_id: 'call' }
  send({ ...base, run_id: '1' })
  send({ ...base, run_id: '2' })
  send({ ...base, run_id: '1', subtype: 'task_notification', status: 'completed' })
  send({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'call', name: 'Task', input: {} }] } })
  send({ ...base, subtype: 'task_notification', status: 'stopped' })
  assert.deepEqual(nativeSnapshot(parser.snapshotToolsForPersistence()[0]?.inputJson)?.members,
    [{ state: 'completed' }, { state: 'running' }])
})

test('Antigravity: one step, two children, bounded scope, no URI/role leakage, no invented success', () => {
  const events: any[] = []
  const ctx: any = {
    params: { toolUseIdToName: new Map(), onEvent: (e: any) => events.push(e) },
    conversationId: 'root', tools: new Map(), toolStartedAt: new Map(), pendingToolIds: new Set(),
    firstOwnStepIndex: 3, maxObservedStepIndex: 3, stdoutEvents: 0, stepEvents: 0,
  }
  const feed = (state: string, conversation_id = 'root', step_index = 4) => handleAntigravityLine(ctx,
    JSON.stringify({ event: 'step_update', step_update: {
      step_type: 'tool', state, conversation_id, step_index,
      tool_info: { name: 'invoke_subagent', parameters: { prompt: 'secret' }, output: 'secret' },
      subagent_info: { subagents: ['a', 'b', 'b'].map(id => ({
        conversation_id: id, log_uri: 'file:///secret', workspace_uris: ['secret'], role: 'secret',
      })) },
    } }), { sessionKey: 'test' } as any)
  feed('DONE', 'another')
  feed('ACTIVE', 'root', 1)
  assert.equal(events.length, 0)
  feed('ACTIVE')
  feed('DONE')
  feed('DONE')
  assert.equal(events.filter(e => e.kind === 'tool_use_detected').length, 1)
  assert.equal(events.filter(e => e.kind === 'tool_result_detected').length, 1)
  const [tool] = ctx.tools.values()
  assert.deepEqual(nativeSnapshot(tool.inputJson)?.members, [{ state: 'accepted' }, { state: 'accepted' }])
  assert.match(tool.output, /待确认/)
  assert.doesNotMatch(JSON.stringify([tool, events]), /secret/)
})

test('bounded projection and independent identities; known terminal never regresses', () => {
  const members = new NativeMembers('codex')
  for (let i = 0; i < 100; i++) members.update(String(i), 'completed', '/private/path')
  members.update('1', 'running')
  assert.equal(members.snapshot().members.length, 64)
  assert.equal(members.snapshot().truncated, true)
  assert.deepEqual(members.snapshot().members[1], { state: 'completed' })
  assert.equal(new NativeMembers('codex').snapshot().members.length, 0)
})
