import './fixtures/isolatedGatewayHome.js'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { Value } from '@sinclair/typebox/value'
import { InboundMessage, parsePersistentLimits, parsePlatformReasoningEffort } from '@openclaude/protocol'
import { allowsPersistentTurn } from '../inbound/precheck.js'
import { buildLeaderSubmitOptions } from '../inbound/finalizeInbound.js'
import { persistentBudget } from '../session/persistentBudget.js'
import type { AgentSession } from '../sessionTypes.js'

const limits = { minutes: 5, tokens: 10_000 }
const model = 'gpt-6.3-astra'
const sessionKey = `agent:main:webchat:dm:${randomUUID()}`
const frame = {
  type: 'inbound.message' as const, idempotencyKey: randomUUID(), clientMessageId: randomUUID(),
  peer: { kind: 'dm' as const, id: 'persistent-chat' }, channel: 'webchat', agentId: 'main', model,
  content: { text: 'perform one check' }, ts: Date.now(), collabMode: 'solo' as const,
  effortLevel: 'persistent' as const, persistentLimits: limits,
}

test('Persistent is not a saved effort and requires a valid, bounded budget on the wire', () => {
  assert.equal(parsePlatformReasoningEffort('persistent'), undefined)
  for (const value of [limits, { minutes: 1, tokens: 1000 }, { minutes: 1440, tokens: 100_000_000 }]) {
    assert.deepEqual(parsePersistentLimits(value), value)
    assert.equal(Value.Check(InboundMessage, { ...frame, persistentLimits: value }), true)
  }
  for (const value of [null, {}, { ...limits, minutes: '3' }, { ...limits, minutes: 1441 },
    { ...limits, tokens: 0 }, { ...limits, tokens: 100_000_001 }, { ...limits, minutes: 0.5 },
    { ...limits, tokens: Number.NaN }, { ...limits, autoRenew: true }]) {
    assert.equal(parsePersistentLimits(value), undefined)
    assert.equal(Value.Check(InboundMessage, { ...frame, persistentLimits: value }), false)
  }
})

test('only budgeted personal local Astra owner requests can opt in; the exact limits reach the runner', () => {
  const prior = process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS
  const ok = (patch = {}, authority?: unknown, selected = model) =>
    allowsPersistentTurn({ ...frame, ...patch }, selected, authority as never, 'main', sessionKey)
  try {
    Reflect.deleteProperty(process.env, 'OC_SELFHOST_ENGINE_LOCAL_TURNS')
    assert.equal(ok(), false)
    process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = '1'
    for (const m of [model, `${model}-400k`, `${model}-1m`]) {
      for (const collabMode of ['solo', 'team', 'swarm']) {
        assert.ok(ok({ model: m, collabMode }, { engine: 'codex' }, m))
      }
    }
    for (const m of ['gpt-6.2-sol', `${model}-remote`, 'gpt-6-luna']) {
      assert.equal(ok({ model: m }, undefined, m), false)
    }
    for (const patch of [{ model: 'other' }, { collabMode: 'advisor' }, { serviceTier: 'priority' },
      { channel: 'delegate' }, { clientMessageId: '' }, { persistentLimits: undefined },
      { content: { recovery: { automatic: true } } }, { effortLevel: 'max' }]) assert.equal(ok(patch), false)
    assert.equal(ok({}, { engine: 'codex', executionBackend: { kind: 'remote' } }), false)
    const options = buildLeaderSubmitOptions({ frame, turnOpts: {}, agent: { id: 'main' }, sessionKey, teamMode: false } as never)
    assert.deepEqual(options.collabAgentPolicy, { effort: 'persistent', team: false, limits })
    assert.throws(() => buildLeaderSubmitOptions({
      frame: { ...frame, persistentLimits: undefined }, turnOpts: {}, agent: { id: 'main' }, sessionKey,
    } as never), /预算/)
  } finally {
    if (prior === undefined) Reflect.deleteProperty(process.env, 'OC_SELFHOST_ENGINE_LOCAL_TURNS')
    else process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = prior
  }
})

function scenario() {
  const controller = new AbortController()
  const outcomes: unknown[][] = []
  const session = {
    _currentTurnKey: 'owner',
    _externalTurnAbort: controller,
    _persistActiveTurn: async (...args: unknown[]) => { outcomes.push(args) },
    runner: { restingUntil: Date.now() + 60 * 60_000 },
  } as unknown as AgentSession
  const persisted: Promise<unknown>[] = []
  const budget = persistentBudget({
    session, turnKey: 'owner', logicalTurnSignal: controller.signal,
    host: { _trackPersistence: (p: Promise<unknown>) => { persisted.push(p) } },
  }, limits)
  return { budget, session, controller, outcomes, persisted }
}

test('the time limit includes native sleep and uses cooperative interruption without a fee waiver', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { controller, outcomes, persisted } = scenario()
  t.mock.timers.tick(299_999)
  assert.equal(controller.signal.aborted, false)
  t.mock.timers.tick(1)
  assert.equal(controller.signal.aborted, true)
  assert.equal(persisted.length, 1)
  await Promise.all(persisted)
  assert.deepEqual(outcomes, [['interrupted', '持续模式达到 5 分钟时限，本轮已停止。已完成的调用按实际用量结算。', 'SYSTEM_INTERRUPT']])
})

test('counts cumulative usage once per attempt across retries and never renews the budget', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { budget, controller, outcomes } = scenario()
  const attempt = () => {
    const send = budget.attempt(() => {})
    return (totalTokens: number) => send({ kind: 'usage', usage: { totalTokens } })
  }
  const first = attempt()
  first(4000); first(4000); first(6000)
  const second = attempt()
  first(20000); second(3999)
  assert.equal(controller.signal.aborted, false)
  second(4000); second(6000)
  t.mock.timers.tick(600_000)
  assert.equal(controller.signal.aborted, true)
  assert.equal(outcomes.length, 1)
  assert.match(String(outcomes[0]?.[1]), /10000 Token/)
})

test('manual stop, completed and superseded turns cannot interrupt the next request', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const mode of ['manual', 'done', 'new turn', 'new controller']) {
    const { budget, controller, session, outcomes } = scenario()
    if (mode === 'manual') controller.abort()
    if (mode === 'done') budget.dispose()
    if (mode === 'new turn') session._currentTurnKey = 'different'
    if (mode === 'new controller') session._externalTurnAbort = new AbortController()
    t.mock.timers.tick(600_000)
    assert.equal(controller.signal.aborted, mode === 'manual')
    assert.deepEqual(outcomes, [])
  }
})
