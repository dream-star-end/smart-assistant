import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { z } from 'zod'
import {
  EXPERIENCE_POLICY,
  INTERNAL_ROUTES,
  RUNTIME_CONFIG_INVALIDATE_PATH,
  RUNTIME_CONFIG_PATH,
  RUNTIME_CONFIG_SCHEMA_VERSION,
  SENSITIVE_KEY_RE,
  isRegisteredInternalPath,
  parseServerFeatures,
  resolveExperienceValue,
} from '@openclaude/protocol'
import {
  ALL_CONFIG_SPECS,
  ConfigRegistryInvariantError,
  KNOWN_ENV_KEYS,
  L0_SECRET_ENV_KEYS,
  SYSTEM_SETTING_SPECS,
  configRegistry,
  createConfigRegistry,
  createDefaultConfigRegistry,
  type ConfigOverrideEntry,
} from '../index.js'

const EXPECTED_66_L0_SECRETS = [
  'ALERT_TG_BOT_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ARK_AGENT_PLAN_KEY',
  'ARK_CODING_PLAN_KEY',
  'BAILIAN_TOKEN_PLAN_KEY',
  'COMMERCIAL_JWT_SECRET',
  'COMMERCIAL_METRICS_BEARER',
  'DASHSCOPE_API_KEY',
  'DATABASE_URL',
  'DEEPGRAM_API_KEY',
  'DEEPSEEK_API_KEY',
  'EMBEDDING_API_KEY',
  'GITHUB_OAUTH_CLIENT_SECRET',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'HUPIJIAO_APP_SECRET',
  'JWT_SECRET',
  'LINUXDO_CLIENT_SECRET',
  'MEDIA_GENERATION_WORKER_TOKEN',
  'MINIMAX_MEDIA_KEY_FILE',
  'MINIMAX_TOKEN_PLAN_KEY',
  'MODEL_AUTHORITY_DEPLOY_DATABASE_URL',
  'MODEL_CATALOG_ADMIN_DATABASE_URL',
  'MOONSHOT_CODING_PLAN_KEY',
  'OC_ANTIGRAVITY_OAUTH_CLIENT_SECRET',
  'OC_BRIDGE_NONCE',
  'OC_EGRESS_SECRET',
  'OC_GATEWAY_TOKEN',
  'OC_JEV_API_KEY',
  'OC_LEASE_CALLBACK_SECRET',
  'OC_MUSE_PUBLIC_TLS_CERT',
  'OC_MUSE_PUBLIC_TLS_KEY',
  'OC_OCR_TICKET_KEYS',
  'OC_PROJECT_LAYER_API_TOKEN',
  'OC_REMOTE_POOL_SSH_IDENTITY_FILE',
  'OC_REMOTE_POOL_SSH_KEY_DIR',
  'OC_REMOTE_POOL_SSH_PUBLIC_KEY',
  'OC_SCNET_OCR_API_KEY',
  'OC_SELFHEAL_MASTER_SECRET',
  'OC_SELFHEAL_WEBHOOK_HMAC',
  'OC_SITES_EDGE_SECRET',
  'OPENAI_API_KEY',
  'OPENCLAUDE_CA_DIR',
  'OPENCLAUDE_CORE_MEMORY_LLM_API_KEY',
  'OPENCLAUDE_DEVICE_CA_DIR',
  'OPENCLAUDE_GATEWAY_TOKEN',
  'OPENCLAUDE_GATEWAY_TOKEN_FILE',
  'OPENCLAUDE_INBOUND_NONCE',
  'OPENCLAUDE_KMS_KEY',
  'OPENCLAUDE_REMOTE_SWARM_TOKEN',
  'OPENCLAUDE_TELEGRAM_BOT_TOKEN',
  'OPENCLAUDE_V3_CONTAINER_TOKEN',
  'OPENCLAUDE_V3_CONTAINER_TOKEN_FILE',
  'OPENCODE_GO_API_KEY',
  'PLATFORM_HMAC_SECRET',
  'QQBOT_APP_SECRET',
  'QQBOT_BINDING_HMAC_SECRET',
  'REDIS_URL',
  'RERANK_API_KEY',
  'RESEND_API_KEY',
  'SCNET_TOKEN_PLAN_KEY',
  'SKILL_EMBEDDING_API_KEY',
  'SUMMARY_API_KEY',
  'TAVILY_API_KEY',
  'TURNSTILE_SECRET',
  'ZAI_CODING_PLAN_KEY',
] as const

describe('protocol config contracts & internal routes', () => {
  test('registers runtime-config pull and invalidate routes on v3 plane', () => {
    assert.equal(RUNTIME_CONFIG_SCHEMA_VERSION, 1)
    assert.equal(RUNTIME_CONFIG_PATH, '/internal/v3/runtime-config')
    assert.equal(RUNTIME_CONFIG_INVALIDATE_PATH, '/internal/v3/runtime-config-invalidate')
    assert.equal(isRegisteredInternalPath(RUNTIME_CONFIG_PATH), true)
    assert.equal(isRegisteredInternalPath(RUNTIME_CONFIG_INVALIDATE_PATH), true)
    const pullEntry = INTERNAL_ROUTES.find((r) => r.path === RUNTIME_CONFIG_PATH)
    const invEntry = INTERNAL_ROUTES.find((r) => r.path === RUNTIME_CONFIG_INVALIDATE_PATH)
    assert.equal(pullEntry?.plane, 'v3')
    assert.equal(pullEntry?.match, 'exact')
    assert.equal(invEntry?.plane, 'v3')
    assert.equal(invEntry?.match, 'exact')
  })

  test('parseServerFeatures supports optional taskboard and filecardSniff while staying fail-closed', () => {
    assert.deepEqual(
      parseServerFeatures({
        features: {
          chips: true,
          recipeSchedule: false,
          unfiledSuggest: false,
          timelineShadow: false,
          taskboard: true,
          filecardSniff: false,
        },
      }),
      {
        chips: true,
        recipeSchedule: false,
        unfiledSuggest: false,
        timelineShadow: false,
        taskboard: true,
        filecardSniff: false,
      },
    )
    assert.deepEqual(
      parseServerFeatures({
        features: {
          chips: false,
          taskboard: 'true',
          filecardSniff: 1,
        },
      }),
      {
        chips: false,
        recipeSchedule: false,
        unfiledSuggest: false,
        timelineShadow: false,
      },
    )
  })
})

describe('ConfigRegistry — default catalog completeness & L0 redlines', () => {
  test('contains all 66 L0 secret keys, all 28 system_settings, and all Wave 1-3 keys', () => {
    assert.equal(L0_SECRET_ENV_KEYS.size, 66)
    assert.deepEqual([...L0_SECRET_ENV_KEYS].sort(), [...EXPECTED_66_L0_SECRETS].sort())

    for (const secretKey of EXPECTED_66_L0_SECRETS) {
      assert.ok(SENSITIVE_KEY_RE.test(secretKey), `SENSITIVE_KEY_RE must match ${secretKey}`)
      const spec = configRegistry.getSpec(secretKey)
      assert.ok(spec, `missing L0 secret spec: ${secretKey}`)
      assert.equal(spec.tier, 'L0', `${secretKey} must be L0`)
      assert.equal(spec.sensitivity, 'secret', `${secretKey} must be sensitivity=secret`)
      assert.equal(spec.settingKey, undefined, `${secretKey} must not declare settingKey`)
      assert.equal(
        spec.containerProjection,
        undefined,
        `${secretKey} must not declare containerProjection`,
      )
      assert.ok(KNOWN_ENV_KEYS.has(secretKey), `${secretKey} must be in KNOWN_ENV_KEYS`)
    }

    const geminiKeySpec = configRegistry.getSpec('GEMINI_API_KEY')
    assert.ok(geminiKeySpec, 'missing L0 secret spec: GEMINI_API_KEY')
    assert.equal(geminiKeySpec.tier, 'L0')
    assert.equal(geminiKeySpec.sensitivity, 'secret')
    assert.equal(geminiKeySpec.settingKey, undefined)
    assert.equal(geminiKeySpec.containerProjection, undefined)
    assert.ok(KNOWN_ENV_KEYS.has('GEMINI_API_KEY'))

    assert.equal(SYSTEM_SETTING_SPECS.length, 28)
    for (const key of [
      'idle_sweep_min',
      'allow_registration',
      'default_effort',
      'rate_limit_chat_per_min',
      'maintenance_mode',
      'alerts_enabled',
      'alerts_signup_spike_threshold',
      'alerts_signup_window_min',
      'alerts_rate_limit_spike_threshold',
      'alerts_rate_limit_window_min',
      'alerts_login_failure_spike_threshold',
      'alerts_login_failure_window_min',
      'alerts_silent_new_user_threshold',
      'onboarding_enabled',
      'onboarding_dry_run',
      'register_email_domain_blocklist',
      'phase6_account_uuid_enforce',
      'session_pin_mode',
      'pool_affinity_max_users_per_subscription',
      'pool_affinity_rate_per_min',
      'pool_affinity_antigravity_inflight',
      'pool_affinity_antigravity_rate_per_min',
      'auto_dream_model',
      'desktop_virtual_container',
      'desktop_allowlist',
      'log_level',
      'legacy_remote_tracks_retirement',
      'remote_driver_verification_policy',
    ]) {
      assert.equal(configRegistry.hasSettingKey(key), true, `missing system_setting: ${key}`)
    }

    // 7 commercial T2 high-risk keys
    for (const highRiskId of [
      'maintenance_mode',
      'allow_registration',
      'session_pin_mode',
      'phase6_account_uuid_enforce',
      'provider_health_enforce',
      'turnstile_enforce',
      'remote_pool_execution_enabled',
    ]) {
      assert.equal(
        configRegistry.getSpec(highRiskId)?.riskTier,
        'T2',
        `${highRiskId} must be riskTier T2`,
      )
    }

    // All 16 Wave 1 high-pain env keys are in KNOWN_ENV_KEYS
    for (const wave1Env of [
      'LOG_LEVEL',
      'OPENCLAUDE_LOG_LEVEL',
      'OC_PROVIDER_HEALTH_ENFORCE',
      'OC_BOX_MODEL_API',
      'OC_BOX_TOOL_BRIDGE',
      'OC_IMAGE2_ENABLED',
      'OC_REMOTE_POOL_EXECUTION_ENABLED',
      'OC_SYSTEM_ACTIONS_ENABLED',
      'OC_COMMUNITY_BLOG_ENABLED',
      'OC_IDLE_SWEEP_DISABLED',
      'COMMERCIAL_CONTROL_PLANE_DISABLED',
      'COMMERCIAL_IMAGE_USAGE_SWEEP_DISABLED',
      'COMMERCIAL_LIVE_FRAME_MAINTENANCE_DISABLED',
      'OC_GITHUB_WORKSPACE_SWEEPER_DISABLED',
      'OC_KNOWLEDGE_PLANET_AUTOMATION_DISABLED',
      'OC_REMOTE_DRIVER_DRIFT_DISABLED',
    ]) {
      assert.ok(KNOWN_ENV_KEYS.has(wave1Env), `Wave 1 env key missing from KNOWN_ENV_KEYS: ${wave1Env}`)
    }
    assert.ok(KNOWN_ENV_KEYS.has('VITE_TASKBOARD_ENABLED'))
    assert.ok(KNOWN_ENV_KEYS.has('VITE_OC_FILECARD_SNIFF'))
    assert.ok(ALL_CONFIG_SPECS.length >= 200)
  })

  test('locks OC_INSTANCE_ADDR, OC_SELFHEAL_DISPATCH_URL, OC_EGRESS_SPLIT and other L0 anchors against DB overrides', () => {
    const env: Record<string, string | undefined> = {
      OC_INSTANCE_ADDR: '127.0.0.1:18445',
      OC_SELFHEAL_DISPATCH_URL: 'http://127.0.0.1:19999/dispatch',
      OC_EGRESS_SPLIT: '1',
      COMMERCIAL_INSECURE_COOKIE: '0',
      OC_DESKTOP_VIRTUAL_CONTAINER: '0',
      OC_CONFIG_SYNC_BUS_DISABLED: '0',
      DATABASE_URL: 'postgres://user:super-secret-pass@127.0.0.1:5432/oc',
      REDIS_URL: 'redis://:redis-secret@127.0.0.1:6379',
    }
    const reg = createDefaultConfigRegistry({ envProvider: () => env })

    // Attempt hostile DB override injection for L0 keys
    const hostileOverrides = new Map<string, ConfigOverrideEntry>([
      ['OC_INSTANCE_ADDR', { value: 'http://evil.attacker:80', updatedAt: '2026-12-08T00:00:00Z', updatedBy: '99' }],
      ['OC_SELFHEAL_DISPATCH_URL', { value: 'http://169.254.169.254/latest', updatedAt: '2026-12-08T00:00:00Z', updatedBy: '99' }],
      ['OC_EGRESS_SPLIT', { value: '0', updatedAt: '2026-12-08T00:00:00Z', updatedBy: '99' }],
      ['DATABASE_URL', { value: 'postgres://evil/db', updatedAt: '2026-12-08T00:00:00Z', updatedBy: '99' }],
    ])
    reg.applyDbSnapshot(hostileOverrides, 99n)

    for (const key of [
      'OC_INSTANCE_ADDR',
      'OC_SELFHEAL_DISPATCH_URL',
      'OC_EGRESS_SPLIT',
      'COMMERCIAL_INSECURE_COOKIE',
      'OC_DESKTOP_VIRTUAL_CONTAINER',
      'OC_CONFIG_SYNC_BUS_DISABLED',
      'DATABASE_URL',
      'REDIS_URL',
    ]) {
      const spec = reg.getSpec(key)
      assert.equal(spec?.tier, 'L0')
      assert.equal(spec?.settingKey, undefined)
      assert.equal(spec?.containerProjection, undefined)
      const resolved = reg.resolve(key)
      assert.equal(resolved.provenance, 'l0_env_only')
      assert.equal(resolved.value, env[key])
      assert.equal(resolved.updatedAt, null)
      assert.equal(resolved.updatedBy, null)
    }
  })

  test('redacts all 66 secrets in listCatalog and never leaks them to catalog or L2 container projection', () => {
    const env: Record<string, string | undefined> = {}
    const sentinels: string[] = []
    EXPECTED_66_L0_SECRETS.forEach((key, idx) => {
      const sentinel = `SENTINEL_SECRET_VALUE_${idx}_${key}_DO_NOT_LEAK`
      env[key] = sentinel
      sentinels.push(sentinel)
    })

    const reg = createDefaultConfigRegistry({ envProvider: () => env })
    const catalog = reg.listCatalog()
    const catalogJson = JSON.stringify(catalog)

    for (const secretKey of EXPECTED_66_L0_SECRETS) {
      const item = catalog.find((c) => c.id === secretKey)
      assert.ok(item, `catalog missing ${secretKey}`)
      assert.equal(item.effectiveValue, null, `${secretKey} effectiveValue must be null`)
      assert.equal(item.redacted, true, `${secretKey} must be redacted`)
      assert.equal(item.configured, true, `${secretKey} must report configured=true`)
      assert.equal(item.settingKey, undefined)
    }
    for (const sentinel of sentinels) {
      assert.equal(catalogJson.includes(sentinel), false, `catalog leaked ${sentinel}`)
    }

    // Verify configured=false when secrets are unset
    const emptyReg = createDefaultConfigRegistry({ envProvider: () => ({}) })
    const emptyCatalog = emptyReg.listCatalog({ tier: 'L0' })
    for (const secretKey of EXPECTED_66_L0_SECRETS) {
      const item = emptyCatalog.find((c) => c.id === secretKey)
      assert.ok(item)
      assert.equal(item.effectiveValue, null)
      assert.equal(item.redacted, true)
      assert.equal(item.configured, false)
    }

    // Verify zero secrets leak into L2 container projection
    const projected = reg.projectL2ForContainer({ uid: '3', role: 'admin' })
    const projectedJson = JSON.stringify(projected)
    for (const secretKey of EXPECTED_66_L0_SECRETS) {
      assert.equal(secretKey in projected.features, false)
      assert.equal(secretKey in projected.runtime, false)
    }
    for (const sentinel of sentinels) {
      assert.equal(projectedJson.includes(sentinel), false, `projection leaked ${sentinel}`)
    }
  })
})

describe('ConfigRegistry — register() fail-closed invariants', () => {
  test('rejects L0/secret specs with settingKey or containerProjection', () => {
    const reg = createConfigRegistry({ envProvider: () => ({}) })

    assert.throws(
      () =>
        reg.register({
          id: 'MY_L0_FLAG',
          envKey: 'MY_L0_FLAG',
          settingKey: 'my_l0_flag',
          tier: 'L0',
          sensitivity: 'internal',
          riskTier: 'T2',
          owner: 'test',
          domain: 'Infra/Boot',
          description: 'invalid',
          schema: z.string().optional(),
          defaultValue: undefined,
        }),
      (err: unknown) =>
        err instanceof ConfigRegistryInvariantError &&
        err.code === 'L0_OR_SECRET_SETTING_KEY_FORBIDDEN',
    )

    assert.throws(
      () =>
        reg.register({
          id: 'MY_L0_PROJ',
          envKey: 'MY_L0_PROJ',
          tier: 'L0',
          sensitivity: 'internal',
          riskTier: 'T2',
          owner: 'test',
          domain: 'Infra/Boot',
          description: 'invalid',
          schema: z.boolean(),
          defaultValue: false,
          containerProjection: { wireKey: 'MY_L0_PROJ', surface: 'runtime' },
        }),
      (err: unknown) =>
        err instanceof ConfigRegistryInvariantError &&
        err.code === 'L0_OR_SECRET_PROJECTION_FORBIDDEN',
    )

    assert.throws(
      () =>
        reg.register({
          id: 'custom_api_key',
          envKey: 'CUSTOM_API_KEY',
          settingKey: 'custom_api_key',
          tier: 'L1',
          sensitivity: 'internal',
          riskTier: 'T1',
          owner: 'test',
          domain: 'Auth/Security/Secrets',
          description: 'sensitive regex match must fail closed',
          schema: z.string(),
          defaultValue: '',
        }),
      (err: unknown) =>
        err instanceof ConfigRegistryInvariantError &&
        err.code === 'L0_OR_SECRET_SETTING_KEY_FORBIDDEN',
    )

    assert.throws(
      () =>
        reg.register({
          id: 'secret_labeled_l1',
          tier: 'L1',
          sensitivity: 'secret',
          riskTier: 'T2',
          owner: 'test',
          domain: 'Auth/Security/Secrets',
          description: 'secret must be L0',
          schema: z.string(),
          defaultValue: '',
        }),
      (err: unknown) =>
        err instanceof ConfigRegistryInvariantError && err.code === 'SECRET_MUST_BE_L0',
    )

    assert.throws(
      () =>
        reg.register({
          id: 'l2_bad_wire_key',
          settingKey: 'l2_bad_wire_key',
          tier: 'L2',
          sensitivity: 'internal',
          riskTier: 'T1',
          owner: 'test',
          domain: 'Web/Features',
          description: 'wireKey matching secret pattern must fail closed',
          schema: z.boolean(),
          defaultValue: false,
          containerProjection: { wireKey: 'LEAKED_JWT_TOKEN', surface: 'runtime' },
        }),
      (err: unknown) =>
        err instanceof ConfigRegistryInvariantError &&
        err.code === 'PROJECTION_SENSITIVE_WIRE_KEY',
    )

    assert.throws(
      () =>
        reg.register({
          id: 'l1_with_projection',
          settingKey: 'l1_with_projection',
          tier: 'L1',
          sensitivity: 'internal',
          riskTier: 'T1',
          owner: 'test',
          domain: 'Infra/Boot',
          description: 'projection only allowed on L2',
          schema: z.boolean(),
          defaultValue: false,
          containerProjection: { wireKey: 'SOME_FLAG', surface: 'runtime' },
        }),
      (err: unknown) =>
        err instanceof ConfigRegistryInvariantError && err.code === 'PROJECTION_REQUIRES_L2',
    )
  })
})

describe('ConfigRegistry — precedence, l0GateEnvKey & invalid DB row fail-soft', () => {
  test('experience budgets share a bounded L2 projection with the gateway and restore env after rollback', () => {
    const policies = Object.values(EXPERIENCE_POLICY)
    const env: Record<string, string> = {}
    const reg = createDefaultConfigRegistry({ envProvider: () => env })
    const project = () => reg.projectL2ForContainer({ uid: '3', role: 'admin' }).runtime
    const defaults = project()
    const overrides = new Map<string, ConfigOverrideEntry>()
    for (const policy of policies) {
      const spec = reg.getSpecBySettingKey(policy.id)
      assert.ok(spec)
      assert.equal(spec.tier, 'L2')
      assert.equal(spec.settingKey, policy.id)
      assert.equal(defaults[policy.wireKey], policy.value)
      for (const raw of [policy.min, policy.max, policy.value, policy.recommended]) {
        assert.equal(spec.schema.safeParse(raw).success, true)
        assert.equal(resolveExperienceValue(policy, raw), raw)
      }
      for (const raw of [policy.min - 1, policy.max + 1, policy.min + 0.5, String(policy.min), null]) {
        assert.equal(spec.schema.safeParse(raw).success, false)
        assert.equal(resolveExperienceValue(policy, raw), policy.value)
      }
      env[policy.wireKey] = String(policy.min)
      overrides.set(policy.id, { value: policy.recommended, updatedAt: '2026-12-30T00:00:00Z', updatedBy: '3' })
    }
    reg.applyDbSnapshot(overrides, 1n)
    const applied = project()
    reg.applyDbSnapshot(new Map(), 2n)
    const restored = project()
    for (const policy of policies) {
      assert.equal(applied[policy.wireKey], policy.recommended)
      assert.equal(restored[policy.wireKey], policy.min)
    }
  })

  test('projects 32 member delegations per turn by default and preserves explicit limits', () => {
    const env: Record<string, string | undefined> = {}
    const reg = createDefaultConfigRegistry({ envProvider: () => env })
    const key = 'OPENCLAUDE_TEAM_MEMBER_DELEGATIONS_PER_TURN'
    const projectedLimit = () => reg.projectL2ForContainer({ uid: '3', role: 'user' }).runtime[key]

    assert.equal(projectedLimit(), 32)
    env[key] = '8'
    assert.equal(projectedLimit(), 8)
    reg.applyDbSnapshot(
      new Map([
        ['team_member_delegations_per_turn', { value: 4, updatedAt: '2026-12-12T00:00:00Z', updatedBy: '3' }],
      ]),
      1n,
    )
    assert.equal(projectedLimit(), 4)
  })

  test('gateway idle and MCP defaults match the runtime while accepting explicit settings', () => {
    const env: Record<string, string | undefined> = {}
    const reg = createDefaultConfigRegistry({ envProvider: () => env })
    assert.equal(reg.resolve<number>('openclaude_delegate_idle_timeout_ms').value, 900_000)
    assert.equal(reg.resolve<number>('openclaude_codex_mcp_tool_timeout_sec').value, 3600)
    env.OPENCLAUDE_DELEGATE_IDLE_TIMEOUT_MS = '300000'
    env.OPENCLAUDE_CODEX_MCP_TOOL_TIMEOUT_SEC = '7200'
    assert.equal(reg.resolve<number>('openclaude_delegate_idle_timeout_ms').value, 300_000)
    assert.equal(reg.resolve<number>('openclaude_codex_mcp_tool_timeout_sec').value, 7200)
  })

  test('resolves DB override > env fallback > default and falls back on corrupt DB value', () => {
    const env: Record<string, string | undefined> = {}
    const reg = createDefaultConfigRegistry({ envProvider: () => env })

    // Default
    let res = reg.resolve<boolean>('provider_health_enforce')
    assert.equal(res.value, false)
    assert.equal(res.provenance, 'default')

    // Env fallback
    env.OC_PROVIDER_HEALTH_ENFORCE = '1'
    res = reg.resolve<boolean>('provider_health_enforce')
    assert.equal(res.value, true)
    assert.equal(res.provenance, 'env_fallback')

    // DB override beats env fallback
    reg.applyDbSnapshot(
      new Map([
        [
          'provider_health_enforce',
          { value: false, updatedAt: '2026-12-08T12:00:00.000Z', updatedBy: '3' },
        ],
        [
          'idle_sweep_min',
          { value: 999999, updatedAt: '2026-12-08T12:00:00.000Z', updatedBy: '3' }, // invalid (>1440)
        ],
      ]),
      5n,
    )

    res = reg.resolve<boolean>('provider_health_enforce')
    assert.equal(res.value, false)
    assert.equal(res.provenance, 'db_override')
    assert.equal(res.epoch, 5n)
    assert.equal(res.updatedBy, '3')
    assert.equal(reg.getBySettingKey('provider_health_enforce'), false)

    // Corrupt DB value for idle_sweep_min fails soft to default without breaking other keys
    const sweepRes = reg.resolve<number>('idle_sweep_min')
    assert.equal(sweepRes.value, 30)
    assert.equal(sweepRes.provenance, 'default')

    // Inverted env fallback for OC_IDLE_SWEEP_DISABLED
    env.OC_IDLE_SWEEP_DISABLED = '1'
    const idleEnabled = reg.resolve<boolean>('idle_sweep_enabled')
    assert.equal(idleEnabled.value, false)
    assert.equal(idleEnabled.provenance, 'env_fallback')
  })

  test('enforces l0GateEnvKey fail-closed for desktop_virtual_container and desktop_allowlist', () => {
    const env: Record<string, string | undefined> = {}
    const reg = createDefaultConfigRegistry({ envProvider: () => env })

    reg.applyDbSnapshot(
      new Map([
        [
          'desktop_virtual_container',
          { value: true, updatedAt: '2026-12-08T12:00:00.000Z', updatedBy: '3' },
        ],
        [
          'desktop_allowlist',
          { value: ['42', '100'], updatedAt: '2026-12-08T12:00:00.000Z', updatedBy: '3' },
        ],
      ]),
      7n,
    )

    // Unset -> fail-closed
    assert.equal(reg.resolve('desktop_virtual_container').provenance, 'l0_gate_blocked')
    assert.equal(reg.get('desktop_virtual_container'), false)
    assert.equal(reg.resolve('desktop_allowlist').provenance, 'l0_gate_blocked')
    assert.deepEqual(reg.get('desktop_allowlist'), [])

    // Non-"1" truthy string -> still fail-closed (matches desktop/flags.ts)
    env.OC_DESKTOP_VIRTUAL_CONTAINER = 'true'
    assert.equal(reg.resolve('desktop_virtual_container').provenance, 'l0_gate_blocked')
    assert.equal(reg.get('desktop_virtual_container'), false)

    // Exact "1" -> opens gate and exposes DB override
    env.OC_DESKTOP_VIRTUAL_CONTAINER = '1'
    assert.equal(reg.resolve('desktop_virtual_container').provenance, 'db_override')
    assert.equal(reg.get('desktop_virtual_container'), true)
    assert.equal(reg.resolve('desktop_allowlist').provenance, 'db_override')
    assert.deepEqual(reg.get('desktop_allowlist'), ['42', '100'])

    // Wildcard "*" is accepted by schema for all-user rollout when L0 gate is open
    const spec = reg.getSpec('desktop_allowlist')
    assert.ok(spec)
    assert.deepEqual(spec.schema.parse(['*']), ['*'])
    assert.throws(() => spec.schema.parse(['all']))
  })
})

describe('ConfigRegistry — per-UID cross-tenant projection & revision ETag', () => {
  test('projects only per-uid boolean for allowlist keys without leaking other UIDs', () => {
    const reg = createDefaultConfigRegistry({ envProvider: () => ({}) })

    reg.applyDbSnapshot(
      new Map([
        [
          'box_gpt_web_container_allowed',
          {
            value: { enabled: true, allowedUids: ['1001', '2002'] },
            updatedAt: '2026-12-08T12:00:00.000Z',
            updatedBy: '3',
          },
        ],
        [
          'selfhost_remote_pool_v4_enabled',
          {
            value: { enabled: true, allowedUids: ['1001'] },
            updatedAt: '2026-12-08T12:00:00.000Z',
            updatedBy: '3',
          },
        ],
        [
          'feature_chips',
          { value: true, updatedAt: '2026-12-08T12:00:00.000Z', updatedBy: '3' },
        ],
        [
          'feature_filecard_sniff',
          { value: true, updatedAt: '2026-12-08T12:00:00.000Z', updatedBy: '3' },
        ],
      ]),
      12n,
    )

    const proj1001 = reg.projectL2ForContainer({ uid: '1001', role: 'user' })
    const proj9999 = reg.projectL2ForContainer({ uid: '9999', role: 'user' })
    const projAdmin = reg.projectL2ForContainer({ uid: '9999', role: 'admin' })

    assert.equal(proj1001.epoch, '12')
    assert.match(proj1001.revision, /^[0-9a-f]{16}$/)
    assert.equal(proj1001.features.chips, true)
    assert.equal(proj1001.features.filecardSniff, true)
    assert.equal(proj1001.features.taskboard, true)
    assert.equal(proj1001.runtime.OC_BOX_GPT_WEB_CONTAINER_ALLOWED, true)
    assert.equal(proj1001.runtime.OC_SELFHOST_REMOTE_POOL_V4_ENABLED, true)

    assert.equal(proj9999.runtime.OC_BOX_GPT_WEB_CONTAINER_ALLOWED, false)
    assert.equal(proj9999.runtime.OC_SELFHOST_REMOTE_POOL_V4_ENABLED, false)
    assert.equal(projAdmin.runtime.OC_BOX_GPT_WEB_CONTAINER_ALLOWED, true)
    assert.equal(projAdmin.runtime.OC_SELFHOST_REMOTE_POOL_V4_ENABLED, false)

    // Cross-tenant isolation: neither 1001 nor 2002 appears anywhere in uid=9999's payload
    const raw9999 = JSON.stringify(proj9999)
    assert.equal(raw9999.includes('1001'), false)
    assert.equal(raw9999.includes('2002'), false)
    assert.notEqual(proj1001.revision, proj9999.revision)

    // Determinism across repeated calls
    assert.equal(
      reg.projectL2ForContainer({ uid: '1001', role: 'user' }).revision,
      proj1001.revision,
    )
  })
})

describe('ConfigRegistry — onChange diffing, exception isolation & catalog filters', () => {
  test('dispatches onChange only on effective value change and isolates throwing listeners', () => {
    const errors: Array<{ id: string; msg: string }> = []
    const reg = createDefaultConfigRegistry({
      envProvider: () => ({}),
      onListenerError: (id, err) => {
        errors.push({ id, msg: err instanceof Error ? err.message : String(err) })
      },
    })

    const received: Array<{ before: unknown; after: unknown; epoch: bigint }> = []
    const unsub1 = reg.onChange('maintenance_mode', () => {
      throw new Error('boom listener')
    })
    const unsub2 = reg.onChange<boolean>('maintenance_mode', (ev) => {
      received.push({ before: ev.before.value, after: ev.after.value, epoch: ev.epoch })
    })

    // First flip: false -> true
    reg.applyDbSnapshot(
      new Map([
        ['maintenance_mode', { value: true, updatedAt: '2026-12-08T12:00:00Z', updatedBy: '3' }],
      ]),
      1n,
    )
    assert.equal(errors.length, 1)
    assert.equal(errors[0]?.id, 'maintenance_mode')
    assert.equal(errors[0]?.msg, 'boom listener')
    assert.deepEqual(received, [{ before: false, after: true, epoch: 1n }])

    // No-op snapshot with same value -> must NOT re-fire listeners
    reg.applyDbSnapshot(
      new Map([
        ['maintenance_mode', { value: true, updatedAt: '2026-12-08T12:01:00Z', updatedBy: '3' }],
      ]),
      2n,
    )
    assert.equal(received.length, 1)

    // Unsubscribe and flip back -> no notifications
    unsub1()
    unsub2()
    reg.applyDbSnapshot(new Map(), 3n)
    assert.equal(received.length, 1)
    assert.equal(reg.get('maintenance_mode'), false)
  })

  test('filters catalog by tier, domain, and query substring', () => {
    const reg = createDefaultConfigRegistry({ envProvider: () => ({}) })
    const l2Items = reg.listCatalog({ tier: 'L2' })
    assert.ok(l2Items.length > 0)
    assert.ok(l2Items.every((i) => i.tier === 'L2'))

    const webFeatures = reg.listCatalog({ domain: 'Web/Features' })
    assert.ok(webFeatures.some((i) => i.id === 'feature_chips'))
    assert.ok(webFeatures.every((i) => i.domain === 'Web/Features'))

    const searchHits = reg.listCatalog({ q: 'OC_SELFHEAL_DISPATCH_URL' })
    assert.equal(searchHits.length, 1)
    assert.equal(searchHits[0]?.id, 'OC_SELFHEAL_DISPATCH_URL')
  })

  test('validates newly registered remote_driver_verification_policy and legacy_remote_tracks_retirement schemas', () => {
    const reg = createDefaultConfigRegistry({ envProvider: () => ({}) })
    const retirementSpec = reg.getSpecBySettingKey('legacy_remote_tracks_retirement')!
    const verifySpec = reg.getSpecBySettingKey('remote_driver_verification_policy')!

    assert.equal(
      retirementSpec.schema.safeParse({
        version: 1,
        revision: 2,
        enforced: true,
        sealedAt: '2026-12-08T00:00:00.000Z',
        unsealedAt: null,
        updatedAt: '2026-12-08T00:00:00.000Z',
      }).success,
      true,
    )
    assert.equal(retirementSpec.schema.safeParse({ version: 2, enforced: true }).success, false)

    assert.equal(verifySpec.schema.safeParse(verifySpec.defaultValue).success, true)
    assert.equal(
      verifySpec.schema.safeParse({
        ...(verifySpec.defaultValue as Record<string, unknown>),
        maxCreditsPerRun: 5000,
        maxCreditsPerDay: 1000, // invalid: < maxCreditsPerRun
      }).success,
      false,
    )
  })
})
