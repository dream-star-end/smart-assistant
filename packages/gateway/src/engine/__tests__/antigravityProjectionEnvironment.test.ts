import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildAntigravityProjectionFingerprint } from '../antigravity/projectionReuse.js'
import { antigravityProjectionEnvironment } from '../antigravityPlatform.js'

const env = {
  OPENCLAUDE_HOME: ' /synthetic/oc-home ',
  OPENCLAUDE_BASELINE_SKILLS_DIR: ' /synthetic/skills ',
  OC_MAX_CONCURRENT_LOCAL_SWARMS: '2',
  OPENCLAUDE_V3_MASTER_BASE_URL: 'http://127.0.0.1:18791',
  OPENCLAUDE_V3_CONTAINER_TOKEN: 'synthetic-test-only',
}
const input = {
  agentId: 'main', sessionKey: 'agent:main:webchat:dm:projection-facts', gatewayPort: 18789,
  gatewayToken: '', delegationDepth: 0, brokerHook: null,
}
const normal = { readOnly: false, skillEvalMode: false, assistantOrchestrator: false }

test('AGY launch and hot-reuse normalize the same platform paths and invalidate on projection changes', () => {
  const { openClaudeHome, baselineSkillsDir, rawLocalSwarmCap } = antigravityProjectionEnvironment(env)
  assert.equal(openClaudeHome, '/synthetic/oc-home')
  assert.equal(baselineSkillsDir, '/synthetic/skills')
  assert.equal(rawLocalSwarmCap, '2')
  const fingerprint = buildAntigravityProjectionFingerprint(input, env)
  assert.equal(fingerprint, buildAntigravityProjectionFingerprint(input, {
    ...env, OPENCLAUDE_HOME: openClaudeHome, OPENCLAUDE_BASELINE_SKILLS_DIR: baselineSkillsDir,
  }))
  for (const key of ['OPENCLAUDE_HOME', 'OPENCLAUDE_BASELINE_SKILLS_DIR', 'OC_MAX_CONCURRENT_LOCAL_SWARMS']) {
    assert.notEqual(fingerprint, buildAntigravityProjectionFingerprint(input, { ...env, [key]: '3' }))
  }
})

test('AGY bridge is projected only for eligible launches and only its presence affects reuse', () => {
  const { remoteBridgeEnv } = antigravityProjectionEnvironment(env)
  const disabled = { ...env, OPENCLAUDE_REMOTE_MCP_BRIDGE_DISABLED: '1' }
  assert.deepEqual(remoteBridgeEnv(normal), {
    OPENCLAUDE_HOME: '/synthetic/oc-home', OPENCLAUDE_V3_MASTER_BASE_URL: env.OPENCLAUDE_V3_MASTER_BASE_URL,
  })
  assert.notEqual(buildAntigravityProjectionFingerprint(input, env), buildAntigravityProjectionFingerprint(input, disabled))
  for (const mode of [{ readOnly: true }, { skillEvalMode: true }, { assistantOrchestrator: true }]) {
    assert.equal(remoteBridgeEnv({ ...normal, ...mode }), null)
    const restricted = { ...input, ...mode }
    assert.equal(buildAntigravityProjectionFingerprint(restricted, env), buildAntigravityProjectionFingerprint(restricted, disabled))
  }
})
