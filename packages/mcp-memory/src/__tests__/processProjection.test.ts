import assert from 'node:assert/strict'
import test from 'node:test'
import {
  bindBashJobSettings, captureMemoryCliLaunch, readBatchDiscovery, localRerankSettings, localSemanticEnabled, policySessionKey, remoteSwarmCaller,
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

test('a job manager binds a live launch source but only returns isolated child environments', () => {
  const input = { OC_SESSION_KEY: 'dm:a', OPENCLAUDE_STATE_DIR: '/state', TEST_JOB_ONLY: 'before' }
  const settings = bindBashJobSettings(input)
  const first = settings.childEnvironment()
  assert.equal(settings.registryDir(), '/state/run/oc-bash-jobs')
  assert.equal(settings.sessionIdentity().sessionId, 'a')
  input.OC_SESSION_KEY = 'dm:b'
  input.TEST_JOB_ONLY = 'after'
  assert.equal(first.TEST_JOB_ONLY, 'before')
  first.OC_SESSION_KEY = 'changed-in-child'
  assert.equal(settings.childEnvironment().TEST_JOB_ONLY, 'after')
  assert.equal(settings.sessionIdentity().sessionId, 'b')
  assert.equal(settings.sessionIdentity('dm:override').sessionId, 'override')
  assert.deepEqual(bindBashJobSettings({}).childEnvironment(), {})
})

test('one CLI launch and its batch commands see the same identity without retaining a mutable environment', () => {
  const options = { OPENCLAUDE_AGENT_ID: '  ', OC_AGENT_ID: ' custom ', OC_SESSION_KEY: 'dm:one' }
  const launch = captureMemoryCliLaunch(options)
  options.OC_AGENT_ID = 'other'
  options.OC_SESSION_KEY = 'dm:two'
  assert.equal(Object.isFrozen(launch.env), true)
  assert.equal(launch.env.OC_SESSION_KEY, 'dm:one')
  assert.equal(launch.agentId, 'custom')
  assert.equal(readBatchDiscovery(launch.env).agentId, launch.agentId)
  assert.equal(captureMemoryCliLaunch({}).agentId, 'main')
  assert.equal(captureMemoryCliLaunch({ ...options, OPENCLAUDE_AGENT_ID: ' first ' }).agentId, 'first')
})
