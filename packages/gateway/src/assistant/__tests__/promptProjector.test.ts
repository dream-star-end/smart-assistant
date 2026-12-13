import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  disableAssistantOrchestratorSession,
  enableAssistantOrchestratorSession,
} from '../orchestratorGuard.js'
import {
  assistantPromptProjector,
  buildAssistantOrchestratorPrompt,
} from '../promptProjector.js'

test('buildAssistantOrchestratorPrompt enforces Chief-of-Staff persona, async dispatch, confirmation and jargon hiding', () => {
  const prompt = buildAssistantOrchestratorPrompt()
  assert.match(prompt, /私人总管|Chief-of-Staff/)
  assert.match(prompt, /绝不亲手干活/)
  assert.match(prompt, /assistant_dispatch_async/)
  assert.match(prompt, /assistant_worker_steer/)
  assert.match(prompt, /requiresConfirmation/)
  assert.match(prompt, /confirmed:\s*true/)
  assert.match(prompt, /memory_core_search/)
  assert.match(prompt, /memory_session_search/)
  assert.match(prompt, /memory_archival_search/)
  assert.match(prompt, /预期/)
  assert.match(prompt, /严禁向用户暴露/)
})

test('assistantPromptProjector activates strictly for registered orchestrator sessions and returns null otherwise', () => {
  const key = 'agent:main:webchat:dm:web-assistant-projector-test'
  const workerKey = 'agent:coding-assistant:delegate:dm:worker-1'
  assert.equal(assistantPromptProjector(undefined), null)
  assert.equal(assistantPromptProjector(''), null)
  assert.equal(assistantPromptProjector(key), null)
  assert.equal(assistantPromptProjector(workerKey), null)

  enableAssistantOrchestratorSession(key)
  try {
    const projected = assistantPromptProjector(key)
    assert.ok(projected)
    assert.equal(projected.enabled, true)
    assert.equal(projected.systemPrompt, buildAssistantOrchestratorPrompt())
    assert.equal(assistantPromptProjector(workerKey), null)
  } finally {
    disableAssistantOrchestratorSession(key)
  }
  assert.equal(assistantPromptProjector(key), null)
})
