/**
 * modelCatalogClient —— 容器侧的**模型 catalog 快照客户端**(模型权威批次 · 方案 §3 / §4)。
 *
 * 它服务的是**本地路径**:cron / synthetic(重启续写)/ delegate —— 这些 turn 不经 bridge,
 * 没有 master 签发的 authority envelope,容器必须自己回答"这个用户现在能跑哪些模型、
 * 每个模型什么执行语义"。浏览器 turn **不走这里**(判定随 inbound 的签名 descriptor 下来,
 * 见 modelAuthority.ts)—— 两条路径的判定源都是 master 的同一份 catalog,只是投递方式不同。
 *
 * ── 为什么不能有 baked 回落(R1-B1)────────────────────────────────────────────
 * 容器镜像里那张 baked 模型表正是本批次要消灭的**第二信任源**:它与 master 的 catalog
 * 必然漂移(新模型 / 换 engine / 撤销授权在两侧不同步生效),而漂移的方向恰好是"容器以为
 * 自己能跑" —— 即免费或越权执行。所以:**拿不到权威快照就拒绝新 turn**,不许"尽力跑"。
 *
 * ── 新鲜度协议(方案 §3)────────────────────────────────────────────────────
 *   · 内存快照在 TTL(30s)内 → 直接用(不打网络);
 *   · TTL 过期 / 冷启从 LKG 读盘 → **先验 epoch**(窄端点 `/model-catalog-epoch`,单行读):
 *       - epoch 相等 → 快照仍然有效(顺延 TTL)—— 安全变更必 bump epoch,epoch 没变就
 *         意味着没有任何"收窄/撤销/改价"发生;
 *       - epoch 漂移 → **强拉**全量;拉不到 → 拒;
 *       - epoch 端点也不通 → 拒(证明不了新鲜就不许用 —— 这正是 stale 授权的入口);
 *   · 冷启无 LKG 且 master 不可达 → 拒(无 baked 回落)。
 *
 * ── LKG(last-known-good)落盘 ───────────────────────────────────────────────
 * 落在容器的持久卷(`$OPENCLAUDE_HOME`),让"容器重启 + master 恰好在重启"的窗口里,cron
 * 仍能在**验过 epoch**之后继续跑。LKG **不是**离线许可证:用它之前必须联网验 epoch,
 * 所以它不能延长任何一次授权的寿命。
 *
 * ── 与 egress 的接口(§4)──────────────────────────────────────────────────
 * 本地路径的上游 `/v1/messages` 请求带 `x-oc-local-catalog` token(kind='local_catalog',
 * 携 projectionRevision + epoch)。它**不是授权凭据**(容器没有私钥,签不出 bridge authority)——
 * egress 只从中取 epoch 做 fence,授权仍走服务端权威(容器身份 → uid → grants → catalog)。
 * 故意与 bridge authority 分不同 header / 不同 kind,不允许互相伪装(R3-M6)。
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { MODEL_CATALOG_PATH, MODEL_CATALOG_EPOCH_PATH, MODEL_CATALOG_PROJECTION_FORMAT, BOX_NATIVE_CONTEXT_OWNER, isBoxApiModel } from '@openclaude/protocol'
import { request as undiciRequest } from 'undici'
import { createLogger } from './logger.js'
import { resolveConnectorEndpoint } from './ocConnectorsClient.js'

const catalogLog = createLogger({ module: 'modelCatalog' })

export { MODEL_CATALOG_PATH, MODEL_CATALOG_EPOCH_PATH }

/**
 * 上游 `/v1/messages` 的凭据 header。
 *
 * **parity 契约**:验签/fence 端的同名常量在 commercial `http/proxy/modelAuthorityGate.ts`。
 * 两侧各持一份是有意的(gateway 不允许 import commercial —— 容器不该看见计费/DB 代码);
 * 漂移由 commercial 侧 `__tests__/modelAuthorityGate.test.ts` 的跨包断言守护。
 */
export const AUTHORITY_HEADER = 'x-oc-model-authority'
export const TURN_LEASE_HEADER = 'x-oc-turn-lease'
export const LOCAL_CATALOG_HEADER = 'x-oc-local-catalog'
export const LOCAL_CATALOG_KIND = 'local_catalog'

/** v3 supervisor 注入的容器出站 env(与 v3MasterSink / promptSlots 同一条通道)。 */
const ENV_MASTER_URL = 'OPENCLAUDE_V3_MASTER_BASE_URL'
const ENV_CONTAINER_TOKEN = 'OPENCLAUDE_V3_CONTAINER_TOKEN'

/** 成功拉取后的免检窗口。安全变更靠 epoch 验证兜底,不靠这个窗口短。 */
const CATALOG_TTL_MS = 30_000
/**
 * agent_cost_overrides 独立新鲜度。admin 按 0056 契约直接 SQL UPDATE,
 * **不 bump catalog epoch**,commercial 侧 60s TTL 后按新倍率扣费。
 * gateway 必须用同一窗口重拉全量;过期且刷新失败 → fail-closed,不许沿用陈旧 Map。
 */
export const AGENT_COST_OVERRIDE_TTL_MS = 60_000
/** 409 MODEL_CONFIG_CHANGED_RETRY_TURN 触发全量重拉的最小冷却间隔(防滚动发版期雪崩)。 */
export const DEFAULT_CONFIG_CHANGED_COOLDOWN_MS = 3_000
/** 单次请求超时:本地路径 turn 在等它,失败要早(拒 turn 好过挂住 cron)。 */
const FETCH_TIMEOUT_MS = 5_000
const MAX_BODY_BYTES = 512 * 1024

/** 容器侧能理解的 capability schema 上限。与 master `CAPABILITY_SCHEMA_VERSION` 同值(parity)。 */
export const CLIENT_CAPABILITY_SCHEMA_VERSION = 1

// ---------------------------------------------------------------------------
// 类型
// ---------------------------------------------------------------------------

export interface LocalCatalogModel {
  readonly modelId: string
  readonly displayName: string
  readonly engine: 'ccb' | 'codex' | 'grok' | 'cursor' | 'zcode' | 'antigravity' | 'pi'
  readonly providerId: string | null
  readonly contextWindow: number | null
  readonly supportedEfforts: readonly string[]
  readonly supportsVision: boolean
  readonly capabilityZero: boolean
  readonly supportsThinking: boolean
  readonly defaultEffort: string | null
  readonly contextOwner?: typeof BOX_NATIVE_CONTEXT_OWNER
  /** Provider quota/health routing availability; old masters omit it (= true). */
  readonly available: boolean
  /** model_pricing 四维 + multiplier。旧 master / 旧 LKG 可缺席。 */
  readonly pricing?: LocalCatalogPricing
}

export interface LocalCatalogPricing {
  readonly inputPerMtok: string
  readonly outputPerMtok: string
  readonly cacheReadPerMtok: string
  readonly cacheWritePerMtok: string
  readonly multiplier: string
}

/** 该 uid 的可执行模型投影(master 已按 role/grants 过滤;容器不再自己判可见性)。 */
export interface LocalCatalogView {
  readonly models: readonly LocalCatalogModel[]
  /** Actual wire source; omitted on a legacy in-memory view. */
  readonly projectionFormat?: number
  /** Master projection algorithm/schema digest; omitted on legacy views/masters. */
  readonly projectionAlgoVersion?: string
  readonly projectionRevision: string
  readonly availabilityRevision: string
  readonly securityEpoch: string
  /**
   * alias → canonical model id 归一(方案 §2/§8「alias 全链归一」的本地路径一端)。
   *
   * 与 master `ModelCatalogSnapshot.aliasToCanonical` 同语义:**投影里没有这个 alias
   * 就原样返回** —— 归一不做可用性判定,随后由 `isRoutable` fail-closed 拒。
   * 归一必须先于 isRoutable/resolve/engine 三个判定,否则同一个模型经 alias 进来会
   * 被判成"不在投影里"(把可用模型误拒)或绕过 disabled(把不可用模型误放)。
   */
  canonicalize(modelIdOrAlias: string): string
  /** alias → canonical 的全量映射(LKG 落盘 / 诊断用)。 */
  aliasEntries(): readonly (readonly [string, string])[]
  /** 该 model 是否在本 uid 的投影里(= 可执行 + 可计费)。入参须为 canonical id。 */
  isRoutable(modelId: string): boolean
  /** 完整执行语义;不在投影里 → null。入参须为 canonical id。 */
  resolve(modelId: string): LocalCatalogModel | null
  /** engine 判定(codex 本地路径的真值表见方案 §3)。入参须为 canonical id。 */
  isCodexModel(modelId: string): boolean
  /**
   * master 下发的 agent_id → cost_multiplier。
   *   - Map(可空):字段在响应里,缺该 agent = 明确无 override,按 "1.000" 补价
   *   - null:压根没拿到该字段(旧 master / 旧 LKG / 加载失败被省略)→ 补价 fail-closed
   * 二者绝不能混:空 Map 不是 null。
   */
  readonly agentCostOverrides: ReadonlyMap<string, string> | null
}

/** 本地路径 token 的 wire 形状(与 commercial 侧 `LocalCatalogToken` 同构)。 */
interface LocalCatalogTokenWire {
  v: 1
  kind: typeof LOCAL_CATALOG_KIND
  projectionRevision: string
  securityEpoch: string
}

/** 快照不可用 → 本地路径**拒新 turn**(调用方不得 catch 后放行)。 */
export class ModelCatalogUnavailableError extends Error {
  /** 结构化错误码(与 LocalExecutionRejected 同一张码表,便于调用方统一映射)。 */
  readonly code = 'MODEL_CATALOG_UNAVAILABLE' as const
  constructor(readonly reason: string) {
    super(`model catalog unavailable: ${reason}`)
    this.name = 'ModelCatalogUnavailableError'
  }
}

/**
 * 本地路径(无 envelope)的**结构化拒绝**码(方案 §3 真值表 / §6)。
 *
 *  - `DELEGATE_MODEL_UNKNOWN`:caller 显式指定了当前投影里不可路由的型号,不得 inherit。
 *  - `DELEGATE_MODEL_FAMILY_NOT_ALLOWED`:委派显式指定了非四大家族（Grok / Gemini / GPT / DeepSeek）的型号,在起进程前 fail-loud 拒绝（OCV5-897）。
 *  - `DELEGATE_CODEX_UNSUPPORTED`:codex delegate / provider pin 的本地 turn。现状是
 *    晚期被 CODEX_BILLING_GUARD(submit 时)拒 —— 那时 runner 已 spawn、容器已起进程;
 *    本批**产品化提前到创建 runner 之前**,给出稳定错误码而不是一句 guard 文案。
 *  - `MODEL_NOT_AVAILABLE`:模型不在本 uid 的投影里(未 active / 未授权 / 未知),
 *    或合成路径找不到可路由的非 codex 兜底。码与 master §6 统一(不回显 model/provider)。
 *  - `MODEL_CATALOG_UNAVAILABLE`:投影拉不到(见 ModelCatalogUnavailableError)。
 */
export type LocalExecutionRejectCode =
  | 'DELEGATE_CODEX_UNSUPPORTED'
  | 'DELEGATE_MODEL_UNKNOWN'
  | 'DELEGATE_MODEL_FAMILY_NOT_ALLOWED'
  | 'MODEL_NOT_AVAILABLE'
  | 'MODEL_CATALOG_UNAVAILABLE'

/** 本地路径判定拒绝(**在创建 runner 之前**抛)。调用方按 code 映射用户面错误。 */
export class LocalExecutionRejected extends Error {
  constructor(
    readonly code: LocalExecutionRejectCode,
    message: string,
  ) {
    super(message)
    this.name = 'LocalExecutionRejected'
  }
}

/** 统一取结构化码(两类拒绝共用一张码表;非本体系错误 → undefined)。 */
export function localExecutionRejectCode(err: unknown): LocalExecutionRejectCode | undefined {
  if (err instanceof LocalExecutionRejected) return err.code
  if (err instanceof ModelCatalogUnavailableError) return err.code
  return undefined
}

interface Snapshot {
  view: LocalCatalogView
  /** 最近一次"被证明新鲜"的时刻(全量拉取成功,或 epoch 验证通过)。 */
  verifiedAt: number
}

export interface ModelCatalogClientDeps {
  env?: NodeJS.ProcessEnv
  fetcher?: typeof undiciRequest
  now?: () => number
  /** LKG 落盘路径覆盖(测试)。生产 = `$OPENCLAUDE_HOME/model-catalog-lkg.json`。 */
  lkgPath?: string
  ttlMs?: number
  timeoutMs?: number
  /** 409 自愈重拉的最小冷却间隔(默认 3000ms;测试可注入)。 */
  configChangedCooldownMs?: number
  log?: (event: string, fields: Record<string, unknown>) => void
}

// ---------------------------------------------------------------------------
// 客户端
// ---------------------------------------------------------------------------

export class ModelCatalogClient {
  private snapshot: Snapshot | null = null
  private inflight: Promise<LocalCatalogView> | null = null
  private routingInflight: Promise<LocalCatalogView> | null = null
  /** Every full catalog fetch, regardless of caller, shares this single flight. */
  private catalogFetchInflight: Promise<LocalCatalogView> | null = null
  /** 409 config-changed invalidation shares this single flight. */
  private forceRefreshInflight: Promise<LocalCatalogView> | null = null
  /** True after 409 invalidation until a post-invalidation full fetch commits. */
  private forceFullFetch = false
  /** Monotonic generation preventing pre-invalidation full fetches from clearing `forceFullFetch`. */
  private configInvalidationSeq = 0
  private lastConfigChangedRefreshAt: number | null = null
  /** Cooldown deadline queued when a 409 occurs during cooldown throttle. */
  private deferredConfigChangedRefreshAt: number | null = null
  /** 最近一次**全量拉到** agent_cost_overrides 的时刻。epoch 验证通过不算。 */
  private agentOverridesVerifiedAt = 0
  private lkgLoaded = false
  /** 旧 LKG 没有单价字段时只强拉一次,避免每 TTL 打满量。 */
  private pricingUpgradeAttempted = false
  private readonly catalogUpdateListeners = new Set<(view: LocalCatalogView) => void>()

  /** Subscribe to committed catalog snapshot updates (fresh fetch or cold LKG verification). */
  onCatalogUpdated(listener: (view: LocalCatalogView) => void): () => void {
    this.catalogUpdateListeners.add(listener)
    return () => {
      this.catalogUpdateListeners.delete(listener)
    }
  }

  private notifyCatalogUpdated(view: LocalCatalogView): void {
    for (const listener of this.catalogUpdateListeners) {
      try {
        listener(view)
      } catch {
        // fail-open: subscriber errors must never disrupt catalog resolution
      }
    }
  }

  private readonly env: NodeJS.ProcessEnv
  private readonly fetcher: typeof undiciRequest
  private readonly now: () => number
  private readonly lkgPath: string
  private readonly ttlMs: number
  private readonly timeoutMs: number
  private readonly configChangedCooldownMs: number
  private readonly log: (event: string, fields: Record<string, unknown>) => void

  constructor(deps: ModelCatalogClientDeps = {}) {
    const sourceEnv = deps.env ?? process.env
    let resolvedEnv = sourceEnv
    try {
      const endpoint = resolveConnectorEndpoint(sourceEnv)
      resolvedEnv = {
        ...sourceEnv,
        [ENV_MASTER_URL]: endpoint.masterBaseUrl,
        [ENV_CONTAINER_TOKEN]: endpoint.containerToken,
      }
    } catch {
      // Personal/non-container paths intentionally remain unconfigured. The caller
      // still fails closed through `configured`/ModelCatalogUnavailableError.
    }
    this.env = resolvedEnv
    this.fetcher = deps.fetcher ?? undiciRequest
    this.now = deps.now ?? Date.now
    this.lkgPath = deps.lkgPath ?? defaultLkgPath(this.env)
    this.ttlMs = deps.ttlMs ?? CATALOG_TTL_MS
    this.timeoutMs = deps.timeoutMs ?? FETCH_TIMEOUT_MS
    this.configChangedCooldownMs = Math.max(
      0,
      deps.configChangedCooldownMs ?? DEFAULT_CONFIG_CHANGED_COOLDOWN_MS,
    )
    this.log = deps.log ?? ((event, fields) => catalogLog.warn(event, fields))
  }

  /** 装配就绪?(env 不齐 = 个人版 / 非托管容器 → 调用方走本地既有判定,不经本客户端。) */
  get configured(): boolean {
    return Boolean(this.env[ENV_MASTER_URL] && this.env[ENV_CONTAINER_TOKEN])
  }

  /**
   * 取当前**已被证明新鲜**的投影。失败 → 抛 ModelCatalogUnavailableError(拒新 turn)。
   * 单飞:并发调用合并成一次网络往返。
   */
  async getView(): Promise<LocalCatalogView> {
    if (!this.configured) {
      throw new ModelCatalogUnavailableError('master base url / container token not injected')
    }
    this.promoteDeferredConfigChangedRefresh()
    if (this.forceRefreshInflight) return this.forceRefreshInflight
    if (this.routingInflight) return this.routingInflight
    const snap = this.snapshot
    if (!this.forceFullFetch && snap && this.now() - snap.verifiedAt < this.ttlMs) {
      return snap.view
    }

    if (this.inflight) return this.inflight
    this.inflight = this.ensureFresh().finally(() => {
      this.inflight = null
    })
    return this.inflight
  }

  /**
   * Team/local routing must also observe provider availability, whose revision is
   * independent from the security epoch. Concurrent delegates still share one
   * narrow check through the same singleflight.
   */
  async getRoutingView(): Promise<LocalCatalogView> {
    if (!this.configured) {
      throw new ModelCatalogUnavailableError('master base url / container token not injected')
    }
    this.promoteDeferredConfigChangedRefresh()
    if (this.forceRefreshInflight) return this.forceRefreshInflight
    if (this.routingInflight) return this.routingInflight
    this.routingInflight = (async () => {
      if (this.inflight) await this.inflight
      return this.ensureFresh(true)
    })().finally(() => {
      this.routingInflight = null
    })
    return this.routingInflight
  }

  private promoteDeferredConfigChangedRefresh(): void {
    if (
      this.deferredConfigChangedRefreshAt !== null &&
      this.now() >= this.deferredConfigChangedRefreshAt
    ) {
      this.deferredConfigChangedRefreshAt = null
      this.lastConfigChangedRefreshAt = this.now()
      this.forceFullFetch = true
      this.configInvalidationSeq += 1
      this.log('config_changed_deferred_refresh_promoted', {
        cachedEpoch: this.snapshot?.view.securityEpoch ?? null,
        cachedProjectionRevision: this.snapshot?.view.projectionRevision ?? null,
      })
    }
  }

  /**
   * React to egress 409 `MODEL_CONFIG_CHANGED_RETRY_TURN`: bypass cached TTL and
   * epoch-match short-circuiting to fetch a fresh full catalog projection once,
   * while preserving on-disk LKG if master is temporarily unreachable.
   *
   * Single-flight + cooldown (`configChangedCooldownMs`) prevents thundering-herd
   * full refetches against master during rolling deploys.
   */
  async invalidateOnConfigChanged(
    reason = '409_model_config_changed',
  ): Promise<LocalCatalogView | null> {
    if (!this.configured) return null
    if (this.forceRefreshInflight) return this.forceRefreshInflight

    const now = this.now()
    if (
      this.lastConfigChangedRefreshAt !== null &&
      now - this.lastConfigChangedRefreshAt < this.configChangedCooldownMs
    ) {
      this.deferredConfigChangedRefreshAt =
        this.lastConfigChangedRefreshAt + this.configChangedCooldownMs
      this.log('config_changed_refresh_throttled', {
        reason,
        elapsedMs: now - this.lastConfigChangedRefreshAt,
        cooldownMs: this.configChangedCooldownMs,
      })
      return this.snapshot?.view ?? null
    }

    this.deferredConfigChangedRefreshAt = null
    this.lastConfigChangedRefreshAt = now
    this.forceFullFetch = true
    this.configInvalidationSeq += 1
    this.log('config_changed_invalidate_refetch', {
      reason,
      cachedEpoch: this.snapshot?.view.securityEpoch ?? null,
      cachedProjectionRevision: this.snapshot?.view.projectionRevision ?? null,
    })

    this.forceRefreshInflight = (async () => {
      // Drain any pre-invalidation full fetch so we never adopt stale in-flight data.
      if (this.catalogFetchInflight) {
        await this.catalogFetchInflight.catch(() => {})
      }
      return await this.fetchCatalog()
    })().finally(() => {
      this.forceRefreshInflight = null
    })
    return this.forceRefreshInflight
  }

  /**
   * 本地路径请求带给 egress 的 token(§4)。**每次现取** —— 它必须携带当前 epoch,
   * 缓存下来会在安全变更后带着旧 epoch 去撞 fence(拒),等于自找 5xx。
   */
  async getToken(): Promise<string> {
    const view = await this.getView()
    const token: LocalCatalogTokenWire = {
      v: 1,
      kind: LOCAL_CATALOG_KIND,
      projectionRevision: view.projectionRevision,
      securityEpoch: view.securityEpoch,
    }
    return Buffer.from(JSON.stringify(token), 'utf8').toString('base64url')
  }

  /**
   * 查当前投影里该 agent 的成本倍率。
   * 返回 null = 没拿到 master 的倍率字段,或 60s TTL 过期且刷新失败。调用方必须 fail-closed。
   * 返回 "1.000" = 字段在、该 agent 无 override(与商业侧缺行同口径)。
   *
   * 新鲜度独立于 catalog epoch:SQL 改 override 不 bump epoch,getView() 会无限复用旧 Map。
   * 本方法过期必须强拉全量;拉失败不得回落陈旧值。
   */
  async lookupAgentCostMultiplier(agentId: string): Promise<string | null> {
    if (!this.configured) return null
    try {
      const view = await this.getFreshAgentCostView()
      return lookupCatalogAgentMultiplier(view, agentId)
    } catch {
      return null
    }
  }

  /**
   * agent 倍率专用新鲜读。epoch 相等不能当 override 仍新的证据。
   * 过期 / 从未全量拉过 / 字段缺席 → 强拉;失败抛给 caller(lookup 再吞成 null)。
   */
  private async getFreshAgentCostView(): Promise<LocalCatalogView> {
    const cached = this.snapshot
    if (
      cached &&
      cached.view.agentCostOverrides != null &&
      this.agentOverridesVerifiedAt > 0 &&
      this.now() - this.agentOverridesVerifiedAt < AGENT_COST_OVERRIDE_TTL_MS
    ) {
      return cached.view
    }
    return this.fetchCatalog()
  }

  /**
   * **只读窥视**当前投影(prompt 注入「委派可用型号」用):内存快照优先,否则读 LKG 文件。
   * 不发网络、不验 epoch、不改任何内部状态(不动 `lkgLoaded`/`snapshot`),所以它
   * **不是**路由判定依据 —— 返回的 `verifiedAt` 为 0 表示「仅本地缓存、未经在线核验」,
   * 调用方必须如实标注。没有快照也没有 LKG → null。
   */
  peekView(): { view: LocalCatalogView; verifiedAt: number; source: 'memory' | 'lkg' } | null {
    if (this.snapshot) {
      return { view: this.snapshot.view, verifiedAt: this.snapshot.verifiedAt, source: 'memory' }
    }
    try {
      const raw = readFileSync(this.lkgPath, 'utf8')
      const view = parseCatalogResponse(JSON.parse(raw) as unknown)
      return { view, verifiedAt: 0, source: 'lkg' }
    } catch {
      return null
    }
  }

  /** 测试用:清空内存态(不动 LKG 文件)。 */
  _resetForTests(): void {
    this.snapshot = null
    this.inflight = null
    this.routingInflight = null
    this.catalogFetchInflight = null
    this.forceRefreshInflight = null
    this.forceFullFetch = false
    this.configInvalidationSeq = 0
    this.lastConfigChangedRefreshAt = null
    this.deferredConfigChangedRefreshAt = null
    this.agentOverridesVerifiedAt = 0
    this.lkgLoaded = false
    this.pricingUpgradeAttempted = false
  }

  // -- 内部 -----------------------------------------------------------------

  /**
   * 新鲜度协议(方案 §3):有快照(内存或 LKG)→ 先验 epoch;无快照 → 直接全量拉。
   *
   * 顺序不可换:先验 epoch 再决定要不要全量拉,是为了让"什么都没变"的常态只花一次单行读;
   * 但**任何一步验不出新鲜,一律拒** —— 不存在"验不了就先用着"的分支。
   */
  private async ensureFresh(checkAvailability = false): Promise<LocalCatalogView> {
    if (this.forceRefreshInflight) return this.forceRefreshInflight
    if (this.forceFullFetch) return this.fetchCatalog()
    const cached = this.snapshot ?? this.loadLkg()
    if (cached) {
      let state: {
        epoch: string
        availabilityRevision: string
        projectionFormat: number
        projectionAlgoVersion: string
      }
      try {
        state = await this.fetchCatalogState()
      } catch (err) {
        // 证明不了新鲜 → 拒。这里**不能**回落到"用旧快照":旧快照可能是撤销授权之前的。
        throw new ModelCatalogUnavailableError(
          `epoch verification failed: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
      if (this.forceRefreshInflight) return this.forceRefreshInflight
      const cachedAlgo = cached.view.projectionAlgoVersion ?? 'legacy'
      if (
        !this.forceFullFetch &&
        state.epoch === cached.view.securityEpoch &&
        state.projectionFormat === (cached.view.projectionFormat ?? 1) &&
        state.projectionAlgoVersion === cachedAlgo &&
        (!checkAvailability ||
          state.availabilityRevision === cached.view.availabilityRevision)
      ) {
        if (!this.pricingUpgradeAttempted && !catalogHasAnyPricing(cached.view)) {
          this.pricingUpgradeAttempted = true
          try {
            return await this.fetchCatalog()
          } catch {
            // 旧 master 仍无单价字段时继续用已验 epoch 的快照,只是 cost 保持 0。
          }
        }
        // A concurrent full fetch may have committed after this epoch check
        // captured `cached`. Never let the late validation write the old view
        // back over that newer snapshot/LKG authority.
        const current = this.snapshot
        if (current && current.view !== cached.view) return current.view
        // 旧 LKG 没有 agent_cost_overrides 字段时不在这里强拉:
        // epoch 相等就沿用快照,补价按「没拿到字段」fail-closed。
        // 禁止为了拿 1.000 去破坏「epoch 未变不重拉全量」的新鲜度契约。
        this.snapshot = { view: cached.view, verifiedAt: this.now() }
        if (!current) this.notifyCatalogUpdated(cached.view)
        return cached.view
      }
      if (
        this.forceFullFetch ||
        state.projectionFormat !== (cached.view.projectionFormat ?? 1) ||
        state.projectionAlgoVersion !== cachedAlgo
      ) {
        // A full read started before this state probe may still return the old
        // wire format/projection. Drain it before fetching the newly observed projection.
        if (this.catalogFetchInflight) await this.catalogFetchInflight.catch(() => {})
        const current = this.snapshot
        if (
          !this.forceFullFetch &&
          current &&
          current.view !== cached.view &&
          (current.view.projectionFormat ?? 1) === state.projectionFormat &&
          (current.view.projectionAlgoVersion ?? 'legacy') === state.projectionAlgoVersion &&
          current.view.securityEpoch === state.epoch &&
          (!checkAvailability || current.view.availabilityRevision === state.availabilityRevision)
        ) {
          return current.view
        }
      }
      this.log('epoch_drift_force_refetch', {
        cached: cached.view.securityEpoch,
        db: state.epoch,
        cachedAvailability: cached.view.availabilityRevision,
        dbAvailability: state.availabilityRevision,
        cachedFormat: cached.view.projectionFormat ?? 1,
        dbFormat: state.projectionFormat,
        cachedAlgo,
        dbAlgo: state.projectionAlgoVersion,
        forceFullFetch: this.forceFullFetch,
      })
      // 漂移 → 强拉。拉不到 → 拒(下面 fetchCatalog 抛)。
    }
    return this.fetchCatalog()
  }

  private async fetchCatalog(): Promise<LocalCatalogView> {
    if (this.catalogFetchInflight) return this.catalogFetchInflight
    this.catalogFetchInflight = (async () => {
      const startSeq = this.configInvalidationSeq
      const body = await this.getJson(MODEL_CATALOG_PATH)
      const view = parseCatalogResponse(body)
      if (startSeq === this.configInvalidationSeq) {
        this.snapshot = { view, verifiedAt: this.now() }
        this.agentOverridesVerifiedAt = this.now()
        this.forceFullFetch = false
        this.persistLkg(view)
        this.notifyCatalogUpdated(view)
      }
      return view
    })().finally(() => {
      this.catalogFetchInflight = null
    })
    return this.catalogFetchInflight
  }

  private async fetchCatalogState(): Promise<{
    epoch: string
    availabilityRevision: string
    projectionFormat: number
    projectionAlgoVersion: string
  }> {
    const body = await this.getJson(MODEL_CATALOG_EPOCH_PATH)
    const epoch = (body as { epoch?: unknown }).epoch
    if (typeof epoch !== 'string' || !/^\d+$/.test(epoch)) {
      throw new Error('epoch endpoint returned malformed body')
    }
    const availability = (body as { availability_revision?: unknown }).availability_revision
    const algo = (body as { projection_algo_version?: unknown }).projection_algo_version
    return {
      epoch,
      projectionFormat: parseProjectionFormat((body as { projection_format?: unknown }).projection_format),
      projectionAlgoVersion: typeof algo === 'string' && algo !== '' ? algo : 'legacy',
      availabilityRevision:
        typeof availability === 'string' && availability !== '' ? availability : 'legacy',
    }
  }

  private async getJson(path: string): Promise<unknown> {
    const base = (this.env[ENV_MASTER_URL] ?? '').replace(/\/+$/, '')
    const bearer = this.env[ENV_CONTAINER_TOKEN] ?? ''
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
      const res = await this.fetcher(`${base}${path}`, {
        method: 'GET',
        headers: { authorization: `Bearer ${bearer}` },
        signal: controller.signal,
      })
      const text = await readBoundedText(res.body, MAX_BODY_BYTES)
      if (res.statusCode !== 200) {
        throw new ModelCatalogUnavailableError(`master returned ${res.statusCode}`)
      }
      return JSON.parse(text) as unknown
    } catch (err) {
      if (err instanceof ModelCatalogUnavailableError) throw err
      throw new ModelCatalogUnavailableError(
        `fetch ${path} failed: ${err instanceof Error ? err.message : String(err)}`,
      )
    } finally {
      clearTimeout(timer)
    }
  }

  /** 冷启读盘一次(读失败/损坏 → 当作没有 LKG,不抛)。 */
  private loadLkg(): Snapshot | null {
    if (this.lkgLoaded) return null
    this.lkgLoaded = true
    try {
      const raw = readFileSync(this.lkgPath, 'utf8')
      const view = parseCatalogResponse(JSON.parse(raw) as unknown)
      // verifiedAt=0:LKG 一律**未被证明新鲜** → 使用前必过 epoch 验证。
      return { view, verifiedAt: 0 }
    } catch {
      return null
    }
  }

  private persistLkg(view: LocalCatalogView): void {
    try {
      mkdirSync(dirname(this.lkgPath), { recursive: true })
      const tmp = `${this.lkgPath}.tmp`
      writeFileSync(tmp, `${JSON.stringify(toWire(view))}\n`, { mode: 0o600 })
      renameSync(tmp, this.lkgPath) // 原子替换:半写文件 = 下次冷启把它当损坏丢掉
    } catch (err) {
      // LKG 写失败不影响本次 turn(内存快照已就位),只是下次冷启少一层缓冲。
      this.log('lkg_persist_failed', { err: err instanceof Error ? err.message : String(err) })
    }
  }
}

// ---------------------------------------------------------------------------
// 进程级单例(容器内只该有一份快照 + 一条单飞)
// ---------------------------------------------------------------------------

let singleton: ModelCatalogClient | null = null

export function getModelCatalogClient(): ModelCatalogClient {
  if (!singleton) singleton = new ModelCatalogClient()
  return singleton
}

/** 测试用:替换/清空单例。 */
export function _setModelCatalogClientForTests(client: ModelCatalogClient | null): void {
  singleton = client
}

/**
 * 本地路径判定入口(cron / synthetic / delegate 在创建 runner 前调它)。
 * 抛 ModelCatalogUnavailableError → **拒新 turn**(方案 §3:无 baked 回落)。
 */
export function getLocalCatalogView(): Promise<LocalCatalogView> {
  return getModelCatalogClient().getRoutingView()
}

/** 本地路径上游请求要带的 `x-oc-local-catalog` header 值(§4)。 */
export function getLocalCatalogToken(): Promise<string> {
  return getModelCatalogClient().getToken()
}

/**
 * Notify the singleton client that egress rejected a `local_catalog` request
 * with 409 `MODEL_CONFIG_CHANGED_RETRY_TURN`. Forces a single-flight,
 * cooldown-bounded full refetch while keeping on-disk LKG intact on failure.
 */
export function invalidateModelCatalogOnConfigChanged(
  reason?: string,
): Promise<LocalCatalogView | null> {
  return getModelCatalogClient().invalidateOnConfigChanged(reason)
}

/**
 * Fire-and-forget 409 self-healing hook for synchronous/error boundaries:
 * synchronously initiates the single-flight full refetch (subject to cooldown)
 * without delaying turn error reporting or risking unhandled rejections.
 */
export function triggerLocalCatalogRefreshOnConfigChanged(reason?: string): void {
  void invalidateModelCatalogOnConfigChanged(reason).catch((err) => {
    catalogLog.warn('config_changed_invalidate_refetch_failed', {
      reason: reason ?? '409_model_config_changed',
      err: err instanceof Error ? err.message : String(err),
    })
  })
}

// ---------------------------------------------------------------------------
// 解析 / 序列化
// ---------------------------------------------------------------------------

interface WireRow {
  model_id: string
  display_name: string
  engine: 'ccb' | 'codex' | 'grok' | 'cursor' | 'zcode' | 'antigravity' | 'pi'
  provider_id: string | null
  context_window: number | null
  supported_efforts: string[]
  supports_vision: boolean
  capability_zero: boolean
  supports_thinking: boolean
  default_effort: string | null
  context_owner?: typeof BOX_NATIVE_CONTEXT_OWNER
  available?: boolean
  input_per_mtok?: string
  output_per_mtok?: string
  cache_read_per_mtok?: string
  cache_write_per_mtok?: string
  multiplier?: string
}

interface WireResponse {
  projection_format?: number
  projection_algo_version?: string
  models: WireRow[]
  projection_revision: string
  availability_revision?: string
  security_epoch: string
  /** alias → canonical model_id；旧 master 兼容期可缺席，缺席 = 空 map。 */
  aliases?: Record<string, string>
  /**
   * agent_id → cost_multiplier。缺席(undefined)≠ 空对象:
   * 空对象 = master 明确说了没有 override;缺席 = 旧 master / 旧 LKG。
   */
  agent_cost_overrides?: Record<string, string>
}

function toWire(view: LocalCatalogView): WireResponse {
  // LKG 落盘必须**保留 alias 映射** —— 否则冷启用 LKG 的那一轮会丢掉归一能力,
  // 同一个 alias 在"有网"和"用 LKG"两种路径下判定不同(误拒)。
  const aliasEntries = view.aliasEntries()
  const aliases: Record<string, string> = {}
  for (const [alias, canonical] of aliasEntries) aliases[alias] = canonical
  return {
    projection_format: view.projectionFormat ?? 1,
    ...(view.projectionAlgoVersion
      ? { projection_algo_version: view.projectionAlgoVersion }
      : {}),
    models: view.models.map((m) => ({
      model_id: m.modelId,
      display_name: m.displayName,
      engine: m.engine,
      provider_id: m.providerId,
      context_window: m.contextWindow,
      supported_efforts: [...m.supportedEfforts],
      supports_vision: m.supportsVision,
      capability_zero: m.capabilityZero,
      supports_thinking: m.supportsThinking,
      default_effort: m.defaultEffort,
      ...(m.contextOwner ? { context_owner: m.contextOwner } : {}),
      available: m.available,
      ...(m.pricing
        ? {
            input_per_mtok: m.pricing.inputPerMtok,
            output_per_mtok: m.pricing.outputPerMtok,
            cache_read_per_mtok: m.pricing.cacheReadPerMtok,
            cache_write_per_mtok: m.pricing.cacheWritePerMtok,
            multiplier: m.pricing.multiplier,
          }
        : {}),
    })),
    projection_revision: view.projectionRevision,
    availability_revision: view.availabilityRevision,
    security_epoch: view.securityEpoch,
    ...(aliasEntries.length > 0 ? { aliases } : {}),
    // 空 Map 也必须落盘:否则冷启用 LKG 会把「明确无 override」丢成「没拿到字段」。
    ...(view.agentCostOverrides != null
      ? { agent_cost_overrides: Object.fromEntries(view.agentCostOverrides) }
      : {}),
  }
}

function parseProjectionFormat(raw: unknown): number {
  if (raw === undefined) return 1
  if (raw !== 1 && raw !== MODEL_CATALOG_PROJECTION_FORMAT) {
    throw new ModelCatalogUnavailableError('catalog projection_format unsupported')
  }
  return raw
}

/** fail-closed 解析:任何形状不符 → 抛(宁可拒 turn,也不要拿半个投影去判定)。 */
export function parseCatalogResponse(raw: unknown): LocalCatalogView {
  const o = raw as Partial<WireResponse> | null
  if (!o || typeof o !== 'object' || !Array.isArray(o.models)) {
    throw new ModelCatalogUnavailableError('catalog response is not an object with models[]')
  }
  if (typeof o.projection_revision !== 'string' || o.projection_revision === '') {
    throw new ModelCatalogUnavailableError('catalog response missing projection_revision')
  }
  if (typeof o.security_epoch !== 'string' || !/^\d+$/.test(o.security_epoch)) {
    throw new ModelCatalogUnavailableError('catalog response missing security_epoch')
  }

  const models: LocalCatalogModel[] = o.models.map((r) => {
    if (
      !r ||
      typeof r.model_id !== 'string' ||
      (r.engine !== 'ccb' &&
        r.engine !== 'codex' &&
        r.engine !== 'grok' &&
        r.engine !== 'cursor' &&
        r.engine !== 'zcode' &&
        r.engine !== 'antigravity' && r.engine !== 'pi') ||
      typeof r.supports_vision !== 'boolean' ||
      typeof r.capability_zero !== 'boolean' ||
      typeof r.supports_thinking !== 'boolean' ||
      !Array.isArray(r.supported_efforts)
    ) {
      throw new ModelCatalogUnavailableError('catalog row shape invalid')
    }
    if (r.context_owner !== undefined && (r.context_owner !== BOX_NATIVE_CONTEXT_OWNER ||
      r.engine !== 'ccb' || r.provider_id !== 'box_cli' || !isBoxApiModel(r.model_id))) {
      throw new ModelCatalogUnavailableError('catalog row context_owner invalid')
    }
    const pricing = parseOptionalPricing(r)
    return {
      modelId: r.model_id,
      displayName: typeof r.display_name === 'string' ? r.display_name : r.model_id,
      engine: r.engine,
      providerId: typeof r.provider_id === 'string' ? r.provider_id : null,
      contextWindow: typeof r.context_window === 'number' ? r.context_window : null,
      supportedEfforts: r.supported_efforts.filter((e): e is string => typeof e === 'string'),
      supportsVision: r.supports_vision,
      capabilityZero: r.capability_zero,
      supportsThinking: r.supports_thinking,
      defaultEffort: typeof r.default_effort === 'string' ? r.default_effort : null,
      ...(r.context_owner ? { contextOwner: r.context_owner } : {}),
      available: r.available !== false,
      ...(pricing ? { pricing } : {}),
    }
  })

  // alias 解析:缺席 = 空 map(**不放宽**);形状不符 = 抛(宁可拒 turn,也不要拿半份
  // 归一表去判定 —— 半份归一表会让某些 alias 静默落到"原样不可路由"分支)。
  const aliases = new Map<string, string>()
  if (o.aliases !== undefined) {
    if (o.aliases === null || typeof o.aliases !== 'object' || Array.isArray(o.aliases)) {
      throw new ModelCatalogUnavailableError('catalog response aliases is not an object')
    }
    for (const [alias, canonical] of Object.entries(o.aliases)) {
      if (
        typeof alias !== 'string' ||
        alias === '' ||
        typeof canonical !== 'string' ||
        canonical === ''
      ) {
        throw new ModelCatalogUnavailableError('catalog response alias entry invalid')
      }
      aliases.set(alias, canonical)
    }
  }

  const byId = new Map(models.map((m) => [m.modelId, m]))
  const canonicalize = (modelIdOrAlias: string): string =>
    aliases.get(modelIdOrAlias) ?? modelIdOrAlias
  return {
    models,
    projectionFormat: parseProjectionFormat(o.projection_format),
    ...(typeof o.projection_algo_version === 'string' && o.projection_algo_version !== ''
      ? { projectionAlgoVersion: o.projection_algo_version }
      : {}),
    projectionRevision: o.projection_revision,
    availabilityRevision:
      typeof o.availability_revision === 'string' && o.availability_revision !== ''
        ? o.availability_revision
        : 'legacy',
    securityEpoch: o.security_epoch,
    canonicalize,
    aliasEntries: () => [...aliases.entries()],
    isRoutable: (modelId) => byId.get(modelId)?.available === true,
    resolve: (modelId) => byId.get(modelId) ?? null,
    isCodexModel: (modelId) => byId.get(modelId)?.engine === 'codex',
    agentCostOverrides: parseOptionalAgentCostOverrides(o.agent_cost_overrides),
  }
}

/**
 * 查投影里该 agent 的成本倍率。
 *
 * 核心区分(写在这里以免下次再把空表当成「没拿到」):
 *   - view.agentCostOverrides == null → 压根没拿到字段 → 返回 null(fail-closed)
 *   - Map 在(哪怕 size=0)且该 agent 无行 → "1.000"(与 getAgentCostMultiplier 缺行同口径)
 *   - Map 里有该 agent → 用下发值
 */
export function lookupCatalogAgentMultiplier(
  view: LocalCatalogView,
  agentId: string,
): string | null {
  if (view.agentCostOverrides == null) return null
  const id = agentId.trim()
  if (!id) return null
  return view.agentCostOverrides.get(id) ?? '1.000'
}

function parseOptionalAgentCostOverrides(raw: unknown): ReadonlyMap<string, string> | null {
  if (raw === undefined) return null
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ModelCatalogUnavailableError('catalog response agent_cost_overrides is not an object')
  }
  const map = new Map<string, string>()
  for (const [agentId, multiplier] of Object.entries(raw as Record<string, unknown>)) {
    if (
      typeof agentId !== 'string' ||
      agentId === '' ||
      typeof multiplier !== 'string' ||
      !/^-?\d+(\.\d+)?$/.test(multiplier)
    ) {
      throw new ModelCatalogUnavailableError('catalog response agent_cost_overrides entry invalid')
    }
    map.set(agentId, multiplier)
  }
  return map
}

const PRICE_DIM = /^-?\d+$/

function parseOptionalPricing(r: WireRow): LocalCatalogPricing | undefined {
  if (
    r.input_per_mtok === undefined &&
    r.output_per_mtok === undefined &&
    r.cache_read_per_mtok === undefined &&
    r.cache_write_per_mtok === undefined &&
    r.multiplier === undefined
  ) {
    return undefined
  }
  if (
    typeof r.input_per_mtok !== 'string' ||
    typeof r.output_per_mtok !== 'string' ||
    typeof r.cache_read_per_mtok !== 'string' ||
    typeof r.cache_write_per_mtok !== 'string' ||
    typeof r.multiplier !== 'string' ||
    !PRICE_DIM.test(r.input_per_mtok) ||
    !PRICE_DIM.test(r.output_per_mtok) ||
    !PRICE_DIM.test(r.cache_read_per_mtok) ||
    !PRICE_DIM.test(r.cache_write_per_mtok) ||
    !/^-?\d+(\.\d+)?$/.test(r.multiplier)
  ) {
    throw new ModelCatalogUnavailableError('catalog row pricing shape invalid')
  }
  return {
    inputPerMtok: r.input_per_mtok,
    outputPerMtok: r.output_per_mtok,
    cacheReadPerMtok: r.cache_read_per_mtok,
    cacheWritePerMtok: r.cache_write_per_mtok,
    multiplier: r.multiplier,
  }
}

export function catalogHasAnyPricing(view: LocalCatalogView): boolean {
  return view.models.some((m) => m.pricing != null)
}

function defaultLkgPath(env: NodeJS.ProcessEnv): string {
  const home = env.OPENCLAUDE_HOME?.trim() || join(env.HOME?.trim() || homedir(), '.openclaude')
  return join(home, 'model-catalog-lkg.json')
}

async function readBoundedText(
  body: { on: (ev: string, cb: (chunk: unknown) => void) => void } | AsyncIterable<Uint8Array>,
  maxBytes: number,
): Promise<string> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of body as AsyncIterable<Uint8Array>) {
    const buf = Buffer.from(chunk)
    total += buf.length
    if (total > maxBytes) throw new Error('catalog response too large')
    chunks.push(buf)
  }
  return Buffer.concat(chunks).toString('utf8')
}
