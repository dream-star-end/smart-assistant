import { isPlatformPresetPaused } from '../marketplace/seedPlatformAgents.js'
import { hashRouteToken } from '../account-pool/groups.js'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { describe, it } from 'node:test'

import { DELEGATE_ENGINE_BILLING_SESSION_KEY_MAX_CHARS } from '@openclaude/protocol'

import {
  UserModelAuthzEpochMismatchError,
  type UserModelAuthz,
} from '../auth/userModelAuthz.js'
import { deriveEngineSessionId } from '../billing/codexFinalizer.js'
import {
  createDelegateEngineBillingRuntime,
  resolveDelegateBillingAttribution,
} from '../billing/delegateEngineBillingRuntime.js'
import {
  CAPABILITY_SCHEMA_VERSION,
  ModelCatalogSnapshot,
  type ModelCatalogEntry,
  type ModelCatalogPricing,
} from '../billing/modelCatalog.js'
import { parseBillingPricing } from '../billing/persistedBillingPricing.js'
import {
  DELEGATE_ENGINE_BILLING_ABANDON_PATH,
  DELEGATE_ENGINE_BILLING_ADMIT_PATH,
  DELEGATE_ENGINE_BILLING_SETTLE_PATH,
} from '../http/internalDelegateEngineBilling.js'
import { InsufficientCreditsError } from '../billing/preCheck.js'
import type { ModelPricing } from '../billing/pricing.js'

/** Live taskboard patrol key (uid3 2026-09, 155 chars). */
const TASKBOARD_SESSION_KEY_155 =
  'agent:stage-triage:taskboard:5bfa0bd1-72de-47a4-b75b-a5a4d75e2eee:852859fa-cf1d-481c-96fd-23f2966b8b5f.stage.feature.0:3057ab8d-4308-46b6-b5f8-09f118294897'

const PRICING: ModelPricing = {
  model_id: 'gpt-5.6-sol',
  display_name: 'GPT 5.6 Sol',
  input_per_mtok: 1000n,
  output_per_mtok: 5000n,
  cache_read_per_mtok: 100n,
  cache_write_per_mtok: 500n,
  multiplier: '1.000',
  enabled: true,
  sort_order: 0,
  visibility: 'public',
  extra_system_prompt: null,
  default_effort: null,
  updated_at: new Date(0),
}

const CACHE_DECOY: ModelPricing = {
  ...PRICING,
  model_id: 'decoy',
  input_per_mtok: 999_999n,
  output_per_mtok: 999_999n,
  multiplier: '9.000',
}

const IDENTITY = { userId: 42, containerId: 7 }
const REQUEST_ID = 'ab'.repeat(16)
const SECURITY_EPOCH = 7n
const GROK_ROUTE_TOKEN = 'f'.repeat(64)

const CAPABILITY = {
  supportsVision: false,
  reasoning: { supported: ['medium'] as const, codexModelDefault: null },
  ccb: { capabilityZero: false, supportsThinking: false },
}

function catalogEntry(
  over: Partial<ModelCatalogEntry> & Pick<ModelCatalogEntry, 'entryId' | 'modelId' | 'engine'>,
): ModelCatalogEntry {
  return {
    providerId: over.engine,
    upstreamModelId: null,
    contextWindow: 128_000,
    capabilityProfile: CAPABILITY,
    capabilitySchemaVersion: CAPABILITY_SCHEMA_VERSION,
    state: 'active',
    lockVersion: 1,
    ...over,
  }
}

function catalogPrice(modelId: string, over: Partial<ModelCatalogPricing> = {}): ModelCatalogPricing {
  return {
    modelId,
    displayName: modelId,
    inputPerMtok: 1000n,
    outputPerMtok: 5000n,
    cacheReadPerMtok: 100n,
    cacheWritePerMtok: 500n,
    multiplier: '1.000',
    visibility: 'public',
    sortOrder: 0,
    defaultEffort: null,
    ...over,
  }
}

function defaultSnapshot(over?: {
  prices?: Partial<Record<string, Partial<ModelCatalogPricing>>>
  epoch?: bigint
  grokUpstream?: string
}): ModelCatalogSnapshot {
  const price = (modelId: string, extra: Partial<ModelCatalogPricing> = {}) =>
    catalogPrice(modelId, { ...(over?.prices?.[modelId] ?? {}), ...extra })
  return new ModelCatalogSnapshot({
    entries: [
      catalogEntry({ entryId: 1, modelId: 'gpt-5.6-sol', engine: 'codex' }),
      catalogEntry({ entryId: 2, modelId: 'grok-build', engine: 'grok', upstreamModelId: over?.grokUpstream ?? 'grok-4.6' }),
      catalogEntry({ entryId: 3, modelId: 'glm-5.3-zai', engine: 'ccb', providerId: 'ark' }),
      catalogEntry({ entryId: 4, modelId: 'admin-codex', engine: 'codex' }),
      catalogEntry({ entryId: 5, modelId: 'hidden-codex', engine: 'codex' }),
      catalogEntry({ entryId: 6, modelId: 'max-codex', engine: 'codex' }),
      catalogEntry({
        entryId: 7,
        modelId: 'future-codex',
        engine: 'codex',
        capabilitySchemaVersion: CAPABILITY_SCHEMA_VERSION + 1,
      }),
      catalogEntry({ entryId: 8, modelId: 'retired-codex', engine: 'codex', state: 'disabled' }),
      catalogEntry({ entryId: 9, modelId: 'antigravity-claude-sonnet-5.5', engine: 'antigravity' }),
      catalogEntry({ entryId: 10, modelId: 'antigravity-gemini-4-argon', engine: 'antigravity' }),
      catalogEntry({ entryId: 11, modelId: 'antigravity-gemini-4-neon', engine: 'antigravity' }),
      catalogEntry({ entryId: 12, modelId: 'antigravity-gpt-oss-120b', engine: 'antigravity' }),
    ],
    aliases: new Map([
      ['sol-alias', 1],
      ['cross-engine-alias', 2],
    ]),
    pricing: new Map([
      ['gpt-5.6-sol', price('gpt-5.6-sol', { displayName: 'GPT 5.6 Sol' })],
      ['grok-build', price('grok-build', { displayName: 'Grok Build' })],
      ['glm-5.3-zai', price('glm-5.3-zai', { displayName: 'GLM' })],
      ['admin-codex', price('admin-codex', { visibility: 'admin', displayName: 'Admin Codex' })],
      ['hidden-codex', price('hidden-codex', { visibility: 'hidden', displayName: 'Hidden Codex' })],
      ['max-codex', price('max-codex', { minPlanCode: 'max', minPlanTier: 3, displayName: 'Max Codex' })],
      ['future-codex', price('future-codex', { displayName: 'Future Codex' })],
      ['retired-codex', price('retired-codex', { displayName: 'Retired Codex' })],
      [
        'antigravity-claude-sonnet-5.5',
        price('antigravity-claude-sonnet-5.5', { displayName: 'Antigravity Sonnet 5.5' }),
      ],
      [
        'antigravity-gemini-4-argon',
        price('antigravity-gemini-4-argon', { displayName: 'Antigravity Gemini 4 Argon' }),
      ],
      [
        'antigravity-gemini-4-neon',
        price('antigravity-gemini-4-neon', { displayName: 'Antigravity Gemini 4 Neon' }),
      ],
      [
        'antigravity-gpt-oss-120b',
        price('antigravity-gpt-oss-120b', { displayName: 'Antigravity GPT OSS 120B' }),
      ],
    ]),
    securityEpoch: over?.epoch ?? SECURITY_EPOCH,
  })
}

const PUBLIC_AUTHZ: UserModelAuthz = {
  role: 'user',
  grantedModelIds: new Set(),
  deniedModelIds: new Set(),
  userPlanTier: null,
  orgPlanCode: null,
}

function admitBody(over: Record<string, unknown> = {}) {
  return {
    model: 'gpt-5.6-sol',
    engine: 'codex',
    agentId: 'auditor',
    delegateAgentId: 'auditor',
    sessionKey: 'agent:auditor:delegate:main:1',
    grokRouteToken: GROK_ROUTE_TOKEN,
    ...over,
  }
}

function makeRuntime(opts?: {
  journals?: Map<string, { user_id: string; container_id: string; ctx: Record<string, unknown> }>
  insufficient?: boolean
  snapshot?: ModelCatalogSnapshot
  authz?: UserModelAuthz | ((uid: bigint, requiredEpoch?: bigint) => Promise<UserModelAuthz>)
  catalogError?: Error
  journalAdmitted?: boolean
  agentMul?: string
  pricingGet?: (model: string) => ModelPricing | undefined
  advisorRoute?: import('../billing/advisorCodexAdmitRoute.js').AdvisorCodexAdmitRoute | (() => Promise<import('../billing/advisorCodexAdmitRoute.js').AdvisorCodexAdmitRoute>)
  advisorRouteThrow?: Error
  grokRouteMatches?: boolean
  antigravity?: {
    journalState?: string
    usageRows?: Array<{ id: string; ledger_id: string | null; cost_credits: string }>
    turnRows?: Array<{ status: string; has_usage: boolean }>
    claim?: (pool: unknown, requestId: string) => Promise<string | null>
    finalize?: (pool: unknown, args: Record<string, unknown>) => Promise<void>
    settle?: (args: Record<string, unknown>) => Promise<unknown>
    abandon?: (pool: unknown, requestId: string, userId: bigint) => Promise<void>
    sumUsage?: (
      pool: unknown,
      requestId: string,
      userId: bigint,
      opts?: { excludeRetired?: boolean },
    ) => Promise<{
      promptTokens: bigint
      candidatesTokens: bigint
      thoughtsTokens: bigint
      cachedTokens: bigint
      calls: number
      extraModels?: Record<
        string,
        {
          promptTokens: bigint
          candidatesTokens: bigint
          thoughtsTokens: bigint
          cachedTokens: bigint
          calls: number
        }
      >
    }>
  }
}) {
  const journals =
    opts?.journals ??
    new Map<string, { user_id: string; container_id: string; ctx: Record<string, unknown> }>()
  const journalCalls: unknown[] = []
  const settleCalls: unknown[] = []
  const abortCalls: unknown[] = []
  const releaseCalls: unknown[] = []
  const precheckCalls: unknown[] = []
  const pricingGets: string[] = []
  const authzCalls: Array<{ uid: bigint; requiredEpoch?: bigint }> = []
  const advisorRouteCalls: unknown[] = []
  const expireCalls: string[] = []
  const antigravityCalls = {
    claim: [] as string[],
    finalize: [] as Record<string, unknown>[],
    settle: [] as Record<string, unknown>[],
    abandon: [] as string[],
    expire: [] as string[],
    expireForRequest: [] as string[],
    releaseInflight: [] as string[],
  }
  const journalUpdates: Array<{ sql: string; params: unknown[] }> = []
  let assertFreshCalls = 0
  let snapshot = opts?.snapshot ?? defaultSnapshot()
  const runtime = createDelegateEngineBillingRuntime({
    isPlatformPresetPaused,
    getPool: () =>
      ({
        async query(sql: string, params?: unknown[]) {
          if (String(sql).includes('FROM grok_route_contexts')) {
            assert.equal(params?.[0], hashRouteToken(GROK_ROUTE_TOKEN))
            assert.equal(params?.[1], String(IDENTITY.containerId))
            assert.equal(params?.[2], String(IDENTITY.userId))
            assert.equal(params?.[3], 'grok-build')
            return { rows: opts?.grokRouteMatches === false ? [] : [{model_id: 'grok-build'}] }
          }
          if (String(sql).includes('FROM request_finalize_journal')) {
            if (String(sql).includes('state FROM request_finalize_journal')) {
              return { rows: opts?.antigravity?.journalState ? [{ state: opts.antigravity.journalState }] : [] }
            }
            const row = journals.get(String(params?.[0]))
            return {
              rows: row
                ? [{ user_id: row.user_id, container_id: row.container_id, ctx: row.ctx }]
                : [],
            }
          }
          if (String(sql).includes('FROM usage_records')) {
            return { rows: opts?.antigravity?.usageRows ?? [], rowCount: 0 }
          }
          if (String(sql).includes('FROM antigravity_turns')) {
            return { rows: opts?.antigravity?.turnRows ?? [], rowCount: 0 }
          }
          if (String(sql).includes('UPDATE request_finalize_journal')) {
            journalUpdates.push({ sql: String(sql), params: params ?? [] })
            return { rows: [], rowCount: 0 }
          }
          return { rows: [], rowCount: 0 }
        },
      }) as any,
    preCheckRedis: {} as any,
    pricing: {
      get(model: string) {
        pricingGets.push(model)
        if (opts?.pricingGet) return opts.pricingGet(model)
        return CACHE_DECOY
      },
    } as any,
    catalog: {
      async assertFresh() {
        assertFreshCalls += 1
        if (opts?.catalogError) throw opts.catalogError
        return snapshot
      },
    },
    loadUserModelAuthz: async (uid, requiredEpoch) => {
      authzCalls.push({ uid, requiredEpoch })
      if (typeof opts?.authz === 'function') return opts.authz(uid, requiredEpoch)
      return opts?.authz ?? PUBLIC_AUTHZ
    },
    newRequestId: () => REQUEST_ID,
    getAgentCostMultiplierFn: async () => opts?.agentMul ?? '1.000',
    preCheckWithCostFn: async (...args) => {
      precheckCalls.push(args)
      if (opts?.insufficient) {
        throw new InsufficientCreditsError(0n, 1n)
      }
      return {
        maxCost: 10n,
        balance: 100n,
        capped: false,
        originalMaxCost: 10n,
        reservation: { userId: '42', requestId: REQUEST_ID },
      }
    },
    startInflightJournalFn: async (_pool, ctx) => {
      journalCalls.push(ctx)
      if (opts?.journalAdmitted === false) return false
      journals.set(ctx.requestId, {
        user_id: String(ctx.userId),
        container_id: String(ctx.containerId),
        ctx: { model: ctx.model, ...(ctx.ctxJson ?? {}) },
      })
      return true
    },
    settleDurableCodexBillingFn: async (_deps, _userId, frame) => {
      settleCalls.push(frame)
      return 'committed'
    },
    abortInflightJournalFn: async (_pool, requestId) => {
      abortCalls.push(requestId)
      return true
    },
    createCodexDelegateRoute: opts?.advisorRouteThrow
      ? async (args) => {
          advisorRouteCalls.push(args)
          throw opts.advisorRouteThrow
        }
      : opts?.advisorRoute
        ? async (args) => {
            advisorRouteCalls.push(args)
            return typeof opts.advisorRoute === 'function' ? opts.advisorRoute() : opts.advisorRoute!
          }
        : undefined,
    expireCodexDelegateRoute: async (token) => {
      expireCalls.push(token)
    },
    releasePreCheckFn: async (redis, reservation) => {
      releaseCalls.push({ redis, reservation })
      return true
    },
    claimInflightJournalForSettlementFn: async (_pool, requestId) => {
      antigravityCalls.claim.push(requestId)
      return opts?.antigravity?.claim
        ? opts.antigravity.claim(_pool, requestId)
        : 'claim-0001'
    },
    finalizeInflightJournalFn: async (_pool, args) => {
      antigravityCalls.finalize.push(args as Record<string, unknown>)
      if (opts?.antigravity?.finalize) await opts.antigravity.finalize(_pool, args as Record<string, unknown>)
    },
    settleAntigravityTurnFn: async (args) => {
      antigravityCalls.settle.push(args as Record<string, unknown>)
      return opts?.antigravity?.settle
        ? ((await opts.antigravity.settle(args as Record<string, unknown>)) as never)
        : ({
            settled: { settledCostCredits: 123n, ledgerId: 9n, usageId: 8n },
            released: { tokens: 0 },
          } as never)
    },
    abandonAntigravityTurnFn: async (_pool, requestId, userId) => {
      antigravityCalls.abandon.push(requestId)
      if (opts?.antigravity?.abandon) await opts.antigravity.abandon(_pool, requestId, userId)
    },
    expireAntigravityRoute: async (token) => {
      antigravityCalls.expire.push(token)
    },
    expireAntigravityRouteForRequest: async (requestId) => {
      antigravityCalls.expireForRequest.push(requestId)
    },
    releaseAntigravityInflightFn: (requestId) => {
      antigravityCalls.releaseInflight.push(requestId)
    },
    ...(opts?.antigravity?.sumUsage
      ? { sumAntigravityUsageFn: opts.antigravity.sumUsage as never }
      : {}),
  })
  return {
    runtime,
    journalCalls,
    settleCalls,
    abortCalls,
    journals,
    releaseCalls,
    precheckCalls,
    pricingGets,
    authzCalls,
    advisorRouteCalls,
    expireCalls,
    antigravityCalls,
    journalUpdates,
    get assertFreshCalls() {
      return assertFreshCalls
    },
    replaceSnapshot(next: ModelCatalogSnapshot) {
      snapshot = next
    },
  }
}

it('paused preset delegate identity rejects nongrok overrides before side effects and preserves old journal cleanup', () => {
  // The policy is boot-scoped. Isolate it so normal Grok/control admissions in
  // this file keep their original deployment identity and assertions.
  const child = spawnSync(process.execPath, [
    '--import', import.meta.resolve('tsx'), '--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
      import { tmpdir } from 'node:os';
      import { join } from 'node:path';
      import { configureModelAvailability } from ${JSON.stringify(new URL('../billing/modelAvailability.ts', import.meta.url).href)};
      import { _setPresetModelOverridesForTest, isPlatformPresetPaused } from ${JSON.stringify(new URL('../marketplace/seedPlatformAgents.ts', import.meta.url).href)};
      import { createDelegateEngineBillingRuntime } from ${JSON.stringify(new URL('../billing/delegateEngineBillingRuntime.ts', import.meta.url).href)};
      import { DELEGATE_ENGINE_BILLING_ADMIT_PATH, DELEGATE_ENGINE_BILLING_SETTLE_PATH, DELEGATE_ENGINE_BILLING_ABANDON_PATH } from ${JSON.stringify(new URL('../http/internalDelegateEngineBilling.ts', import.meta.url).href)};

      const root = mkdtempSync(join(tmpdir(), 'delegate-preset-policy-'));
      const policyFile = join(root, 'deploy/v5-selfhost/model-availability.json');
      mkdirSync(join(root, 'deploy/v5-selfhost'), { recursive: true });
      const configure = (grokEnabled) => {
        writeFileSync(policyFile, JSON.stringify({ grokEnabled }));
        configureModelAvailability({ status: 'ok', flavor: 'selfhost', manifestPath: join(root, 'flavor.manifest.json') });
      };
      const identity = { userId: 42, containerId: 7 };
      const body = { model: 'gpt-5.6-sol', engine: 'codex', agentId: 'auditor', delegateAgentId: 'auditor', sessionKey: 'agent:auditor:delegate:main:1' };
      const requestId = 'ab'.repeat(16);
      const rig = () => {
        const calls = [];
        const forbidden = (name) => () => { calls.push(name); throw new Error('UNEXPECTED_SIDE_EFFECT_' + name); };
        const runtime = createDelegateEngineBillingRuntime({
          isPlatformPresetPaused,
          getPool: forbidden('pool'), preCheckRedis: {}, pricing: { get: forbidden('pricing') },
          catalog: { assertFresh: forbidden('catalog') }, loadUserModelAuthz: forbidden('authz'),
          newRequestId: forbidden('request-id'), getAgentCostMultiplierFn: forbidden('multiplier'),
          preCheckWithCostFn: forbidden('precheck'), startInflightJournalFn: forbidden('journal'),
          attributeOpenTurnFn: forbidden('open-turn'), createCodexDelegateRoute: forbidden('codex-route'),
        });
        return { calls, runtime };
      };
      try {
        configure(false);
        {
          const { calls, runtime } = rig();
          await assert.rejects(() => runtime.handle({ path: DELEGATE_ENGINE_BILLING_ADMIT_PATH, identity, body: { ...body, agentId: 'office-assistant', delegateAgentId: 'office-assistant' } }), /CATALOG_UNAVAILABLE/);
          assert.deepEqual(calls, ['catalog'], 'office-assistant@1.0.4 uses deepseek-v4-flash and is not paused when grokEnabled=false');
        }
        _setPresetModelOverridesForTest(new Map([['office-assistant', 'grok-build']]));
        for (const fields of [
          { delegateAgentId: 'office-assistant' },
          { agentId: 'office-assistant' },
          { agentId: 'office-assistant', delegateAgentId: 'office-assistant' },
        ]) {
          const { calls, runtime } = rig();
          await assert.rejects(() => runtime.handle({ path: DELEGATE_ENGINE_BILLING_ADMIT_PATH, identity, body: { ...body, ...fields } }),
            /^Error: DELEGATE_ENGINE_BILLING_AGENT_UNAVAILABLE$/, JSON.stringify(fields));
          assert.deepEqual(calls, [], 'paused preset must reject before catalog, authz, pool, reservation, routing or journal');
        }
        {
          const { calls, runtime } = rig();
          await assert.rejects(() => runtime.handle({ path: DELEGATE_ENGINE_BILLING_ADMIT_PATH, identity, body }), /CATALOG_UNAVAILABLE/);
          assert.deepEqual(calls, ['catalog'], 'unpaused delegates retain fenced catalog admission');
        }

        const cleanupCalls = [];
        const pool = { query: async () => ({ rows: [{ user_id: '42', container_id: '7', ctx: { source: 'delegate_grok', agentId: 'office-assistant', delegateAgentId: 'office-assistant', engineSessionId: 'existing-office-engine' } }] }) };
        const cleanup = createDelegateEngineBillingRuntime({
          isPlatformPresetPaused,
          getPool: () => pool, preCheckRedis: {}, pricing: {},
          catalog: { assertFresh: () => { throw new Error('cleanup must not read catalog'); } },
          loadUserModelAuthz: () => { throw new Error('cleanup must not load fresh authz'); },
          settleDurableCodexBillingFn: async (...args) => { cleanupCalls.push(['settle', args[2].delegateAgentId]); return 'committed'; },
          abortInflightJournalFn: async (_pool, id) => { cleanupCalls.push(['abort', id]); return true; },
          releasePreCheckFn: async (_redis, reservation) => { cleanupCalls.push(['release', reservation.requestId]); return true; },
        });
        assert.deepEqual(await cleanup.handle({ path: DELEGATE_ENGINE_BILLING_SETTLE_PATH, identity, body: { requestId, status: 'success' } }), { settled: true });
        assert.deepEqual(cleanupCalls, [['settle', 'office-assistant']]);
        cleanupCalls.length = 0;
        assert.deepEqual(await cleanup.handle({ path: DELEGATE_ENGINE_BILLING_ABANDON_PATH, identity, body: { requestId } }), { abandoned: true });
        assert.deepEqual(cleanupCalls, [['abort', requestId], ['release', requestId]]);
        cleanupCalls.length = 0;
        for (const path of [DELEGATE_ENGINE_BILLING_SETTLE_PATH, DELEGATE_ENGINE_BILLING_ABANDON_PATH]) {
          await assert.rejects(() => cleanup.handle({ path, identity: { ...identity, userId: 43 }, body: { requestId } }), /INVALID_JOURNAL_IDENTITY/);
          await assert.rejects(() => cleanup.handle({ path, identity: { ...identity, containerId: 8 }, body: { requestId } }), /INVALID_JOURNAL_IDENTITY/);
        }
        assert.deepEqual(cleanupCalls, [], 'a pause must not weaken existing journal ownership checks');

        configure(true);
        const restored = rig();
        await assert.rejects(() => restored.runtime.handle({ path: DELEGATE_ENGINE_BILLING_ADMIT_PATH, identity, body: { ...body, agentId: 'office-assistant', delegateAgentId: 'office-assistant' } }), /CATALOG_UNAVAILABLE/);
        assert.deepEqual(restored.calls, ['catalog'], 'restored presets retain fenced catalog admission');
      } finally {
        _setPresetModelOverridesForTest(null);
        rmSync(root, { recursive: true, force: true });
      }
    `,
  ], { encoding: 'utf8', timeout: 90_000 })
  assert.equal(child.error, undefined, child.error?.message)
  assert.equal(child.status, 0, child.stdout + child.stderr)
})

describe('delegate engine-billing runtime', () => {
  it('admits a codex delegate with source + attribution in journal ctx', async () => {
    const { runtime, journalCalls } = makeRuntime({
      advisorRoute: { kind: 'official_oauth', groupId: '9' },
    })
    const result = await runtime.handle({
      path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
      identity: IDENTITY,
      body: {
        model: 'gpt-5.6-sol',
        engine: 'codex',
        agentId: 'auditor',
        delegateAgentId: 'auditor',
        sessionKey: 'agent:auditor:delegate:main:1',
        parentSessionId: 'web-parent',
        parentTurnKey: 'c'.repeat(64),
      },
    })
    assert.equal(result.requestId, REQUEST_ID)
    assert.match(String(result.engineSessionId), /^oceng-[0-9a-f]{48}$/)
    // OCV5-729: codex delegates must carry the master-issued route.
    assert.deepEqual(result.route, { kind: 'official_oauth', groupId: '9' })
    const ctx = journalCalls[0] as {
      model: string
      ctxJson: Record<string, unknown>
    }
    assert.equal(ctx.model, 'gpt-5.6-sol')
    assert.equal(ctx.ctxJson.source, 'delegate_codex')
    assert.equal(ctx.ctxJson.delegateAgentId, 'auditor')
    assert.equal(ctx.ctxJson.parentSessionId, 'web-parent')
    assert.equal(ctx.ctxJson.parentTurnKey, 'c'.repeat(64))
    assert.equal(ctx.ctxJson.durableBillingRecovery, 'lossless_turn_tape_v2')
    assert.ok(ctx.ctxJson.billingPricing)
  })

  it('rejects retired grok-build delegate before reserve or route mint (OCV5-1090)', async () => {
    const { runtime, journalCalls, precheckCalls } = makeRuntime()
    await assert.rejects(
      () =>
        runtime.handle({
          path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
          identity: IDENTITY,
          body: {
            model: 'grok-build',
            engine: 'grok',
            grokRouteToken: GROK_ROUTE_TOKEN,
            agentId: 'coding-assistant',
            delegateAgentId: 'coding-assistant',
            sessionKey: 'agent:coding-assistant:delegate:main:1',
          },
        }),
      /DELEGATE_ENGINE_BILLING_MODEL_FAMILY_NOT_ALLOWED/,
    )
    assert.equal(precheckCalls.length, 0)
    assert.equal(journalCalls.length, 0)
  })

  it('rejects glm/ccb-shaped models at admit', async () => {
    const { runtime, precheckCalls } = makeRuntime()
    await assert.rejects(
      () =>
        runtime.handle({
          path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
          identity: IDENTITY,
          body: {
            model: 'glm-5.3-zai',
            engine: 'codex',
            agentId: 'auditor',
            delegateAgentId: 'auditor',
            sessionKey: 'agent:auditor:delegate:main:1',
          },
        }),
      /INVALID_ENGINE/,
    )
    assert.equal(precheckCalls.length, 0)
  })

  it('fail-closes on insufficient credits', async () => {
    const { runtime, journalCalls } = makeRuntime({ insufficient: true })
    await assert.rejects(
      () =>
        runtime.handle({
          path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
          identity: IDENTITY,
          body: {
            model: 'gpt-5.6-sol',
            engine: 'codex',
            agentId: 'auditor',
            delegateAgentId: 'auditor',
            sessionKey: 'agent:auditor:delegate:main:1',
          },
        }),
      /INSUFFICIENT_CREDITS/,
    )
    assert.equal(journalCalls.length, 0)
  })

  it('settles with journal-owned attribution that finalizer uses for mode=delegate', async () => {
    const { runtime, settleCalls, journals } = makeRuntime()
    journals.set(REQUEST_ID, {
      user_id: '42',
      container_id: '7',
      ctx: {
        source: 'delegate_codex',
        engineSessionId: `oceng-${'b'.repeat(48)}`,
        delegateAgentId: 'auditor',
        parentSessionId: 'web-parent',
        parentTurnKey: 'c'.repeat(64),
      },
    })
    const result = await runtime.handle({
      path: DELEGATE_ENGINE_BILLING_SETTLE_PATH,
      identity: IDENTITY,
      body: {
        requestId: REQUEST_ID,
        engineSessionId: `oceng-${'b'.repeat(48)}`,
        status: 'success',
        durationMs: 12,
        usage: { input_tokens: 8, output_tokens: 3 },
      },
    })
    assert.deepEqual(result, { settled: true })
    const frame = settleCalls[0] as {
      delegateAgentId?: string
      parentSessionId?: string
      parentTurnKey?: string
      requestId: string
    }
    assert.equal(frame.requestId, REQUEST_ID)
    assert.equal(frame.delegateAgentId, 'auditor')
    assert.equal(frame.parentSessionId, 'web-parent')
    assert.equal(frame.parentTurnKey, 'c'.repeat(64))
    const finalizerAttribution = {
      parentTurnKey: frame.parentTurnKey ?? null,
      parentSessionId: frame.parentSessionId ?? null,
      delegateAgentId: frame.delegateAgentId ?? null,
    }
    const mode =
      finalizerAttribution.parentTurnKey ||
      finalizerAttribution.parentSessionId ||
      finalizerAttribution.delegateAgentId
        ? 'delegate'
        : 'chat'
    assert.equal(mode, 'delegate')
    assert.equal(finalizerAttribution.delegateAgentId, 'auditor')
  })

  it('prefers journal attribution when the billing frame disagrees', async () => {
    const { runtime, settleCalls, journals } = makeRuntime()
    journals.set(REQUEST_ID, {
      user_id: '42',
      container_id: '7',
      ctx: {
        source: 'delegate_codex',
        delegateAgentId: 'auditor',
        parentSessionId: 'web-journal',
        parentTurnKey: 'c'.repeat(64),
      },
    })
    await runtime.handle({
      path: DELEGATE_ENGINE_BILLING_SETTLE_PATH,
      identity: IDENTITY,
      body: {
        requestId: REQUEST_ID,
        engineSessionId: `oceng-${'b'.repeat(48)}`,
        status: 'success',
        durationMs: 3,
        delegateAgentId: 'coding-assistant',
        parentSessionId: 'web-frame',
        parentTurnKey: 'd'.repeat(64),
      },
    })
    const frame = settleCalls[0] as {
      delegateAgentId?: string
      parentSessionId?: string
      parentTurnKey?: string
    }
    assert.equal(frame.delegateAgentId, 'auditor')
    assert.equal(frame.parentSessionId, 'web-journal')
    assert.equal(frame.parentTurnKey, 'c'.repeat(64))
    assert.deepEqual(
      resolveDelegateBillingAttribution(
        {
          delegateAgentId: 'auditor',
          parentSessionId: 'web-journal',
          parentTurnKey: 'c'.repeat(64),
        },
        {
          delegateAgentId: 'coding-assistant',
          parentSessionId: 'web-frame',
          parentTurnKey: 'd'.repeat(64),
        },
      ),
      {
        delegateAgentId: 'auditor',
        parentSessionId: 'web-journal',
        parentTurnKey: 'c'.repeat(64),
      },
    )
  })

  it('abandons the inflight journal', async () => {
    const { runtime, abortCalls, journals } = makeRuntime()
    journals.set(REQUEST_ID, {
      user_id: '42',
      container_id: '7',
      ctx: { source: 'delegate_grok' },
    })
    const result = await runtime.handle({
      path: DELEGATE_ENGINE_BILLING_ABANDON_PATH,
      identity: IDENTITY,
      body: { requestId: REQUEST_ID },
    })
    assert.deepEqual(result, { abandoned: true })
    assert.deepEqual(abortCalls, [REQUEST_ID])
  })

  it('admits a real 155-char taskboard patrol sessionKey without truncating it', async () => {
    assert.equal(TASKBOARD_SESSION_KEY_155.length, 155)
    const { runtime, journalCalls } = makeRuntime()
    const result = await runtime.handle({
      path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
      identity: IDENTITY,
      body: {
        model: AG_MODEL,
        engine: 'antigravity',
        agentId: 'stage-triage',
        delegateAgentId: 'stage-triage',
        sessionKey: TASKBOARD_SESSION_KEY_155,
      },
    })
    assert.equal(result.requestId, REQUEST_ID)
    assert.equal(result.engineSessionId, deriveEngineSessionId(TASKBOARD_SESSION_KEY_155))
    assert.equal(journalCalls.length, 1)
  })

  it('admits a 155-char taskboard parentSessionId and keeps it for settle', async () => {
    assert.equal(TASKBOARD_SESSION_KEY_155.length, 155)
    const { runtime, journalCalls } = makeRuntime()
    const result = await runtime.handle({
      path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
      identity: IDENTITY,
      body: {
        model: 'gpt-5.6-sol',
        engine: 'codex',
        agentId: 'auditor',
        delegateAgentId: 'auditor',
        sessionKey: 'agent:auditor:delegate:stage-triage:1',
        parentSessionId: TASKBOARD_SESSION_KEY_155,
      },
    })
    assert.equal(result.requestId, REQUEST_ID)
    const ctx = journalCalls[0] as { ctxJson: { parentSessionId?: string } }
    assert.equal(ctx.ctxJson.parentSessionId, TASKBOARD_SESSION_KEY_155)
    assert.equal(
      resolveDelegateBillingAttribution(
        { parentSessionId: TASKBOARD_SESSION_KEY_155 },
        {},
      ).parentSessionId,
      TASKBOARD_SESSION_KEY_155,
    )
  })

  it('rejects an over-long or illegal parentSessionId before the journal', async () => {
    const { runtime, journalCalls } = makeRuntime()
    const base = {
      model: 'gpt-5.6-sol',
      engine: 'codex',
      agentId: 'auditor',
      delegateAgentId: 'auditor',
      sessionKey: 'agent:auditor:delegate:stage-triage:1',
    }
    await assert.rejects(
      () =>
        runtime.handle({
          path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
          identity: IDENTITY,
          body: {
            ...base,
            parentSessionId: 'a'.repeat(DELEGATE_ENGINE_BILLING_SESSION_KEY_MAX_CHARS + 1),
          },
        }),
      /INVALID_PARENTSESSIONID/,
    )
    await assert.rejects(
      () =>
        runtime.handle({
          path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
          identity: IDENTITY,
          body: {
            ...base,
            parentSessionId: `${TASKBOARD_SESSION_KEY_155.slice(0, 154)}/`,
          },
        }),
      /INVALID_PARENTSESSIONID/,
    )
    assert.equal(journalCalls.length, 0)
    const dropped = resolveDelegateBillingAttribution(
      { parentSessionId: 'a'.repeat(DELEGATE_ENGINE_BILLING_SESSION_KEY_MAX_CHARS + 1) },
      { parentSessionId: TASKBOARD_SESSION_KEY_155 },
    )
    assert.equal(dropped.parentSessionId, TASKBOARD_SESSION_KEY_155)
  })

  it('rejects illegal sessionKey characters and empty string', async () => {
    const { runtime, journalCalls } = makeRuntime()
    await assert.rejects(
      () =>
        runtime.handle({
          path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
          identity: IDENTITY,
          body: {
            model: 'grok-build',
            engine: 'grok',
        grokRouteToken: GROK_ROUTE_TOKEN,
            agentId: 'stage-triage',
            delegateAgentId: 'stage-triage',
            sessionKey: `${TASKBOARD_SESSION_KEY_155.slice(0, 154)}/`,
          },
        }),
      /INVALID_SESSIONKEY/,
    )
    await assert.rejects(
      () =>
        runtime.handle({
          path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
          identity: IDENTITY,
          body: {
            model: 'grok-build',
            engine: 'grok',
        grokRouteToken: GROK_ROUTE_TOKEN,
            agentId: 'stage-triage',
            delegateAgentId: 'stage-triage',
            sessionKey: `${TASKBOARD_SESSION_KEY_155.slice(0, 154)} `,
          },
        }),
      /INVALID_SESSIONKEY/,
    )
    await assert.rejects(
      () =>
        runtime.handle({
          path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
          identity: IDENTITY,
          body: {
            model: 'grok-build',
            engine: 'grok',
        grokRouteToken: GROK_ROUTE_TOKEN,
            agentId: 'stage-triage',
            delegateAgentId: 'stage-triage',
            sessionKey: '',
          },
        }),
      /INVALID_SESSIONKEY/,
    )
    assert.equal(journalCalls.length, 0)
  })

  it('accepts 240-char sessionKey and rejects 241', async () => {
    const { runtime, journalCalls } = makeRuntime()
    await assert.rejects(
      () =>
        runtime.handle({
          path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
          identity: IDENTITY,
          body: {
            model: 'grok-build',
            engine: 'grok',
        grokRouteToken: GROK_ROUTE_TOKEN,
            agentId: 'stage-triage',
            delegateAgentId: 'stage-triage',
            sessionKey: 'a'.repeat(DELEGATE_ENGINE_BILLING_SESSION_KEY_MAX_CHARS + 1),
          },
        }),
      /INVALID_SESSIONKEY/,
    )
    const boundary = 'a'.repeat(DELEGATE_ENGINE_BILLING_SESSION_KEY_MAX_CHARS)
    const result = await runtime.handle({
      path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
      identity: IDENTITY,
      body: {
        model: AG_MODEL,
        engine: 'antigravity',
        agentId: 'stage-triage',
        delegateAgentId: 'stage-triage',
        sessionKey: boundary,
      },
    })
    assert.equal(result.requestId, REQUEST_ID)
    assert.equal(result.engineSessionId, deriveEngineSessionId(boundary))
    assert.equal(journalCalls.length, 1)
  })
})

describe('delegate engine-billing admit uses one fenced snapshot', () => {
  it('loads fenced authz with snapshot.securityEpoch and does not read PricingCache', async () => {
    const rig = makeRuntime()
    const { runtime, authzCalls, pricingGets, journalCalls } = rig
    await runtime.handle({
      path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
      identity: IDENTITY,
      body: admitBody(),
    })
    assert.equal(rig.assertFreshCalls, 1)
    assert.equal(authzCalls.length, 1)
    assert.equal(authzCalls[0]?.uid, 42n)
    assert.equal(authzCalls[0]?.requiredEpoch, SECURITY_EPOCH)
    assert.deepEqual(pricingGets, [])
    const ctx = journalCalls[0] as { model: string; ctxJson: Record<string, unknown> }
    const frozen = parseBillingPricing(ctx.ctxJson.billingPricing, 'gpt-5.6-sol')
    assert.ok(frozen)
    assert.equal(frozen.input_per_mtok, 1000n)
    assert.equal(frozen.multiplier, '1.000')
    const generation = ctx.ctxJson.catalogGeneration as { billingRevision: string; securityEpoch: string }
    assert.equal(generation.securityEpoch, String(SECURITY_EPOCH))
    assert.match(generation.billingRevision, /^[0-9a-f]{64}$/)
    assert.equal(generation.billingRevision, defaultSnapshot().billingRevision)
  })

  it('canonicalizes alias into journal.model and freezes snapshot price plus agent multiplier', async () => {
    const snap = defaultSnapshot({ prices: { 'gpt-5.6-sol': { multiplier: '2.000', inputPerMtok: 111n } } })
    const { runtime, journalCalls } = makeRuntime({ snapshot: snap, agentMul: '1.500' })
    await runtime.handle({
      path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
      identity: IDENTITY,
      body: admitBody({ model: 'sol-alias' }),
    })
    const ctx = journalCalls[0] as { model: string; ctxJson: Record<string, unknown> }
    assert.equal(ctx.model, 'gpt-5.6-sol')
    const frozen = parseBillingPricing(ctx.ctxJson.billingPricing, 'gpt-5.6-sol')
    assert.ok(frozen)
    assert.equal(frozen.model_id, 'gpt-5.6-sol')
    assert.equal(frozen.input_per_mtok, 111n)
    assert.equal(frozen.multiplier, '3.000')
    const generation = ctx.ctxJson.catalogGeneration as { billingRevision: string }
    assert.equal(generation.billingRevision, snap.billingRevision)
  })

  it('rejects unknown model before reserve even if PricingCache has a row', async () => {
    const { runtime, precheckCalls, journalCalls } = makeRuntime({
      pricingGet: () => CACHE_DECOY,
    })
    await assert.rejects(
      () =>
        runtime.handle({
          path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
          identity: IDENTITY,
          body: admitBody({ model: 'not-a-model' }),
        }),
      /MODEL_UNAVAILABLE/,
    )
    assert.equal(precheckCalls.length, 0)
    assert.equal(journalCalls.length, 0)
  })

  it('rejects disabled catalog rows before reserve', async () => {
    const { runtime, precheckCalls } = makeRuntime()
    await assert.rejects(
      () =>
        runtime.handle({
          path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
          identity: IDENTITY,
          body: admitBody({ model: 'retired-codex' }),
        }),
      /MODEL_UNAVAILABLE/,
    )
    assert.equal(precheckCalls.length, 0)
  })

  it('rejects future capability schema before reserve', async () => {
    const { runtime, precheckCalls } = makeRuntime()
    await assert.rejects(
      () =>
        runtime.handle({
          path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
          identity: IDENTITY,
          body: admitBody({ model: 'future-codex' }),
        }),
      /CAPABILITY_UNSUPPORTED/,
    )
    assert.equal(precheckCalls.length, 0)
  })

  it('rejects alias that canonicalizes onto another engine', async () => {
    const { runtime, precheckCalls } = makeRuntime()
    await assert.rejects(
      () =>
        runtime.handle({
          path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
          identity: IDENTITY,
          body: admitBody({ model: 'cross-engine-alias', engine: 'codex' }),
        }),
      /INVALID_ENGINE/,
    )
    assert.equal(precheckCalls.length, 0)
  })

  it('rejects grok engine requested for a codex canonical model', async () => {
    const { runtime, precheckCalls } = makeRuntime()
    await assert.rejects(
      () =>
        runtime.handle({
          path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
          identity: IDENTITY,
          body: admitBody({ engine: 'grok' }),
        }),
      /INVALID_ENGINE/,
    )
    assert.equal(precheckCalls.length, 0)
  })

  it('rejects hidden model without grant', async () => {
    const { runtime, precheckCalls } = makeRuntime()
    await assert.rejects(
      () =>
        runtime.handle({
          path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
          identity: IDENTITY,
          body: admitBody({ model: 'hidden-codex' }),
        }),
      /NOT_AUTHORIZED/,
    )
    assert.equal(precheckCalls.length, 0)
  })

  it('admits hidden model when grant is present', async () => {
    const { runtime, journalCalls } = makeRuntime({
      authz: { ...PUBLIC_AUTHZ, grantedModelIds: new Set(['hidden-codex']) },
    })
    await runtime.handle({
      path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
      identity: IDENTITY,
      body: admitBody({ model: 'hidden-codex' }),
    })
    assert.equal((journalCalls[0] as { model: string }).model, 'hidden-codex')
  })

  it('rejects admin-only model for a user without grant', async () => {
    const { runtime, precheckCalls } = makeRuntime()
    await assert.rejects(
      () =>
        runtime.handle({
          path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
          identity: IDENTITY,
          body: admitBody({ model: 'admin-codex' }),
        }),
      /NOT_AUTHORIZED/,
    )
    assert.equal(precheckCalls.length, 0)
  })

  it('admits admin-only model for admin role', async () => {
    const { runtime, journalCalls } = makeRuntime({
      authz: { ...PUBLIC_AUTHZ, role: 'admin' },
    })
    await runtime.handle({
      path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
      identity: IDENTITY,
      body: admitBody({ model: 'admin-codex' }),
    })
    assert.equal((journalCalls[0] as { model: string }).model, 'admin-codex')
  })

  it('rejects denied models even when they are public', async () => {
    const { runtime, precheckCalls } = makeRuntime({
      authz: { ...PUBLIC_AUTHZ, deniedModelIds: new Set(['gpt-5.6-sol']) },
    })
    await assert.rejects(
      () =>
        runtime.handle({
          path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
          identity: IDENTITY,
          body: admitBody(),
        }),
      /NOT_AUTHORIZED/,
    )
    assert.equal(precheckCalls.length, 0)
  })

  it('rejects max-plan models without personal or org entitlement', async () => {
    const { runtime, precheckCalls } = makeRuntime()
    await assert.rejects(
      () =>
        runtime.handle({
          path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
          identity: IDENTITY,
          body: admitBody({ model: 'max-codex' }),
        }),
      /NOT_AUTHORIZED/,
    )
    assert.equal(precheckCalls.length, 0)
  })

  it('admits max-plan models with org Max entitlement', async () => {
    const { runtime, journalCalls } = makeRuntime({
      authz: { ...PUBLIC_AUTHZ, orgPlanCode: 'org-max' },
    })
    await runtime.handle({
      path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
      identity: IDENTITY,
      body: admitBody({ model: 'max-codex' }),
    })
    assert.equal((journalCalls[0] as { model: string }).model, 'max-codex')
  })

  it('admits max-plan models with personal tier at the floor', async () => {
    const { runtime, journalCalls } = makeRuntime({
      authz: { ...PUBLIC_AUTHZ, userPlanTier: 3 },
    })
    await runtime.handle({
      path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
      identity: IDENTITY,
      body: admitBody({ model: 'max-codex' }),
    })
    assert.equal((journalCalls[0] as { model: string }).model, 'max-codex')
  })

  it('fail-closes catalog assertFresh errors before reserve', async () => {
    const { runtime, precheckCalls, journalCalls } = makeRuntime({
      catalogError: new Error('db down'),
    })
    await assert.rejects(
      () =>
        runtime.handle({
          path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
          identity: IDENTITY,
          body: admitBody(),
        }),
      /CATALOG_UNAVAILABLE/,
    )
    assert.equal(precheckCalls.length, 0)
    assert.equal(journalCalls.length, 0)
  })

  it('fail-closes epoch mismatch before reserve', async () => {
    const { runtime, precheckCalls } = makeRuntime({
      authz: async (_uid, requiredEpoch) => {
        throw new UserModelAuthzEpochMismatchError(requiredEpoch ?? 0n, 99n)
      },
    })
    await assert.rejects(
      () =>
        runtime.handle({
          path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
          identity: IDENTITY,
          body: admitBody(),
        }),
      /EPOCH_MISMATCH/,
    )
    assert.equal(precheckCalls.length, 0)
  })

  it('fail-closes authz DB failures before reserve', async () => {
    const { runtime, precheckCalls } = makeRuntime({
      authz: async () => {
        throw new Error('users table missing')
      },
    })
    await assert.rejects(
      () =>
        runtime.handle({
          path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
          identity: IDENTITY,
          body: admitBody(),
        }),
      /AUTHZ_UNAVAILABLE/,
    )
    assert.equal(precheckCalls.length, 0)
  })

  it('releases the reservation when journal insert fails after admit checks', async () => {
    const { runtime, releaseCalls, precheckCalls } = makeRuntime({ journalAdmitted: false })
    await assert.rejects(
      () =>
        runtime.handle({
          path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
          identity: IDENTITY,
          body: admitBody(),
        }),
      /JOURNAL_CONFLICT/,
    )
    assert.equal(precheckCalls.length, 1)
    assert.equal(releaseCalls.length, 1)
    assert.deepEqual((releaseCalls[0] as { reservation: { requestId: string } }).reservation, {
      userId: '42',
      requestId: REQUEST_ID,
    })
  })

  it('keeps frozen snapshot price after catalog and cache prices change', async () => {
    const admitted = defaultSnapshot({ prices: { 'gpt-5.6-sol': { inputPerMtok: 111n, multiplier: '2.000' } } })
    const later = defaultSnapshot({ prices: { 'gpt-5.6-sol': { inputPerMtok: 777n, multiplier: '9.000' } } })
    const { runtime, journals, journalCalls, replaceSnapshot } = makeRuntime({
      snapshot: admitted,
      agentMul: '1.500',
    })
    await runtime.handle({
      path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
      identity: IDENTITY,
      body: admitBody(),
    })
    const frozenAtAdmit = parseBillingPricing(
      (journalCalls[0] as { ctxJson: { billingPricing: unknown } }).ctxJson.billingPricing,
      'gpt-5.6-sol',
    )
    assert.ok(frozenAtAdmit)
    assert.equal(frozenAtAdmit.input_per_mtok, 111n)
    assert.equal(frozenAtAdmit.multiplier, '3.000')
    replaceSnapshot(later)
    await runtime.handle({
      path: DELEGATE_ENGINE_BILLING_SETTLE_PATH,
      identity: IDENTITY,
      body: {
        requestId: REQUEST_ID,
        status: 'success',
        durationMs: 4,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    })
    const stillFrozen = parseBillingPricing(journals.get(REQUEST_ID)?.ctx.billingPricing, 'gpt-5.6-sol')
    assert.ok(stillFrozen)
    assert.equal(stillFrozen.input_per_mtok, 111n)
    assert.equal(stillFrozen.multiplier, '3.000')
    assert.notEqual(stillFrozen.input_per_mtok, later.billingPricingFor('gpt-5.6-sol')?.input_per_mtok)
  })

  it('regular codex delegate gets the same master-issued route (OCV5-729)', async () => {
    const { runtime, advisorRouteCalls, journalCalls } = makeRuntime({
      advisorRoute: { kind: 'official_oauth', groupId: '9' },
    })
    const result = await runtime.handle({
      path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
      identity: IDENTITY,
      body: admitBody(),
    })
    assert.equal(result.requestId, REQUEST_ID)
    assert.deepEqual(result.route, { kind: 'official_oauth', groupId: '9' })
    assert.equal(advisorRouteCalls.length, 1)
    assert.equal((advisorRouteCalls[0] as { modelId: string }).modelId, 'gpt-5.6-sol')
    assert.equal(
      (journalCalls[0] as { ctxJson: { advisorRouteKind: string } }).ctxJson.advisorRouteKind,
      'official_oauth',
    )
  })

  it('antigravity delegate never requests a codex delegate route (OCV5-729 / OCV5-1090)', async () => {
    const { runtime, advisorRouteCalls } = makeRuntime({
      advisorRoute: { kind: 'official_oauth', groupId: '9' },
    })
    const result = await runtime.handle({
      path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
      identity: IDENTITY,
      body: {
        model: AG_MODEL,
        engine: 'antigravity',
        agentId: 'auditor',
        delegateAgentId: 'auditor',
        sessionKey: 'agent:auditor:delegate:main:1',
      },
    })
    assert.equal(result.requestId, REQUEST_ID)
    assert.equal(advisorRouteCalls.length, 0)
    assert.equal('route' in result, false)
  })

  it('advisor antigravity consult admits with advisor sessionKey, settles, and abandons cleanly', async () => {
    const parentTurnKey = 'c'.repeat(64)
    const advisorSessionKey = `advisor:${parentTurnKey}:consult-agy-1`
    const { runtime, journals, advisorRouteCalls, antigravityCalls } = makeRuntime({
      advisorRoute: { kind: 'official_oauth', groupId: '9' },
      antigravity: {
        settle: async () => ({
          settled: { settledCostCredits: 120n, ledgerId: 7001n, usageId: 8001n },
        }),
      },
    })
    const admitted = await runtime.handle({
      path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
      identity: IDENTITY,
      body: {
        model: AG_MODEL,
        engine: 'antigravity',
        agentId: 'advisor',
        delegateAgentId: 'advisor',
        sessionKey: advisorSessionKey,
        parentSessionId: 'wsess-parent-1',
        parentTurnKey,
      },
    })
    assert.equal(admitted.requestId, REQUEST_ID)
    assert.equal(advisorRouteCalls.length, 0)
    assert.equal(journals.get(REQUEST_ID)?.ctx.source, 'delegate_antigravity')
    assert.equal(journals.get(REQUEST_ID)?.ctx.delegateAgentId, 'advisor')

    const settled = await runtime.handle({
      path: DELEGATE_ENGINE_BILLING_SETTLE_PATH,
      identity: IDENTITY,
      body: {
        requestId: REQUEST_ID,
        engineSessionId: admitted.engineSessionId,
        status: 'success',
        durationMs: 250,
        delegateAgentId: 'advisor',
        parentSessionId: 'wsess-parent-1',
        parentTurnKey,
      },
    })
    assert.deepEqual(settled, { settled: true })
    assert.equal(antigravityCalls.settle.length, 1)
    assert.equal(
      (antigravityCalls.settle[0] as { attribution?: { delegateAgentId?: string } }).attribution
        ?.delegateAgentId,
      'advisor',
    )
    assert.equal(antigravityCalls.finalize.length, 1)
  })

  it('advisor official_oauth returns kind metadata without a hardcoded loopback URL', async () => {
    const { runtime, advisorRouteCalls, journalCalls } = makeRuntime({
      advisorRoute: { kind: 'official_oauth', groupId: '9' },
    })
    const result = await runtime.handle({
      path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
      identity: IDENTITY,
      body: admitBody({ agentId: 'advisor', delegateAgentId: 'advisor', model: 'gpt-5.6-sol' }),
    })
    assert.deepEqual(result.route, { kind: 'official_oauth', groupId: '9' })
    assert.equal(JSON.stringify(result).includes('18789'), false)
    assert.equal((advisorRouteCalls[0] as { modelId: string; containerId: number }).modelId, 'gpt-5.6-sol')
    assert.equal((advisorRouteCalls[0] as { containerId: number }).containerId, 7)
    assert.equal((journalCalls[0] as { ctxJson: { advisorRouteKind: string } }).ctxJson.advisorRouteKind, 'official_oauth')
  })

  it('advisor api_relay stores the opaque token and expires it on abandon', async () => {
    const token = 'cd'.repeat(32)
    const { runtime, journals, expireCalls } = makeRuntime({
      advisorRoute: {
        kind: 'api_relay',
        token,
        modelProvider: 'api111',
        providerName: 'Yunwu',
        wireApi: 'responses',
        preferredAuthMethod: 'apikey',
        disableResponseStorage: true,
      },
    })
    const result = await runtime.handle({
      path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
      identity: IDENTITY,
      body: admitBody({ agentId: 'advisor', delegateAgentId: 'advisor' }),
    })
    assert.equal((result.route as { kind: string }).kind, 'api_relay')
    assert.equal((result.route as { token: string }).token, token)
    assert.equal('baseUrl' in (result.route as object), false)
    assert.equal(journals.get(REQUEST_ID)?.ctx.advisorRouteToken, token)
    await runtime.handle({
      path: DELEGATE_ENGINE_BILLING_ABANDON_PATH,
      identity: IDENTITY,
      body: { requestId: REQUEST_ID },
    })
    assert.deepEqual(expireCalls, [token])
  })

  it('advisor unavailable still returns the original requestId', async () => {
    const { runtime, abortCalls, journalCalls } = makeRuntime({
      advisorRoute: { kind: 'unavailable', reason: 'no_bound_codex_account' },
    })
    const result = await runtime.handle({
      path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
      identity: IDENTITY,
      body: admitBody({ agentId: 'advisor', delegateAgentId: 'advisor' }),
    })
    assert.equal(result.requestId, REQUEST_ID)
    assert.deepEqual(result.route, { kind: 'unavailable', reason: 'no_bound_codex_account' })
    assert.equal(journalCalls.length, 1)
    assert.equal(abortCalls.length, 0)
  })

  it('advisor official group mismatch returns unavailable with the original requestId', async () => {
    const { selectAdvisorCodexAdmitRoute } = await import('../billing/advisorCodexAdmitRoute.js')
    const { runtime, journalCalls, abortCalls, advisorRouteCalls } = makeRuntime({
      advisorRoute: async () =>
        selectAdvisorCodexAdmitRoute({
          containerId: 11,
          userId: 42n,
          modelId: 'gpt-5.6-sol',
          createRoute: async () => ({ kind: 'official_oauth', groupId: '9' }),
          readBinding: async () => ({
            codexAccountId: 53n,
            userId: 42n,
            state: 'active',
            provider: 'codex',
            accountStatus: 'active',
            accountGroupId: 8n,
          }),
        }),
    })
    const result = await runtime.handle({
      path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
      identity: IDENTITY,
      body: admitBody({ agentId: 'advisor', delegateAgentId: 'advisor' }),
    })
    assert.equal(result.requestId, REQUEST_ID)
    assert.deepEqual(result.route, { kind: 'unavailable', reason: 'bound_account_group_mismatch' })
    assert.equal(journalCalls.length, 1)
    assert.equal(abortCalls.length, 0)
    assert.equal(advisorRouteCalls.length, 1)
  })

  it('advisor binding lookup throw after precheck releases reservation and does not journal', async () => {
    const { selectAdvisorCodexAdmitRoute } = await import('../billing/advisorCodexAdmitRoute.js')
    const { runtime, journalCalls, releaseCalls, abortCalls } = makeRuntime({
      advisorRoute: async () =>
        selectAdvisorCodexAdmitRoute({
          containerId: 11,
          userId: 42n,
          modelId: 'gpt-5.6-sol',
          createRoute: async () => ({ kind: 'official_oauth', groupId: '9' }),
          readBinding: async () => {
            throw new Error('binding lookup failed')
          },
        }),
    })
    await assert.rejects(
      () =>
        runtime.handle({
          path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
          identity: IDENTITY,
          body: admitBody({ agentId: 'advisor', delegateAgentId: 'advisor' }),
        }),
      /ROUTE_UNAVAILABLE/,
    )
    assert.equal(journalCalls.length, 0)
    assert.equal(releaseCalls.length, 1)
    assert.equal(abortCalls.length, 0)
  })

  it('advisor selector throw after precheck releases reservation and does not journal', async () => {
    const { runtime, journalCalls, releaseCalls, abortCalls } = makeRuntime({
      advisorRouteThrow: new Error('db down'),
    })
    await assert.rejects(
      () =>
        runtime.handle({
          path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
          identity: IDENTITY,
          body: admitBody({ agentId: 'advisor', delegateAgentId: 'advisor' }),
        }),
      /ROUTE_UNAVAILABLE/,
    )
    assert.equal(journalCalls.length, 0)
    assert.equal(releaseCalls.length, 1)
    assert.equal(abortCalls.length, 0)
  })
})


describe('Retired Grok delegate admission fails closed before reserve or journal (OCV5-1090)', () => {
  const grokBody = () => admitBody({ model: 'grok-build', engine: 'grok' })
  for (const [name, body, opts] of [
    ['standard grok-build admit', grokBody(), {}],
    ['missing route', { ...grokBody(), grokRouteToken: undefined }, {}],
    ['foreign or expired route', grokBody(), { grokRouteMatches: false }],
    ['wrong upstream', grokBody(), { snapshot: defaultSnapshot({ grokUpstream: 'grok-4.7-build-fast' }) }],
  ] as const) it(`rejects retired grok (${name}) before reserve or journal`, async () => {
    const rig = makeRuntime(opts)
    await assert.rejects(
      () => rig.runtime.handle({ path: DELEGATE_ENGINE_BILLING_ADMIT_PATH, identity: IDENTITY, body }),
      /DELEGATE_ENGINE_BILLING_MODEL_FAMILY_NOT_ALLOWED/,
    )
    assert.equal(rig.precheckCalls.length, 0); assert.equal(rig.journalCalls.length, 0); assert.equal(rig.journals.size, 0)
  })
})

// ── OCV5-738 / OCV5-897: 委派 antigravity 的 admit/settle/abandon 对账与四大家族纵深防御 ──

const AG_MODEL = 'antigravity-gemini-4-neon'
const AG_ROUTE_TOKEN = 'ef'.repeat(32)

function antigravityJournal(ctx: Record<string, unknown> = {}) {
  return {
    user_id: '42',
    container_id: '7',
    ctx: {
      source: 'delegate_antigravity',
      model: AG_MODEL,
      delegateAgentId: 'auditor',
      parentSessionId: 'web-parent',
      parentTurnKey: 'c'.repeat(64),
      antigravityRouteToken: AG_ROUTE_TOKEN,
      ...ctx,
    },
  }
}

function antigravitySettleBody(over: Record<string, unknown> = {}) {
  return {
    requestId: REQUEST_ID,
    engineSessionId: `oceng-${'b'.repeat(48)}`,
    status: 'success',
    durationMs: 15,
    ...over,
  }
}

describe('delegate engine-billing antigravity reconciliation (OCV5-738)', () => {
  it('admits antigravity without minting a route at admit (two-phase)', async () => {
    const { runtime, journalCalls, advisorRouteCalls } = makeRuntime()
    const result = await runtime.handle({
      path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
      identity: IDENTITY,
      body: {
        model: AG_MODEL,
        engine: 'antigravity',
        agentId: 'auditor',
        delegateAgentId: 'auditor',
        sessionKey: 'agent:auditor:delegate:main:1',
        parentSessionId: 'web-parent',
      },
    })
    assert.equal(result.requestId, REQUEST_ID)
    assert.equal(result.route, undefined, 'route is minted by the antigravity endpoint')
    assert.equal(advisorRouteCalls.length, 0, 'antigravity must not borrow the codex route')
    const ctx = journalCalls[0] as { model: string; ctxJson: Record<string, unknown> }
    assert.equal(ctx.model, AG_MODEL)
    assert.equal(ctx.ctxJson.source, 'delegate_antigravity')
    assert.equal(ctx.ctxJson.delegateAgentId, 'auditor')
    assert.equal(ctx.ctxJson.antigravityRouteToken, undefined, 'token is persisted at mint')
    assert.equal(ctx.ctxJson.antigravityBudgetCredits, '100', 'persists full spendable balance for multi-step antigravity turn')
  })

  it('OCV5-897: rejects non-4-family antigravity models (claude / gpt-oss) before precheck or journal', async () => {
    for (const rejectedModel of ['antigravity-claude-sonnet-5.5', 'antigravity-gpt-oss-120b']) {
      const { runtime, precheckCalls, journalCalls } = makeRuntime()
      await assert.rejects(
        () =>
          runtime.handle({
            path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
            identity: IDENTITY,
            body: {
              model: rejectedModel,
              engine: 'antigravity',
              agentId: 'auditor',
              delegateAgentId: 'auditor',
              sessionKey: 'agent:auditor:delegate:main:1',
            },
          }),
        /^Error: DELEGATE_ENGINE_BILLING_MODEL_FAMILY_NOT_ALLOWED$/,
      )
      assert.equal(precheckCalls.length, 0, `${rejectedModel} must not reserve precheck`)
      assert.equal(journalCalls.length, 0, `${rejectedModel} must not start journal`)
    }
  })

  it('settles exactly once: expires the route, claims the journal, finalizes and releases the precheck', async () => {
    const { runtime, journals, antigravityCalls, releaseCalls } = makeRuntime()
    journals.set(REQUEST_ID, antigravityJournal())
    const result = await runtime.handle({
      path: DELEGATE_ENGINE_BILLING_SETTLE_PATH,
      identity: IDENTITY,
      body: antigravitySettleBody(),
    })
    assert.deepEqual(result, { settled: true })
    assert.deepEqual(antigravityCalls.expire, [AG_ROUTE_TOKEN])
    assert.deepEqual(antigravityCalls.expireForRequest, [REQUEST_ID])
    assert.deepEqual(antigravityCalls.claim, [REQUEST_ID])
    assert.equal(antigravityCalls.settle.length, 1)
    const settled = antigravityCalls.settle[0] as {
      requestId: string
      userId: bigint
      engineStatus: string
      attribution: unknown
    }
    assert.equal(settled.requestId, REQUEST_ID)
    assert.equal(settled.userId, 42n)
    assert.equal(settled.engineStatus, 'success')
    assert.deepEqual(settled.attribution, {
      delegateAgentId: 'auditor',
      parentSessionId: 'web-parent',
      parentTurnKey: 'c'.repeat(64),
    })
    assert.equal(antigravityCalls.finalize.length, 1)
    assert.deepEqual(antigravityCalls.finalize[0], {
      requestId: REQUEST_ID,
      finalCredits: 123n,
      ledgerId: 9n,
      usageId: 8n,
      settlementClaimId: 'claim-0001',
    })
    assert.equal(releaseCalls.length, 1, 'precheck reservation released once')
    assert.equal(antigravityCalls.abandon.length, 0)
  })

  it('settles a turn that never recorded usage by aborting the journal, not debiting', async () => {
    const { runtime, journals, antigravityCalls, abortCalls, releaseCalls } = makeRuntime({
      antigravity: { settle: async () => null },
    })
    journals.set(REQUEST_ID, antigravityJournal())
    const result = await runtime.handle({
      path: DELEGATE_ENGINE_BILLING_SETTLE_PATH,
      identity: IDENTITY,
      body: antigravitySettleBody(),
    })
    assert.deepEqual(result, { settled: false })
    assert.deepEqual(abortCalls, [REQUEST_ID])
    assert.equal(antigravityCalls.finalize.length, 0, 'no usage row means no debit')
    assert.deepEqual(antigravityCalls.releaseInflight, [REQUEST_ID])
    assert.equal(releaseCalls.length, 1)
  })

  it('repairs a missing turn row from durable usage_records instead of double-settling', async () => {
    const { runtime, journals, antigravityCalls, abortCalls } = makeRuntime({
      antigravity: {
        settle: async () => null,
        usageRows: [{ id: '77', ledger_id: '88', cost_credits: '456' }],
      },
    })
    journals.set(REQUEST_ID, antigravityJournal())
    const result = await runtime.handle({
      path: DELEGATE_ENGINE_BILLING_SETTLE_PATH,
      identity: IDENTITY,
      body: antigravitySettleBody(),
    })
    assert.deepEqual(result, { settled: true })
    assert.equal(abortCalls.length, 0)
    assert.deepEqual(antigravityCalls.finalize[0], {
      requestId: REQUEST_ID,
      finalCredits: 456n,
      ledgerId: 88n,
      usageId: 77n,
      settlementClaimId: 'claim-0001',
    })
  })

  it('treats an already-committed journal as settled and never debits twice', async () => {
    const { runtime, journals, antigravityCalls, releaseCalls } = makeRuntime({
      antigravity: { claim: async () => null, journalState: 'committed' },
    })
    journals.set(REQUEST_ID, antigravityJournal())
    const result = await runtime.handle({
      path: DELEGATE_ENGINE_BILLING_SETTLE_PATH,
      identity: IDENTITY,
      body: antigravitySettleBody(),
    })
    assert.deepEqual(result, { settled: true })
    assert.equal(antigravityCalls.settle.length, 0)
    assert.equal(antigravityCalls.finalize.length, 0)
    assert.equal(releaseCalls.length, 0)
  })

  it('hands a failed settle back to inflight so the durable retry can finish', async () => {
    const { runtime, journals, journalUpdates, antigravityCalls, releaseCalls } = makeRuntime({
      antigravity: {
        settle: async () => {
          throw new Error('db down')
        },
      },
    })
    journals.set(REQUEST_ID, antigravityJournal())
    await assert.rejects(
      () =>
        runtime.handle({
          path: DELEGATE_ENGINE_BILLING_SETTLE_PATH,
          identity: IDENTITY,
          body: antigravitySettleBody(),
        }),
      /db down/,
    )
    assert.equal(releaseCalls.length, 0, 'precheck stays reserved for the retry')
    assert.equal(
      journalUpdates.some(
        (u) =>
          u.sql.includes("state='inflight'") &&
          u.params[0] === REQUEST_ID &&
          u.params[1] === 'claim-0001',
      ),
      true,
    )
    assert.equal(antigravityCalls.abandon.length, 0)
  })

  it('abandons an antigravity admission exactly once across every resource', async () => {
    const { runtime, journals, antigravityCalls, abortCalls, releaseCalls } = makeRuntime()
    journals.set(REQUEST_ID, antigravityJournal())
    const result = await runtime.handle({
      path: DELEGATE_ENGINE_BILLING_ABANDON_PATH,
      identity: IDENTITY,
      body: { requestId: REQUEST_ID },
    })
    assert.deepEqual(result, { abandoned: true })
    assert.deepEqual(antigravityCalls.expire, [AG_ROUTE_TOKEN])
    assert.deepEqual(antigravityCalls.expireForRequest, [REQUEST_ID])
    assert.deepEqual(antigravityCalls.abandon, [REQUEST_ID])
    assert.deepEqual(antigravityCalls.releaseInflight, [REQUEST_ID])
    assert.deepEqual(abortCalls, [REQUEST_ID])
    assert.equal(releaseCalls.length, 1)
  })

  it('leaves grok abandon on the generic path (no antigravity cleanup)', async () => {
    const { runtime, journals, antigravityCalls, abortCalls } = makeRuntime()
    journals.set(REQUEST_ID, {
      user_id: '42',
      container_id: '7',
      ctx: { source: 'delegate_grok', model: 'grok-build' },
    })
    const result = await runtime.handle({
      path: DELEGATE_ENGINE_BILLING_ABANDON_PATH,
      identity: IDENTITY,
      body: { requestId: REQUEST_ID },
    })
    assert.deepEqual(result, { abandoned: true })
    assert.deepEqual(abortCalls, [REQUEST_ID])
    assert.deepEqual(antigravityCalls, {
      claim: [],
      finalize: [],
      settle: [],
      abandon: [],
      expire: [],
      expireForRequest: [],
      releaseInflight: [],
    })
  })

  it('settles using the journal frozen billingPricing snapshot instead of live cache (Blocker 2)', async () => {
    const { runtime, journals, antigravityCalls } = makeRuntime()
    journals.set(
      REQUEST_ID,
      antigravityJournal({
        billingPricing: {
          v: 1,
          modelId: AG_MODEL,
          displayName: 'Claude Sonnet 5.5',
          inputPerMtok: '3000',
          outputPerMtok: '15000',
          cacheReadPerMtok: '300',
          cacheWritePerMtok: '3750',
          multiplier: '2.000',
        },
      }),
    )
    const result = await runtime.handle({
      path: DELEGATE_ENGINE_BILLING_SETTLE_PATH,
      identity: IDENTITY,
      body: antigravitySettleBody(),
    })
    assert.deepEqual(result, { settled: true })
    const passedPricing = (antigravityCalls.settle[0] as { pricing: { get(m: string): any } }).pricing
    const resolved = passedPricing.get(AG_MODEL)
    assert.equal(resolved?.multiplier, '2.000')
    assert.equal(resolved?.input_per_mtok, 3000n)
  })

  it('keeps journal inflight for retry when settle returns null but turn row is still pending/has usage (Blocker 3)', async () => {
    const { runtime, journals, journalUpdates, abortCalls, releaseCalls } = makeRuntime({
      antigravity: {
        settle: async () => null,
        turnRows: [{ status: 'pending', has_usage: true }],
      },
    })
    journals.set(REQUEST_ID, antigravityJournal())
    await assert.rejects(
      () =>
        runtime.handle({
          path: DELEGATE_ENGINE_BILLING_SETTLE_PATH,
          identity: IDENTITY,
          body: antigravitySettleBody(),
        }),
      /DELEGATE_ANTIGRAVITY_SETTLE_RETRYABLE/,
    )
    assert.equal(abortCalls.length, 0, 'must not abort journal when turn is pending with usage')
    assert.equal(releaseCalls.length, 0, 'must keep precheck reserved for retry')
    assert.equal(
      journalUpdates.some((u) => u.sql.includes("state='inflight'") && u.params[0] === REQUEST_ID),
      true,
    )
  })

  it('OCV5-897 B1: abandon with recorded usage or pending turn durably hands off to frozen-price settlement (at-most-once)', async () => {
    for (const turnRow of [
      { status: 'pending', has_usage: true },
      { status: 'pending', has_usage: false },
      { status: 'abandoned', has_usage: true },
    ]) {
      const { runtime, journals, antigravityCalls, abortCalls, releaseCalls } = makeRuntime({
        antigravity: {
          turnRows: [turnRow],
          sumUsage: async () => ({
            promptTokens: 400n,
            candidatesTokens: 55n,
            thoughtsTokens: 0n,
            cachedTokens: 0n,
            calls: 1,
          }),
        },
      })
      journals.set(
        REQUEST_ID,
        antigravityJournal({
          billingPricing: {
            v: 1,
            modelId: AG_MODEL,
            displayName: 'Gemini 4 Neon',
            inputPerMtok: '3000',
            outputPerMtok: '15000',
            cacheReadPerMtok: '300',
            cacheWritePerMtok: '0',
            multiplier: '2.000',
          },
        }),
      )
      const res = await runtime.handle({
        path: DELEGATE_ENGINE_BILLING_ABANDON_PATH,
        identity: IDENTITY,
        body: { requestId: REQUEST_ID },
      })
      assert.deepEqual(res, { abandoned: false, settled: true })
      assert.equal(abortCalls.length, 0, 'must never abort journal when usage/pending exists')
      assert.equal(antigravityCalls.claim.length, 1, 'must claim journal for settlement')
      assert.equal(antigravityCalls.settle.length, 1, 'must settle usage via frozen pricing')
      const settled = antigravityCalls.settle[0] as {
        engineStatus: string
        pricing: { get(m: string): any }
      }
      assert.equal(settled.engineStatus, 'success', 'metered output must settle as success')
      assert.equal(settled.pricing.get(AG_MODEL)?.multiplier, '2.000')
      assert.equal(antigravityCalls.finalize.length, 1, 'must finalize journal to committed')
      assert.equal(releaseCalls.length, 1, 'must release precheck after journal finalize')
    }
    // Retry after already committed must be idempotent (0 extra settle/finalize calls)
    {
      const { runtime, journals, antigravityCalls } = makeRuntime({
        antigravity: {
          turnRows: [{ status: 'settled', has_usage: true }],
          claim: async () => null,
          journalState: 'committed',
        },
      })
      journals.set(REQUEST_ID, antigravityJournal())
      const retryRes = await runtime.handle({
        path: DELEGATE_ENGINE_BILLING_ABANDON_PATH,
        identity: IDENTITY,
        body: { requestId: REQUEST_ID },
      })
      assert.deepEqual(retryRes, { abandoned: false, settled: true })
      assert.equal(antigravityCalls.settle.length, 0)
      assert.equal(antigravityCalls.finalize.length, 0)
    }
  })

  it('OCV5-897 B1: resolveDelegateAntigravityEngineStatus promotes non-cancelled tape/HTTP errors with output and keeps USER_CANCELLED waived', async () => {
    const { resolveDelegateAntigravityEngineStatus } = await import('../billing/antigravitySettle.js')
    const withOutput = async () => ({
      promptTokens: 100n,
      candidatesTokens: 25n,
      thoughtsTokens: 0n,
      cachedTokens: 0n,
      calls: 1,
    })
    const zeroOutput = async () => ({
      promptTokens: 100n,
      candidatesTokens: 0n,
      thoughtsTokens: 0n,
      cachedTokens: 0n,
      calls: 1,
    })
    const dummyPool = { query: async () => ({ rows: [] }) } as never
    assert.equal(
      await resolveDelegateAntigravityEngineStatus(dummyPool, REQUEST_ID, 42n, 'error', 'ENGINE_ERROR', withOutput),
      'success',
    )
    assert.equal(
      await resolveDelegateAntigravityEngineStatus(dummyPool, REQUEST_ID, 42n, 'error', 'USER_CANCELLED', withOutput),
      'error',
    )
    assert.equal(
      await resolveDelegateAntigravityEngineStatus(dummyPool, REQUEST_ID, 42n, 'error', 'ENGINE_ERROR', zeroOutput),
      'error',
    )
  })

  it('OCV5-897 B1: settleDurableAntigravityBilling promotes tape error with metered output using frozen pricing and keeps USER_CANCELLED waived', async () => {
    const { settleDurableAntigravityBilling } = await import('../billing/durableAntigravityBilling.js')
    const runTapeCase = async (terminalCode: 'ENGINE_ERROR' | 'USER_CANCELLED') => {
      const seenSettles: Array<{ engineStatus: string; terminalCode?: string | null; multiplier?: string }> = []
      const fakePool = {
        async query(sql: string) {
          if (sql.includes('FROM request_finalize_journal')) {
            return {
              rows: [
                {
                  user_id: '42',
                  state: 'inflight',
                  ctx: {
                    source: 'delegate_antigravity',
                    model: AG_MODEL,
                    billingPricing: {
                      v: 1,
                      modelId: AG_MODEL,
                      displayName: 'Gemini 4 Neon',
                      inputPerMtok: '3000',
                      outputPerMtok: '15000',
                      cacheReadPerMtok: '300',
                      cacheWritePerMtok: '0',
                      multiplier: '2.000',
                    },
                  },
                },
              ],
              rowCount: 1,
            }
          }
          if (sql.includes('FROM antigravity_turns')) {
            return { rows: [{ user_id: '42', status: 'pending', session_id: 's-1' }], rowCount: 1 }
          }
          if (sql.includes('FROM antigravity_relay_usage')) {
            return {
              rows: [
                {
                  route_model_id: AG_MODEL,
                  upstream_model: '',
                  prompt: '500',
                  candidates: '80',
                  thoughts: '0',
                  cached: '0',
                  calls: '1',
                  monitoring_calls: '0',
                  retired: false,
                },
              ],
              rowCount: 1,
            }
          }
          if (sql.includes('UPDATE request_finalize_journal')) {
            return { rows: [{ request_id: REQUEST_ID }], rowCount: 1 }
          }
          return { rows: [], rowCount: 0 }
        },
      }
      await settleDurableAntigravityBilling(
        {
          pgPool: fakePool as never,
          pricing: { get: () => CACHE_DECOY } as never,
          expireRoute: async () => {},
          expireRouteForRequest: async () => {},
          settleTurnFn: async (args) => {
            seenSettles.push({
              engineStatus: args.engineStatus,
              terminalCode: args.terminalCode,
              multiplier: args.pricing.get(AG_MODEL)?.multiplier,
            })
            return {
              turn: {
                requestId: REQUEST_ID,
                userId: 42n,
                modelId: AG_MODEL,
                sessionId: 's-1',
                traceId: null,
                turnKey: null,
                parentTurnKey: null,
              },
              settled: {
                settledCostCredits: args.engineStatus === 'success' ? 200n : 0n,
                debitedCredits: args.engineStatus === 'success' ? 200n : 0n,
                balanceAfter: args.engineStatus === 'success' ? 800n : null,
                ledgerId: args.engineStatus === 'success' ? 11n : null,
                usageId: 22n,
              },
              released: { tokens: 0 },
            } as never
          },
        },
        42n,
        {
          engine: 'antigravity',
          requestId: REQUEST_ID,
          engineSessionId: `oceng-${'b'.repeat(48)}`,
          status: 'error',
          terminalCode: terminalCode === 'USER_CANCELLED' ? 'USER_CANCELLED' : undefined,
          durationMs: 20,
        },
      )
      return seenSettles
    }
    const errSettles = await runTapeCase('ENGINE_ERROR')
    assert.equal(errSettles.length, 1)
    assert.equal(errSettles[0]?.engineStatus, 'success', 'non-cancelled tape error with output must settle as success')
    assert.equal(errSettles[0]?.multiplier, '2.000', 'must use frozen billingPricing')
    const cancelSettles = await runTapeCase('USER_CANCELLED')
    assert.equal(cancelSettles.length, 1)
    assert.equal(cancelSettles[0]?.engineStatus, 'error', 'USER_CANCELLED must remain waived')
    assert.equal(cancelSettles[0]?.terminalCode, 'USER_CANCELLED')
  })

  it('OCV5-897 B1: abandon propagates abandonAntigravityTurn errors instead of swallowing them', async () => {
    const { runtime, journals, abortCalls, releaseCalls } = makeRuntime({
      antigravity: {
        abandon: async () => {
          throw new Error('pg write failed')
        },
      },
    })
    journals.set(REQUEST_ID, antigravityJournal())
    await assert.rejects(
      () =>
        runtime.handle({
          path: DELEGATE_ENGINE_BILLING_ABANDON_PATH,
          identity: IDENTITY,
          body: { requestId: REQUEST_ID },
        }),
      /pg write failed/,
    )
    assert.equal(abortCalls.length, 0)
    assert.equal(releaseCalls.length, 0)
  })

  it('OCV5-897 B1: settle promotes status=error to success when non-retired relay output tokens > 0 (except USER_CANCELLED)', async () => {
    // Non-cancelled error with metered output -> promoted to success, retaining terminalCode
    {
      const { runtime, journals, antigravityCalls } = makeRuntime({
        antigravity: {
          sumUsage: async () => ({
            promptTokens: 500n,
            candidatesTokens: 42n,
            thoughtsTokens: 0n,
            cachedTokens: 0n,
            calls: 1,
          }),
        },
      })
      journals.set(REQUEST_ID, antigravityJournal())
      const result = await runtime.handle({
        path: DELEGATE_ENGINE_BILLING_SETTLE_PATH,
        identity: IDENTITY,
        body: antigravitySettleBody({ status: 'error', terminalCode: 'ENGINE_ERROR' }),
      })
      assert.deepEqual(result, { settled: true })
      const settled = antigravityCalls.settle[0] as { engineStatus: string; terminalCode?: string }
      assert.equal(settled.engineStatus, 'success')
      assert.equal(settled.terminalCode, 'ENGINE_ERROR')
    }
    // USER_CANCELLED with metered output -> stays error (user-cancel semantics preserved)
    {
      const { runtime, journals, antigravityCalls } = makeRuntime({
        antigravity: {
          sumUsage: async () => ({
            promptTokens: 500n,
            candidatesTokens: 42n,
            thoughtsTokens: 0n,
            cachedTokens: 0n,
            calls: 1,
          }),
        },
      })
      journals.set(REQUEST_ID, antigravityJournal())
      const result = await runtime.handle({
        path: DELEGATE_ENGINE_BILLING_SETTLE_PATH,
        identity: IDENTITY,
        body: antigravitySettleBody({ status: 'error', terminalCode: 'USER_CANCELLED' }),
      })
      assert.deepEqual(result, { settled: true })
      const settled = antigravityCalls.settle[0] as { engineStatus: string; terminalCode?: string }
      assert.equal(settled.engineStatus, 'error')
      assert.equal(settled.terminalCode, 'USER_CANCELLED')
    }
    // Non-cancelled error with 0 output tokens -> stays error (genuine zero-output failure waived)
    {
      const { runtime, journals, antigravityCalls } = makeRuntime({
        antigravity: {
          sumUsage: async () => ({
            promptTokens: 500n,
            candidatesTokens: 0n,
            thoughtsTokens: 0n,
            cachedTokens: 0n,
            calls: 1,
          }),
        },
      })
      journals.set(REQUEST_ID, antigravityJournal())
      const result = await runtime.handle({
        path: DELEGATE_ENGINE_BILLING_SETTLE_PATH,
        identity: IDENTITY,
        body: antigravitySettleBody({ status: 'error', terminalCode: 'ENGINE_ERROR' }),
      })
      assert.deepEqual(result, { settled: true })
      const settled = antigravityCalls.settle[0] as { engineStatus: string }
      assert.equal(settled.engineStatus, 'error')
    }
  })
})

describe('OCV5-895 B1: admit returns positive precheck creditBudgetFen for mid-turn protection', () => {
  it('returns creditBudgetFen string for codex and antigravity when balance > 0n (and rejects retired grok)', async () => {
    const codex = makeRuntime({ advisorRoute: { kind: 'official_oauth', groupId: '9' } })
    const codexRes = await codex.runtime.handle({
      path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
      identity: IDENTITY,
      body: admitBody({ model: 'gpt-5.6-sol', engine: 'codex' }),
    })
    assert.equal(codexRes.creditBudgetFen, '100')

    const grok = makeRuntime()
    await assert.rejects(
      () =>
        grok.runtime.handle({
          path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
          identity: IDENTITY,
          body: admitBody({ model: 'grok-build', engine: 'grok' }),
        }),
      /DELEGATE_ENGINE_BILLING_MODEL_FAMILY_NOT_ALLOWED/,
    )

    const ag = makeRuntime()
    const agRes = await ag.runtime.handle({
      path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
      identity: IDENTITY,
      body: {
        model: AG_MODEL,
        engine: 'antigravity',
        agentId: 'auditor',
        delegateAgentId: 'auditor',
        sessionKey: 'agent:auditor:delegate:main:1',
      },
    })
    assert.equal(agRes.creditBudgetFen, '100')
  })

  it('omits creditBudgetFen when precheck balance is non-positive', async () => {
    const zeroBalance = createDelegateEngineBillingRuntime({
      isPlatformPresetPaused,
      getPool: () => ({ query: async () => ({ rows: [] }) }) as never,
      preCheckRedis: {} as never,
      pricing: { get: () => undefined } as never,
      catalog: { assertFresh: async () => defaultSnapshot() },
      loadUserModelAuthz: async () => PUBLIC_AUTHZ,
      newRequestId: () => REQUEST_ID,
      getAgentCostMultiplierFn: async () => '1.000',
      preCheckWithCostFn: async () => ({
        maxCost: 10n,
        balance: 0n,
        capped: true,
        originalMaxCost: 10n,
        reservation: { userId: '42', requestId: REQUEST_ID },
      }),
      startInflightJournalFn: async () => true,
      createCodexDelegateRoute: async () => ({ kind: 'official_oauth', groupId: '9' }),
      attributeOpenTurnFn: async () => null,
    })
    const res = await zeroBalance.handle({
      path: DELEGATE_ENGINE_BILLING_ADMIT_PATH,
      identity: IDENTITY,
      body: admitBody({ model: 'gpt-5.6-sol', engine: 'codex' }),
    })
    assert.equal('creditBudgetFen' in res, false)
  })
})
