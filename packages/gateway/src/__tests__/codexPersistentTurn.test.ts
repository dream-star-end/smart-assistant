import './fixtures/isolatedGatewayHome.js'
import assert from 'node:assert/strict'
import type { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, test } from 'node:test'
import { DEFAULT_PERSISTENT_LIMITS, type GoalStateSnapshot } from '@openclaude/protocol'
import { registerAssistantOrchestratorChecker } from '../engine/assistantOrchestratorHook.js'
import { __setCodexAppServerSpawnForTests, CodexAppServerRunner } from '../engine/codexAppServerRunner.js'
import { buildTurnStartParams, type CodexTurnExecutionHost } from '../engine/codexTurnExecution.js'
import { verifyPersistentCatalog } from '../engine/codexPersistentTurn.js'

const astra = 'gpt-6.3-astra'
const cohort = [astra, `${astra}-400k`, `${astra}-1m`]
const policy = { effort: 'persistent', team: false, limits: DEFAULT_PERSISTENT_LIMITS } as const
const row = { id: astra, model: astra, hidden: false, supportedReasoningEfforts: [{ reasoningEffort: 'persistent' }] }
const original = process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS
beforeEach(() => { process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = '1' })
afterEach(() => {
  if (original === undefined) Reflect.deleteProperty(process.env, 'OC_SELFHOST_ENGINE_LOCAL_TURNS')
  else process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = original
  __setCodexAppServerSpawnForTests(null)
  registerAssistantOrchestratorChecker(null)
})

function makeRunner(model = astra) {
  return new CodexAppServerRunner({
    model, agentId: 'main', sessionKey: `agent:main:webchat:dm:${randomUUID()}`,
    cwd: process.env.OPENCLAUDE_HOME!, effortLevel: 'high',
  })
}

test('persistent: reject non-root, non-standard, restricted and unbudgeted turns at execution', () => {
  const host = makeRunner() as unknown as CodexTurnExecutionHost
  host.currentCollabAgentPolicy = policy
  const base = host.opts
  const build = () => buildTurnStartParams.call(host, 'test')
  assert.equal(build().effort, 'persistent')
  for (const patch of [{ model: 'gpt-6.2-sol' }, { model: `${astra}-remote` }, { hermeticNoTools: true },
    { remote: {} }, { delegationDepth: 1 }, { agentId: 'advisor' }, { sessionKey: 'agent:main:cron:dm:test' },
    { structuredOutputSchema: {} }]) {
    host.opts = { ...base, ...patch } as typeof host.opts
    assert.throws(build, /持续模式/)
  }
  host.opts = base
  host.advisorReadOnly = true
  assert.throws(build, /持续模式/)
  host.advisorReadOnly = false
  host.conversationMode = 'plan'
  assert.throws(build, /持续模式/)
  host.conversationMode = 'default'
  assert.throws(() => buildTurnStartParams.call(host, 'test', 'fast'), /持续模式/)
  host.currentCollabAgentPolicy = { ...policy, limits: { minutes: 0, tokens: 0 } }
  assert.throws(build, /持续模式/)
  host.currentCollabAgentPolicy = policy
  registerAssistantOrchestratorChecker(() => true)
  assert.throws(build, /持续模式/)
  registerAssistantOrchestratorChecker(null)
  Reflect.deleteProperty(process.env, 'OC_SELFHOST_ENGINE_LOCAL_TURNS')
  assert.throws(build, /持续模式/)
})

test('persistent: reject hidden, incomplete, ambiguous, sibling or looping runtime catalogs', async () => {
  const host = makeRunner(`${astra}-1m`) as unknown as CodexTurnExecutionHost
  for (const data of [[], [null], [row, row], [{ ...row, model: 'other' }], [{ ...row, id: 'other' }],
    [{ ...row, hidden: true }], [{ ...row, hidden: undefined }], [{ ...row, id: host.opts.model, model: host.opts.model }],
    [{ ...row, supportedReasoningEfforts: ['persistent'] }],
    [{ ...row, supportedReasoningEfforts: [{ reasoningEffort: 'max' }] }]]) {
    host.sendRequest = async () => ({ data })
    await assert.rejects(verifyPersistentCatalog(host, new AbortController().signal), /CODEX_PERSISTENT_UNAVAILABLE/)
  }
  let pages = 0
  host.sendRequest = async () => ({ data: pages++ ? [] : [row], nextCursor: 'repeat' })
  await assert.rejects(verifyPersistentCatalog(host, new AbortController().signal), /CODEX_PERSISTENT_UNAVAILABLE/)
  assert.equal(pages, 2)
})

type Start = { model: string; effort?: string; serviceTierForTurn: string; sandboxPolicy: object;
  collaborationMode: { mode: string; settings: { model: string; reasoning_effort: string } } }

// Drive the real queue, RPC serializer, cancellation and result path; only
// the external app-server process is replaced.
function transport() {
  const stdout = new EventEmitter()
  const frame = (msg: object) => stdout.emit('data', Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`))
  const fixture = {
    starts: [] as Start[], launches: [] as string[][], methods: [] as string[],
    catalog: (_cursor?: string): unknown => ({ data: [row] }),
  }
  const proc = Object.assign(new EventEmitter(), {
    stdout, stderr: new EventEmitter(), exitCode: null, signalCode: null, killed: false,
    kill() { setImmediate(() => proc.emit('close', 0, null)); return true },
    stdin: Object.assign(new EventEmitter(), {
      write(line: string) {
        const { id, method, params } = JSON.parse(line)
        fixture.methods.push(method)
        if (id === undefined) return true
        if (method === 'turn/start') {
          const turnId = `turn-${fixture.starts.push(params)}`
          frame({ id, result: { turn: { id: turnId } } })
          setImmediate(() => frame({ method: 'turn/completed', params: {
            threadId: params.threadId, turn: { id: turnId, status: 'completed' },
          } }))
        } else {
          const result = method === 'model/list' ? fixture.catalog(params.cursor)
            : method === 'thread/start' ? { thread: { id: 'thread' } } : {}
          if (result !== undefined) frame({ id, result })
        }
        return true
      },
    }),
  })
  __setCodexAppServerSpawnForTests(((_cmd: string, args: string[]) => {
    fixture.launches.push(args)
    return proc
  }) as unknown as typeof spawn)
  return fixture
}

test('persistent: each Astra tier uses a fresh transport catalog, both effort fields and ordinary permissions', async () => {
  for (const model of cohort) {
    const f = transport()
    const runner = makeRunner(model)
    const results: string[] = []
    runner.on('message', m => { if (m.type === 'result') results.push(m.result) })
    try {
      f.catalog = cursor => cursor === 'next' ? { data: [row] } : { data: [], nextCursor: 'next' }
      await runner.submit('ordinary', randomUUID())
      await runner.submit('task', randomUUID(), policy)
      f.catalog = () => ({ data: [] })
      await runner.submit('unavailable', randomUUID(), policy)
      await runner.submit('ordinary', randomUUID())
      assert.equal(f.launches.length, 1)
      assert.ok(f.launches[0].includes('agents.enabled=false'))
      assert.ok(!f.launches[0].some(arg => arg.includes('persistent')))
      assert.deepEqual(f.methods.filter(m => m === 'model/list' || m === 'turn/start'),
        ['turn/start', 'model/list', 'model/list', 'turn/start', 'model/list', 'turn/start'])
      assert.match(results[2], /CODEX_PERSISTENT_UNAVAILABLE/)
      const [before, persistent, after] = f.starts
      assert.deepEqual(before, after)
      assert.equal(after.effort, undefined)
      assert.equal(after.collaborationMode.settings.reasoning_effort, 'high')
      assert.equal(persistent.effort, 'persistent')
      assert.equal(persistent.collaborationMode.settings.reasoning_effort, 'persistent')
      assert.equal(persistent.model, astra)
      assert.equal(persistent.collaborationMode.settings.model, astra)
      assert.equal(persistent.serviceTierForTurn, 'default')
      assert.deepEqual(persistent.sandboxPolicy, before.sandboxPolicy)
      assert.equal(runner.effortLevel, 'high')
    } finally { await runner.shutdown() }
  }
})

test('persistent: active goals fail before spawning, clearing unlocks; Stop cancels a pending catalog RPC', async () => {
  const f = transport()
  const runner = makeRunner()
  const results: { result: string; billing_terminal_code?: string }[] = []
  runner.on('message', m => { if (m.type === 'result') results.push(m) })
  try {
    await runner.setGoalState({ status: 'active' } as GoalStateSnapshot)
    await runner.submit('goal conflict', randomUUID(), policy)
    assert.match(results[0].result, /暂停或清除/)
    await runner.setGoalState(null)
    await runner.submit('bad speed', randomUUID(), policy, false, undefined, null, false, 'ultrafast')
    assert.equal(f.launches.length, 0)
    await runner.submit('cleared', randomUUID(), policy)
    assert.equal(f.starts.length, 1)
    f.catalog = () => { queueMicrotask(() => runner.interrupt()); return undefined }
    await runner.submit('cancel', randomUUID(), policy)
    assert.equal(results.at(-1)?.billing_terminal_code, 'USER_CANCELLED')
    assert.equal(f.starts.length, 1)
  } finally { await runner.shutdown() }
})

test('persistent: never reuse an admission after changing context tier during model/list', async () => {
  const f = transport()
  const runner = makeRunner()
  const results: string[] = []
  runner.on('message', m => { if (m.type === 'result') results.push(m.result) })
  try {
    f.catalog = () => {
      runner.setModel(`${astra}-400k`)
      return { data: [row] }
    }
    await runner.submit('stale', randomUUID(), policy)
    assert.match(results[0], /CODEX_PERSISTENT_TURN_STALE/)
    assert.equal(f.starts.length, 0)
  } finally { await runner.shutdown() }
})
