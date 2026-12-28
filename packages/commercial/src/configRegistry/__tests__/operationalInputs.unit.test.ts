import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseImageModelPolicy } from '../../billing/imageModels.js'
import type { CommercialConfig } from '../../config.js'
import { commercialRegistrationPlan } from '../controlPlane.js'
import {
  autoMigrateSetting,
  baselineServerSettings,
  commercialBootChannel,
  egressDrainMs,
  egressListenSettings,
  followerGuardSettings,
  hasHttpProxy,
  markEgressProcess,
  platformRoot,
  systemdInvocationId,
} from '../bootSettings.js'
import { boxToolBridgeEnabled } from '../boxSettings.js'
import { boxExecAllowlist, cursorMountAllowlist, cursorSurchargeInputs, CURSOR_SETTLE_SURCHARGE_ENV } from '../cursorSettings.js'
import { embeddingInputs } from '../embeddingSettings.js'
import { delegateInflightSurfaceAdvertised, legacyImage2Enabled } from '../experienceSettings.js'
import { openAiFallbackReader } from '../integrationSettings.js'
import { linuxdoLoginSettings, rotationGraceSeconds } from '../loginSettings.js'
import { configuredPluginOwner, pluginSeedInputs, pluginSigningInputs } from '../pluginReviewSettings.js'
import { rawSelfhealWebhook, selfhealWebhookHmac } from '../selfhealRuntime.js'
import { edgeStartupInputs } from '../siteRuntime.js'
import { isSkillUsageEnabled, isToolFailureAuditEnabled } from '../v3SupervisorEnv.js'

function isolated(env: NodeJS.ProcessEnv, run: () => void) {
  const previous = process.env
  try {
    process.env = env
    run()
  } finally {
    process.env = previous
  }
}

test('boot policy is fixed before migrations; modules retain the post-migration environment identity', () => {
  isolated({ OC_RUNTIME_CHANNEL: ' v5 ', OC_CONTROL_PLANE_LEADER: '1' }, () => {
    const cfg = {} as CommercialConfig
    const plan = commercialRegistrationPlan(cfg)
    assert.equal(plan.runtimeChannel, 'v5')
    assert.equal(plan.controlPlaneEnabled, true)
    const current = { OC_RUNTIME_CHANNEL: 'v3', OC_CONTROL_PLANE_LEADER: '0' }
    process.env = current
    const modules = plan.moduleSettings(false)
    assert.equal(modules.env, current)
    assert.equal(modules.cfg, cfg)
    assert.equal(modules.runtimeChannel, 'v5')
    assert.equal(modules.controlPlaneEnabled, true)
    assert.equal(modules.autoMigrateEffective, false)
  })
})

test('boot inputs preserve empty overrides, listener identity, and proxy short-circuit order', () => {
  const env = {
    HTTP_PROXY: 'http://proxy.invalid',
    get HTTPS_PROXY(): string { throw new Error('must not read a lower priority proxy') },
    LISTEN_PID: '73', LISTEN_FDS: '1', OC_EGRESS_SLOT: 'B', INVOCATION_ID: '',
    OC_PLATFORM_ROOT: ' /raw ', COMMERCIAL_AUTO_MIGRATE: '', OC_V3_CCB_BASELINE_DIR: '/baseline',
  }
  assert.equal(hasHttpProxy(env), true)
  assert.equal(hasHttpProxy({ https_proxy: 'http://proxy.invalid' }), true)
  assert.equal(hasHttpProxy({ HTTPS_PROXY: '' }), false)
  assert.deepEqual(egressListenSettings(env), { OC_EGRESS_SLOT: 'B', LISTEN_PID: '73', LISTEN_FDS: '1' })
  assert.equal(systemdInvocationId(env), '')
  assert.equal(platformRoot(env), ' /raw ')
  assert.equal(autoMigrateSetting(env), '')
  assert.equal(commercialBootChannel({}), 'v3')
  assert.equal(commercialBootChannel({ OC_RUNTIME_CHANNEL: ' custom ' }), 'custom')
  assert.deepEqual(baselineServerSettings(env), { OC_V3_CCB_BASELINE_DIR: '/baseline' })
  assert.equal(egressDrainMs({}), 30 * 60_000)
  assert.equal(egressDrainMs({ EGRESS_DRAIN_MS: '' }), 0)
  isolated({}, () => {
    markEgressProcess()
    assert.equal(process.env.OC_EGRESS_PROCESS, '1')
  })
})

test('an explicitly empty Box list overrides owner fallback; both bridge flags are required', () => {
  const env = { OC_V5_CURSOR_CREDENTIAL_UIDS: '  ', OC_V5_CURSOR_OWNER_UID: '42' }
  assert.equal(cursorMountAllowlist(env), '42')
  assert.equal(boxExecAllowlist(env), '42')
  assert.equal(boxExecAllowlist({ ...env, OC_BOX_EXEC_TARGET_UIDS: '' }), '')
  assert.equal(boxToolBridgeEnabled({ OC_BOX_TOOL_BRIDGE: '1' }), false)
  assert.equal(boxToolBridgeEnabled({ OC_BOX_MODEL_API: '1', OC_BOX_TOOL_BRIDGE: '1' }), true)
})

test('public and supervisor flags keep distinct opt-in and opt-out rules', () => {
  assert.equal(isToolFailureAuditEnabled({ OC_TOOL_FAILURE_AUDIT: 'true' }), false)
  assert.equal(isSkillUsageEnabled({}), true)
  assert.equal(legacyImage2Enabled({ OC_IMAGE2_ENABLED: '1' }), false)
  assert.equal(delegateInflightSurfaceAdvertised({ OC_DELEGATE_INFLIGHT_SURFACE: ' TRUE ' }), true)
})

test('rotation retains zero and fractional grace, while malformed values use the original default', () => {
  isolated({}, () => {
    for (const [raw, expected] of [['', 45], ['0', 0], ['0.5', 0.5], ['-1', 45], ['bad', 45]] as const) {
      process.env.REFRESH_ROTATION_GRACE_SECONDS = raw
      assert.equal(rotationGraceSeconds(), expected)
    }
  })
  const missing = linuxdoLoginSettings({
    get LINUXDO_REDIRECT_URI(): string { throw new Error('premature redirect lookup') },
  })
  assert.equal(missing.clientId, undefined)
})

test('raw dispatcher material and canonical inbound webhook material remain distinct', () => {
  isolated({ OC_SELFHEAL_WEBHOOK_HMAC: '  synthetic  ' }, () => {
    assert.equal(rawSelfhealWebhook(), '  synthetic  ')
    assert.equal(selfhealWebhookHmac(), 'synthetic')
  })
})

test('plugin operations pin source, not values; owner and signing inputs do not serialize credentials', () => {
  const env = { OPENCLAUDE_PLATFORM_OWNER_USER_ID: '42', OPENCLAUDE_KMS_KEY: 'a', UNRELATED: 'no' }
  isolated(env, () => {
    const seed = pluginSeedInputs()
    const signing = pluginSigningInputs()
    process.env = { OPENCLAUDE_PLATFORM_OWNER_USER_ID: '900', OPENCLAUDE_KMS_KEY: 'other' }
    assert.equal(configuredPluginOwner(seed), 42)
    assert.equal(signing.OPENCLAUDE_PLATFORM_OWNER_USER_ID, undefined)
    assert.equal(seed.UNRELATED, undefined)
    assert.equal(JSON.stringify(seed), '{}')
    assert.equal(JSON.stringify(signing), '{}')
    env.OPENCLAUDE_KMS_KEY = 'rotated'
    assert.equal(signing.OPENCLAUDE_KMS_KEY, 'rotated')
    assert.equal(seed.OPENCLAUDE_KMS_KEY, 'rotated')
    env.OPENCLAUDE_PLATFORM_OWNER_USER_ID = ''
    assert.equal(configuredPluginOwner(seed), null)
    env.OPENCLAUDE_PLATFORM_OWNER_USER_ID = ' 42'
    assert.throws(() => configuredPluginOwner(seed), /is invalid/)
  })
})

test('provider projections do not pre-read a pool fallback or a suppressed embedding key', () => {
  let reads = 0
  const env = {
    get GEMINI_API_KEY(): string { throw new Error('pool override must suppress env lookup') },
    get OPENAI_API_KEY() { reads++; return 'fallback' },
    EMBEDDING_BATCH_SIZE: '16',
  }
  const embedding = embeddingInputs(env)
  const fallback = openAiFallbackReader(env)
  assert.equal(embedding.EMBEDDING_BATCH_SIZE, '16')
  assert.equal(reads, 0)
  assert.equal(fallback(), 'fallback')
  assert.equal(reads, 1)
})

test('edge startup pins listener settings without reading them until secret validation', () => {
  let reads = 0
  const source = {
    OC_SITES_EDGE_SECRET: '  initial  ',
    get OC_SITES_EDGE_PORT() { reads++; return '19191' },
  }
  isolated(source, () => {
    const settings = edgeStartupInputs()
    assert.equal(settings.secret, 'initial')
    assert.equal(reads, 0)
    process.env = { OC_SITES_EDGE_PORT: '20202' }
    assert.equal(settings.listener(100).port, 19191)
    assert.equal(reads, 1)
  })
})

test('pricing captures the original source without an eager surcharge read', () => {
  let reads = 0
  const source = {
    get [CURSOR_SETTLE_SURCHARGE_ENV]() { reads++; return '1.000' },
  }
  isolated(source, () => {
    const settings = cursorSurchargeInputs()
    assert.equal(reads, 0)
    process.env = { [CURSOR_SETTLE_SURCHARGE_ENV]: '2.000' }
    assert.equal(settings[CURSOR_SETTLE_SURCHARGE_ENV], '1.000')
    assert.equal(reads, 1)
  })
})

test('the edit model is read from the original source after any allowlist warning', () => {
  const source = { OC_IMAGE2_ALLOWED_MODELS: 'invalid,gpt-image-1,gpt-image-2', OC_IMAGE2_EDIT_MODEL: 'gpt-image-1' }
  isolated(source, () => {
    const policy = parseImageModelPolicy(undefined, () => {
      source.OC_IMAGE2_EDIT_MODEL = 'gpt-image-2'
      process.env = { OC_IMAGE2_EDIT_MODEL: 'gpt-image-1' }
    })
    assert.equal(policy.editDefault, 'gpt-image-2')
  })
})

test('Box deployment ceilings remain process-only and never become operator settings', async () => {
  const { ALL_CONFIG_SPECS, KNOWN_ENV_KEYS } = await import('../index.js')
  for (const envKey of [
    'OC_BOX_MAX_RUNS_PER_ACCOUNT', 'OC_BOX_MAX_RUNS_PER_USER',
    'OC_BOX_PROXY_MAX_CONCURRENT', 'OC_BOX_PROXY_RATE_PER_MIN',
  ]) {
    assert.ok(KNOWN_ENV_KEYS.has(envKey))
    const specs = ALL_CONFIG_SPECS.filter((spec) => spec.envKey === envKey)
    assert.equal(specs.length, 1)
    assert.equal(specs[0]?.tier, 'L0')
    assert.equal(specs[0]?.settingKey, undefined)
    assert.equal(specs[0]?.defaultValue, undefined)
    assert.equal(specs[0]?.uiMeta, undefined)
  }
})

test('follower checks see only guard inputs and do not eagerly read split-only configuration', () => {
  const settings = followerGuardSettings({
    AGENT_IMAGE: '', WECHAT_BROKER_ENABLED: '0', INTERNAL_PROXY_BIND: ' local ',
    INTERNAL_PROXY_PORT: ' 99 ', OC_EGRESS_SPLIT: '0', EXTRA: 'not a guard setting',
    get OC_EGRESS_SECRET(): never { throw new Error('not on the non-split path') },
  })
  assert.equal('EXTRA' in settings, false)
  assert.equal(settings.INTERNAL_PROXY_BIND, ' local ')
  assert.equal(settings.INTERNAL_PROXY_PORT, ' 99 ')
  assert.equal(settings.AGENT_IMAGE, '')
  assert.equal(settings.WECHAT_BROKER_ENABLED, '0')
  assert.equal(settings.OC_EGRESS_SPLIT, '0')
  assert.throws(() => settings.OC_EGRESS_SECRET, /not on the non-split path/)
  const split = followerGuardSettings({ INTERNAL_CONTROL_BIND: ' host ', INTERNAL_CONTROL_PORT: '0' })
  assert.equal(split.INTERNAL_CONTROL_BIND, ' host ')
  assert.equal(split.INTERNAL_CONTROL_PORT, '0')
  assert.equal(split.OC_EGRESS_SECRET, undefined)
})
