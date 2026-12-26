import assert from 'node:assert/strict'
import test from 'node:test'
import {
  localRerankSettings, localSemanticEnabled, policySessionKey, remoteSwarmCaller,
  skillIdentitySettings, taskAgentId, taskSessionKey, telemetrySessionKey,
} from '../memoryRuntimeSettings.js'

test('board, search policy and telemetry keep distinct identity fallback contracts', () => {
  const input = { OPENCLAUDE_SESSION_KEY: '  ', OC_SESSION_KEY: 'local', OC_AGENT_ID: 'alias' }
  assert.equal(taskSessionKey(input), '')
  assert.equal(policySessionKey(input), 'local')
  assert.equal(telemetrySessionKey(input), '  ')
  assert.equal(taskAgentId({ ...input, OPENCLAUDE_AGENT_ID: '' }), '')
  assert.equal(taskAgentId(input), 'alias')
  assert.equal(remoteSwarmCaller(input).sessionKey, '')
  assert.equal('OC_SESSION_KEY' in skillIdentitySettings(input), false)
})

test('standalone semantic reads honor an empty override and never pin prior settings', () => {
  const env = { OPENCLAUDE_CORE_MEMORY_LOCAL_SEMANTIC: ' YeS ', EMBEDDING_API_KEY: 'fallback' }
  assert.equal(localSemanticEnabled(env), true)
  env.OPENCLAUDE_CORE_MEMORY_LOCAL_SEMANTIC = '0'
  assert.equal(localSemanticEnabled(env), false)
  assert.equal(localRerankSettings({}).apiKey, '')
  assert.equal(localRerankSettings(env).apiKey, 'fallback')
  assert.equal(localRerankSettings({ ...env, OPENCLAUDE_CORE_MEMORY_LLM_API_KEY: ' first ' }).apiKey, 'first')
})
