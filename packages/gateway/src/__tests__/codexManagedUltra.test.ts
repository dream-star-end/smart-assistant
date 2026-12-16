import './fixtures/isolatedGatewayHome.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { NativeRunIndex, nativeKey } from '../nativeRunIndex.js'
import { NativeRuns } from '../nativeRuns.js'
import { isCodexManagedProbeModel, modelReasoningPolicy } from '@openclaude/protocol'
import { buildCodexTurnPolicyParams } from '../engine/codexAdvisorReadOnly.js'
import { CodexAppServerRunner } from '../engine/codexAppServerRunner.js'
import { collabAgentInput } from '../engine/codexAppServerProtocol.js'
import { selectIsolatedUltra } from '../engine/codexManagedTurn.js'
import { isolatedOffer, isolatedUltraRoute, isolatedWorkerHome, ultraInCatalogue,
  ultraThreadParams, ultraTurnParams } from '../engine/codexManagedUltra.js'
import type { CodexRpcTransportHost } from '../engine/codexRpcTransport.js'
import { allowsUltraTurn } from '../inbound/precheck.js'
import { buildLeaderSubmitOptions } from '../inbound/finalizeInbound.js'
import { buildTurnStartParams, type CodexTurnExecutionHost } from '../engine/codexTurnExecution.js'
import { codexLeafRestrictions, unavailableNativeEffort } from '../engine/nativeAdmission.js'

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
  for (const model of ['gpt-6.3-astra', 'gpt-6.2-sol']) {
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
  for (const model of ['gpt-6.3-astra-400k','gpt-6.3-astra-1m','gpt-6.2-sol-remote','gpt-6-luna']) {
    assert.ok(!eligible(model))
  }
  delete process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS
  assert.ok(!eligible('gpt-6.3-astra'))
}))
