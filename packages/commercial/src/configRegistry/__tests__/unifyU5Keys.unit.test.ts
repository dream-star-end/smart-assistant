import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'node:test'
import { isDeveloperApiPublic } from '../../auth/developerApiPolicy.js'
import {
  _resetRuntimeDeveloperApiFlavorForTests,
  setRuntimeDeveloperApiFlavor,
} from '../../auth/developerApiPolicy.js'
import {
  SCHEDULER_CONFIG_KEYS,
  shouldStartCommercialScheduler,
  type MultiTenantCommercialScheduler,
} from '../../flavor/commercialSchedulerPolicy.js'
import { shouldStartConfiguredScheduler } from '../schedulerGate.js'
import type { FlavorIdentity } from '../../flavor/assertFlavor.js'
import { resolveBoxCapacityPolicy } from '../../http/proxy/boxCapacityPolicy.js'
import { resolveConfirmedContainerRebuildAutoResumeEnabled } from '../../bootstrap/v5WorkersBootstrap.js'
import { resolveRemotePoolV4Gate } from '../../account-pool/remotePool/remotePoolV4Gate.js'
import {
  antigravityAdmissionLimits,
  configureAffinitySettings,
} from '../../account-pool/policy/affinity.js'
import { parseLegacyRetirementMode } from '../../account-pool/remotePool/legacyRetirementRuntime.js'
import {
  DEFAULT_INSTANCE_LOG_DIR,
  DEFAULT_INSTANCE_RUN_DIR,
  DEFAULT_INSTANCE_STATE_DIR,
  instanceLogPath,
  instanceRunPath,
  instanceStatePath,
} from '../instancePaths.js'
import {
  KNOWN_ENV_KEYS,
  configRegistry,
  createDefaultConfigRegistry,
  resolveConfigWithLegacy,
  type ConfigOverrideEntry,
} from '../index.js'

const U5_KEYS = [
  'scheduler_tutorial_moderation_enabled',
  'scheduler_marketplace_ai_review_enabled',
  'scheduler_pending_orders_expirer_enabled',
  'scheduler_site_pay_sweeper_enabled',
  'developer_api_public',
  'account_pool_delegate_overflow_mode',
  'remote_pool_v4_enabled',
  'box_egress_capacity_profile',
  'changelog_include_preview',
  'service_restart_auto_continue',
  'local_cc_disabled',
  'grok_enabled',
  'plugin_catalog_allowlist',
  'identity_agent_aliases_json',
] as const

let epoch = 10_000n
function setDb(entries: Record<string, unknown>): void {
  const m = new Map<string, ConfigOverrideEntry>()
  for (const [k, value] of Object.entries(entries)) {
    m.set(k, { value, updatedAt: '2026-12-09T00:00:00.000Z', updatedBy: '1' })
  }
  epoch += 1n
  configRegistry.applyDbSnapshot(m, epoch)
}

const selfhost = { status: 'ok', flavor: 'selfhost' } as unknown as FlavorIdentity
const commercial = { status: 'ok', flavor: 'commercial' } as unknown as FlavorIdentity

afterEach(() => {
  setDb({})
  _resetRuntimeDeveloperApiFlavorForTests()
  configureAffinitySettings(null)
  for (const k of ['OC_DEVELOPER_API_PUBLIC', 'OC_ACCOUNT_POOL_DELEGATE_OVERFLOW_MODE']) {
    delete process.env[k]
  }
})

describe('OCV5-1166 U5 ConfigRegistry keys', () => {
  test('scheduler compatibility switches are restart-only and never projected or DB-writable', () => {
    const reg = createDefaultConfigRegistry({ envProvider: () => ({}) })
    for (const key of [
      'OC_SELFHOST_RUN_COMMERCIAL_SCHEDULERS',
      'COMMERCIAL_PENDING_ORDERS_EXPIRER_DISABLED',
      'OC_MARKETPLACE_AI_REVIEW_DISABLED',
    ]) {
      const spec = reg.getSpec(key)
      assert.ok(spec && KNOWN_ENV_KEYS.has(key))
      assert.equal(spec.envKey, key)
      assert.equal(spec.tier, 'L0')
      assert.equal(spec.settingKey, undefined)
      assert.equal(spec.containerProjection, undefined)
      assert.equal(spec.defaultValue, undefined)
    }
  })
  test('all U5 keys are registered with expected tier / risk tier and valid defaults', () => {
    const reg = createDefaultConfigRegistry({ envProvider: () => ({}) })
    for (const id of U5_KEYS) {
      const spec = reg.getSpec(id)
      assert.ok(spec, `${id} must be registered`)
      assert.equal(spec.schema.safeParse(spec.defaultValue).success, true, `${id} default valid`)
    }
    const tiers = (id: string) => [reg.getSpec(id)!.tier, reg.getSpec(id)!.riskTier]
    assert.deepEqual(tiers('scheduler_tutorial_moderation_enabled'), ['L1', 'T1'])
    assert.deepEqual(tiers('developer_api_public'), ['L1', 'T1'])
    assert.deepEqual(tiers('account_pool_delegate_overflow_mode'), ['L1', 'T1'])
    assert.deepEqual(tiers('remote_pool_v4_enabled'), ['L2', 'T1'])
    assert.deepEqual(tiers('box_egress_capacity_profile'), ['L1', 'T1'])
    assert.deepEqual(tiers('changelog_include_preview'), ['L1', 'T0'])
    assert.deepEqual(tiers('service_restart_auto_continue'), ['L1', 'T1'])
    // legacy compat alias stays registered
    assert.ok(reg.getSpec('selfhost_remote_pool_v4_enabled'))
  })

  test('env parsing, enum validation and aliases JSON schema', () => {
    const reg = createDefaultConfigRegistry({
      envProvider: () => ({
        OC_ACCOUNT_POOL_DELEGATE_OVERFLOW_MODE: 'rate-only',
        OC_BOX_EGRESS_CAPACITY_PROFILE: 'bogus',
        OC_PLUGIN_CATALOG_ALLOWLIST: ' github , weibo ,,',
        OC_IDENTITY_AGENT_ALIASES_JSON: JSON.stringify([
          {
            uid: '3',
            profileId: 'p',
            legacyAgentId: 'butler',
            canonicalAgentId: 'personal-butler',
            localPersonaPath: 'agents/butler/CLAUDE.md',
            localSkillStorageId: 'butler',
          },
        ]),
        OC_REMOTE_POOL_V4_ENABLED: '1',
      }),
    })
    assert.equal(reg.get('account_pool_delegate_overflow_mode'), 'rate-only')
    assert.equal(reg.get('box_egress_capacity_profile'), 'default', 'invalid enum env is ignored')
    assert.deepEqual(reg.get('plugin_catalog_allowlist'), ['github', 'weibo'])
    assert.equal((reg.get('identity_agent_aliases_json') as unknown[]).length, 1)
    assert.deepEqual(reg.get('remote_pool_v4_enabled'), { enabled: true, allowedUids: [] })
    assert.equal(reg.projectL2ForContainer({ uid: '5', role: 'user' }).runtime.OC_REMOTE_POOL_V4_ENABLED, true)
  })

  test('new env / path keys are known to the config gate', () => {
    for (const k of ['OC_DEVELOPER_API_PUBLIC', 'OC_STATE_DIR', 'OC_LOG_DIR', 'OC_RUN_DIR', 'OC_REMOTE_POOL_V4_ENABLED']) {
      assert.ok(KNOWN_ENV_KEYS.has(k), k)
    }
  })

  test('resolveConfigWithLegacy: explicit config > legacy > spec default', () => {
    assert.equal(resolveConfigWithLegacy<boolean>('changelog_include_preview', () => true), true)
    assert.equal(resolveConfigWithLegacy<boolean>('changelog_include_preview', () => undefined), false)
    setDb({ changelog_include_preview: false })
    assert.equal(resolveConfigWithLegacy<boolean>('changelog_include_preview', () => true), false)
    assert.equal(
      resolveConfigWithLegacy<boolean>('changelog_include_preview', () => false, {
        env: { OC_CHANGELOG_INCLUDE_PREVIEW: '1' },
      }),
      true,
      'injected env is parsed from that env only',
    )
  })
})

describe('OCV5-1166 U5 C-class consumers', () => {
  test('scheduler keys override flavor-derived defaults', () => {
    const base = { runtimeChannel: 'v5', env: {} as NodeJS.ProcessEnv }
    assert.equal(shouldStartCommercialScheduler('tutorialModeration', { ...base, flavorIdentity: selfhost }), false)
    assert.equal(shouldStartCommercialScheduler('tutorialModeration', { ...base, flavorIdentity: commercial }), true)
    // explicit enable on a selfhost-flavored instance
    assert.equal(
      shouldStartCommercialScheduler('tutorialModeration', {
        ...base,
        flavorIdentity: selfhost,
        env: { OC_SCHEDULER_TUTORIAL_MODERATION_ENABLED: '1' },
      }),
      true,
    )
    // explicit disable on a commercial instance, via DB (process env path)
    setDb({ scheduler_marketplace_ai_review_enabled: false })
    assert.equal(
      shouldStartConfiguredScheduler('marketplaceAiReview', {
        runtimeChannel: 'v5',
        flavorIdentity: commercial,
      }),
      false,
    )
    setDb({ scheduler_tutorial_moderation_enabled: true })
    assert.equal(
      shouldStartConfiguredScheduler('tutorialModeration', { runtimeChannel: 'v5', flavorIdentity: selfhost }),
      true,
      'DB override enables a scheduler on a selfhost-flavored instance',
    )
    setDb({})
    // pending-orders: selfhost follows payment unless explicitly enabled
    assert.equal(
      shouldStartCommercialScheduler('pendingOrdersExpirer', { ...base, flavorIdentity: selfhost, paymentEnabled: true }),
      true,
    )
    assert.equal(
      shouldStartCommercialScheduler('pendingOrdersExpirer', {
        ...base,
        flavorIdentity: selfhost,
        env: { OC_SCHEDULER_PENDING_ORDERS_EXPIRER_ENABLED: '0' },
        paymentEnabled: true,
      }),
      false,
    )
    // channel / kill-switch vetoes remain
    assert.equal(
      shouldStartCommercialScheduler('tutorialModeration', { ...base, flavorIdentity: commercial, runtimeChannel: 'v3' }),
      false,
    )
  })

  test('every MultiTenantCommercialScheduler in SCHEDULER_CONFIG_KEYS is registered and boots cleanly', () => {
    const reg = createDefaultConfigRegistry({ envProvider: () => ({}) })
    const entries = Object.entries(SCHEDULER_CONFIG_KEYS) as Array<
      [MultiTenantCommercialScheduler, string]
    >
    assert.ok(entries.length >= 4)

    for (const [scheduler, configKey] of entries) {
      const spec = reg.getSpec(configKey)
      assert.ok(
        spec,
        `SCHEDULER_CONFIG_KEYS.${scheduler} -> ${configKey} must be registered in ConfigRegistry`,
      )
      assert.equal(spec.tier, 'L1')
      assert.equal(spec.riskTier, 'T1')
      assert.ok(
        spec.envKey && KNOWN_ENV_KEYS.has(spec.envKey),
        `${configKey} envKey must be in KNOWN_ENV_KEYS`,
      )

      setDb({})
      assert.equal(
        typeof shouldStartConfiguredScheduler(scheduler, {
          runtimeChannel: 'v5',
          flavorIdentity: selfhost,
          paymentEnabled: true,
        }),
        'boolean',
      )
      assert.equal(
        shouldStartConfiguredScheduler(scheduler, {
          runtimeChannel: 'v5',
          flavorIdentity: commercial,
          paymentEnabled: true,
        }),
        true,
      )

      setDb({ [configKey]: false })
      assert.equal(
        shouldStartConfiguredScheduler(scheduler, {
          runtimeChannel: 'v5',
          flavorIdentity: commercial,
          paymentEnabled: true,
        }),
        false,
        `${configKey}=false must disable ${scheduler}`,
      )

      setDb({ [configKey]: true })
      assert.equal(
        shouldStartConfiguredScheduler(scheduler, {
          runtimeChannel: 'v5',
          flavorIdentity: selfhost,
          paymentEnabled: false,
        }),
        true,
        `${configKey}=true must enable ${scheduler} on selfhost`,
      )
    }
    setDb({})
  })

  test('developer_api_public: config wins, legacy flavor flag is unset-default only', () => {
    assert.equal(isDeveloperApiPublic({ env: {} }), false)
    assert.equal(isDeveloperApiPublic({ isSelfhost: true, env: {} }), true)
    setRuntimeDeveloperApiFlavor(true)
    assert.equal(isDeveloperApiPublic({ env: {} }), true)
    assert.equal(isDeveloperApiPublic({ env: { OC_DEVELOPER_API_PUBLIC: 'off' } }), false)
    setDb({ developer_api_public: false })
    assert.equal(isDeveloperApiPublic({ isSelfhost: true }), false, 'DB override beats legacy flavor')
    setDb({ developer_api_public: true })
    assert.equal(isDeveloperApiPublic(), true)
  })

  test('account_pool_delegate_overflow_mode: config wins over verified-flavor default', () => {
    assert.equal(antigravityAdmissionLimits(false), 'soft')
    assert.equal(antigravityAdmissionLimits(true), 'strict')
    configureAffinitySettings(null, true)
    assert.equal(antigravityAdmissionLimits(true), 'rate-only')
    setDb({ account_pool_delegate_overflow_mode: 'strict' })
    assert.equal(antigravityAdmissionLimits(true), 'strict')
    setDb({ account_pool_delegate_overflow_mode: 'rate-only' })
    configureAffinitySettings(null, false)
    assert.equal(antigravityAdmissionLimits(true), 'rate-only')
  })

  test('remote_pool_v4 gate: legacy default until configured, then per-UID policy', () => {
    assert.equal(resolveRemotePoolV4Gate(true), true)
    assert.equal(resolveRemotePoolV4Gate(false), false)
    setDb({ remote_pool_v4_enabled: { enabled: true, allowedUids: ['7'] } })
    assert.equal(resolveRemotePoolV4Gate(false), true)
    assert.equal(resolveRemotePoolV4Gate(false, { uid: 7 }), true)
    assert.equal(resolveRemotePoolV4Gate(true, { uid: 8 }), false)
    setDb({ remote_pool_v4_enabled: { enabled: false, allowedUids: [] } })
    assert.equal(resolveRemotePoolV4Gate(true), false)
  })

  test('legacy retirement mode: injected default replaces the selfhost bit', () => {
    assert.equal(parseLegacyRetirementMode(undefined), 'force_off')
    assert.equal(parseLegacyRetirementMode(undefined, 'auto'), 'auto')
    assert.equal(parseLegacyRetirementMode('0', 'auto'), 'force_off')
    assert.equal(parseLegacyRetirementMode('1', 'force_off'), 'force_on')
    assert.equal(parseLegacyRetirementMode('', true), 'auto', 'boolean compat')
  })

  test('box_egress_capacity_profile selects the capacity baseline', () => {
    assert.equal(resolveBoxCapacityPolicy({}).maxRunsPerAccount, 1)
    assert.equal(resolveBoxCapacityPolicy({ OC_BOX_EGRESS_CAPACITY_PROFILE: 'high-concurrency' }).maxRunsPerAccount, 10)
    assert.equal(resolveBoxCapacityPolicy({ SELFHOST_CURSOR_EGRESS: '1' }).maxRunsPerAccount, 10, 'legacy flag')
    assert.equal(
      resolveBoxCapacityPolicy({ SELFHOST_CURSOR_EGRESS: '1', OC_BOX_EGRESS_CAPACITY_PROFILE: 'default' }).maxRunsPerAccount,
      1,
      'explicit profile beats legacy flag',
    )
  })

  test('service_restart_auto_continue: config wins; selfhost legacy default preserved', () => {
    const env = {} as NodeJS.ProcessEnv
    assert.equal(resolveConfirmedContainerRebuildAutoResumeEnabled(selfhost, 'v5', env), true)
    assert.equal(
      resolveConfirmedContainerRebuildAutoResumeEnabled(selfhost, 'v5', { OC_SELFHOST_CONTAINER_REBUILD_AUTO_RESUME: '0' }),
      false,
    )
    assert.equal(resolveConfirmedContainerRebuildAutoResumeEnabled(commercial, 'v5', env), false)
    assert.equal(
      resolveConfirmedContainerRebuildAutoResumeEnabled(commercial, 'v5', { OC_SERVICE_RESTART_AUTO_CONTINUE: '1' }),
      true,
    )
    assert.equal(
      resolveConfirmedContainerRebuildAutoResumeEnabled(selfhost, 'v5', { OC_SERVICE_RESTART_AUTO_CONTINUE: '0' }),
      false,
    )
    assert.equal(resolveConfirmedContainerRebuildAutoResumeEnabled(selfhost, 'v3', env), false)
  })

  test('instance paths keep legacy defaults and honor L0 env overrides', () => {
    assert.equal(instanceStatePath('x', {}), `${DEFAULT_INSTANCE_STATE_DIR}/x`)
    assert.equal(instanceLogPath('x', {}), `${DEFAULT_INSTANCE_LOG_DIR}/x`)
    assert.equal(instanceRunPath('x', {}), `${DEFAULT_INSTANCE_RUN_DIR}/x`)
    assert.equal(instanceStatePath('x', { OC_STATE_DIR: '/data/oc/' }), '/data/oc/x')
    assert.equal(instanceLogPath('x', { OC_LOG_DIR: '/data/log' }), '/data/log/x')
    assert.equal(instanceRunPath('x', { OC_RUN_DIR: '/tmp/run' }), '/tmp/run/x')
    assert.equal(instanceStatePath('x', { OC_STATE_DIR: 'relative' }), `${DEFAULT_INSTANCE_STATE_DIR}/x`)
  })
})
