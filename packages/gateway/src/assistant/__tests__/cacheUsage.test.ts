import '../../__tests__/fixtures/isolatedGatewayHome.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createTurnAttemptState, type TurnAttemptParams, type TurnRunnerDeps } from '../../session/turnState.js'
import { createTurnEventHandlers } from '../../session/turnEvents.js'
import { log } from '../../sessionManagerLog.js'

test('the first reported call counts shared cards once and excludes ordinary chats', t => {
  const entries: unknown[] = []
  t.mock.method(log, 'info', (name: string, data: unknown) => {
    if (name === 'assistant_first_call_usage') entries.push(data)
  })
  for (const peerId of ['web-assistant-desk', 'web-ordinary']) {
    const state = createTurnAttemptState(() => {}, () => {})
    const params = {
      session: { channel: 'webchat', peerId, providerTag: 'codex' },
      attemptOrdinal: 0, turnStartTime: Date.now(), traceId: 'test', onEvent() {},
    } as unknown as TurnAttemptParams
    const h = createTurnEventHandlers(state, params, {} as TurnRunnerDeps)
    for (const inputTokens of [2, 2, 20]) {
      h.handleEngineEvent({ kind: 'call_usage', call: {
        callId: 'test-' + inputTokens, targetIds: ['a', 'b'],
        usage: { inputTokens, cacheReadTokens: 8, cacheCreationTokens: 1, totalTokens: inputTokens + 9 },
      } })
    }
    assert.equal(state.lastCallContextTokens, 29)
  }
  assert.equal(entries.length, 1)
  assert.equal(Reflect.get(entries[0] as object, 'inputTotal'), 11)
  assert.equal(Reflect.get(entries[0] as object, 'cacheRead'), 8)
  assert.doesNotMatch(JSON.stringify(entries), /web-assistant-desk/)
})
