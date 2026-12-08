/**
 * 锁死:codex / grok / cursor 引擎的 delegate 结果在有 token 时 cost_usd > 0。
 * 定价走 protocol computeCostFen(model_pricing + multiplier),不另写价格表。
 *
 * 跑法:npx tsx --test packages/gateway/src/__tests__/usageCost.test.ts
 */

import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'node:test'
import { ENGINE_BACKFILL_STRATEGIES, resolveBackfillPolicy } from '../costBackfillPolicy.js'
import {
  AGENT_COST_OVERRIDE_TTL_MS,
  ModelCatalogClient,
  _setModelCatalogClientForTests,
  parseCatalogResponse,
} from '../modelCatalogClient.js'
import {
  _setCatalogViewForTests,
  _setPlatformPricingLookupForTests,
  applyPlatformCostIfMissing,
  estimatePlatformCostUsd,
  resolveDelegateCostUsd,
  type PlatformPricing,
  type UsageCostTokens,
} from '../usageCost.js'

const TERRA: PlatformPricing = {
  inputPerMtok: '150',
  outputPerMtok: '899',
  cacheReadPerMtok: '15',
  cacheWritePerMtok: '0',
  multiplier: '1.000',
}

const FAST_TERRA: PlatformPricing = { ...TERRA, multiplier: '2.000' }

const GROK: PlatformPricing = {
  inputPerMtok: '200',
  outputPerMtok: '1500',
  cacheReadPerMtok: '50',
  cacheWritePerMtok: '0',
  multiplier: '1.000',
}

const CURSOR_GROK: PlatformPricing = {
  inputPerMtok: '200',
  outputPerMtok: '1500',
  cacheReadPerMtok: '50',
  cacheWritePerMtok: '0',
  multiplier: '1.000',
}

const DEEPSEEK_V4_FLASH: PlatformPricing = {
  inputPerMtok: '20',
  outputPerMtok: '30',
  cacheReadPerMtok: '2',
  cacheWritePerMtok: '0',
  multiplier: '1.000',
}

const MINIMAX_M4: PlatformPricing = {
  inputPerMtok: '30',
  outputPerMtok: '120',
  cacheReadPerMtok: '3',
  cacheWritePerMtok: '0',
  multiplier: '1.000',
}

const ANTIGRAVITY_CARBON: PlatformPricing = {
  inputPerMtok: '100',
  outputPerMtok: '500',
  cacheReadPerMtok: '5',
  cacheWritePerMtok: '0',
  multiplier: '1.000',
}

const ANTIGRAVITY_NEON: PlatformPricing = {
  inputPerMtok: '150',
  outputPerMtok: '750',
  cacheReadPerMtok: '8',
  cacheWritePerMtok: '0',
  multiplier: '1.000',
}

const PRICES: Record<string, PlatformPricing> = {
  'gpt-5.6-terra': TERRA,
  'gpt-5.6-terra-fast': FAST_TERRA,
  'grok-build': GROK,
  'cursor-grok-4.6-high': CURSOR_GROK,
  'deepseek-v4-flash': DEEPSEEK_V4_FLASH,
  'MiniMax-M4': MINIMAX_M4,
  'antigravity-gemini-4-carbon': ANTIGRAVITY_CARBON,
  'antigravity-gemini-4-neon': ANTIGRAVITY_NEON,
}

afterEach(() => {
  _setPlatformPricingLookupForTests(null)
  _setCatalogViewForTests(null)
  _setModelCatalogClientForTests(null)
})

function catalogView(overrides?: Record<string, string>) {
  return parseCatalogResponse({
    models: [
      {
        model_id: 'gpt-5.6-terra',
        display_name: 'Terra',
        engine: 'codex',
        provider_id: 'codex',
        context_window: null,
        supported_efforts: ['high'],
        supports_vision: false,
        capability_zero: false,
        supports_thinking: false,
        default_effort: null,
        input_per_mtok: '150',
        output_per_mtok: '899',
        cache_read_per_mtok: '15',
        cache_write_per_mtok: '0',
        multiplier: '1.000',
      },
    ],
    projection_revision: 'proj-cost',
    security_epoch: '1',
    ...(overrides !== undefined ? { agent_cost_overrides: overrides } : {}),
  })
}

describe('estimatePlatformCostUsd', () => {
  test('codex / grok / cursor 有 token 时 cost_usd > 0,且 Fast multiplier 加倍', () => {
    const usage = { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 }
    const codex = estimatePlatformCostUsd(usage, TERRA)
    const grok = estimatePlatformCostUsd(usage, GROK)
    const cursor = estimatePlatformCostUsd(usage, CURSOR_GROK)
    const fast = estimatePlatformCostUsd(usage, FAST_TERRA)
    assert.ok(codex > 0, `codex cost should be > 0, got ${codex}`)
    assert.ok(grok > 0, `grok cost should be > 0, got ${grok}`)
    assert.ok(cursor > 0, `cursor cost should be > 0, got ${cursor}`)
    assert.ok(Math.abs(fast - codex * 2) < 1e-9, `Fast should be 2× standard: ${fast} vs ${codex * 2}`)
  })

  test('零 token → 0(不把免费模型抬成 1 分再换成 USD)', () => {
    assert.equal(
      estimatePlatformCostUsd(
        { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 },
        TERRA,
      ),
      0,
    )
  })
})

describe('resolveDelegateCostUsd — engine-reported delegate 结果', () => {
  test('codex / grok / cursor 有 token、引擎 cost=0 时补出 cost_usd > 0', async () => {
    _setPlatformPricingLookupForTests(async (model) => PRICES[model] ?? null)
    const engines = {
      'gpt-5.6-terra': 'codex',
      'grok-build': 'grok',
      'cursor-grok-4.6-high': 'cursor',
    } as const
    for (const model of ['gpt-5.6-terra', 'grok-build', 'cursor-grok-4.6-high'] as const) {
      const cost = await resolveDelegateCostUsd({
        totalCostUSD: 0,
        totalInputTokens: 97_419,
        totalOutputTokens: 8_532,
        totalCacheReadTokens: 0,
        totalCacheCreationTokens: 0,
        model,
        agentMultiplier: '1.000',
        engine: engines[model],
        isError: false,
      })
      assert.ok(
        cost.costUsd != null && cost.costUsd > 0,
        `${model} delegate cost_usd should be > 0, got ${cost.costUsd}`,
      )
      assert.equal(cost.costImprecise, true)
    }
  })

  test('缺 agentMultiplier 时不补 catalog 基础价(与结算不对齐)', async () => {
    _setPlatformPricingLookupForTests(async () => TERRA)
    const cost = await resolveDelegateCostUsd({
      totalCostUSD: 0,
      totalInputTokens: 97_419,
      totalOutputTokens: 8_532,
      model: 'gpt-5.6-terra',
      engine: 'codex',
      isError: false,
    })
    assert.equal(cost.costUsd, null)
    assert.equal(cost.costImprecise, true)
  })

  test('CCB 已累计的 Anthropic/Claude vendor USD 不覆盖', async () => {
    _setPlatformPricingLookupForTests(async () => TERRA)
    const cost = await resolveDelegateCostUsd({
      totalCostUSD: 0.3538614,
      totalInputTokens: 58_817,
      totalOutputTokens: 5_924,
      model: 'claude-sonnet-4-6',
      engine: 'ccb',
    })
    assert.equal(cost.costUsd, 0.3538614)
    assert.equal(cost.costImprecise, false)
  })

  test('resumable aggregate keeps an earlier imprecise turn sticky', async () => {
    const cost = await resolveDelegateCostUsd({
      totalCostUSD: 0.3538614,
      totalInputTokens: 58_817,
      totalOutputTokens: 5_924,
      model: 'claude-sonnet-4-6',
      engine: 'ccb',
      costImprecise: true,
    })
    assert.equal(cost.costUsd, 0.3538614)
    assert.equal(cost.costImprecise, true)
  })

  test('查不到单价 → 保持 0/null,不编造', async () => {
    _setPlatformPricingLookupForTests(async () => null)
    const cost = await resolveDelegateCostUsd({
      totalCostUSD: 0,
      totalInputTokens: 10,
      totalOutputTokens: 2,
      model: 'cursor-auto',
      agentMultiplier: '1.000',
      engine: 'cursor',
      isError: false,
    })
    assert.equal(cost.costUsd, null)
    assert.equal(cost.costImprecise, true)
  })
})

describe('applyPlatformCostIfMissing', () => {
  test('写入 usage.cost 并返回本轮 USD', async () => {
    _setPlatformPricingLookupForTests(async () => TERRA)
    const usage = { cost: 0, inputTokens: 1_000_000, outputTokens: 1_000 }
    const filled = await applyPlatformCostIfMissing({
      model: 'gpt-5.6-terra',
      usage,
      sessionCostUsd: 0,
      prevCostUsd: 0,
      agentMultiplier: '1.000',
      engine: 'codex',
    })
    assert.ok(filled != null && filled > 0)
    assert.equal(usage.cost, filled)
  })

  test('引擎已报 cost > 0 不改', async () => {
    _setPlatformPricingLookupForTests(async () => TERRA)
    const usage = { cost: 0.02, inputTokens: 3, outputTokens: 2 }
    const filled = await applyPlatformCostIfMissing({
      model: 'gpt-5.6-terra',
      usage,
      sessionCostUsd: 0.02,
      prevCostUsd: 0,
    })
    assert.equal(filled, null)
    assert.equal(usage.cost, 0.02)
  })

  // blocker 1 回归:零输出免单已被前段标 waiveReason=no_response,补价不得改写 cost。
  // 显式传入 agentMultiplier=1.000,把「缺倍率 fail-closed」从本用例里摘干净,
  // 只锁零输出 / terminal waiver。
  test('blocker1: 正 input/cache + outputTokens=0 不得补价(零输出免单)', async () => {
    _setPlatformPricingLookupForTests(async () => TERRA)
    const usage = {
      cost: 0,
      inputTokens: 30_875,
      outputTokens: 0,
      cacheReadTokens: 128,
      cacheCreationTokens: 0,
    }
    const filled = await applyPlatformCostIfMissing({
      model: 'gpt-5.6-terra',
      usage,
      sessionCostUsd: 0,
      prevCostUsd: 0,
      agentMultiplier: '1.000',
    })
    assert.equal(filled, null, `zero-output waiver must not fill, got ${filled}`)
    assert.equal(usage.cost, 0)
  })

  test('blocker1: terminal waiveReason 即使有 output 也不得补价', async () => {
    _setPlatformPricingLookupForTests(async () => TERRA)
    const usage = { cost: 0, inputTokens: 1_000, outputTokens: 40 }
    const filled = await applyPlatformCostIfMissing({
      model: 'gpt-5.6-terra',
      usage,
      sessionCostUsd: 0,
      prevCostUsd: 0,
      agentMultiplier: '1.000',
      waiveReason: 'no_response',
    })
    assert.equal(filled, null, `terminal waiver must not fill, got ${filled}`)
    assert.equal(usage.cost, 0)
  })

  // blocker 2 回归:catalog 只有 model multiplier。缺 agent 倍率时补算值必然
  // 低于结算(model×agent),禁止把偏低的数写入 usage.cost。
  test('blocker2: 缺 agentMultiplier 不得写入 catalog 基础价,并标记不精确', async () => {
    _setPlatformPricingLookupForTests(async () => TERRA)
    const usage: UsageCostTokens = { cost: 0, inputTokens: 1_000_000, outputTokens: 1_000 }
    const filled = await applyPlatformCostIfMissing({
      model: 'gpt-5.6-terra',
      usage,
      sessionCostUsd: 0,
      prevCostUsd: 0,
      engine: 'codex',
    })
    assert.equal(filled, null, `must fail-closed without agent multiplier, got ${filled}`)
    assert.equal(usage.cost, 0, 'must not write the known-low catalog-only estimate')
    assert.equal(usage.costImprecise, true)
  })

  test('blocker2: agentMultiplier=1.500 必须走 bigint compose,不得只乘 model multiplier', async () => {
    _setPlatformPricingLookupForTests(async () => TERRA)
    const tokens = { inputTokens: 1_000_000, outputTokens: 1_000, cacheReadTokens: 0, cacheCreationTokens: 0 }
    const baseUsage: UsageCostTokens = { cost: 0, ...tokens }
    const mulUsage: UsageCostTokens = { cost: 0, ...tokens }
    const base = await applyPlatformCostIfMissing({
      model: 'gpt-5.6-terra',
      usage: baseUsage,
      sessionCostUsd: 0,
      prevCostUsd: 0,
      agentMultiplier: '1.000',
      engine: 'codex',
    })
    const mul = await applyPlatformCostIfMissing({
      model: 'gpt-5.6-terra',
      usage: mulUsage,
      sessionCostUsd: 0,
      prevCostUsd: 0,
      agentMultiplier: '1.500',
      engine: 'codex',
    })
    const modelOnly = estimatePlatformCostUsd(tokens, TERRA)
    const expected = estimatePlatformCostUsd(tokens, { ...TERRA, multiplier: '1.500' })
    assert.equal(base, modelOnly)
    assert.equal(mul, expected)
    assert.ok(mul !== modelOnly, '1.500 must not silently record the catalog base price')
    assert.equal(mulUsage.costImprecise, undefined)
  })

  test('blocker2: compose 截断与 commercial 同口径(1.234×1.234=1.522)', async () => {
    _setPlatformPricingLookupForTests(async () => ({ ...TERRA, multiplier: '1.234' }))
    const usage = { cost: 0, inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 }
    // 本用例只锁 compose 截断,给正 output 以免撞上零输出免单。
    usage.outputTokens = 1
    const filled = await applyPlatformCostIfMissing({
      model: 'gpt-5.6-terra',
      usage,
      sessionCostUsd: 0,
      prevCostUsd: 0,
      agentMultiplier: '1.234',
      engine: 'codex',
    })
    const expected = estimatePlatformCostUsd(
      { inputTokens: 1_000_000, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0 },
      { ...TERRA, multiplier: '1.522' },
    )
    assert.ok(filled != null)
    assert.equal(filled, expected)
  })

  test('master 下发了倍率字段 + agent 有 1.500 override → 按复合倍率补价', async () => {
    _setPlatformPricingLookupForTests(async () => TERRA)
    _setCatalogViewForTests(catalogView({ 'coding-assistant': '1.500' }))
    const usage: UsageCostTokens = { cost: 0, inputTokens: 1_000_000, outputTokens: 1_000 }
    const filled = await applyPlatformCostIfMissing({
      model: 'gpt-5.6-terra',
      usage,
      sessionCostUsd: 0,
      prevCostUsd: 0,
      agentId: 'coding-assistant',
      engine: 'codex',
    })
    const expected = estimatePlatformCostUsd(
      { inputTokens: 1_000_000, outputTokens: 1_000, cacheReadTokens: 0, cacheCreationTokens: 0 },
      { ...TERRA, multiplier: '1.500' },
    )
    assert.equal(filled, expected)
    assert.equal(usage.costImprecise, undefined)
  })

  test('master 下发了倍率字段 + agent 无 override → 按 1.000 正常补价(不是 fail-closed)', async () => {
    _setPlatformPricingLookupForTests(async () => TERRA)
    _setCatalogViewForTests(catalogView({}))
    const usage: UsageCostTokens = { cost: 0, inputTokens: 1_000_000, outputTokens: 1_000 }
    const filled = await applyPlatformCostIfMissing({
      model: 'gpt-5.6-terra',
      usage,
      sessionCostUsd: 0,
      prevCostUsd: 0,
      agentId: 'coding-assistant',
      engine: 'codex',
    })
    const expected = estimatePlatformCostUsd(
      { inputTokens: 1_000_000, outputTokens: 1_000, cacheReadTokens: 0, cacheCreationTokens: 0 },
      TERRA,
    )
    assert.ok(filled != null && filled > 0, `empty overrides must still price, got ${filled}`)
    assert.equal(filled, expected)
    assert.equal(usage.costImprecise, undefined)
  })

  test('没拿到倍率字段 → 保持 0 且 costImprecise=true', async () => {
    _setPlatformPricingLookupForTests(async () => TERRA)
    _setCatalogViewForTests(catalogView())
    const usage: UsageCostTokens = { cost: 0, inputTokens: 1_000_000, outputTokens: 1_000 }
    const filled = await applyPlatformCostIfMissing({
      model: 'gpt-5.6-terra',
      usage,
      sessionCostUsd: 0,
      prevCostUsd: 0,
      agentId: 'coding-assistant',
      engine: 'codex',
    })
    assert.equal(filled, null)
    assert.equal(usage.cost, 0)
    assert.equal(usage.costImprecise, true)
  })
})

describe('resolveBackfillPolicy — 显式引擎策略 / fail-closed', () => {
  const tokens = { cost: 0, inputTokens: 1_000, outputTokens: 40 }

  test('未知引擎 → 默认 fail-closed', () => {
    const decision = resolveBackfillPolicy({
      engine: 'new-vendor',
      usage: tokens,
      sessionCostUsd: 0,
      prevCostUsd: 0,
    })
    assert.equal(decision.ok, false)
    if (decision.ok) throw new Error('expected fail-closed')
    assert.equal(decision.reason, 'engine_unknown:new-vendor')
    assert.equal(decision.markImprecise, true)
  })

  test('缺 engine → fail-closed,不得默认补', () => {
    const decision = resolveBackfillPolicy({
      usage: tokens,
      sessionCostUsd: 0,
      prevCostUsd: 0,
    })
    assert.equal(decision.ok, false)
    if (decision.ok) throw new Error('expected fail-closed')
    assert.equal(decision.reason, 'engine_missing')
  })

  test('策略表:codex/grok 复合;cursor/zcode 不复合;ccb 不补', () => {
    assert.deepEqual(ENGINE_BACKFILL_STRATEGIES.codex, {
      allowBackfill: true,
      composeAgentMultiplier: true,
      chargeOnlyOnSuccess: false,
    })
    assert.deepEqual(ENGINE_BACKFILL_STRATEGIES.grok, {
      allowBackfill: true,
      composeAgentMultiplier: true,
      chargeOnlyOnSuccess: false,
    })
    assert.deepEqual(ENGINE_BACKFILL_STRATEGIES.cursor, {
      allowBackfill: true,
      composeAgentMultiplier: false,
      chargeOnlyOnSuccess: true,
    })
    assert.deepEqual(ENGINE_BACKFILL_STRATEGIES.zcode, {
      allowBackfill: true,
      composeAgentMultiplier: false,
      chargeOnlyOnSuccess: true,
    })
    assert.equal(ENGINE_BACKFILL_STRATEGIES.ccb.allowBackfill, false)
  })
})

describe('applyPlatformCostIfMissing — 2026-08 关门审查 blocker', () => {
  test('blocker1: Cursor 错误终态 + 正 output token → 不补价、标 costImprecise', async () => {
    _setPlatformPricingLookupForTests(async () => CURSOR_GROK)
    const usage: UsageCostTokens = {
      cost: 0,
      inputTokens: 12_000,
      outputTokens: 800,
    }
    const filled = await applyPlatformCostIfMissing({
      model: 'cursor-grok-4.6-high',
      usage,
      sessionCostUsd: 0,
      prevCostUsd: 0,
      agentMultiplier: '1.000',
      engine: 'cursor',
      isError: true,
      terminalBillingStatus: 'error',
    })
    assert.equal(filled, null, `cursor error must not backfill, got ${filled}`)
    assert.equal(usage.cost, 0)
    assert.equal(usage.costImprecise, true)
    assert.equal(usage.costImpreciseReason, 'terminal_billing_not_success')
  })

  test('blocker1: Cursor isError=true 且无 billing status 也不得补', async () => {
    _setPlatformPricingLookupForTests(async () => CURSOR_GROK)
    const usage: UsageCostTokens = { cost: 0, inputTokens: 12_000, outputTokens: 800 }
    const filled = await applyPlatformCostIfMissing({
      model: 'cursor-grok-4.6-high',
      usage,
      sessionCostUsd: 0,
      prevCostUsd: 0,
      agentMultiplier: '1.000',
      engine: 'cursor',
      isError: true,
    })
    assert.equal(filled, null)
    assert.equal(usage.cost, 0)
    assert.equal(usage.costImprecise, true)
    assert.equal(usage.costImpreciseReason, 'turn_is_error')
  })

  test('blocker2: Cursor 成功 + agent override 1.500 → 不复合(与 cursorExternalSettle 一致)', async () => {
    _setPlatformPricingLookupForTests(async () => CURSOR_GROK)
    const tokens = {
      inputTokens: 1_000_000,
      outputTokens: 1_000,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    }
    const usage: UsageCostTokens = { cost: 0, ...tokens }
    const filled = await applyPlatformCostIfMissing({
      model: 'cursor-grok-4.6-high',
      usage,
      sessionCostUsd: 0,
      prevCostUsd: 0,
      agentMultiplier: '1.500',
      engine: 'cursor',
      isError: false,
      terminalBillingStatus: 'success',
    })
    const modelOnly = estimatePlatformCostUsd(tokens, CURSOR_GROK)
    const composed = estimatePlatformCostUsd(tokens, { ...CURSOR_GROK, multiplier: '1.500' })
    assert.equal(filled, modelOnly)
    assert.ok(filled !== composed, 'cursor must not compose agent multiplier')
    assert.equal(usage.costImprecise, undefined)
  })

  test('blocker2: Codex 成功 + agent override 1.500 → 复合(与 durableCodexBilling 一致)', async () => {
    _setPlatformPricingLookupForTests(async () => TERRA)
    const tokens = {
      inputTokens: 1_000_000,
      outputTokens: 1_000,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    }
    const usage: UsageCostTokens = { cost: 0, ...tokens }
    const filled = await applyPlatformCostIfMissing({
      model: 'gpt-5.6-terra',
      usage,
      sessionCostUsd: 0,
      prevCostUsd: 0,
      agentMultiplier: '1.500',
      engine: 'codex',
      isError: false,
    })
    const expected = estimatePlatformCostUsd(tokens, { ...TERRA, multiplier: '1.500' })
    assert.equal(filled, expected)
  })

  test('未知引擎 → 默认 fail-closed,保持 0 + costImprecise', async () => {
    _setPlatformPricingLookupForTests(async () => TERRA)
    const usage: UsageCostTokens = { cost: 0, inputTokens: 1_000_000, outputTokens: 1_000 }
    const filled = await applyPlatformCostIfMissing({
      model: 'gpt-5.6-terra',
      usage,
      sessionCostUsd: 0,
      prevCostUsd: 0,
      agentMultiplier: '1.000',
      engine: 'future-engine',
      isError: false,
    })
    assert.equal(filled, null)
    assert.equal(usage.cost, 0)
    assert.equal(usage.costImprecise, true)
    assert.equal(usage.costImpreciseReason, 'engine_unknown:future-engine')
  })

  test('blocker3: 倍率过期且刷新失败 → 不用陈旧值,保持 0 + costImprecise', async () => {
    _setPlatformPricingLookupForTests(async () => TERRA)
    let now = 1_000
    let catalogOk = true
    const body = {
      models: [
        {
          model_id: 'gpt-5.6-terra',
          display_name: 'Terra',
          engine: 'codex',
          provider_id: 'codex',
          context_window: null,
          supported_efforts: ['high'],
          supports_vision: false,
          capability_zero: false,
          supports_thinking: false,
          default_effort: null,
          input_per_mtok: '150',
          output_per_mtok: '899',
          cache_read_per_mtok: '15',
          cache_write_per_mtok: '0',
          multiplier: '1.000',
        },
      ],
      projection_revision: 'proj-ttl',
      security_epoch: '1',
      agent_cost_overrides: {},
    }
    const client = new ModelCatalogClient({
      env: {
        OPENCLAUDE_V3_MASTER_BASE_URL: 'http://master.invalid:18791',
        OPENCLAUDE_V3_CONTAINER_TOKEN: 'oc-v3.1.deadbeef',
      },
      lkgPath: '/tmp/oc-agent-mul-ttl-lkg.json',
      now: () => now,
      // biome-ignore lint/suspicious/noExplicitAny: 测试桩
      fetcher: (async () => {
        if (!catalogOk) throw new Error('ECONNREFUSED')
        return {
          statusCode: 200,
          body: (async function* () {
            yield Buffer.from(JSON.stringify(body), 'utf8')
          })(),
        }
      }) as any,
    })
    _setModelCatalogClientForTests(client)

    const firstUsage: UsageCostTokens = { cost: 0, inputTokens: 1_000_000, outputTokens: 1_000 }
    const first = await applyPlatformCostIfMissing({
      model: 'gpt-5.6-terra',
      usage: firstUsage,
      sessionCostUsd: 0,
      prevCostUsd: 0,
      agentId: 'coding-assistant',
      engine: 'codex',
    })
    const expectedFresh = estimatePlatformCostUsd(
      { inputTokens: 1_000_000, outputTokens: 1_000, cacheReadTokens: 0, cacheCreationTokens: 0 },
      TERRA,
    )
    assert.equal(first, expectedFresh, 'within TTL empty overrides still price at 1.000')

    now += AGENT_COST_OVERRIDE_TTL_MS + 1
    catalogOk = false
    const staleUsage: UsageCostTokens = { cost: 0, inputTokens: 1_000_000, outputTokens: 1_000 }
    const stale = await applyPlatformCostIfMissing({
      model: 'gpt-5.6-terra',
      usage: staleUsage,
      sessionCostUsd: 0,
      prevCostUsd: 0,
      agentId: 'coding-assistant',
      engine: 'codex',
    })
    assert.equal(stale, null, `expired refresh-fail must not reuse stale 1.000, got ${stale}`)
    assert.equal(staleUsage.cost, 0)
    assert.equal(staleUsage.costImprecise, true)
    assert.equal(staleUsage.costImpreciseReason, 'agent_multiplier_unavailable')
  })
})

describe('CCB 非 Anthropic 模型不采信虚高 Claude CLI 价格', () => {
  test('resolveDelegateCostUsd: DeepSeek 2.16 亿 cache_read 虚报 $142.8748 时按平台价重算', async () => {
    _setPlatformPricingLookupForTests(async (model) => PRICES[model] ?? null)
    const usage = {
      inputTokens: 120_000,
      outputTokens: 35_000,
      cacheReadTokens: 216_000_000,
      cacheCreationTokens: 0,
    }
    const cost = await resolveDelegateCostUsd({
      totalCostUSD: 142.8748,
      totalInputTokens: usage.inputTokens,
      totalOutputTokens: usage.outputTokens,
      totalCacheReadTokens: usage.cacheReadTokens,
      totalCacheCreationTokens: usage.cacheCreationTokens,
      model: 'deepseek-v4-flash',
      engine: 'ccb',
      isError: false,
    })
    const expected = estimatePlatformCostUsd(usage, DEEPSEEK_V4_FLASH)
    assert.equal(cost.costUsd, expected)
    assert.ok(cost.costUsd != null && cost.costUsd > 0 && cost.costUsd < 5, `expected realistic USD, got ${cost.costUsd}`)
    assert.equal(cost.costImprecise, true)
  })

  test('resolveDelegateCostUsd: MiniMax-M4 / glm-* / k3.1-pro 忽略虚高 CLI 费用，优先用平台定价', async () => {
    _setPlatformPricingLookupForTests(async (model) => {
      if (model === 'MiniMax-M4') return MINIMAX_M4
      if (model === 'glm-5.3-zai' || model === 'k3.1-pro') return DEEPSEEK_V4_FLASH
      return null
    })
    for (const [model, pricing] of [
      ['MiniMax-M4', MINIMAX_M4],
      ['glm-5.3-zai', DEEPSEEK_V4_FLASH],
      ['k3.1-pro', DEEPSEEK_V4_FLASH],
    ] as const) {
      const usage = {
        inputTokens: 200_000,
        outputTokens: 15_000,
        cacheReadTokens: 10_000_000,
        cacheCreationTokens: 0,
      }
      const cost = await resolveDelegateCostUsd({
        totalCostUSD: 48.1234,
        totalInputTokens: usage.inputTokens,
        totalOutputTokens: usage.outputTokens,
        totalCacheReadTokens: usage.cacheReadTokens,
        totalCacheCreationTokens: usage.cacheCreationTokens,
        model,
        engine: 'ccb',
        isError: false,
      })
      const expected = estimatePlatformCostUsd(usage, pricing)
      assert.equal(cost.costUsd, expected, `${model} should use platform pricing`)
      assert.equal(cost.costImprecise, true)
    }
  })

  test('resolveDelegateCostUsd: 非 Anthropic CCB 模型查无平台定价时回退 totalCostUSD 并标 costImprecise=true', async () => {
    _setPlatformPricingLookupForTests(async () => null)
    const cost = await resolveDelegateCostUsd({
      totalCostUSD: 12.3456,
      totalInputTokens: 50_000,
      totalOutputTokens: 4_000,
      model: 'deepseek-v4-flash',
      engine: 'ccb',
      isError: false,
    })
    assert.equal(cost.costUsd, 12.3456)
    assert.equal(cost.costImprecise, true)
  })

  test('resolveDelegateCostUsd: engine 缺省但带 CCB 非 Anthropic totalCostUSD 时同样按平台价回算', async () => {
    _setPlatformPricingLookupForTests(async (model) => PRICES[model] ?? null)
    const usage = {
      inputTokens: 50_000,
      outputTokens: 5_000,
      cacheReadTokens: 1_000_000,
      cacheCreationTokens: 0,
    }
    const cost = await resolveDelegateCostUsd({
      totalCostUSD: 19.99,
      totalInputTokens: usage.inputTokens,
      totalOutputTokens: usage.outputTokens,
      totalCacheReadTokens: usage.cacheReadTokens,
      model: 'MiniMax-M4',
    })
    assert.equal(cost.costUsd, estimatePlatformCostUsd(usage, MINIMAX_M4))
    assert.equal(cost.costImprecise, true)
  })

  test('applyPlatformCostIfMissing: CCB 主路径跑 DeepSeek/MiniMax 覆盖虚高 CLI usage.cost，Anthropic 模型保持不变', async () => {
    _setPlatformPricingLookupForTests(async (model) => PRICES[model] ?? null)

    const dsUsage: UsageCostTokens = {
      cost: 142.8748,
      inputTokens: 120_000,
      outputTokens: 35_000,
      cacheReadTokens: 216_000_000,
      cacheCreationTokens: 0,
    }
    const dsFilled = await applyPlatformCostIfMissing({
      model: 'deepseek-v4-flash',
      usage: dsUsage,
      sessionCostUsd: 142.8748,
      prevCostUsd: 0,
      engine: 'ccb',
      isError: false,
    })
    const expectedDs = estimatePlatformCostUsd(dsUsage, DEEPSEEK_V4_FLASH)
    assert.equal(dsFilled, expectedDs)
    assert.equal(dsUsage.cost, expectedDs)

    const claudeUsage: UsageCostTokens = {
      cost: 0.42,
      inputTokens: 10_000,
      outputTokens: 2_000,
      cacheReadTokens: 50_000,
      cacheCreationTokens: 0,
    }
    const claudeFilled = await applyPlatformCostIfMissing({
      model: 'claude-opus-4-7',
      usage: claudeUsage,
      sessionCostUsd: 0.42,
      prevCostUsd: 0,
      engine: 'ccb',
      isError: false,
    })
    assert.equal(claudeFilled, null)
    assert.equal(claudeUsage.cost, 0.42)
    assert.equal(claudeUsage.costImprecise, undefined)
  })

  test('applyPlatformCostIfMissing: CCB 非 Anthropic 模型查无平台定价时保留原值并标 costImprecise=true', async () => {
    _setPlatformPricingLookupForTests(async () => null)
    const usage: UsageCostTokens = {
      cost: 25.0,
      inputTokens: 100_000,
      outputTokens: 5_000,
    }
    const filled = await applyPlatformCostIfMissing({
      model: 'MiniMax-M4',
      usage,
      sessionCostUsd: 25.0,
      prevCostUsd: 0,
      engine: 'ccb',
      isError: false,
    })
    assert.equal(filled, null)
    assert.equal(usage.cost, 25.0)
    assert.equal(usage.costImprecise, true)
    assert.equal(usage.costImpreciseReason, 'pricing_unavailable')
  })
})

describe('Antigravity 委派与主路径正确回算非零 USD', () => {
  test('resolveDelegateCostUsd: antigravity-gemini-4-carbon / neon 成功有 token 时回算非零 USD', async () => {
    _setPlatformPricingLookupForTests(async (model) => PRICES[model] ?? null)
    for (const [model, pricing] of [
      ['antigravity-gemini-4-carbon', ANTIGRAVITY_CARBON],
      ['antigravity-gemini-4-neon', ANTIGRAVITY_NEON],
    ] as const) {
      const usage = {
        inputTokens: 18_000,
        outputTokens: 4_200,
        cacheReadTokens: 120_000,
        cacheCreationTokens: 0,
      }
      const cost = await resolveDelegateCostUsd({
        totalCostUSD: 0,
        totalInputTokens: usage.inputTokens,
        totalOutputTokens: usage.outputTokens,
        totalCacheReadTokens: usage.cacheReadTokens,
        totalCacheCreationTokens: usage.cacheCreationTokens,
        model,
        engine: 'antigravity',
        isError: false,
      })
      const expected = estimatePlatformCostUsd(usage, pricing)
      assert.equal(cost.costUsd, expected, `${model} should compute platform USD`)
      assert.ok(cost.costUsd != null && cost.costUsd > 0, `${model} cost must be > 0, got ${cost.costUsd}`)
      assert.equal(cost.costImprecise, true)
    }
  })

  test('applyPlatformCostIfMissing: Antigravity 成功终态补价、错误/零输出/未证实 fail-closed', async () => {
    _setPlatformPricingLookupForTests(async (model) => PRICES[model] ?? null)

    const okUsage: UsageCostTokens = {
      cost: 0,
      inputTokens: 25_000,
      outputTokens: 3_000,
      cacheReadTokens: 80_000,
      cacheCreationTokens: 0,
    }
    const okFilled = await applyPlatformCostIfMissing({
      model: 'antigravity-gemini-4-carbon',
      usage: okUsage,
      sessionCostUsd: 0,
      prevCostUsd: 0,
      engine: 'antigravity',
      isError: false,
      terminalBillingStatus: 'success',
    })
    const expected = estimatePlatformCostUsd(okUsage, ANTIGRAVITY_CARBON)
    assert.equal(okFilled, expected)
    assert.equal(okUsage.cost, expected)
    assert.equal(okUsage.costImprecise, undefined)

    const errUsage: UsageCostTokens = { cost: 0, inputTokens: 12_000, outputTokens: 800 }
    const errFilled = await applyPlatformCostIfMissing({
      model: 'antigravity-gemini-4-carbon',
      usage: errUsage,
      sessionCostUsd: 0,
      prevCostUsd: 0,
      engine: 'antigravity',
      isError: true,
      terminalBillingStatus: 'error',
    })
    assert.equal(errFilled, null)
    assert.equal(errUsage.cost, 0)
    assert.equal(errUsage.costImprecise, true)
    assert.equal(errUsage.costImpreciseReason, 'terminal_billing_not_success')

    const zeroOutUsage: UsageCostTokens = { cost: 0, inputTokens: 12_000, outputTokens: 0 }
    const zeroOutFilled = await applyPlatformCostIfMissing({
      model: 'antigravity-gemini-4-carbon',
      usage: zeroOutUsage,
      sessionCostUsd: 0,
      prevCostUsd: 0,
      engine: 'antigravity',
      isError: false,
    })
    assert.equal(zeroOutFilled, null)
    assert.equal(zeroOutUsage.cost, 0)
    assert.equal(zeroOutUsage.costImprecise, undefined)

    const unprovenUsage: UsageCostTokens = { cost: 0, inputTokens: 12_000, outputTokens: 500 }
    const unprovenFilled = await applyPlatformCostIfMissing({
      model: 'antigravity-gemini-4-carbon',
      usage: unprovenUsage,
      sessionCostUsd: 0,
      prevCostUsd: 0,
      engine: 'antigravity',
    })
    assert.equal(unprovenFilled, null)
    assert.equal(unprovenUsage.cost, 0)
    assert.equal(unprovenUsage.costImprecise, true)
    assert.equal(unprovenUsage.costImpreciseReason, 'success_unproven')
  })

  test('resumable 续轮（圆桌多轮复用同一 session）只返回本轮增量费用，避免重复累加（2 轮各 $1 合计 $2 而非 $3）', async () => {
    const { extractDelegateSessionBaseline } = await import('../delegate/runtimeTypes.js')
    const { emitAndBuildCompletedDelegateResult } = await import('../delegate/settlementAndCallback.js')

    const makeHost = () => ({
      log: { info: () => {}, warn: () => {}, error: () => {} },
      _runLog: { complete: () => {} },
      _sendEvent: () => {},
      deliver: () => {},
      sessions: { get: () => undefined },
    })
    const makeDeps = () => ({
      coalesceDelegateTranscript: () => [],
      estimateTranscriptBytes: () => 0,
      isDelegateInflightSurfaceEffective: () => false,
      persistDurableDelegateGroup: () => {},
      deliverDurableDelegateGroup: () => {},
      foldDelegateInflightSurfaceTerminal: () => {},
    })
    const makeCommon = (session: Record<string, unknown>, ownBaseline: ReturnType<typeof extractDelegateSessionBaseline>) => ({
      input: {
        targetAgentId: 'main',
        sourceAgent: 'main',
        goal: 'roundtable turn',
        depth: 0,
        resumable: true,
      },
      session,
      sessionKey: 'agent:main:delegate:rt-test-critic',
      progressRouting: null,
      delegateParent: { sessionKey: 'agent:main:webchat:dm:rt-test', peerId: 'rt-test', agentId: 'main' },
      progressCtx: { progressRunId: 'run-1', targetSessionKey: 'agent:main:webchat:dm:rt-test' },
      buffers: {
        blocks: [],
        textBuffer: '',
        toolCards: [],
        durableGoalUsageRecords: [],
        durableTranscript: [],
        durableRuntimeEvents: [],
        durableEngineBillings: [],
        getLastChildActivityAt: () => Date.now(),
      },
      outcome: {
        output: '[tag: position] ok',
        error: '',
        timedOut: false,
        cancelled: false,
        liveExternalBilling: { status: 'success' as const },
        liveEngineBilling: null,
      },
      hasEngineBillingAdmission: false,
      ownBaseline,
    })

    // Case 1: Vendor USD (e.g. Claude / Codex): R1 adds $1, R2 adds $1 on the same cumulative session
    const vendorSession = {
      model: 'claude-sonnet-4-6',
      providerTag: 'ccb',
      runner: { model: 'claude-sonnet-4-6', engineId: 'ccb' },
      totalCostUSD: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCacheReadTokens: 0,
      totalCacheCreationTokens: 0,
      costImprecise: false,
    }
    const base1 = extractDelegateSessionBaseline(vendorSession as never, true)
    vendorSession.totalCostUSD = 1.0
    vendorSession.totalInputTokens = 10_000
    vendorSession.totalOutputTokens = 1_000
    const r1 = await emitAndBuildCompletedDelegateResult(
      makeHost() as never,
      makeDeps() as never,
      makeCommon(vendorSession, base1) as never,
    )
    assert.equal(r1.kind, 'completed')
    assert.equal(r1.costUsd, 1.0)

    const base2 = extractDelegateSessionBaseline(vendorSession as never, true)
    vendorSession.totalCostUSD = 2.0
    vendorSession.totalInputTokens = 20_000
    vendorSession.totalOutputTokens = 2_000
    const r2 = await emitAndBuildCompletedDelegateResult(
      makeHost() as never,
      makeDeps() as never,
      makeCommon(vendorSession, base2) as never,
    )
    assert.equal(r2.kind, 'completed')
    assert.equal(r2.costUsd, 1.0, 'R2 must report incremental $1, not cumulative $2')
    assert.equal((r1.costUsd ?? 0) + (r2.costUsd ?? 0), 2.0, '2-round total must be $2, not $3')

    // Case 2: Antigravity (totalCostUSD stays 0, priced from delta tokens): R1 + R2 must equal combined cost, never double-counted
    _setPlatformPricingLookupForTests(async (m) =>
      m === 'antigravity-gemini-4-carbon' ? ANTIGRAVITY_CARBON : null,
    )
    const agySession = {
      model: 'antigravity-gemini-4-carbon',
      providerTag: 'antigravity',
      runner: { model: 'antigravity-gemini-4-carbon', engineId: 'antigravity' },
      totalCostUSD: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCacheReadTokens: 0,
      totalCacheCreationTokens: 0,
      costImprecise: false,
    }
    const agyBase1 = extractDelegateSessionBaseline(agySession as never, true)
    agySession.totalInputTokens = 50_000
    agySession.totalOutputTokens = 2_000
    const agyR1 = await emitAndBuildCompletedDelegateResult(
      makeHost() as never,
      makeDeps() as never,
      makeCommon(agySession, agyBase1) as never,
    )
    const agyBase2 = extractDelegateSessionBaseline(agySession as never, true)
    agySession.totalInputTokens = 100_000
    agySession.totalOutputTokens = 4_000
    const agyR2 = await emitAndBuildCompletedDelegateResult(
      makeHost() as never,
      makeDeps() as never,
      makeCommon(agySession, agyBase2) as never,
    )
    const expectedSingle = estimatePlatformCostUsd(
      { cost: 0, inputTokens: 50_000, outputTokens: 2_000 },
      ANTIGRAVITY_CARBON,
    )
    assert.equal(agyR1.kind, 'completed')
    assert.equal(agyR2.kind, 'completed')
    assert.equal(agyR1.costUsd, expectedSingle)
    assert.equal(agyR2.costUsd, expectedSingle, 'Antigravity R2 must price only delta tokens')
    assert.ok(
      Math.abs((agyR1.costUsd ?? 0) + (agyR2.costUsd ?? 0) - expectedSingle * 2) < 1e-9,
      'Antigravity 2-round sum must not double-count R1 tokens',
    )
  })
})
