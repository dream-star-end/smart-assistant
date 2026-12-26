import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  baselineSkillsEnv,
  nativeCodexHome,
  codexFeatureSettings,
  containerInstanceId,
  cursorRelaySettings,
  gatewayBridgeIp,
  isDelegateNotifierEffective,
  isEngineLocalTurnExempt,
  mcpBridgeLaunchSettings,
  mcpEndpointProbeSettings,
  turnRuntimeBase,
  ccbProcessSettings,
  currentAgentId,
  desktopWorkspaceSettings,
  dispatchSweepPeriod,
  failoverSetting,
  getCatchupMinutes,
  getMaxConcurrentJobs,
  getMaxJobs,
  getMaxPerHour,
  localClockZone,
  memberTimeoutSetting,
  persistentProcessSettings,
  preheatOverrides,
  promptAudience,
  remoteMountOr,
  roundtableEnabled,
  seedCronDefaults,
  thinkingWatcherSettings,
  unifiedModelProgress,
} from '../gatewayRuntimeSettings.js'

test('scheduler defaults stay independent; zero can disable catch-up but not job quotas', () => {
  const env = {
    OC_CRON_CATCHUP_MIN: '0',
    OC_CRON_MAX_JOBS: '0',
    OC_CRON_MAX_PER_HOUR: '0',
    OC_CRON_MAX_CONCURRENT_JOBS: '0.5',
  }
  assert.equal(getCatchupMinutes(env), 0)
  assert.equal(getMaxJobs(env), 50)
  assert.equal(getMaxPerHour(env), 12)
  assert.equal(getMaxConcurrentJobs(env), 16)
  assert.equal(getCatchupMinutes({ OC_CRON_CATCHUP_MIN: 'bad' }), 15)
  assert.equal(getMaxPerHour({ OC_CRON_MAX_PER_HOUR: '4.9' }), 4)
  assert.equal(getMaxConcurrentJobs({ OC_CRON_MAX_CONCURRENT_JOBS: '32' }), 32)
  assert.equal(localClockZone({}), 'Asia/Shanghai')
  assert.equal(localClockZone({ TZ: 'UTC' }), 'UTC')
  assert.equal(seedCronDefaults({ OC_SEED_DEFAULT_CRON: '0' }), false)
  assert.equal(dispatchSweepPeriod({ OC_TURN_DISPATCH_SWEEP_MS: '5' }), 1_000)
  assert.equal(dispatchSweepPeriod({ OC_TURN_DISPATCH_SWEEP_MS: '900000' }), 600_000)
  assert.equal(dispatchSweepPeriod({ OC_TURN_DISPATCH_SWEEP_MS: '0' }), 60_000)
})

test('runtime overrides retain their own off and fallback semantics', () => {
  for (const raw of ['OFF', '0', ' false ']) {
    assert.equal(failoverSetting({ OC_ANTIGRAVITY_FAILOVER: raw }), false)
    assert.equal(
      persistentProcessSettings({ OC_ANTIGRAVITY_PERSISTENT_PROCESS: raw }).enabled,
      false,
    )
    assert.equal(thinkingWatcherSettings({ OC_ANTIGRAVITY_THINKING_WATCHER: raw }).enabled, false)
  }
  assert.equal(failoverSetting({ OC_ANTIGRAVITY_FAILOVER: 'invalid' }), undefined)
  assert.equal(persistentProcessSettings({}).enabled, true)
  assert.equal(roundtableEnabled({ OPENCLAUDE_ROUNDTABLE_RUNTIME: 'false' }), true)
  const env = { OC_GATEWAY_UNIFIED_MODEL_PROGRESS: '0' }
  assert.equal(unifiedModelProgress(env), false)
  env.OC_GATEWAY_UNIFIED_MODEL_PROGRESS = '1'
  assert.equal(unifiedModelProgress(env), true)
  assert.equal(memberTimeoutSetting({ OPENCLAUDE_ROUNDTABLE_MEMBER_TIMEOUT_MS: ' 90 ' }), '90')
})

test('named projections never spread unrelated host variables; injected sources are isolated', () => {
  const env = {
    UNRELATED: 'must-not-leak',
    OC_AGENT_ID: 'alpha',
    OPENCLAUDE_AGENT_ID: '  beta ',
    OPENCLAUDE_HOME: '/not-a-workspace',
    OPENCLAUDE_ADD_DIRS: '/x:/y',
    OC_PREHEAT_TTL_MS: '150',
    OPENCLAUDE_CCB_SUBAGENT_MODEL: ' x ',
  }
  for (const data of [
    desktopWorkspaceSettings(env),
    preheatOverrides(env),
    ccbProcessSettings(env),
  ]) {
    assert.equal('UNRELATED' in data, false)
    assert.equal('OPENCLAUDE_HOME' in data, false)
  }
  assert.equal(preheatOverrides(env).ttl, '150')
  assert.equal(desktopWorkspaceSettings(env).OPENCLAUDE_ADD_DIRS, '/x:/y')
  assert.equal(ccbProcessSettings(env).subagent, 'x')
  assert.equal(currentAgentId(env), 'beta')
  assert.equal(currentAgentId({ OPENCLAUDE_AGENT_ID: '', OC_AGENT_ID: 'alpha' }), '')
  assert.equal(promptAudience({}), 'user')
  assert.equal(remoteMountOr('/default', { OC_REMOTE_POOL_MOUNT: '/root/../x' }), '/default')
  assert.equal(remoteMountOr('/default', { OC_REMOTE_POOL_MOUNT: '/root/agent/' }), '/root/agent')
})

test('MCP probe input is separate from launch settings and engine configuration', () => {
  const env = {
    OPENCLAUDE_V3_CONTAINER_TOKEN: 'probe-only',
    OPENCLAUDE_V3_CONTAINER_TOKEN_FILE: '/token-file',
    OPENCLAUDE_REMOTE_MCP_BRIDGE_DISABLED: '1',
    OPENCLAUDE_BASELINE_SKILLS_DIR: ' /baseline ',
    ANTHROPIC_AUTH_TOKEN: 'relay-only',
    OC_TURN_RUNTIME_BASE: '/root',
  }
  const launch = mcpBridgeLaunchSettings(env)
  assert.equal(mcpEndpointProbeSettings(env).OPENCLAUDE_V3_CONTAINER_TOKEN, 'probe-only')
  assert.equal(launch.OPENCLAUDE_V3_CONTAINER_TOKEN_FILE, '/token-file')
  assert.equal('OPENCLAUDE_REMOTE_MCP_BRIDGE_DISABLED' in launch, false)
  for (const projection of [launch, baselineSkillsEnv(env), codexFeatureSettings(env)]) {
    assert.equal('OPENCLAUDE_V3_CONTAINER_TOKEN' in projection, false)
    assert.equal('ANTHROPIC_AUTH_TOKEN' in projection, false)
  }
  assert.equal(cursorRelaySettings(env).ANTHROPIC_AUTH_TOKEN, 'relay-only')
  assert.equal(turnRuntimeBase(env), '/root')
  assert.equal(baselineSkillsEnv(env).OPENCLAUDE_BASELINE_SKILLS_DIR, ' /baseline ')
  assert.deepEqual(baselineSkillsEnv({}), {})
})

test('exact flags, delegated flags, and bridge defaults are not interchangeable', () => {
  assert.equal(isEngineLocalTurnExempt({ OC_SELFHOST_ENGINE_LOCAL_TURNS: 'on' }), false)
  assert.equal(isEngineLocalTurnExempt({ OC_SELFHOST_ENGINE_LOCAL_TURNS: '1' }), true)
  const flags = { OC_DELEGATE_NOTIFIER: 'on', OC_DELEGATE_DURABLE: 'true' }
  assert.equal(isDelegateNotifierEffective(flags), false)
  assert.equal(isDelegateNotifierEffective({ ...flags, OC_DELEGATE_SM: '1' }), true)
  assert.equal(gatewayBridgeIp({}), '')
  assert.equal(containerInstanceId({ OC_CONTAINER_ID: '0' }), null)
  assert.equal(containerInstanceId({ OC_CONTAINER_ID: '42' }), 42)
})

test('native tools read the exact injected home without falling back to a login directory', () => {
  assert.equal(nativeCodexHome({ HOME: '/home/agent' }), undefined)
  assert.equal(nativeCodexHome({ CODEX_HOME: ' /home/agent/.codex ' }), ' /home/agent/.codex ')
})
