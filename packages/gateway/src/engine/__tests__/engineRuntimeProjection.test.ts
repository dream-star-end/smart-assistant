import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  antigravityCacheTtlSetting,
  antigravityComposeSettings,
  antigravityNodeOptionsSetting,
  antigravityProjectionSettings,
  isolatedWorkerHome,
  managedHookSettings,
  memoryMcpLaunchSettings,
  piProgramSettings,
  piTimeoutMs,
} from '../../gatewayRuntimeSettings.js'
import { classifyRunError } from '../../errorClassify.js'
import { requestFailureCode } from '../../contracts/engineRequestFailure.js'

test('engine projection inputs are live, isolated, and omit unrelated keys', () => {
  const env = {
    OC_CODEX_ADMISSION_PUBLIC: 'verification-only',
    OC_MCP_MEMORY_DAEMON: '0',
    OC_MAX_CONCURRENT_LOCAL_SWARMS: '2',
    OC_USER_ROLE: 'reader',
    OPENCLAUDE_HOME: ' /home/synthetic ',
    OPENCLAUDE_BASELINE_SKILLS_DIR: '/skills',
    OPENCLAUDE_PLATFORM_PROMPTS_DIR: '/prompts',
    OC_PI_CLI_BIN: '/pi',
    OC_ANTIGRAVITY_PROMPT_CACHE_TTL_MS: '0',
    NODE_OPTIONS: '--no-warnings',
    UNRELATED: 'do-not-forward',
  }
  assert.deepEqual(managedHookSettings(env), { OC_CODEX_ADMISSION_PUBLIC: 'verification-only' })
  assert.deepEqual(memoryMcpLaunchSettings(env), {
    OC_MCP_MEMORY_DAEMON: '0', OPENCLAUDE_BASELINE_SKILLS_DIR: '/skills',
  })
  assert.deepEqual(piProgramSettings(env), { OC_PI_CLI_BIN: '/pi', OPENCLAUDE_HOME: ' /home/synthetic ' })
  assert.deepEqual(antigravityProjectionSettings(env), {
    ...memoryMcpLaunchSettings(env), OPENCLAUDE_HOME: ' /home/synthetic ', OC_MAX_CONCURRENT_LOCAL_SWARMS: '2',
  })
  assert.deepEqual(antigravityComposeSettings(env), {
    OPENCLAUDE_HOME: ' /home/synthetic ', OPENCLAUDE_BASELINE_SKILLS_DIR: '/skills',
    OPENCLAUDE_PLATFORM_PROMPTS_DIR: '/prompts', OC_USER_ROLE: 'reader',
  })
  assert.equal(antigravityNodeOptionsSetting(env), '--no-warnings')
  assert.equal(antigravityCacheTtlSetting(env), '0')
  env.OC_PI_CLI_BIN = '/another-pi'
  assert.equal(piProgramSettings(env).OC_PI_CLI_BIN, '/another-pi')
  assert.equal(antigravityNodeOptionsSetting({}), undefined)
})

test('Pi deadlines retain fallback and truncation semantics', () => {
  for (const [value, expected] of [['5.8', 5], [' 42 ', 42], ['0', 7], ['bad', 7], ['Infinity', 7], ['', 7]] as const) {
    assert.equal(piTimeoutMs('OC_PI_INIT_TIMEOUT_MS', 7, { OC_PI_INIT_TIMEOUT_MS: value }), expected)
  }
})

test('isolated qualification checks the entire environment, not just a projection', () => {
  const env = {
    HOME: '/tmp', OPENCLAUDE_HOME: '/tmp/probe', CODEX_HOME: '/tmp/oc-real-fixture',
    PATH: '/usr/local/bin:/usr/bin:/bin', OC_SELFHOST_ENGINE_LOCAL_TURNS: '1',
  }
  assert.equal(isolatedWorkerHome(env, env.CODEX_HOME), true)
  assert.equal(isolatedWorkerHome({ ...env, UNRELATED: 'extra' }, env.CODEX_HOME), false)
})

test('Cursor refresh follows the same request failure precedence as the full classifier', () => {
  const marker = '409 MODEL_CONFIG_CHANGED_RETRY_TURN'
  for (const [text, expected] of [
    [marker, true],
    ['{"code":"MODEL_CONFIG_CHANGED_RETRY_TURN"}', true],
    ['503 model configuration changed, please retry in a new turn', false],
    ['Request too large ' + marker, false],
    ['ANTIGRAVITY_START_OBSERVATION_FAILED ' + marker, false],
  ] as const) {
    assert.equal(requestFailureCode(text) === 'model_config_changed_retry_turn', expected)
    assert.equal(classifyRunError(text).code === 'model_config_changed_retry_turn', expected)
  }
})
