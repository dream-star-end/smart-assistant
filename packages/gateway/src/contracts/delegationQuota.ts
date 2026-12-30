import { createLimitRegistry } from '@openclaude/kernel'
import { ANTIGRAVITY_DEFAULT_STRONG_MODEL } from '@openclaude/protocol/portable'

export const DELEGATE_GROK_FALLBACK_MODEL = ANTIGRAVITY_DEFAULT_STRONG_MODEL

/** 同时排队者上限:内存高压期每个等待者都挂着一条 HTTP 请求,不设上限会把
 *  "排队"本身堆成第二波雪崩;超出直接按原闸形状立即拒。 */
export const DELEGATE_QUEUE_MAX_WAITERS = 16

// ── hidden 系统 agent 串行委派熔断 ──────────────────────────────────────────
/** 同一父 turn 内对 hidden 系统 agent(隐藏审查员)的委派次数硬上限。
 *
 *  P2 债C 后语义变更:审查触发权威已从 prompt 软约束**收归 gateway 硬编排**
 *  (dispatchInbound teamMode-main-webchat 的 review pass),队长 preamble 不再自觉
 *  调用 hidden-reviewer。本熔断因此从"拦队长 prompt 级串行重试"变为**硬编排重试的
 *  后备保险**:硬编排自身把迭代封顶在 OPENCLAUDE_TEAM_REVIEW_MAX_ROUNDS(默认 2)轮,
 *  本上限(默认 3,env OPENCLAUDE_HIDDEN_DELEGATIONS_PER_TURN 可配)是更外层的绝对护栏
 *  ——即便编排逻辑有 bug 或未来放宽轮数,单 turn 对审查员的委派也不会失控(每轮 review
 *  都是全新 delegate session 全额计费)。delegation depth 只管嵌套、MAX_CONCURRENT_DELEGATIONS
 *  只管并行,都拦不住串行重试,这里是第三条腿。 */
const limits = createLimitRegistry()
limits.register({
  id: 'gateway.delegate.hidden_per_turn', domain: 'gateway.delegate', tier: 'L2_budget',
  unit: 'delegations', value: 3, owner: 'gateway',
  rationale: 'Bound paid serial hidden review retries independently of fan-out depth or simultaneous slots.',
  onHit: 'backpressure', tunable: false,
})
export const MAX_HIDDEN_DELEGATIONS_PER_TURN = limits.resolve('gateway.delegate.hidden_per_turn')

/** P2 批次4 — 普通成员(队长直接委派的已安装 agent,非 hidden 非 review)每 turn
 *  委派次数上限。消"串行无上限"债:队长可以持续 fan-out,但单 turn 不该无界地把
 *  同一批成员反复委派(失控的串行重试/发散拆分会烧钱且拖长 turn)。超限返回结构化
 *  错误引导队长收敛(见 _runDelegateTask member guard 分支),不是静默失败。
 *  与配置中心共用协议层默认值，避免 L2 下发覆盖网关时意外收紧配额。 */
export { MEMBER_DELEGATIONS_PER_TURN_DEFAULT } from '@openclaude/protocol/portable'

/** 「每 turn、按父会话」的委派计数器 —— 一套通用机制,当前服务两条策略:
 *   1. hidden 审查员串行熔断(_hiddenDelegateGuard,上限 env 可配默认 MAX_HIDDEN_DELEGATIONS_PER_TURN);
 *   2. P2 批次4 普通成员每 turn 委派上限(_memberDelegateGuard,默认 MEMBER_DELEGATIONS_PER_TURN_DEFAULT)。
 *  两者机制完全一致(仅上限值与计数范围不同),故复用同一个类而非另起并行实现。
 *
 *  计数键 = **父会话 sessionKey**,依据:delegate 请求(mcp-memory
 *  handleDelegateTaskToAgent)只携带 parentSessionKey(取自 OPENCLAUDE_SESSION_KEY env)
 *  和 x-delegation-depth 头,请求里拿不到任何 turn 级标识,因此退而按父会话维度计数,
 *  turn 边界由 dispatchInbound 在同一 sessionKey 收到下一条用户消息时调用 resetForParent
 *  划定。子 delegate 会话的 sessionKey 自带时间戳(一次性,不能当计数键),但它作为"父"
 *  再委派时天然就是 turn 粒度,其计数在该 delegate 请求收尾时清理。TTL 惰性清扫兜底
 *  cron/task 等永远等不到下一条用户消息的父会话 —— 既防 Map 泄漏,也防"额度永久锁死"。 */
/** 单次委派配额的代次凭证(OCV5-895 B5):跨轮迟到退款必须匹配同一 generation,防错扣新轮占用。 */
export interface DelegationQuotaToken {
  readonly parentKey: string
  readonly generation: number
}

export class PerTurnDelegationGuard {
  private counts = new Map<
    string,
    { count: number; rawAttempts: number; touchedAt: number; generation: number }
  >()
  private nextGeneration = 1

  constructor(
    private readonly limit = MAX_HIDDEN_DELEGATIONS_PER_TURN,
    /** 与平台 12h logical-turn 安全窗口对齐，只兜计数 Map 泄漏/永久锁死。 */
    private readonly staleMs = 12 * 60 * 60_000,
  ) {}

  /** 获取带代次凭证的额度:未达上限且原始尝试未达上限 → 计数与原始尝试各 +1 并返回代次凭证;
   *  已达上限 → `{ ok: false }`。新建、过期重建或 `resetForParent` 后必分配全新单调递增 generation。 */
  acquireToken(
    parentKey: string,
    now = Date.now(),
    limit = this.limit,
    rawLimit = Math.max(limit * 2, limit + 4),
  ): { ok: true; token: DelegationQuotaToken } | { ok: false } {
    this.prune(now)
    const entry = this.counts.get(parentKey)
    if (!entry) {
      if (limit <= 0 || rawLimit <= 0) return { ok: false }
      const generation = this.nextGeneration++
      this.counts.set(parentKey, { count: 1, rawAttempts: 1, touchedAt: now, generation })
      return { ok: true, token: { parentKey, generation } }
    }
    if (entry.count >= limit || entry.rawAttempts >= rawLimit) return { ok: false }
    entry.count++
    entry.rawAttempts++
    entry.touchedAt = now
    return { ok: true, token: { parentKey, generation: entry.generation } }
  }

  /** 为一次委派占额度:未达上限且原始尝试未达上限 → 计数与原始尝试各 +1 放行;已达上限 → 拒绝。
   *  `limit` 缺省用构造时上限;生产 hidden 路径传入 call-time env 解析值。
   *  `rawLimit` 缺省 `Math.max(limit * 2, limit + 4)`,与 `refund`/`refundToken` 配合防止无限重试风暴(OCV5-895)。 */
  tryAcquire(
    parentKey: string,
    now = Date.now(),
    limit = this.limit,
    rawLimit = Math.max(limit * 2, limit + 4),
  ): boolean {
    return this.acquireToken(parentKey, now, limit, rawLimit).ok
  }

  /** 按代次凭证退还一次有效占用额度(保留 `rawAttempts`):旧轮或已过期凭证返回 `false` 零副作用。 */
  refundToken(token: DelegationQuotaToken): boolean {
    const entry = this.counts.get(token.parentKey)
    if (!entry || entry.generation !== token.generation) return false
    entry.count = Math.max(0, entry.count - 1)
    return true
  }

  /** 退还一次有效占用额度(用于未执行早退或零输出上游失败),保留 `rawAttempts` 不退还以防无限重试风暴。 */
  refund(parentKey: string): void {
    const entry = this.counts.get(parentKey)
    if (!entry) return
    entry.count = Math.max(0, entry.count - 1)
  }

  /** 父会话开启新用户 turn / 父 delegate 会话收尾时清零。 */
  resetForParent(parentKey: string): void {
    this.counts.delete(parentKey)
  }

  /** 只读:该父键本 turn 已占用的额度(团队模式「组队却未送审」可观测用)。 */
  countFor(parentKey: string): number {
    return this.counts.get(parentKey)?.count ?? 0
  }

  /** 只读:该父键本 turn 累计的原始尝试次数(不随 `refund` 回退)。 */
  rawAttemptsFor(parentKey: string): number {
    return this.counts.get(parentKey)?.rawAttempts ?? 0
  }

  private prune(now: number): void {
    for (const [key, entry] of this.counts) {
      if (now - entry.touchedAt > this.staleMs) this.counts.delete(key)
    }
  }
}

/**
 * delegate 计费归因 — 解析"父**客户端**会话 id"(usage_records.parent_session_id
 * 的落库值)。优先级(能拿到 web-* 就绝不落内部键):
 *
 *   1. `progressPeerId`:父会话在内存且是 webchat → 其 peerId 即客户端会话 id
 *      (web-*,userChatBridge sessionKey 模板 `agent:<aid>:webchat:dm:<id>` 的
 *      第 4 段来源)。
 *   2. `parentRepoSessionId`:嵌套 delegate(父是 delegate 会话)→ 其
 *      repoSessionId 在创建时继承自根 webchat 会话的 peerId,仍是 web-*。
 *   3. parentSessionKey 形如 webchat 键 → 直接截取第 4 段(父会话不在内存 ——
 *      如 gateway 重启后 —— 的兜底,不依赖 session map)。
 *   4. 原样返回 parentSessionKey(容器内部会话键,如 cron/webhook 父或更老格式;
 *      master 侧原样落库,映射链依赖本注释)。
 *   5. 都拿不到 → undefined(usage_records.parent_session_id 落 NULL,行上仍有
 *      mode='delegate' + delegate_agent_id 可归因到"某次委派")。
 *
 * 纯函数,便于单测;调用点唯一(handleDelegateTask)。
 */
export function resolveDelegateParentClientSessionId(args: {
  progressPeerId?: string
  parentRepoSessionId?: string
  parentSessionKey?: unknown
}): string | undefined {
  if (args.progressPeerId) return args.progressPeerId
  if (args.parentRepoSessionId) return args.parentRepoSessionId
  const key = args.parentSessionKey
  if (typeof key !== 'string' || !key) return undefined
  const webchat = /^agent:[^:]+:webchat:dm:(.+)$/.exec(key)
  return webchat?.[1] ?? key
}
