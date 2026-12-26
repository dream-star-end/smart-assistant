import './fixtures/isolatedGatewayHome.js'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { Value } from '@sinclair/typebox/value'
import { InboundMessage, parsePersistentLimits, parsePlatformReasoningEffort } from '@openclaude/protocol'
import type { SessionStreamEvent } from '../engine/engineEvents.js'
import { allowsPersistentTurn, allowsUltraTurn } from '../inbound/precheck.js'
import { buildLeaderSubmitOptions } from '../inbound/finalizeInbound.js'
import { executeTurnWithRetryLoop, type TurnRetryLoopDeps } from '../session/turnRetryLoop.js'
import type { AgentSession } from '../sessionTypes.js'

const legacyLimits = { minutes: 5, tokens: 10_000 }
const model = 'gpt-6.3-astra'
const sessionKey = `agent:main:webchat:dm:${randomUUID()}`
const frame = {
  type: 'inbound.message' as const, idempotencyKey: randomUUID(), clientMessageId: randomUUID(),
  peer: { kind: 'dm' as const, id: 'persistent-chat' }, channel: 'webchat', agentId: 'main', model,
  content: { text: 'perform one check' }, ts: Date.now(), collabMode: 'solo' as const,
  effortLevel: 'persistent' as const,
}

test('Persistent is not a saved effort, works without persistentLimits, and preserves legacy wire validation', () => {
  assert.equal(parsePlatformReasoningEffort('persistent'), undefined)
  assert.equal(Value.Check(InboundMessage, frame), true)
  for (const value of [legacyLimits, { minutes: 1, tokens: 1000 }, { minutes: 1440, tokens: 100_000_000 }]) {
    assert.deepEqual(parsePersistentLimits(value), value)
    assert.equal(Value.Check(InboundMessage, { ...frame, persistentLimits: value }), true)
  }
  for (const value of [null, {}, { ...legacyLimits, minutes: '3' }, { ...legacyLimits, minutes: 1441 },
    { ...legacyLimits, tokens: 0 }, { ...legacyLimits, tokens: 100_000_001 }, { ...legacyLimits, minutes: 0.5 },
    { ...legacyLimits, tokens: Number.NaN }, { ...legacyLimits, autoRenew: true }]) {
    assert.equal(parsePersistentLimits(value), undefined)
    assert.equal(Value.Check(InboundMessage, { ...frame, persistentLimits: value }), false)
  }
})

test('local Astra requests opt in on both commercial and personal without persistentLimits, ignore valid legacy limits, and reject malformed/mismatched ones', () => {
  const prior = process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS
  const ok = (patch = {}, authority?: unknown, selected = model) =>
    allowsPersistentTurn({ ...frame, ...patch }, selected, authority as never, 'main', sessionKey)
  try {
    Reflect.deleteProperty(process.env, 'OC_SELFHOST_ENGINE_LOCAL_TURNS')
    assert.equal(ok({}, { engine: 'codex' }), true)
    assert.equal(ok({ model: 'gpt-6.2-sol' }, { engine: 'codex' }, 'gpt-6.2-sol'), false)
    process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = '1'
    for (const m of [model, `${model}-400k`, `${model}-1m`]) {
      for (const collabMode of ['solo', 'team', 'swarm']) {
        assert.ok(ok({ model: m, collabMode }, { engine: 'codex' }, m))
      }
    }
    // Backward-compatible: valid legacy persistentLimits on persistent effort is accepted and ignored.
    assert.ok(ok({ persistentLimits: legacyLimits }, { engine: 'codex' }))
    for (const m of ['gpt-6.2-sol', `${model}-remote`, 'gpt-6-luna']) {
      assert.equal(ok({ model: m }, undefined, m), false)
    }
    for (const patch of [
      { model: 'other' },
      { collabMode: 'advisor' },
      { serviceTier: 'priority' },
      { channel: 'delegate' },
      { clientMessageId: '' },
      { persistentLimits: null },
      { persistentLimits: { minutes: 0, tokens: 10_000 } },
      { persistentLimits: { ...legacyLimits, extra: true } },
      { effortLevel: 'max', persistentLimits: legacyLimits },
      { content: { recovery: { automatic: true } } },
      { effortLevel: 'max' },
    ]) {
      assert.equal(ok(patch), false, JSON.stringify(patch))
    }
    assert.equal(ok({}, { engine: 'codex', executionBackend: { kind: 'remote' } }), false)

    const optionsWithoutLimits = buildLeaderSubmitOptions({
      frame, turnOpts: {}, agent: { id: 'main' }, sessionKey, teamMode: false,
    } as never)
    assert.deepEqual(optionsWithoutLimits.collabAgentPolicy, { effort: 'persistent', team: false })

    const optionsWithLegacyLimits = buildLeaderSubmitOptions({
      frame: { ...frame, persistentLimits: legacyLimits }, turnOpts: {}, agent: { id: 'main' }, sessionKey, teamMode: false,
    } as never)
    assert.deepEqual(optionsWithLegacyLimits.collabAgentPolicy, { effort: 'persistent', team: false })
  } finally {
    if (prior === undefined) Reflect.deleteProperty(process.env, 'OC_SELFHOST_ENGINE_LOCAL_TURNS')
    else process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = prior
  }
})

test('Persistent turns have no wall-clock timer interrupt and no token cap in turnRetryLoop', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const controller = new AbortController()
  const persistCalls: unknown[][] = []
  const tracked: Promise<unknown>[] = []
  const forwarded: SessionStreamEvent[] = []
  const session = {
    sessionKey: `agent:main:webchat:dm:${randomUUID()}`,
    agentId: 'main',
    channel: 'webchat',
    peerId: 'persistent-unbounded',
    turns: 0,
    runner: { executionBackend: undefined },
    _externalTurnAbort: controller,
    _persistActiveTurn: async (...args: unknown[]) => { persistCalls.push(args) },
  } as unknown as AgentSession

  let releaseTurn!: () => void
  const turnGate = new Promise<void>(resolve => { releaseTurn = resolve })
  let turnOnEvent!: (e: SessionStreamEvent) => void

  const deps: TurnRetryLoopDeps = {
    cancelHost: {
      _trackPersistence: (p: Promise<unknown>) => { tracked.push(p) },
    } as unknown as TurnRetryLoopDeps['cancelHost'],
    cancelDeps: {} as TurnRetryLoopDeps['cancelDeps'],
    getResumeMapId: () => undefined,
    beginMemoryTurnTracking: async () => {},
    failClosedOnRunningCasMiss: async () => { throw new Error('unexpected') },
    notifyDispatchRunningReceipt: () => {},
    runOneTurn: async ({ onEvent }) => {
      turnOnEvent = onEvent
      await turnGate
    },
    isExplicitRemoteOverflowError: () => false,
    tryUniversalOverflowAutoCompact: async () => null,
    isUniversalOverflowError: () => false,
    classifyRunError: () => ({ code: 'unknown' }),
    advanceTransientBreaker: () => ({ open: false, consecutive: 0 }),
    resolveTransientBreakerThreshold: () => 5,
    formatTransientCircuitOpenError: () => '',
    transientRetryDelayMs: () => 1000,
  }

  const loopPromise = executeTurnWithRetryLoop({
    deps,
    session,
    userTextOrBlocks: 'run unbounded persistent task',
    onEvent: e => forwarded.push(e),
    collabAgentPolicy: { effort: 'persistent', team: false },
    logicalTurnSignal: controller.signal,
    contextOverflowRetryInputs: [],
  })

  // Wait for reserveLogicalTurn to enter runOneTurn.
  while (!turnOnEvent) {
    await new Promise(resolve => setImmediate(resolve))
  }

  // Advance wall clock far past the former 24h max and report massive cumulative token usage.
  t.mock.timers.tick(25 * 60 * 60_000)
  turnOnEvent({ kind: 'usage', usage: { totalTokens: 100_000_000 } } as SessionStreamEvent)
  turnOnEvent({ kind: 'usage', usage: { totalTokens: 250_000_000 } } as SessionStreamEvent)
  turnOnEvent({ kind: 'usage', usage: { totalTokens: 500_000_000 } } as SessionStreamEvent)
  t.mock.timers.tick(25 * 60 * 60_000)

  assert.equal(controller.signal.aborted, false)
  assert.deepEqual(persistCalls, [])
  assert.equal(tracked.length, 0)
  assert.equal(forwarded.length, 3)

  releaseTurn()
  await loopPromise
  assert.equal(controller.signal.aborted, false)
  assert.deepEqual(persistCalls, [])
})

test('OCV5-1620 remote native options require a matching V4 grant and never authorize another turn', () => {
  for (const [effortLevel, check] of [['ultra', allowsUltraTurn], ['persistent', allowsPersistentTurn]] as const) {
    const id = model + '-remote'
    const request = { ...frame, model: id, effortLevel }
    const auth = { engine: 'codex', canonicalModel: id,
      executionBackend: { kind: 'remote-driver-v4', driverId: 'codex', sessionKey },
      capabilityProfile: { codexTurnEffort: effortLevel } }
    const allowed = (patch = {}, change = {}) =>
      check({ ...request, ...patch }, id, { ...auth, ...change } as never, 'main', sessionKey)
    assert.ok(allowed())
    assert.ok(!allowed({}, { capabilityProfile: {} }))
    assert.ok(!allowed({}, { executionBackend: { ...auth.executionBackend, driverId: 'cc' } }))
    assert.ok(!allowed({}, { executionBackend: { ...auth.executionBackend, sessionKey: 'other' } }))
    assert.ok(!allowed({}, { canonicalModel: model }))
    assert.ok(!allowed({ serviceTier: 'fast' }))
    assert.ok(!allowed({ collabMode: 'advisor' }))
    assert.ok(!allowed({ conversationMode: 'plan' }))
    assert.ok(!allowed({ effortLevel: 'high' }))
    assert.ok(!check(request, id, undefined, 'main', sessionKey))
  }
})
