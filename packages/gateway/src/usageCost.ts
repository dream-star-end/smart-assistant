/**
 * Engine-reported / external 底座(codex / grok / cursor / zcode / antigravity)的 result 帧
 * 不带 USD 成本(codex 的 total_cost_usd 恒 0;grok/cursor/antigravity 适配器写死 cost:0)。
 * 真扣费走 billing 侧信道 / relay + master computeCost。taskboard / usage_log / delegate
 * 返回值抄的是 session.totalCostUSD,所以这些引擎会 token 有数、钱是 0。
 *
 * 这里用 catalog 下发的 model_pricing(含 xN / Fast multiplier)走同一份
 * computeCostFen,再按 0223 汇率换成 USD 填回去。
 *
 * CCB (Claude Code CLI) 仅对 Anthropic/Claude 模型保留原生 vendor USD；走兼容代理的
 * 非 Anthropic 模型(DeepSeek / MiniMax / Kimi / GLM 等)会被 CLI 按 Claude 价目表虚算，
 * 优先按平台真实 model_pricing + 实际 token 回算，查无定价时再回退并标 costImprecise。
 */

import {
  composeMultiplier,
  computeCostFen,
  fenToUsd,
  resolveCanonicalModelFamily,
  type TurnWaiveReason,
} from '@openclaude/protocol'
import {
  resolveBackfillPolicy,
  type TerminalBillingStatus,
} from './costBackfillPolicy.js'
import {
  getModelCatalogClient,
  lookupCatalogAgentMultiplier,
  type LocalCatalogPricing,
  type LocalCatalogView,
} from './modelCatalogClient.js'

export interface UsageCostTokens {
  cost?: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheCreationTokens?: number
  /**
   * 补算因缺 agent_cost_overrides 倍率无法对齐结算。
   * 为 true 时禁止把 catalog 基础价写入 cost(fail-closed)。
   */
  costImprecise?: boolean
  /** fail-closed 原因,仅内部排查;不作为对外协议字段。 */
  costImpreciseReason?: string
}

export interface PlatformPricing {
  inputPerMtok: string | number | bigint
  outputPerMtok: string | number | bigint
  cacheReadPerMtok: string | number | bigint
  cacheWritePerMtok: string | number | bigint
  multiplier: string
}

type PricingLookup = (modelId: string) => Promise<PlatformPricing | null>

let testLookup: PricingLookup | null = null
let testCatalogView: LocalCatalogView | null = null

export function _setPlatformPricingLookupForTests(fn: PricingLookup | null): void {
  testLookup = fn
}

/** 测试注入一份已 parse 的 catalog 投影,用来验倍率字段在/不在的区分。 */
export function _setCatalogViewForTests(view: LocalCatalogView | null): void {
  testCatalogView = view
}

export function estimatePlatformCostUsd(
  usage: UsageCostTokens,
  pricing: PlatformPricing,
): number {
  const fen = computeCostFen(
    {
      input_tokens: usage.inputTokens,
      output_tokens: usage.outputTokens,
      cache_read_tokens: usage.cacheReadTokens ?? 0,
      cache_write_tokens: usage.cacheCreationTokens ?? 0,
    },
    {
      input_per_mtok: pricing.inputPerMtok,
      output_per_mtok: pricing.outputPerMtok,
      cache_read_per_mtok: pricing.cacheReadPerMtok,
      cache_write_per_mtok: pricing.cacheWritePerMtok,
      multiplier: pricing.multiplier,
    },
  )
  return fenToUsd(fen)
}

function catalogPricingToPlatform(p: LocalCatalogPricing): PlatformPricing {
  return {
    inputPerMtok: p.inputPerMtok,
    outputPerMtok: p.outputPerMtok,
    cacheReadPerMtok: p.cacheReadPerMtok,
    cacheWritePerMtok: p.cacheWritePerMtok,
    multiplier: p.multiplier,
  }
}

export async function lookupPlatformPricing(modelId: string): Promise<PlatformPricing | null> {
  if (testLookup) return testLookup(modelId)
  if (!modelId) return null
  const client = getModelCatalogClient()
  if (!client.configured) return null
  try {
    const view = await client.getView()
    const canonical = view.canonicalize(modelId)
    const row = view.resolve(canonical)
    return row?.pricing ? catalogPricingToPlatform(row.pricing) : null
  } catch {
    return null
  }
}

function markImprecise(usage: UsageCostTokens, reason: string): void {
  usage.costImprecise = true
  usage.costImpreciseReason = reason
}

function usageTokenTotal(usage: UsageCostTokens): number {
  return (
    (usage.inputTokens || 0) +
    (usage.outputTokens || 0) +
    (usage.cacheReadTokens || 0) +
    (usage.cacheCreationTokens || 0)
  )
}

/**
 * 判断模型是否属于非 Anthropic/Claude 家族。
 * CCB (Claude Code CLI) 仅对 Anthropic Claude 模型按真实单价计算 total_cost_usd；
 * 走兼容代理的 DeepSeek / MiniMax / Kimi / GLM 等模型会被 CLI 按 Claude 价目表虚算，不可盲信。
 */
export function isNonAnthropicModel(model: string | undefined): boolean {
  const trimmed = model?.trim()
  if (!trimmed) return false
  return resolveCanonicalModelFamily(trimmed) !== 'anthropic'
}

/**
 * Antigravity 补价策略（对齐 commercial antigravitySettle.planAntigravitySettle）：
 * 仅在成功终态且有正输出时扣费，错误/不可用/状态未证实均 fail-closed 不补；
 * 不在主路径强制复合 agent_cost_overrides，避免因倍率缺席退回 $0.0000。
 */
function resolveAntigravityBackfillDecision(args: {
  isError?: boolean
  terminalBillingStatus?: TerminalBillingStatus
}): { ok: true; composeAgentMultiplier: false } | { ok: false; reason: string; markImprecise: true } {
  if (args.terminalBillingStatus !== undefined) {
    if (args.terminalBillingStatus !== 'success') {
      return { ok: false, reason: 'terminal_billing_not_success', markImprecise: true }
    }
    return { ok: true, composeAgentMultiplier: false }
  }
  if (args.isError === true) {
    return { ok: false, reason: 'turn_is_error', markImprecise: true }
  }
  if (args.isError !== false) {
    return { ok: false, reason: 'success_unproven', markImprecise: true }
  }
  return { ok: true, composeAgentMultiplier: false }
}

/**
 * 引擎没报本轮成本、session 累计也没动,但有 token → 用平台价补 USD。
 * 返回补上的本轮 USD;无需补则 null。会写入 usage.cost。
 *
 * 特例:CCB 跑非 Anthropic 模型(如 deepseek-v4-flash / MiniMax-M4 / k3.1-pro / glm-*)时,
 * CLI 自报的 total_cost_usd 按 Claude 单价虚算;此处忽略虚高 CLI 费用,按平台真实模型定价重算
 * (无 agent 倍率复合,与 proxyBilling 一致)。平台无该模型定价时返回 null 并标 costImprecise。
 *
 * 其余引擎判定收口在 resolveBackfillPolicy(含 Antigravity 成功终态补价):只有能证明与结算
 * 同口径才写 cost。零输出免单 / terminal waiver / 错误终态(chargeOnlyOnSuccess 引擎)不得改写。
 *
 * 需要复合 agent 倍率的引擎:倍率必须来自 master `agent_cost_overrides`(或测试显式传入)。
 *   - 字段在(哪怕是空字典)且该 agent 无行 → 按 "1.000" 正常补价
 *   - 压根没拿到 / TTL 过期且刷新失败 → fail-closed,保持 0 + costImprecise
 * 不复合的引擎(cursor / zcode / antigravity)不查倍率,只用 model 基础价。
 */
export async function applyPlatformCostIfMissing(args: {
  model?: string
  usage: UsageCostTokens
  sessionCostUsd: number
  prevCostUsd: number
  waiveReason?: TurnWaiveReason
  /** session.agentId / delegate 目标 agent。用来查 catalog 倍率。 */
  agentId?: string
  /** 测试 / 显式覆盖。生产路径应走 catalog + agentId。 */
  agentMultiplier?: string | null
  /** session.providerTag / catalog engine id。缺席或未知 → fail-closed。 */
  engine?: string
  /** TurnSummary.isError。chargeOnlyOnSuccess 引擎用它证明结算会不会扣 0。 */
  isError?: boolean
  /** 终态计费侧信道 status(cursor/zcode/antigravity 的 engineStatus,或 codex/grok billing.status)。 */
  terminalBillingStatus?: TerminalBillingStatus
  costImprecise?: boolean
}): Promise<number | null> {
  const engine = args.engine?.trim()
  const model = args.model?.trim()

  // CCB 跑非 Anthropic 模型:CLI 费用按 Claude 单价虚算,优先按平台模型定价重算(不复合 agent 倍率)。
  if (engine === 'ccb' && isNonAnthropicModel(model)) {
    if (args.waiveReason) return null
    if (usageTokenTotal(args.usage) <= 0) {
      if ((args.usage.cost ?? 0) > 0 || args.sessionCostUsd !== args.prevCostUsd) {
        markImprecise(args.usage, 'tokens_unavailable')
      }
      return null
    }
    const pricing = await lookupPlatformPricing(model!)
    if (!pricing) {
      markImprecise(args.usage, 'pricing_unavailable')
      return null
    }
    const usd = estimatePlatformCostUsd(args.usage, pricing)
    if (!(usd > 0)) {
      markImprecise(args.usage, 'estimated_cost_unavailable')
      return null
    }
    args.usage.cost = usd
    return usd
  }

  const rawPolicy = resolveBackfillPolicy(args)
  let composeAgentMultiplier = false
  if (rawPolicy.ok) {
    composeAgentMultiplier = rawPolicy.composeAgentMultiplier
  } else if (rawPolicy.reason === 'engine_unknown:antigravity') {
    const agyPolicy = resolveAntigravityBackfillDecision(args)
    if (!agyPolicy.ok) {
      markImprecise(args.usage, agyPolicy.reason)
      return null
    }
    composeAgentMultiplier = agyPolicy.composeAgentMultiplier
  } else {
    if (rawPolicy.markImprecise) markImprecise(args.usage, rawPolicy.reason)
    return null
  }
  if (!model) {
    markImprecise(args.usage, 'model_unavailable')
    return null
  }
  const pricing = await lookupPlatformPricing(model)
  if (!pricing) {
    markImprecise(args.usage, 'pricing_unavailable')
    return null
  }
  let multiplier = pricing.multiplier
  if (composeAgentMultiplier) {
    const agentMul = await resolveAgentMultiplier(args.agentMultiplier, args.agentId)
    if (!agentMul) {
      markImprecise(args.usage, 'agent_multiplier_unavailable')
      return null
    }
    try {
      multiplier = composeMultiplier(pricing.multiplier, agentMul)
    } catch {
      markImprecise(args.usage, 'multiplier_malformed')
      return null
    }
  }
  const usd = estimatePlatformCostUsd(args.usage, { ...pricing, multiplier })
  if (!(usd > 0)) {
    markImprecise(args.usage, 'estimated_cost_unavailable')
    return null
  }
  args.usage.cost = usd
  return usd
}

/**
 * 显式传入的 agentMultiplier 优先(单测)。否则用 agentId 查 catalog:
 * lookupCatalogAgentMultiplier 在「字段缺席」时返回 null,在「字段在、无 override」时返回 "1.000"。
 */
async function resolveAgentMultiplier(
  explicit: string | null | undefined,
  agentId: string | undefined,
): Promise<string | null> {
  const trimmed = explicit?.trim()
  if (trimmed) return trimmed
  const id = agentId?.trim()
  if (!id) return null
  if (testCatalogView) return lookupCatalogAgentMultiplier(testCatalogView, id)
  const client = getModelCatalogClient()
  if (!client.configured) return null
  try {
    return await client.lookupAgentCostMultiplier(id)
  } catch {
    return null
  }
}

export interface DelegateCostSource {
  totalCostUSD: number
  totalInputTokens: number
  totalOutputTokens: number
  totalCacheReadTokens?: number
  totalCacheCreationTokens?: number
  model?: string
  agentId?: string
  agentMultiplier?: string | null
  engine?: string
  providerTag?: string
  isError?: boolean
  terminalBillingStatus?: TerminalBillingStatus
  /** Sticky aggregate coverage, persisted across native resume. */
  costImprecise?: boolean
}

export interface ResolvedDelegateCost {
  costUsd: number | null
  costImprecise: boolean
}

/**
 * delegate 返回给 taskboard / roundtable 的 costUsd:
 * - CCB 跑非 Anthropic 模型时禁止盲信 CLI 自报的 totalCostUSD,优先按平台模型定价 + token 回算
 *   (查无定价时再回退 totalCostUSD 并标 costImprecise=true)。
 * - 其余场景若 session 已累计有效 costUsd(>0)直接沿用,否则按平台价补(含 Antigravity)。
 */
export async function resolveDelegateCostUsd(session: DelegateCostSource): Promise<ResolvedDelegateCost> {
  const engine = (session.engine ?? session.providerTag)?.trim()
  const model = session.model?.trim()
  const usage: UsageCostTokens = {
    cost: session.totalCostUSD,
    inputTokens: session.totalInputTokens,
    outputTokens: session.totalOutputTokens,
    cacheReadTokens: session.totalCacheReadTokens,
    cacheCreationTokens: session.totalCacheCreationTokens,
  }

  const isUntrustedCcbNonAnthropic =
    (engine === 'ccb' || (!engine && session.totalCostUSD > 0)) && isNonAnthropicModel(model)
  if (isUntrustedCcbNonAnthropic) {
    const hasTokens = usageTokenTotal(usage) > 0
    if (model && hasTokens) {
      const pricing = await lookupPlatformPricing(model)
      if (pricing) {
        const usd = estimatePlatformCostUsd(usage, pricing)
        if (usd > 0) {
          return { costUsd: usd, costImprecise: true }
        }
      }
    }
    const hasCostOrTokens = session.totalCostUSD > 0 || hasTokens
    return {
      costUsd: session.totalCostUSD > 0 ? session.totalCostUSD : null,
      costImprecise: hasCostOrTokens || session.costImprecise === true,
    }
  }

  if (session.totalCostUSD > 0) {
    return { costUsd: session.totalCostUSD, costImprecise: session.costImprecise === true }
  }
  const filled = await applyPlatformCostIfMissing({
    model: session.model,
    usage,
    sessionCostUsd: session.totalCostUSD,
    prevCostUsd: session.totalCostUSD,
    agentId: session.agentId,
    agentMultiplier: session.agentMultiplier,
    engine,
    isError: session.isError,
    terminalBillingStatus: session.terminalBillingStatus,
  })
  if (filled != null && filled > 0) {
    return { costUsd: filled, costImprecise: true }
  }
  return {
    costUsd: session.totalCostUSD || null,
    costImprecise: usage.costImprecise === true || session.costImprecise === true,
  }
}
