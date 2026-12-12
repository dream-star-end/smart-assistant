import { switchPriceDominated } from '../billing/modelSwitchCost.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Pool } from 'pg'
import type { ModelPricing } from '../billing/pricing.js'
import { PricingCache } from '../billing/pricing.js'
import { ModelCatalogSnapshot, type ModelCatalogCache } from '../billing/modelCatalog.js'
import { makeModelSwitchCostTargetResolver } from '../billing/modelSwitchCostTarget.js'
import {
  readSwitchCostPolicy,
  expensiveSwitch,
  switchCostRange,
} from '../billing/modelSwitchCostPolicy.js'
import {
  effectiveSwitchCostModel,
  ModelSwitchCostService,
  ModelSwitchCostError,
} from '../billing/modelSwitchCost.js'
import type { SwitchContext } from '../billing/modelSwitchCostContext.js'
const policy = readSwitchCostPolicy({})
const price = (
  id: string,
  input: number,
  output: number,
  read: number,
  write: number,
  multiplier = '1.000',
) =>
  ({
    model_id: id,
    display_name: id,
    input_per_mtok: BigInt(input),
    output_per_mtok: BigInt(output),
    cache_read_per_mtok: BigInt(read),
    cache_write_per_mtok: BigInt(write),
    multiplier,
  }) as ModelPricing

test('cost threshold filters cheap/small changes and covers large absolute changes', () => {
  assert.equal(expensiveSwitch(128n, 5n, policy), true)
  assert.equal(expensiveSwitch(10n, 5n, policy), false)
  assert.equal(expensiveSwitch(50n, 100n, policy), false)
  assert.equal(expensiveSwitch(510n, 400n, policy), true)
  assert.throws(() => readSwitchCostPolicy({ OC_MODEL_SWITCH_MIN_CREDITS: '-1' }))
  assert.throws(() => readSwitchCostPolicy({ OC_MODEL_SWITCH_RATIO_MILLI: '1000' }))
})
test('new input cannot inherit old cache hits', () => {
  const result = switchCostRange({
    contextTokens: 1000000,
    additionalTokens: 1000000,
    output: [0, 0],
    calls: 1,
    price: price('x', 100, 0, 1, 0),
    warmRatio: 1,
  })
  assert.equal(result.expectedCredits, '101')
})
test('cold context is input OR cache write, and predicted requests round separately', () => {
  assert.equal(
    switchCostRange({
      contextTokens: 1000000,
      additionalTokens: 0,
      output: [0, 0],
      calls: 1,
      price: price('x', 100, 0, 10, 125),
      warmRatio: 0,
    }).expectedCredits,
    '126',
  )
  assert.equal(
    switchCostRange({
      contextTokens: 1,
      additionalTokens: 0,
      output: [0, 0],
      calls: 3,
      price: price('x', 1, 0, 1, 0),
      warmRatio: 0,
    }).expectedCredits,
    '3',
  )
})
function fixture() {
  let now = 1000
  let balance = 10000n
  const source = price('gpt-6-luna', 53, 265, 11, 64, '0.400')
  let target = price('gpt-6-astra', 598, 3598, 60, 0)
  const pricing = new PricingCache()
  pricing._setForTests([source, target])
  const context: SwitchContext = {
    revision: 7,
    fingerprint: 'root-v7',
    sourceModel: source.model_id,
    sourceAgent: 'main',
    tokens: 200453,
    source: 'last-call',
    warmRatio: 0,
    outputs: [7],
    calls: 1,
    lastOutputTokens: 7,
  }
  const pool = { query: async () => ({ rows: [{ cost_multiplier: '1.000' }] }) } as unknown as Pool
  const service = new ModelSwitchCostService({
    pool,
    pricing,
    secret: 'unit-test-secret-no-credential',
    policy,
    now: () => now,
    balance: async () => balance,
    readContext: async () => ({ ...context }),
    sourceEngine: () => 'codex',
    resolveTarget: async () => ({ pricing: target, engine: 'codex', contextWindow: 258400 }),
  })
  const request = {
    sessionId: 'own-session',
    requestId: 'm-switch-1',
    targetModel: target.model_id,
    agentId: 'main',
  }
  return {
    service,
    request,
    context,
    expire: () => {
      now += 300001
    },
    setBalance: (n: bigint) => {
      balance = n
    },
    changePrice: () => {
      target = { ...target, input_per_mtok: 599n }
    },
  }
}
const confirmation = (e: unknown) =>
  e instanceof ModelSwitchCostError && e.code === 'MODEL_SWITCH_CONFIRMATION_REQUIRED'
test('real 200k pricing fixture produces raw credit quote and a scoped consent', async () => {
  const f = fixture()
  const q = await f.service.quote('765', f.request)
  assert.equal(q.requiresConfirmation, true)
  assert.equal(q.targetCost!.expectedCredits, '128')
  assert.equal(q.currentCost!.expectedCredits, '5')
  assert.equal(q.contextTokens, 200453)
  assert.ok(BigInt(q.targetCost!.lowCredits) <= 125n && BigInt(q.targetCost!.highCredits) >= 125n)
  await assert.rejects(f.service.assertAuthorized('765', f.request, q.quoteToken), confirmation)
  const c = await f.service.confirm('765', f.request, q.quoteToken!)
  assert.ok(c.consent)
  await f.service.assertAuthorized('765', f.request, c.consent)
  await assert.rejects(f.service.assertAuthorized('766', f.request, c.consent), confirmation)
  await assert.rejects(
    f.service.assertAuthorized('765', { ...f.request, requestId: 'm-other' }, c.consent),
    confirmation,
  )
  await assert.rejects(
    f.service.assertAuthorized(
      '765',
      { ...f.request, text: 'new material '.repeat(200000) },
      c.consent,
    ),
    confirmation,
  )
  await assert.rejects(
    f.service.assertAuthorized('765', f.request, `${c.consent!.slice(0, -2)}xx`),
    confirmation,
  )
})
test('changed context, price, expiry and balance require fresh user action', async () => {
  for (const change of ['context', 'price', 'expiry', 'balance'] as const) {
    const f = fixture()
    const q = await f.service.quote('765', f.request)
    const c = await f.service.confirm('765', f.request, q.quoteToken!)
    if (change === 'context') f.context.revision++
    if (change === 'price') f.changePrice()
    if (change === 'expiry') f.expire()
    if (change === 'balance') f.setBalance(1n)
    await assert.rejects(
      f.service.assertAuthorized('765', f.request, c.consent),
      (e) =>
        e instanceof ModelSwitchCostError &&
        (e.code === 'MODEL_SWITCH_CONFIRMATION_REQUIRED' ||
          e.code === 'MODEL_SWITCH_INSUFFICIENT_BALANCE'),
    )
  }
})
test('insufficient balance cannot obtain a consent', async () => {
  const f = fixture()
  f.setBalance(1n)
  const q = await f.service.quote('765', f.request)
  assert.equal(q.canConfirm, false)
  await assert.rejects(
    f.service.confirm('765', f.request, q.quoteToken!),
    (e) => e instanceof ModelSwitchCostError && e.code === 'MODEL_SWITCH_INSUFFICIENT_BALANCE',
  )
})

test('B uses null counts/costs, effective prices and explicit scoped risk consent', async () => {
  const f = fixture()
  f.context.tokens = null
  f.context.source = 'unknown'
  const q = await f.service.quote('765', f.request)
  assert.equal(q.mode, 'risk')
  assert.equal(q.contextTokens, null)
  assert.equal(q.targetCost, null)
  assert.equal(q.currentCost, null)
  assert.equal(q.targetUnitPrice?.input, '598')
  assert.equal(q.balanceCredits, '10000')
  await assert.rejects(f.service.assertAuthorized('765', f.request), confirmation)
  await assert.rejects(f.service.assertAuthorized('765', f.request, q.quoteToken), confirmation)
  const c = await f.service.confirm('765', f.request, q.quoteToken!)
  await f.service.assertAuthorized('765', f.request, c.consent)
  f.context.tokens = 200453
  f.context.source = 'last-call'
  await assert.rejects(f.service.assertAuthorized('765', f.request, c.consent), confirmation)
})
test('balance changes that still cover the estimate do not invalidate confirmation', async () => {
  for (const mode of ['estimate', 'risk']) {
    const f = fixture()
    if (mode === 'risk') {
      f.context.tokens = null
      f.context.source = 'unknown'
    }
    const q = await f.service.quote('765', f.request)
    f.setBalance(9000n)
    const c = await f.service.confirm('765', f.request, q.quoteToken!)
    assert.ok(c.consent)
    await f.service.assertAuthorized('765', f.request, c.consent)
    f.setBalance(0n)
    await assert.rejects(
      f.service.assertAuthorized('765', f.request, c.consent),
      (e) => e instanceof ModelSwitchCostError && e.code === 'MODEL_SWITCH_INSUFFICIENT_BALANCE',
    )
    await assert.rejects(
      f.service.confirm('765', f.request, q.quoteToken!),
      (e) => e instanceof ModelSwitchCostError && e.code === 'MODEL_SWITCH_INSUFFICIENT_BALANCE',
    )
  }
})
test('expected-cost boundary gates quote, confirmation and dispatch without relaxing consent', async () => {
  for (const tokens of [200453, 5000]) {
    const f = fixture()
    f.context.tokens = tokens
    const shown = await f.service.quote('765', f.request)
    const expected = BigInt(shown.targetCost!.expectedCredits)
    assert.ok(expected < BigInt(shown.targetCost!.highCredits))
    f.setBalance(expected)
    const q = await f.service.quote('765', f.request)
    assert.equal(q.canConfirm, true)
    assert.equal(q.targetCost!.highCredits, shown.targetCost!.highCredits)
    let consent: string | undefined
    if (q.requiresConfirmation) {
      await assert.rejects(f.service.assertAuthorized('765', f.request), confirmation)
      consent = (await f.service.confirm('765', f.request, shown.quoteToken!)).consent
    }
    await f.service.assertAuthorized('765', f.request, consent)
    f.setBalance(expected - 1n)
    assert.equal((await f.service.quote('765', f.request)).canConfirm, false)
    await assert.rejects(
      f.service.assertAuthorized('765', f.request, consent),
      (e) => e instanceof ModelSwitchCostError && e.code === 'MODEL_SWITCH_INSUFFICIENT_BALANCE',
    )
    if (shown.quoteToken)
      await assert.rejects(
        f.service.confirm('765', f.request, shown.quoteToken),
        (e) => e instanceof ModelSwitchCostError && e.code === 'MODEL_SWITCH_INSUFFICIENT_BALANCE',
      )
  }
})
test('new/empty and actual same model do not ask, attachments require B', async () => {
  const f = fixture()
  f.context.source = 'empty'
  assert.equal((await f.service.quote('765', f.request)).requiresConfirmation, false)
  f.context.source = 'unchanged'
  assert.equal((await f.service.quote('765', f.request)).requiresConfirmation, false)
  f.context.source = 'last-call'
  const q = await f.service.quote('765', { ...f.request, mediaCount: 1 })
  assert.equal(q.mode, 'risk')
  assert.equal(q.targetCost, null)
})
test('database failure is not converted into an exempt quote', async () => {
  const f = fixture()
  Object.defineProperty(f.context, 'source', {
    get() {
      throw new Error('read failure')
    },
  })
  await assert.rejects(f.service.quote('765', f.request), /read failure/)
})

test('engine-specific estimation follows actual settlement, not a global agent surcharge', async () => {
  const source = price('gpt-6-luna', 53, 265, 11, 64, '0.400')
  const target = price('gpt-6-astra', 598, 3598, 60, 0)
  const pricing = new PricingCache()
  pricing._setForTests([source, target])
  const pool = {
    query: async (_sql: string, args: string[]) => ({
      rows: [{ cost_multiplier: args[0].startsWith('source') ? '1000.000' : '2.000' }],
    }),
  } as unknown as Pool
  for (const engine of ['ccb', 'codex']) {
    const ctx: SwitchContext = {
      revision: 1,
      fingerprint: 'small-known',
      sourceModel: source.model_id,
      sourceAgent: 'source-ccb-quote-only',
      tokens: 200453,
      source: 'last-call',
      warmRatio: 0,
      outputs: [7],
      calls: 1,
      lastOutputTokens: 7,
    }
    const service = new ModelSwitchCostService({
      pool,
      pricing,
      secret: 'fixture-secret',
      balance: async () => 10000n,
      readContext: async () => ctx,
      sourceEngine: () => 'ccb',
      resolveTarget: async () => ({ pricing: target, engine, contextWindow: 258400 }),
    })
    const quote = await service.quote('765', {
      sessionId: 'fixture',
      requestId: 'm-engine-prices',
      targetModel: target.model_id,
      agentId: `target-${engine}-quote-only`,
    })
    assert.equal(quote.targetUnitPrice?.input, engine === 'codex' ? '1196' : '598')
    assert.equal(quote.currentCost?.expectedCredits, '6') // CCB cold write rate64, not its 1000x agent override.
    assert.equal(quote.requiresConfirmation, true)
  }
})

test('unknown-count cheap waiver preserves free supported cache rates', () => {
  const cheap = price('gpt-6-luna', 53, 265, 11, 64, '0.400')
  const dear = price('gpt-6-astra', 598, 3598, 60, 0)
  assert.equal(switchPriceDominated(cheap, dear, 'codex', 'codex'), true)
  assert.equal(
    switchPriceDominated(cheap, { ...dear, cache_read_per_mtok: 0n }, 'codex', 'codex'),
    false,
  )
  assert.equal(switchPriceDominated(cheap, dear, 'codex', 'ccb'), false)
})

test('ODF-03: Opus to Sonnet downgrade is price-dominated and does not pop high-cost warning', async () => {
  const opus = price('claude-opus-4-6', 1500, 7500, 150, 1875)
  const sonnet = price('claude-sonnet-4-6', 300, 1500, 30, 375)
  // Per-dimension check: Sonnet is cheaper on every dimension even though
  // sonnet.cache_write (375) > opus.cache_read (150).
  assert.equal(switchPriceDominated(sonnet, opus, 'ccb', 'ccb'), true)
  assert.equal(switchPriceDominated(opus, sonnet, 'ccb', 'ccb'), false)

  const pricing = new PricingCache()
  pricing._setForTests([opus, sonnet])
  const pool = { query: async () => ({ rows: [{ cost_multiplier: '1.000' }] }) } as unknown as Pool
  const makeSvc = (sourceModel: string, targetPricing: ModelPricing) =>
    new ModelSwitchCostService({
      pool,
      pricing,
      secret: 'fixture-secret',
      balance: async () => 10000n,
      sourceEngine: () => 'ccb',
      resolveTarget: async () => ({ pricing: targetPricing, engine: 'ccb', contextWindow: 200000 }),
      readContext: async () => ({
        revision: 1,
        fingerprint: 'with-media',
        sourceModel,
        sourceAgent: 'main',
        tokens: 50000,
        source: 'last-call',
        warmRatio: 0.8,
        outputs: [500],
        calls: 1,
        lastOutputTokens: 500,
      }),
    })

  // Downgrade Opus -> Sonnet with attachment (risk=true) must be exempt
  const downgrade = await makeSvc(opus.model_id, sonnet).quote('765', {
    sessionId: 'sess-opus-downgrade',
    requestId: 'm-downgrade-1',
    targetModel: sonnet.model_id,
    agentId: 'main',
    mediaCount: 1,
  })
  assert.equal(downgrade.mode, 'exempt')
  assert.equal(downgrade.requiresConfirmation, false)

  // Upgrade Sonnet -> Opus with attachment (risk=true) still requires confirmation
  const upgrade = await makeSvc(sonnet.model_id, opus).quote('765', {
    sessionId: 'sess-sonnet-upgrade',
    requestId: 'm-upgrade-1',
    targetModel: opus.model_id,
    agentId: 'main',
    mediaCount: 1,
  })
  assert.equal(upgrade.mode, 'risk')
  assert.equal(upgrade.requiresConfirmation, true)
})

test('same model with a different expensive agent is not a same-route exemption', async () => {
  const model = price('gpt-6-luna', 53, 265, 11, 64, '0.400')
  const pricing = new PricingCache()
  pricing._setForTests([model])
  const pool = {
    query: async (_sql: string, args: string[]) => ({
      rows: [{ cost_multiplier: args[0] === 'main' ? '1.000' : '100.000' }],
    }),
  } as unknown as Pool
  const service = new ModelSwitchCostService({
    pool,
    pricing,
    secret: 'fixture-secret',
    balance: async () => 10000n,
    sourceEngine: () => 'codex',
    resolveTarget: async () => ({ pricing: model, engine: 'codex', contextWindow: 258400 }),
    readContext: async () => ({
      revision: 1,
      fingerprint: 'warm-parent',
      sourceModel: model.model_id,
      sourceAgent: 'main',
      tokens: 200453,
      source: 'last-call',
      warmRatio: 1,
      outputs: [7],
      calls: 1,
      lastOutputTokens: 7,
    }),
  })
  const quote = await service.quote('765', {
    sessionId: 'own',
    requestId: 'm-other-agent-cost',
    targetModel: model.model_id,
    agentId: 'expensive-same-model-agent',
  })
  assert.equal(quote.requiresConfirmation, true)
  assert.equal(quote.mode, 'estimate')
})

test('known insufficient funds block even a switch below the expensive-warning threshold', async () => {
  const f = fixture()
  f.context.tokens = 5000
  f.setBalance(1n)
  const quote = await f.service.quote('765', f.request)
  assert.equal(quote.requiresConfirmation, false)
  assert.equal(quote.canConfirm, false)
  await assert.rejects(
    f.service.assertAuthorized('765', f.request),
    (e) => e instanceof ModelSwitchCostError && e.code === 'MODEL_SWITCH_INSUFFICIENT_BALANCE',
  )
})

test('teamMode falls back to gpt-6-astra during Phase A when gpt-6.2-astra is admin-only', async () => {
  const snapshot = new ModelCatalogSnapshot({
    entries: [
      {
        entryId: 1,
        modelId: 'gpt-6-astra',
        engine: 'codex',
        providerId: 'codex',
        upstreamModelId: null,
        contextWindow: null,
        capabilityProfile: {
          supportsVision: true,
          reasoning: { supported: ['low', 'medium', 'high', 'xhigh', 'max'], codexModelDefault: 'xhigh' },
          ccb: { capabilityZero: false, supportsThinking: false },
        },
        capabilitySchemaVersion: 1,
        state: 'active',
        lockVersion: 0,
      },
      {
        entryId: 2,
        modelId: 'gpt-6.3-astra',
        engine: 'codex',
        providerId: 'codex',
        upstreamModelId: null,
        contextWindow: null,
        capabilityProfile: {
          supportsVision: true,
          reasoning: { supported: ['low', 'medium', 'high', 'xhigh', 'max'], codexModelDefault: 'xhigh' },
          ccb: { capabilityZero: false, supportsThinking: false },
        },
        capabilitySchemaVersion: 1,
        state: 'active',
        lockVersion: 0,
      },
    ],
    aliases: new Map(),
    pricing: new Map([
      [
        'gpt-6-astra',
        {
          modelId: 'gpt-6-astra',
          displayName: 'GPT-6-Astra',
          inputPerMtok: 598n,
          outputPerMtok: 3598n,
          cacheReadPerMtok: 60n,
          cacheWritePerMtok: 0n,
          multiplier: '1.000',
          visibility: 'public',
          sortOrder: 109,
          defaultEffort: 'xhigh',
        },
      ],
      [
        'gpt-6.3-astra',
        {
          modelId: 'gpt-6.3-astra',
          displayName: 'GPT-6.3-Astra',
          inputPerMtok: 598n,
          outputPerMtok: 3598n,
          cacheReadPerMtok: 60n,
          cacheWritePerMtok: 0n,
          multiplier: '1.000',
          visibility: 'admin',
          sortOrder: 109,
          defaultEffort: 'xhigh',
        },
      ],
    ]),
    securityEpoch: 7n,
  })
  const fakeCache = {
    assertFresh: async () => snapshot,
    current: () => snapshot,
  } as unknown as ModelCatalogCache
  const resolver = makeModelSwitchCostTargetResolver(
    async (uid) => ({
      role: uid === 1n ? 'admin' : 'user',
      grantedModelIds: new Set<string>(),
    }),
    () => fakeCache,
  )

  const resolvedUser = await resolver('42', 'gpt-6.3-astra', undefined, {
    allowLegacyTeamLeaderFallback: true,
  })
  assert.equal(resolvedUser.pricing.model_id, 'gpt-6-astra')

  await assert.rejects(
    resolver('42', 'gpt-6.3-astra', undefined, { allowLegacyTeamLeaderFallback: false }),
    (e) => e instanceof ModelSwitchCostError && e.code === 'UNAUTHORIZED_MODEL',
  )

  const resolvedAdmin = await resolver('1', 'gpt-6.3-astra', undefined, {
    allowLegacyTeamLeaderFallback: true,
  })
  assert.equal(resolvedAdmin.pricing.model_id, 'gpt-6.3-astra')
})

test('same logical model cross-pool fallback exempts unchanged user selection without waiving manual local-to-remote switch (OCV5-1010)', async () => {
  const localNeon = price('antigravity-gemini-4-neon', 600, 3000, 15, 0)
  const remoteNeon = price('antigravity-gemini-4-neon-remote', 600, 3000, 15, 0)
  const pricing = new PricingCache()
  pricing._setForTests([localNeon, remoteNeon])
  const pool = { query: async () => ({ rows: [{ cost_multiplier: '1.000' }] }) } as unknown as Pool

  const makeService = (ctx: SwitchContext) =>
    new ModelSwitchCostService({
      pool,
      pricing,
      secret: 'unit-test-secret-no-credential',
      policy,
      balance: async () => 100000n,
      readContext: async () => ({ ...ctx }),
      sourceEngine: () => 'antigravity',
      resolveTarget: async () => ({
        pricing: remoteNeon,
        engine: 'antigravity',
        contextWindow: 1000000,
        canonicalize: (m) => m,
        sourcePricing: (m) => pricing.get(m),
        sourceEngine: () => 'antigravity',
      }),
    })

  // Cross-pool fallback: user asked for -remote, Turn 1 ran on local -> exempt.
  const fallbackService = makeService({
    revision: 2,
    fingerprint: 'fp-fallback',
    sourceModel: 'antigravity-gemini-4-neon',
    sourceRequestedModel: 'antigravity-gemini-4-neon-remote',
    sourceAgent: 'main',
    tokens: 1900000,
    source: 'last-call',
    warmRatio: 0.93,
    outputs: [19442],
    calls: 1,
    lastOutputTokens: 19442,
  })
  const exemptQuote = await fallbackService.quote('3', {
    sessionId: 'webmx7jv7qv1yylpm',
    requestId: 'm-2',
    targetModel: 'antigravity-gemini-4-neon-remote',
    agentId: 'main',
  })
  assert.equal(exemptQuote.mode, 'exempt')
  assert.equal(exemptQuote.requiresConfirmation, false)
  await fallbackService.assertAuthorized('3', {
    sessionId: 'webmx7jv7qv1yylpm',
    requestId: 'm-2',
    targetModel: 'antigravity-gemini-4-neon-remote',
    agentId: 'main',
  })

  // Manual switch: user actually ran local on Turn 1 (sourceRequestedModel = local) and now switches to remote -> still requires confirmation.
  const manualService = makeService({
    revision: 2,
    fingerprint: 'fp-manual',
    sourceModel: 'antigravity-gemini-4-neon',
    sourceRequestedModel: 'antigravity-gemini-4-neon',
    sourceAgent: 'main',
    tokens: 1900000,
    source: 'last-call',
    warmRatio: 0.93,
    outputs: [19442],
    calls: 1,
    lastOutputTokens: 19442,
  })
  const manualQuote = await manualService.quote('3', {
    sessionId: 'webmx7jv7qv1yylpm',
    requestId: 'm-2',
    targetModel: 'antigravity-gemini-4-neon-remote',
    agentId: 'main',
  })
  assert.equal(manualQuote.mode, 'estimate')
  assert.equal(manualQuote.requiresConfirmation, true)
})

test('teamMode and collabMode=team preserve explicit targetModel and keep unauthorized targets fail-closed', async () => {
  assert.equal(
    effectiveSwitchCostModel({ targetModel: 'glm-5.2', agentId: 'main', teamMode: true }),
    'glm-5.2',
  )
  assert.equal(
    effectiveSwitchCostModel({ targetModel: 'glm-5.2', agentId: 'coding-assistant', collabMode: 'team' }),
    'glm-5.2',
  )
  assert.equal(
    effectiveSwitchCostModel({ targetModel: '', agentId: 'main', collabMode: 'team' }),
    'gpt-6.3-astra',
  )

  const f = fixture()
  const swarmQuote = await f.service.quote('765', { ...f.request, collabMode: 'swarm' })
  assert.equal(swarmQuote.requiresConfirmation, true)
  const confirmed = await f.service.confirm('765', { ...f.request, collabMode: 'swarm' }, swarmQuote.quoteToken!)
  assert.ok(confirmed.consent)
  await f.service.assertAuthorized('765', { ...f.request, collabMode: 'swarm' }, confirmed.consent)
  // Consent for swarm must not be reused for team mode
  await assert.rejects(
    f.service.assertAuthorized('765', { ...f.request, collabMode: 'team' }, confirmed.consent),
    confirmation,
  )
})

test('disabled -remote source transitioning to same logical model is exempt, while different model/agent or routable manual switch stays gated (OCV5-1137)', async () => {
  const snapshot = new ModelCatalogSnapshot({
    entries: [
      {
        entryId: 1,
        modelId: 'antigravity-gemini-4-neon',
        engine: 'antigravity',
        providerId: 'antigravity',
        upstreamModelId: 'gemini-4-neon-high',
        contextWindow: 1048576,
        capabilityProfile: {
          supportsVision: true,
          reasoning: { supported: ['low', 'medium', 'high', 'xhigh'], codexModelDefault: null },
          ccb: { capabilityZero: false, supportsThinking: false },
        },
        capabilitySchemaVersion: 1,
        state: 'active',
        lockVersion: 0,
      },
      {
        entryId: 2,
        modelId: 'antigravity-gemini-4-neon-remote',
        engine: 'antigravity',
        providerId: 'antigravity',
        upstreamModelId: 'gemini-4-neon-high',
        contextWindow: 1048576,
        capabilityProfile: {
          supportsVision: true,
          reasoning: { supported: ['low', 'medium', 'high', 'xhigh'], codexModelDefault: null },
          ccb: { capabilityZero: false, supportsThinking: false },
        },
        capabilitySchemaVersion: 1,
        state: 'disabled',
        lockVersion: 0,
        placement: 'remote_pool',
      },
      {
        entryId: 3,
        modelId: 'antigravity-gemini-4-carbon',
        engine: 'antigravity',
        providerId: 'antigravity',
        upstreamModelId: 'gemini-4-carbon-high',
        contextWindow: 1048576,
        capabilityProfile: {
          supportsVision: true,
          reasoning: { supported: ['low', 'medium', 'high'], codexModelDefault: null },
          ccb: { capabilityZero: false, supportsThinking: false },
        },
        capabilitySchemaVersion: 1,
        state: 'active',
        lockVersion: 0,
      },
    ],
    aliases: new Map(),
    pricing: new Map([
      [
        'antigravity-gemini-4-neon',
        {
          modelId: 'antigravity-gemini-4-neon',
          displayName: 'Gemini 4 Neon (Antigravity)',
          inputPerMtok: 600n,
          outputPerMtok: 3000n,
          cacheReadPerMtok: 15n,
          cacheWritePerMtok: 0n,
          multiplier: '1.000',
          visibility: 'public',
          sortOrder: 1,
          defaultEffort: 'high',
        },
      ],
      [
        'antigravity-gemini-4-neon-remote',
        {
          modelId: 'antigravity-gemini-4-neon-remote',
          displayName: 'Gemini 4 Neon 远端',
          inputPerMtok: 600n,
          outputPerMtok: 3000n,
          cacheReadPerMtok: 15n,
          cacheWritePerMtok: 0n,
          multiplier: '1.000',
          visibility: 'public',
          sortOrder: 2,
          defaultEffort: 'high',
        },
      ],
      [
        'antigravity-gemini-4-carbon',
        {
          modelId: 'antigravity-gemini-4-carbon',
          displayName: 'Gemini 4 Carbon (Antigravity)',
          inputPerMtok: 400n,
          outputPerMtok: 2000n,
          cacheReadPerMtok: 10n,
          cacheWritePerMtok: 0n,
          multiplier: '1.000',
          visibility: 'public',
          sortOrder: 3,
          defaultEffort: 'high',
        },
      ],
    ]),
    securityEpoch: 9n,
  })
  const fakeCache = {
    assertFresh: async () => snapshot,
    current: () => snapshot,
  } as unknown as ModelCatalogCache
  const resolver = makeModelSwitchCostTargetResolver(
    async () => ({ role: 'user', grantedModelIds: new Set<string>() }),
    () => fakeCache,
  )

  const resolvedNeon = await resolver('3', 'antigravity-gemini-4-neon')
  assert.equal(resolvedNeon.isSourceModelRoutable?.('antigravity-gemini-4-neon-remote'), false)
  assert.equal(resolvedNeon.isSourceModelRoutable?.('antigravity-gemini-4-neon'), true)

  const pricing = new PricingCache()
  pricing._setForTests([
    price('antigravity-gemini-4-neon', 600, 3000, 15, 0),
    price('antigravity-gemini-4-carbon', 400, 2000, 10, 0),
  ])
  const pool = { query: async () => ({ rows: [{ cost_multiplier: '1.000' }] }) } as unknown as Pool
  const completedRemoteCtx: SwitchContext = {
    revision: 4,
    fingerprint: 'fp-disabled-remote',
    sourceModel: 'antigravity-gemini-4-neon-remote',
    sourceRequestedModel: 'antigravity-gemini-4-neon-remote',
    sourceAgent: 'main',
    tokens: 250000,
    source: 'last-call',
    warmRatio: 0.9,
    outputs: [4000],
    calls: 1,
    lastOutputTokens: 4000,
  }
  const service = new ModelSwitchCostService({
    pool,
    pricing,
    secret: 'unit-test-secret-no-credential',
    policy,
    balance: async () => 100000n,
    readContext: async () => ({ ...completedRemoteCtx }),
    resolveTarget: resolver,
  })

  // Same logical model after -remote became disabled -> exempt.
  const sameLogical = await service.quote('3', {
    sessionId: 'webmxe6tlori5ajqx',
    requestId: 'm-continue-1',
    targetModel: 'antigravity-gemini-4-neon',
    agentId: 'main',
  })
  assert.equal(sameLogical.mode, 'exempt')
  assert.equal(sameLogical.requiresConfirmation, false)
  await service.assertAuthorized('3', {
    sessionId: 'webmxe6tlori5ajqx',
    requestId: 'm-continue-1',
    targetModel: 'antigravity-gemini-4-neon',
    agentId: 'main',
  })

  // Different logical model from disabled -remote -> still gated (fail-closed risk).
  const diffLogical = await service.quote('3', {
    sessionId: 'webmxe6tlori5ajqx',
    requestId: 'm-continue-2',
    targetModel: 'antigravity-gemini-4-carbon',
    agentId: 'main',
  })
  assert.equal(diffLogical.mode, 'risk')
  assert.equal(diffLogical.requiresConfirmation, true)

  // Different agent on same logical model -> still gated (fail-closed risk).
  const diffAgent = await service.quote('3', {
    sessionId: 'webmxe6tlori5ajqx',
    requestId: 'm-continue-3',
    targetModel: 'antigravity-gemini-4-neon',
    agentId: 'research-assistant',
  })
  assert.equal(diffAgent.mode, 'risk')
  assert.equal(diffAgent.requiresConfirmation, true)
})
