import './fixtures/isolatedGatewayHome.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { NativeRunIndex, nativeKey } from '../engine/nativeRunIndex.js'
import { NativeRuns } from '../engine/nativeRuns.js'
import { isCodexManagedProbeModel, modelReasoningPolicy } from '@openclaude/protocol'
import { buildCodexTurnPolicyParams } from '../engine/codexAdvisorReadOnly.js'
import { CodexAppServerRunner } from '../engine/codexAppServerRunner.js'
import { collabAgentInput, log as timingLog } from '../engine/codexAppServerProtocol.js'
import { selectIsolatedUltra } from '../engine/codexManagedTurn.js'
import { isolatedOffer, isolatedUltraRoute, isolatedWorkerHome, ultraInCatalogue,
  ultraThreadParams, ultraTurnParams } from '../engine/codexManagedUltra.js'
import type { CodexRpcTransportHost } from '../engine/codexRpcTransport.js'
import { allowsUltraTurn } from '../inbound/precheck.js'
import { buildLeaderSubmitOptions } from '../inbound/finalizeInbound.js'
import { buildTurnStartParams, type CodexTurnExecutionHost } from '../engine/codexTurnExecution.js'
import {
  CODEX_ULTRA_NATIVE_MULTI_AGENT_ARGS,
  allowsLocalUltraNativeMultiAgent,
  codexLeafRestrictions,
  unavailableNativeEffort,
} from '../engine/nativeAdmission.js'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'

function personal(fn: () => Promise<void>) {
  const prior = process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS
  process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = '1'
  return fn().finally(() => {
    if (prior === undefined) delete process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS
    else process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = prior
  })
}

test('the disposable worker cannot inherit a provider environment or a shared journal', () => {
  const cwd = '/tmp/oc-real-test'
  const env = { HOME: '/tmp', OPENCLAUDE_HOME: '/tmp/probe', OC_SELFHOST_ENGINE_LOCAL_TURNS: '1',
    CODEX_HOME: cwd, PATH: '/usr/local/bin:/usr/bin:/bin' }
  assert.ok(isolatedWorkerHome(env, cwd))
  assert.ok(!isolatedWorkerHome(env, cwd + '2'))
  for (const name of ['OPENCLAUDE_DELEGATE_JOBS_DB', 'EXTRA', 'PATH', 'HOME', 'CODEX_HOME']) {
    assert.ok(!isolatedWorkerHome({ ...env, [name]: '/outside' }, cwd))
  }
})

test('the decision is exact, expires and cannot be spent twice even after a rejection', t => {
  const issue = () => isolatedOffer('session', 'gpt-6.3-astra', 'team')
  const { offer, take } = issue()
  const choice = { kind: 'once', id: offer.id }
  assert.ok(take(choice))
  assert.ok(!take(choice))
  for (const invalid of [choice, null, 'ultra', { kind: 'ordinary' }, { kind: 'blocked' }]) {
    const other = issue()
    assert.ok(!other.take(invalid))
    assert.ok(!other.take({ kind: 'once', id: other.offer.id }))
  }
  const changed = issue()
  assert.ok(!changed.take({ kind: 'once', id: changed.offer.id, model: 'other' }))
  const late = issue()
  t.mock.method(Date, 'now', () => late.offer.expiresAt)
  assert.ok(!late.take({ kind: 'once', id: late.offer.id }))
})

test('claim an entire turn exactly once across runners, signals, restarts, or no children', () => personal(async () => {
  const file = join(process.env.OPENCLAUDE_HOME!, randomUUID(), 'journal.db')
  const first = new NativeRunIndex(file)
  const second = new NativeRunIndex(file)
  try {
    const a = new NativeRuns(first), b = new NativeRuns(second)
    assert.equal(a.claimManaged('parent', 'turn', 'message'), true)
    assert.deepEqual(a.capacity('parent'), { global: 0, active: 0, spent: 0 })
    assert.equal(a.claimManaged('parent', 'turn', 'message'), false)
    assert.equal(b.claimManaged('parent', 'turn', 'message2'), false)
    assert.equal(b.claimManaged('parent', 'turn2', 'message'), false)
    a.noteParent('parent', 'turn', 91)
    a.finish('parent', 'turn')
    first.close()
    assert.equal(b.claimManaged('parent', 'turn', 'message'), false)
    assert.equal(b.claimManaged('parent', 'turn3', 'message'), false)
    const row = second.recover(nativeKey('parent', 'message'))!
    assert.equal(row.calls, 0)
    assert.equal(row.pending, 0)
    assert.equal(row.parent_tokens, 91)
    assert.equal(b.claimManaged('other', 'turn', 'message'), true)
    assert.equal(b.reserve('other', 'turn', 'message', 'codex', 'a', () => true), true)
    assert.equal(b.capacity('other').active, 1)
  } finally { first.close(); second.close() }
}))

test('a single isolated Ultra choice never changes ordinary defaults, privileges or speed', () => {
  for (const model of ['gpt-6.3-astra', 'gpt-6.2-sol']) {
    const opts = { model, mode: 'default' as const, readOnly: false, effortLevel: 'max' }
    const max = buildCodexTurnPolicyParams('test', 'thread', opts)
    const snapshot = structuredClone(max)
    const once = ultraTurnParams(max)
    assert.equal(once.effort, 'ultra')
    assert.equal(once.collaborationMode.settings.reasoning_effort, 'ultra')
    assert.equal((once.collaborationMode.settings as Record<string, unknown>).model, model)
    const base = { model, developerInstructions: 'preserve', sandbox: 'read-only' }
    const thread = ultraThreadParams(base)
    assert.match(thread.developerInstructions, /^preserve .*exact model IDs/)
    assert.equal(thread.ephemeral, true)
    assert.equal((thread as Record<string, unknown>).sandbox, 'read-only')
    assert.equal(base.developerInstructions, 'preserve')
    assert.deepEqual(max, snapshot)
    assert.deepEqual(buildCodexTurnPolicyParams('test', 'thread', opts), snapshot)
    const { effort: _e, collaborationMode: _m, ...rest } = once
    const { collaborationMode: _prior, ...unchanged } = snapshot
    assert.deepEqual(rest, unchanged)
    assert.equal(max.serviceTierForTurn, 'default')
    for (const patch of [{ serviceTierForTurn: 'priority' }, { serviceTierForTurn: 'ultrafast' },
      { effort: 'persistent' }, { effort: 'high' }, { model: model + '-remote' },
      { collaborationMode: { mode: 'plan' } }, { serviceTierForTurn: undefined }]) {
      assert.throws(() => ultraTurnParams({ ...max, ...patch }), /MISMATCH/)
    }
    assert.ok(!modelReasoningPolicy(model).supported.some(e => String(e) === 'ultra'))
  }
})

test('an exact eligible local model also needs V2 and Ultra from this running binary', () => {
  for (const model of ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.3-astra-1m', 'gpt-6.3-astra-400k',
    'gpt-6.2-sol-remote', 'gpt-6-luna', 'pi-gemini-4-carbon', 'deepseek-v4-flash']) {
    const row = { model, id: model, multiAgentVersion: 'v2', hidden: false,
      supportedReasoningEfforts: [{ reasoningEffort: 'ultra' }] }
    assert.equal(ultraInCatalogue({ data: [row] }, model), isCodexManagedProbeModel(model))
    for (const data of [null, [], [row, row], [{ ...row, model: 'other' }], [{ ...row, hidden: true }],
      [{ ...row, multiAgentVersion: 'v1' }], [{ ...row, supportedReasoningEfforts: [{ reasoningEffort: 'persistent' }] }]]) {
      assert.equal(ultraInCatalogue({ data }, model), false)
    }
  }
})

test('neither a public effort field nor a loopback URL turns an ordinary gateway into a launcher', () => personal(async () => {
  const parent = 'agent:main:webchat:dm:' + randomUUID()
  const model = 'gpt-6.3-astra', owner = '3'
  const permit = { model, parent, owner, turnKey: 't', message: 'm', signal: new AbortController().signal, authorized: () => true }
  const session = { sessionKey: parent, agentId: 'main', userId: owner, _currentTurnKey: 't',
    _runningClientMessageId: 'm', _collabModeTurn: 'team', runner: { engineId: 'codex', model } }
  const runner = new CodexAppServerRunner({ sessionKey: parent, agentId: 'main', model, cwd: '/tmp/oc-real-a', effortLevel: 'max' })
  runner.setCodexRoute({ modelProvider: 'probe', baseUrl: 'http://127.0.0.1:9900/v1' })
  assert.equal(isolatedUltraRoute(runner as unknown as CodexRpcTransportHost), undefined)
  await assert.rejects(selectIsolatedUltra({ sessions: { getByKey: () => session } } as never, runner, permit), /DENIED/)
  assert.match(unavailableNativeEffort('ultra')!, /暂未开放/)
  assert.equal(unavailableNativeEffort('max'), undefined)
}))

test('the personal chat frame scopes Ultra to one eligible local turn only', () => personal(async () => {
  const parent = 'agent:main:webchat:dm:' + randomUUID()
  const eligible = (model: string, patch = {}, authority?: unknown) => {
    const frame = { channel: 'webchat', peer: { kind: 'dm' }, clientMessageId: randomUUID(),
      collabMode: 'team', model, effortLevel: 'ultra', ...patch }
    return allowsUltraTurn(frame as never, model, authority as never, 'main', parent)
  }
  for (const model of ['gpt-6.3-astra', 'gpt-6.3-astra-400k', 'gpt-6.3-astra-1m', 'gpt-6.2-sol']) {
    assert.ok(eligible(model))
    assert.ok(eligible(model, { collabMode: 'swarm' }, { engine: 'codex' }))
    assert.ok(eligible(model, { collabMode: 'solo' }))
    for (const mismatch of [{ channel: 'delegate' }, { clientMessageId: '' }, { model: 'other' },
      { collabMode: 'advisor' }, { collabMode: undefined }, { serviceTier: 'priority' }, { serviceTier: 'ultrafast' }]) {
      assert.ok(!eligible(model, mismatch))
    }
    assert.ok(!eligible(model, {}, { engine: 'codex', executionBackend: { kind: 'remote' } }))
    const runner = { opts: { model, sessionKey: parent }, threadId: 't', conversationMode: 'default',
      effortLevel: 'medium', advisorReadOnly: false, _serviceTier: null } as unknown as CodexTurnExecutionHost
    for (const teamMode of [true, false]) {
      for (const effort of ['medium', 'ultra', 'medium']) {
        const frame = { effortLevel: effort, content: { text: 'fresh' } }
        runner.currentCollabAgentPolicy = buildLeaderSubmitOptions({
          frame, turnOpts: {}, agent: { id: 'main' }, sessionKey: parent, teamMode,
        } as never).collabAgentPolicy
        const input = collabAgentInput({ tool: 'spawnAgent' }, 'task', runner.currentCollabAgentPolicy)
        assert.equal(input.openclaudeTeamFallback, teamMode ? true : undefined, `${model} ${teamMode} ${effort}`)
        const params = buildTurnStartParams.call(runner, 'fresh')
        const collab = params.collaborationMode as { settings: { reasoning_effort: string } }
        assert.equal(collab.settings.reasoning_effort, effort)
        assert.equal(params.effort, effort === 'ultra' ? 'ultra' : undefined)
        assert.equal(params.serviceTierForTurn, 'default')
        assert.equal(runner.effortLevel, 'medium')
      }
    }
  }
  assert.deepEqual(codexLeafRestrictions(0, true), [
    '-c', 'agents.enabled=false', '-c', 'features.multi_agent=false', '-c', 'features.multi_agent_v2=false',
  ])
  for (const model of ['gpt-6.2-sol-1m', 'gpt-6.2-sol-remote', 'gpt-6-luna']) {
    assert.ok(!eligible(model))
  }
  Reflect.deleteProperty(process.env, 'OC_SELFHOST_ENGINE_LOCAL_TURNS')
  assert.ok(eligible('gpt-6.3-astra', {}, { engine: 'codex' }))
  assert.ok(!eligible('gpt-6.3-astra', {}, { engine: 'codex', executionBackend: { kind: 'remote' } }))
}))

test('personal local Ultra opts into native multi-agent v2 only on eligible Ultra turns and recycles across transitions', t => personal(async () => {
  const timing: Array<Record<string, unknown>> = []
  t.mock.method(timingLog, 'info', (message: string, fields: Record<string, unknown>) => {
    if (message === 'codex_turn_timing' && fields?.stage === 'engine_ready') timing.push(fields)
  })
  for (const model of ['gpt-6.3-astra', 'gpt-6.3-astra-400k', 'gpt-6.3-astra-1m', 'gpt-6.2-sol']) {
    assert.equal(allowsLocalUltraNativeMultiAgent({ model, ultra: true }), true)
    assert.equal(allowsLocalUltraNativeMultiAgent({ model, ultra: false }), false)
    assert.equal(allowsLocalUltraNativeMultiAgent({ model, ultra: true, remote: true }), false)
    assert.equal(allowsLocalUltraNativeMultiAgent({ model, ultra: true, readOnly: true }), false)
    assert.equal(allowsLocalUltraNativeMultiAgent({ model, ultra: true, hermeticNoTools: true }), false)
    assert.equal(allowsLocalUltraNativeMultiAgent({ model, ultra: true, assistantOrchestrator: true }), false)
    assert.equal(allowsLocalUltraNativeMultiAgent({ model, ultra: true, delegationDepth: 1 }), false)
  }
  for (const model of ['gpt-6.2-sol-1m', 'gpt-6.2-sol-remote', 'gpt-6-luna']) {
    assert.equal(allowsLocalUltraNativeMultiAgent({ model, ultra: true }), false)
  }

  const spawns: string[][] = []
  const methods: string[] = []
  const inputs: PassThrough[] = []
  let deferClose = false
  let releaseClose: (() => void) | undefined
  const runner = new CodexAppServerRunner({
    sessionKey: `agent:main:webchat:dm:${randomUUID()}`,
    agentId: 'main',
    cwd: '/tmp',
    model: 'gpt-6.3-astra',
    effortLevel: 'max',
  })
  const r = runner as unknown as {
    getSpawnFn: () => unknown
  }
  r.getSpawnFn = () => (_bin: string, args: string[]) => {
    spawns.push([...args])
    const proc = Object.assign(new EventEmitter(), {
      killed: false,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill(signal?: NodeJS.Signals) {
        if (proc.exitCode !== null || proc.signalCode !== null) return true
        proc.killed = true
        proc.signalCode = signal ?? 'SIGTERM'
        const emitClose = () => { proc.emit('close', null, proc.signalCode) }
        if (deferClose) releaseClose = emitClose
        else queueMicrotask(emitClose)
        return true
      },
    })
    // No fake numeric pid: process-group signaling must only reach the test double.
    inputs.push(proc.stdin)
    let buf = ''
    let activeThread = 'thr-1'
    let turnSeq = 0
    proc.stdin.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8')
      let nl = buf.indexOf('\n')
      while (nl >= 0) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (line) {
          const msg = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown> }
          if (msg.method) methods.push(msg.method)
          if (msg.id !== undefined) {
            if (msg.method === 'initialize') {
              proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex/0.180.0' } })}\n`)
            } else if (msg.method === 'thread/start') {
              proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: activeThread } } })}\n`)
            } else if (msg.method === 'thread/resume') {
              activeThread = String(msg.params?.threadId ?? activeThread)
              proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: activeThread } } })}\n`)
            } else if (msg.method === 'turn/start') {
              const turnId = `turn-${++turnSeq}`
              proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId } } })}\n`)
              queueMicrotask(() => {
                proc.stdout.write(`${JSON.stringify({
                  jsonrpc: '2.0',
                  method: 'turn/completed',
                  params: { threadId: activeThread, turnId, turn: { id: turnId, status: 'completed' } },
                })}\n`)
              })
            }
          }
        }
        nl = buf.indexOf('\n')
      }
    })
    return proc
  }

  try {
    // Turn 1: ordinary max -> all native multi-agent switches disabled
    await runner.submit('ordinary max', randomUUID())
    assert.equal(spawns.length, 1)
    assert.ok(spawns[0]!.includes('agents.enabled=false'))
    assert.ok(spawns[0]!.includes('features.multi_agent=false'))
    assert.ok(spawns[0]!.includes('features.multi_agent_v2=false'))
    assert.ok(!spawns[0]!.includes('agents.enabled=true'))

    // Turn 2: Ultra -> respawns with native multi-agent v2 enabled & resumes thread
    await runner.submit('first ultra', randomUUID(), { effort: 'ultra', team: false })
    assert.equal(spawns.length, 2)
    for (const flag of CODEX_ULTRA_NATIVE_MULTI_AGENT_ARGS.filter((v) => v !== '-c')) {
      assert.ok(spawns[1]!.includes(flag), `missing ${flag}`)
    }
    assert.ok(!spawns[1]!.includes('agents.enabled=false'))
    assert.ok(methods.includes('thread/resume'))

    assert.deepEqual(inputs.map(s => s.writableEnded), [true, false])

    // Turn 3: consecutive Ultra -> reuses warm multi-agent process without respawn
    await runner.submit('second ultra', randomUUID(), { effort: 'ultra', team: true })
    assert.equal(spawns.length, 2)

    assert.deepEqual(inputs.map(s => s.writableEnded), [true, false])

    // Turn 4: back to max -> respawns with native multi-agent switches disabled
    await runner.submit('back to max', randomUUID())
    assert.equal(spawns.length, 3)
    assert.deepEqual(inputs.map(s => s.writableEnded), [true, true, false])
    assert.deepEqual(timing.map(e => e.replacementReason), [undefined, 'native_policy', undefined, 'native_policy'])
    assert.deepEqual(timing.map(e => e.reusedProcess), [false, false, true, false])
    for (const event of timing) {
      if (event.replacementReason) assert.ok(typeof event.replacementMs === 'number' && event.replacementMs >= 0)
      else assert.equal(event.replacementMs, undefined)
    }
    assert.ok(spawns[2]!.includes('agents.enabled=false'))
    assert.ok(spawns[2]!.includes('features.multi_agent=false'))
    assert.ok(spawns[2]!.includes('features.multi_agent_v2=false'))
    assert.ok(!spawns[2]!.includes('agents.enabled=true'))

    // Warm ordinary worker: only an incompatible, idle parent can retire.
    // Timing is controlled by close, never by sleeps or by receipt of TERM.
    const ultra = { effort: 'ultra', team: false } as const
    const state = runner as unknown as Record<string, unknown>
    Reflect.deleteProperty(process.env, 'OC_SELFHOST_ENGINE_LOCAL_TURNS')
    assert.equal(runner.retireIdleForTurn(ultra), undefined)
    process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = '1'
    assert.equal(runner.retireIdleForTurn('team-mode-prefer-delegate'), undefined)
    for (const [key, busy] of Object.entries({
      processing: true, currentTurnCompleter: {}, activeTurnId: 'busy', activeTurnTotal: {},
      pending: new Map([[1, {}]]), pendingUserInputs: new Map([['rpc', {}]]),
      pendingNativeCompaction: {}, compactPrivacyPreparing: true, pendingStartInterrupt: true,
      inflightItemHandlers: new Set([Promise.resolve()]), _preheatedSignature: 'preheat',
      queue: [{}], _unannouncedPreheatThread: true, pendingRetryAbort: new AbortController(),
      nativeDelegation: { children: { hasUnsettledChildren: true } },
      spawnedAdvisorReadOnly: true, spawnedNativeMultiAgent: true,
    })) {
      const saved = state[key]
      state[key] = busy
      try { assert.equal(runner.retireIdleForTurn(ultra), undefined, key) }
      finally { state[key] = saved }
    }
    assert.equal(inputs[2]!.writableEnded, false)
    deferClose = true
    const before = methods.length
    const retired = runner.retireIdleForTurn(ultra)
    assert.ok(retired)
    assert.equal(inputs[2]!.writableEnded, true)
    assert.equal(runner.retireIdleForTurn(ultra), undefined)
    const submit = runner.submit('authorized ultra', randomUUID(), ultra)
    await runner.preheat()
    assert.equal(methods.length, before)
    assert.equal(spawns.length, 3)
    assert.ok(releaseClose)
    deferClose = false
    releaseClose()
    await retired
    await submit
    assert.deepEqual(methods.slice(before), ['initialize', 'thread/resume', 'turn/start'])
    assert.equal(spawns.length, 4)
    assert.ok(spawns[3]!.includes('agents.enabled=true'))
    assert.equal(runner.retireIdleForTurn(ultra), undefined)
    await runner.submit('ordinary again', randomUUID())
    assert.ok(spawns[4]!.includes('agents.enabled=false'))
    deferClose = true
    const second = runner.retireIdleForTurn(ultra)
    assert.ok(second)
    const blocked = assert.rejects(runner.submit('must not run', randomUUID(), ultra), /shutdown/)
    const teardown = runner.shutdown()
    assert.equal(teardown, second)
    deferClose = false
    releaseClose()
    await Promise.all([second, teardown, blocked])
    assert.equal(spawns.length, 5)
    // A hint grants nothing; actual next attempt still picks its own policy.
    await runner.submit('ordinary after teardown', randomUUID())
    assert.ok(spawns[5]!.includes('agents.enabled=false'))
  } finally {
    await runner.shutdown()
  }

  Reflect.deleteProperty(process.env, 'OC_SELFHOST_ENGINE_LOCAL_TURNS')
  assert.equal(allowsLocalUltraNativeMultiAgent({ model: 'gpt-6.3-astra', ultra: true }), true)
  assert.equal(allowsLocalUltraNativeMultiAgent({ model: 'gpt-6.3-astra', ultra: true, delegationDepth: 1 }), false)
  assert.equal(allowsLocalUltraNativeMultiAgent({ model: 'gpt-6.3-astra', ultra: false }), false)
}))

test('Ultra child thread usage folds into billed turn delta exactly once without contaminating parent baseline', () => {
  const prior = process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS
  Reflect.deleteProperty(process.env, 'OC_SELFHOST_ENGINE_LOCAL_TURNS')
  try {
    const runner = new CodexAppServerRunner({
      sessionKey: `agent:main:webchat:dm:${randomUUID()}`,
      agentId: 'main',
      cwd: '/tmp',
      model: 'gpt-6.3-astra',
      effortLevel: 'max',
    })
    const host = runner as unknown as {
      threadId: string | null
      activeTurnId: string | null
      activeTurnTotal: { totalTokens: number } | null
      priorTurnTotal: { totalTokens: number } | null
      handleLine: (line: string) => void
      consumeActiveTurnUsage: () => {
        inputTokens: number
        cachedInputTokens: number
        outputTokens: number
        reasoningOutputTokens: number
        totalTokens: number
      } | null
    }
    host.threadId = 'parent-thread'
    host.activeTurnId = 'parent-turn'
    const notify = (method: string, params: object) =>
      host.handleLine(JSON.stringify({ jsonrpc: '2.0', method, params }))

    // Parent emits 100 input / 20 output
    notify('thread/tokenUsage/updated', {
      threadId: 'parent-thread',
      turnId: 'parent-turn',
      tokenUsage: {
        total: { inputTokens: 100, cachedInputTokens: 20, outputTokens: 20, reasoningOutputTokens: 5, totalTokens: 120 },
        last: { inputTokens: 100, cachedInputTokens: 20, outputTokens: 20, reasoningOutputTokens: 5, totalTokens: 120 },
      },
    })
    // Child thread starts and emits 500 input / 150 output (including duplicate replay)
    notify('turn/started', { threadId: 'child-1', turn: { id: 'child-turn-1', status: 'inProgress' } })
    notify('thread/tokenUsage/updated', {
      threadId: 'child-1',
      turnId: 'child-turn-1',
      tokenUsage: {
        total: { inputTokens: 500, cachedInputTokens: 100, outputTokens: 150, reasoningOutputTokens: 40, totalTokens: 650 },
      },
    })
    notify('thread/tokenUsage/updated', {
      threadId: 'child-1',
      turnId: 'child-turn-1',
      tokenUsage: {
        total: { inputTokens: 500, cachedInputTokens: 100, outputTokens: 150, reasoningOutputTokens: 40, totalTokens: 650 },
      },
    })
    // Child thread finishes turn 1, then receives a follow-up sendInput turn 2 on the SAME thread
    notify('turn/completed', { threadId: 'child-1', turn: { id: 'child-turn-1', status: 'completed' } })
    notify('turn/started', { threadId: 'child-1', turn: { id: 'child-turn-2', status: 'inProgress' } })
    notify('thread/tokenUsage/updated', {
      threadId: 'child-1',
      turnId: 'child-turn-2',
      tokenUsage: {
        total: { inputTokens: 800, cachedInputTokens: 200, outputTokens: 250, reasoningOutputTokens: 60, totalTokens: 1050 },
      },
    })
    notify('turn/completed', { threadId: 'child-1', turn: { id: 'child-turn-2', status: 'completed' } })
    // Parent cumulative total stays parent-only during the turn
    assert.equal(host.activeTurnTotal?.totalTokens, 120)

    const billed = host.consumeActiveTurnUsage()
    assert.deepEqual(billed, {
      inputTokens: 900,
      cachedInputTokens: 220,
      outputTokens: 270,
      reasoningOutputTokens: 65,
      totalTokens: 1170,
    })
    // Parent baseline stays strictly parent-only for the next turn
    assert.equal(host.priorTurnTotal?.totalTokens, 120)
    // Repeated consume never double-counts already-billed child tokens
    assert.equal(host.consumeActiveTurnUsage(), null)
  } finally {
    if (prior === undefined) Reflect.deleteProperty(process.env, 'OC_SELFHOST_ENGINE_LOCAL_TURNS')
    else process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = prior
  }
})
