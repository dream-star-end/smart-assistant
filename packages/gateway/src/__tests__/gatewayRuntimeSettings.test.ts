import { delegateTimeoutSettings, usesLiveSettings } from '../settings/sessionPolicy.js'
import {
  connectorSettings,
  masterRequestSettings,
  visionEndpointSettings,
} from '../settings/containerRuntime.js'
import {
  codexTransportSettings,
  codexVisionChildSettings,
  grokChildHome,
  webParserChildSettings,
  zcodeChildHome,
  zcodeHookNode,
} from '../settings/toolProcesses.js'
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

test('tool allowlists keep host credentials and ambient-only settings out of child environments', () => {
  const host = {
    HOME: '/home/test',
    PATH: '',
    LANG: '',
    LC_CTYPE: 'en_US.UTF-8',
    TMPDIR: '/scratch',
    HTTPS_PROXY: 'https://proxy.example',
    OPENCLAUDE_V3_CONTAINER_TOKEN: 'only-for-master',
    OC_MODEL_AUTHORITY_KEYRING: 'private',
    ANTHROPIC_AUTH_TOKEN: 'only-for-relay',
    OC_CODEX_NATIVE_MULTI_AGENT: 'yes',
    OC_CODEX_BASE_URL: 'https://provider.example',
  }
  assert.deepEqual(webParserChildSettings(host), {
    PATH: '', HOME: '/home/test', LANG: '', LC_ALL: 'C.UTF-8', TMPDIR: '/scratch',
  })
  assert.deepEqual(codexVisionChildSettings('/bin', host), {
    PATH: '/bin', LANG: 'C.UTF-8', LC_ALL: 'en_US.UTF-8', HTTPS_PROXY: 'https://proxy.example',
  })
  const rpc = codexTransportSettings(host)
  assert.equal(rpc.OC_CODEX_NATIVE_MULTI_AGENT, 'yes')
  assert.equal(rpc.OC_CODEX_BASE_URL, 'https://provider.example')
  assert.equal('OPENCLAUDE_V3_CONTAINER_TOKEN' in rpc, false)
  assert.equal('ANTHROPIC_AUTH_TOKEN' in rpc, false)
})

test('only vision suppresses stale bearer when token file is present; backend base order differs', () => {
  const host = {
    OPENCLAUDE_V3_MASTER_BASE_URL: 'https://master.example',
    ANTHROPIC_BASE_URL: 'https://proxy.example',
    OPENCLAUDE_V3_CONTAINER_TOKEN: 'stale',
    OPENCLAUDE_V3_CONTAINER_TOKEN_FILE: ' /token ',
  }
  const minimax = visionEndpointSettings('minimax', host)
  assert.equal(minimax.OPENCLAUDE_V3_MASTER_BASE_URL, host.ANTHROPIC_BASE_URL)
  assert.equal(minimax.OPENCLAUDE_V3_CONTAINER_TOKEN, undefined)
  assert.equal(minimax.OPENCLAUDE_V3_CONTAINER_TOKEN_FILE, ' /token ')
  assert.equal(visionEndpointSettings('grok', host).OPENCLAUDE_V3_MASTER_BASE_URL, host.OPENCLAUDE_V3_MASTER_BASE_URL)
  assert.equal(connectorSettings(host).OPENCLAUDE_V3_CONTAINER_TOKEN, 'stale')
  host.OPENCLAUDE_V3_CONTAINER_TOKEN_FILE = ' '
  assert.equal(visionEndpointSettings('minimax', host).OPENCLAUDE_V3_CONTAINER_TOKEN, 'stale')
})

test('live policy changes apply on each read and explicit empty overrides remain isolated', () => {
  const key = 'OPENCLAUDE_DELEGATE_IDLE_TIMEOUT_MS'
  const saved = process.env[key]
  try {
    process.env[key] = '100'
    assert.equal(delegateTimeoutSettings()[key], '100')
    process.env[key] = '200'
    assert.equal(delegateTimeoutSettings()[key], '200')
    assert.equal(delegateTimeoutSettings({})[key], undefined)
    assert.equal(usesLiveSettings(), true)
    assert.equal(usesLiveSettings(process.env), true)
    assert.equal(usesLiveSettings({}), false)
    assert.equal(masterRequestSettings({}).OPENCLAUDE_V3_CONTAINER_TOKEN, undefined)
  } finally {
    if (saved === undefined) delete process.env[key]
    else process.env[key] = saved
  }
})

test('Grok trims home while ZCode preserves it and refuses an unapproved test wrapper', () => {
  const env = { OPENCLAUDE_HOME: ' ', OC_ZCODE_TEST_NODE_BIN: '/elsewhere' }
  assert.deepEqual(grokChildHome('/isolated', env), { OPENCLAUDE_HOME: '/isolated' })
  assert.deepEqual(zcodeChildHome(env), { OPENCLAUDE_HOME: ' ' })
  assert.equal(zcodeHookNode(env), '/usr/local/bin/node')
  assert.equal(zcodeHookNode({ ...env, OC_ZCODE_TEST_ALLOW_UNTRUSTED_HOOK: '1' }), '/elsewhere')
})

test('native tools read the exact injected home without falling back to a login directory', () => {
  assert.equal(nativeCodexHome({ HOME: '/home/agent' }), undefined)
  assert.equal(nativeCodexHome({ CODEX_HOME: ' /home/agent/.codex ' }), ' /home/agent/.codex ')
})

test('local tool host inheritance preserves explicit overrides and strips Node preloads', async () => {
  const { localToolHostInheritance } = await import('../settings/toolProcesses.js')
  const { buildToolHostChildEnv } = await import('../execEnv/remoteToolHost.js')
  const source = { PATH: '/fixture/bin', NODE_OPTIONS: '--inspect', LANG: '', BASH_DEFAULT_TIMEOUT_MS: '5000' }
  const projected = localToolHostInheritance(source)
  assert.equal('NODE_OPTIONS' in projected, false)
  assert.equal(source.NODE_OPTIONS, '--inspect')
  assert.deepEqual(buildToolHostChildEnv(projected), buildToolHostChildEnv(source))
  assert.deepEqual(localToolHostInheritance({}), {})
})

test('personalMemoryBridgeSettings projects only non-secret personal memory config keys', async () => {
  const { personalMemoryBridgeSettings } = await import('../gatewayRuntimeSettings.js')
  assert.deepEqual(personalMemoryBridgeSettings({}), {})
  assert.deepEqual(personalMemoryBridgeSettings({
    OC_SELFHOST_ENGINE_LOCAL_TURNS: '1', EMBEDDING_PROVIDER: 'gemini',
    OC_CONTEXT_GOVERNANCE: 'memory53Ranking=off,other=private',
  }), {
    OC_SELFHOST_ENGINE_LOCAL_TURNS: '1', EMBEDDING_PROVIDER: 'gemini',
    OC_CONTEXT_GOVERNANCE: 'memory53Ranking=off',
  })
  assert.deepEqual(
    personalMemoryBridgeSettings({
      OC_SELFHOST_ENGINE_LOCAL_TURNS: '1',
      EMBEDDING_PROVIDER: 'gemini',
      EMBEDDING_MODEL: 'gemini-embedding-2',
      EMBEDDING_DIMENSIONS: '1536',
      EMBEDDING_API_KEY: 'must-never-leak',
      GEMINI_API_KEY: 'must-never-leak',
    }),
    {
      OC_SELFHOST_ENGINE_LOCAL_TURNS: '1',
      EMBEDDING_PROVIDER: 'gemini',
      EMBEDDING_MODEL: 'gemini-embedding-2',
      EMBEDDING_DIMENSIONS: '1536',
    },
  )
})
