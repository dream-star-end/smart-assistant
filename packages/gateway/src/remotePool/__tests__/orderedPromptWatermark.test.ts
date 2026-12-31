import '../../__tests__/fixtures/isolatedGatewayHome.js'
import assert from 'node:assert/strict'
import test from 'node:test'
import type { SessionStreamEvent } from '../../engine/engineEvents.js'
import { CreditBudgetGuard } from '../../execEnv/creditBudget.js'
import { createTurnEventHandlers } from '../../session/turnEvents.js'
import { createTurnAttemptState, type TurnAttemptParams, type TurnRunnerDeps } from '../../session/turnState.js'
import { applyUsageSecurityEvent, createAdapterTurnStreamState, ZERO_RAW_USAGE } from '../remoteAdapterHelpers.js'

function makeTurn(semanticsId = 'antigravity-stream-json-v1') {
  const stream = createAdapterTurnStreamState(ZERO_RAW_USAGE)
  const attempt = createTurnAttemptState(() => {}, () => {})
  const calls: Extract<SessionStreamEvent, { kind: 'call_usage' }>[] = []
  const handler = createTurnEventHandlers(attempt, {
    session: { channel: 'webchat', peerId: 'web-ordinary' },
    attemptOrdinal: 0,
    onEvent(e: SessionStreamEvent) {
      if (e.kind === 'call_usage') calls.push(e)
    },
  } as TurnAttemptParams, {} as TurnRunnerDeps)
  const guard = new CreditBudgetGuard({
    budgetFen: undefined, agentId: 'main', modelId: () => 'unused',
    composeAgentMultiplier: false, codexServiceTier: null, isLive: () => true, onExhausted: () => {},
  })
  function sample(sampleId: string, input: number, cached = 0, output = 0, scopeId = 'turn') {
    applyUsageSecurityEvent({
      payload: {
        kind: 'usage', sampleId, scopeId, semanticsId,
        rawCounters: { input_tokens: input, cache_read_tokens: cached, output_tokens: output },
      },
      billingMode: 'proxy', state: stream, creditGuard: guard, onThreadBaselineUpdate: () => {},
      params: {
        input: 'test', sessionTotals: { totalCostUSD: 0, turns: 0 }, toolUseIdToName: new Map(),
        onEvent: handler.handleEngineEvent,
      },
    })
    return attempt.lastCallContextTokens
  }
  return { sample, stream, calls }
}

test('AGY older DONE step contributes to total and per-call events but cannot replace the latest prompt', () => {
  const { sample, stream, calls } = makeTurn()
  assert.equal(sample('turn-step-2', 300, 500), 800)
  assert.equal(sample('turn-step-1', 400, 500), 800)
  assert.equal(sample('turn', 400, 500), 800)
  assert.equal(stream.prevTurnNet.totalTokens, 900)
  assert.equal(stream.usageSequence, 2)
  assert.deepEqual(calls.map(e => [e.call.callId, e.call.usage.totalTokens]), [
    ['a1-turn-step-2', 800], ['a1-turn-step-1', 100],
  ])
  for (const event of calls) assert.deepEqual(Object.keys(event).sort(), ['call', 'kind'])
})

test('AGY tracks step order, not token magnitude; zero input, unrelated scopes and new turns are independent', () => {
  const { sample } = makeTurn()
  assert.equal(sample('turn-step-9', 800), 800)
  assert.equal(sample('turn-step-11', 800, 0, 5), 800)
  assert.equal(sample('turn-step-10', 800, 40, 5), 40)
  assert.equal(sample('turn-step-8', 1100, 40, 5), 40)
  assert.equal(sample('other-step-1', 50, 0, 0, 'other'), 50)
  assert.equal(makeTurn().sample('turn-step-0', 5), 5)
})

test('legacy, unproven step ids and other engines retain arrival-order watermarks', () => {
  for (const id of ['turn-s1', 'turn-step-01', 'turn-step-', 'other-step-1', 'turn-step-9007199254740993']) {
    const { sample } = makeTurn()
    assert.equal(sample('turn-step-9', 800), 800)
    assert.equal(sample(id, 900), 100)
  }
  for (const semantics of ['cc-result-per-turn-v1', 'antigravity-stream-json-v2']) {
    const { sample } = makeTurn(semantics)
    assert.equal(sample('turn-step-9', 800), 800)
    assert.equal(sample('turn-step-2', 900), 100)
  }
})
