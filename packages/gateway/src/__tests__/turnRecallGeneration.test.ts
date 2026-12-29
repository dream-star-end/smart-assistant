import assert from 'node:assert/strict'
import { test } from 'node:test'
import { classifyMemoryTurnPolicy } from '@openclaude/storage'
import { registerAssistantOrchestratorChecker } from '../engine/assistantOrchestratorHook.js'
import { shouldEnableImplicitMemoryRecall as pinnedDecision } from '../session/recallTrace.js'
import { shouldEnableImplicitMemoryRecall as submitDecision } from '../sessionSubmit.js'

test('turn recall keeps the submit API and observes the live host registry', () => {
  const ask = '帮我起草一封寄给海外渠道商的回信。'
  const input = {
    channel: 'webchat', userId: 'c:3', sessionKey: 'agent:main:webchat:dm:turn-recall',
    continuity: false, turnUserText: ask, memoryTurnPolicy: classifyMemoryTurnPolicy(ask, 'webchat'),
    decisionAvailable: true,
  }
  assert.equal(submitDecision, pinnedDecision)
  const registered = new Set<string>()
  registerAssistantOrchestratorChecker(key => !!key && registered.has(key))
  try {
    assert.equal(submitDecision(input), true)
    registered.add(input.sessionKey)
    assert.equal(submitDecision(input), false)
    assert.equal(submitDecision({ ...input, sessionKey: 'agent:main:webchat:dm:other' }), true)
    registered.clear()
    assert.equal(submitDecision(input), true)
  } finally {
    registerAssistantOrchestratorChecker(null)
  }
})
