/**
 * T-20 — 模型定价(Pricing)缓存 + LISTEN/NOTIFY 实时重载。
 *
 * Invariants:
 *   - 启动时一次性把 `model_pricing` 全表加载到内存 Map
 *   - `getPricing(modelId)` O(1) 无 I/O:计费热路径(T-21 计算器)每 chat 都要查一次,
 *     不能再走 DB
 *   - admin UI 改价 → pg trigger (0008) 发 `NOTIFY pricing_changed` → 本进程
 *     收到通知后重新 load 全表。多个并发 UPDATE 被 pg 合并成一次 NOTIFY,cache 只 reload 1 次
 *   - reload 失败(e.g. pool 暂时不可用)→ 保留旧缓存 + 错误日志,**不清空**
 *     (清空会让热路径瞬间全部返回"未知模型",比继续用旧值危险)
 *   - 所有数值字段(BIGINT / NUMERIC)由 pg driver 作为 string 返回,我们在边界
 *     一次性转成 `bigint` / 保留 `multiplier` 的 string 形式(T-21 用 decimal.js 或
 *     手工乘除)—— 绝不依赖 JS number 表达金额
 *
 * 线程模型:LISTEN 需要独占一个 `pg.Client`(pool 里的 client 没法稳定 LISTEN,
 *   因为下一次 `query()` 可能回到不同的底层连接)。所以 PricingCache 在 start()
 *   时**额外**开一个 Client,它的生命周期和 cache 一致。
 */

import { Client } from "pg";
import { isModelAvailable } from "./modelAvailability.js";
import { COST_INDEX_BASELINE_MODEL_ID, isCc5TestModel, costXVsBaseline, isBoxGptWebModel, modelReasoningPolicy, STATIC_KEY_PROVIDERS } from "@openclaude/protocol";
import { isBoxGptWebAllowedUser } from "../cursor/access.js";
import {
  getSharedPgListenHub,
  isSharedPgListenHubDisabled,
  type PgListenHub,
  type PgListenSubscriptionHandle,
} from "../db/pgListenHub.js";
import { query } from "../db/queries.js";
import { loadConfig } from "../config.js";
import { CATALOG_CHANNEL } from "./modelCatalog.js";
import { meetsMinPlan } from "../catalog/accessPolicy.js";

export type ModelVisibility = "public" | "admin" | "hidden";

export interface ModelPricing {
  model_id: string;
  display_name: string;
  /** 每 1M input token 的定价,单位:分(人民币)。 */
  input_per_mtok: bigint;
  output_per_mtok: bigint;
  cache_read_per_mtok: bigint;
  cache_write_per_mtok: bigint;
  /** NUMERIC(6,3),保留字符串形式,避免 JS number 丢精度。T-21 会用它算账。 */
  multiplier: string;
  /**
   * 可用性。**权威 = model_catalog.state='active'**(0143 起)。
   *
   * 本字段**不是**从 `model_pricing.enabled` 列读来的 —— 那一列自 0143 起退役为 catalog 的
   * 派生镜像(只为旧 master 回滚 / admin 展示 / 外部 SQL 而留)。load() 直接 JOIN catalog 派生,
   * 因此即使镜像列被外力写歪,v5 的路由/授权/计费判定也不会跟着歪(单一权威 R2-M7)。
   */
  enabled: boolean;
  sort_order: number;
  /**
   * 可见性范围(0049 引入)。see listForUser() for resolution semantics.
   * - public:登录/未登录用户都能看到
   * - admin:role=admin 或在 model_visibility_grants 里
   * - hidden:仅在 model_visibility_grants 里(连 admin 默认也看不到)
   */
  visibility: ModelVisibility;
  /**
   * 0060 引入。Per-model extra_system_prompt — 拼接到 CCB/codex extra-prompt.md 末尾,
   * 用于纠正特定模型的默认行为(例:DeepSeek V4 Pro 看到 "explicit success signals"
   * 后会过早 yield,通过这一段告诉它"不要 yield,继续推进")。
   *
   * - NULL / 空字串 / 纯空白 → 不注入(等同未设置)
   * - 长度上限 4096 字符,DB CHECK 约束 + admin patch normalize 双重防御
   * - 修改后**仅对新 spawn 生效**;运行中的 CCB/codex subprocess 不会被换文案
   */
  extra_system_prompt: string | null;
  /**
   * 0105 引入。per-model 默认思考深度 —— proxy 在 client 未显式带 output_config.effort 时
   * 合并注入(applyModelDefaultEffort,http/proxy/shared.ts)。NULL = 不注入。
   * 合法值 low/medium/high/xhigh/max(DB CHECK);对被 upstream 整体 strip output_config 的
   * capability-zero 静态模型无效果,admin PATCH 侧已按 protocol 适用性拒配(admin/modelOps.ts)。
   */
  default_effort: string | null;
  updated_at: Date;
  /** Null = no subscription floor. Loaded with min_plan_tier from subscription_plans. */
  min_plan_code?: string | null;
  min_plan_tier?: number | null;
}

/**
 * `/api/public/models` 返回的单个模型条目。
 *
 * `*_per_ktok_credits` = (分/Mtok * multiplier) / 100 分每积分 / 1000 ktok per Mtok
 *                      = "每 1000 token 实际扣减的积分数"
 * 保留 6 位小数字符串形式,前端可直接展示或精确转成 BigDecimal。
 */
export interface PublicModel {
  id: string;
  display_name: string;
  input_per_ktok_credits: string;
  output_per_ktok_credits: string;
  cache_read_per_ktok_credits: string;
  cache_write_per_ktok_credits: string;
  multiplier: string;
  /** protocol modelReasoningPolicy 的 API 投影；空数组 = 此模型不支持思考深度。 */
  supported_efforts: string[];
  /** Catalog execution metadata used only for model-switch UX preflight. */
  engine?: string;
  context_window?: number | null;
  supports_vision?: boolean;
  /** Blended cost vs DeepSeek V4 Pro, one decimal. Omitted if baseline missing. */
  cost_x?: number;
  /**
   * 0108 provider 健康度:该模型归属 provider 生效降级时由 /api/models handler 注解 true
   * (**注解不过滤**,前端据此标「暂不可用」+ 禁选)。PricingCache 本身不产出此字段
   * (健康是 provider_ops 独立权威,与 pricing.enabled/visibility 正交,不入定价缓存)。
   */
  degraded?: boolean;
  /** Optional picker badge; omitted when the catalog promo_label is NULL. */
  promo_label?: string;
}

type RawRow = {
  model_id: string;
  display_name: string;
  input_per_mtok: string;
  output_per_mtok: string;
  cache_read_per_mtok: string;
  cache_write_per_mtok: string;
  multiplier: string;
  enabled: boolean;
  sort_order: number;
  visibility: string;
  extra_system_prompt: string | null;
  default_effort: string | null;
  updated_at: Date;
  min_plan_code: string | null;
  min_plan_tier: string | number | null;
};

function rowToPricing(r: RawRow): ModelPricing {
  // visibility 在 0049 加 CHECK 约束;DB 不可能写入非法值。这里仅做 narrowing。
  const vis = r.visibility as ModelVisibility;
  return {
    model_id: r.model_id,
    display_name: r.display_name,
    input_per_mtok: BigInt(r.input_per_mtok),
    output_per_mtok: BigInt(r.output_per_mtok),
    cache_read_per_mtok: BigInt(r.cache_read_per_mtok),
    cache_write_per_mtok: BigInt(r.cache_write_per_mtok),
    multiplier: r.multiplier,
    enabled: r.enabled,
    sort_order: r.sort_order,
    visibility: vis,
    extra_system_prompt: r.extra_system_prompt,
    default_effort: r.default_effort,
    updated_at: r.updated_at,
    min_plan_code: r.min_plan_code,
    min_plan_tier: r.min_plan_tier == null || r.min_plan_tier === "" ? null : Number(r.min_plan_tier),
  };
}

/**
 * 计算 per-ktok credits,以 6 位小数字符串返回(向下取整到 6 位)。
 *
 * 推导:
 *   credits/ktok = per_mtok_cents * multiplier                   (分 * mul / Mtok)
 *                  / 100 分每积分
 *                  / 1000 ktok 每 Mtok
 *                = per_mtok_cents * multiplier / 100_000
 *
 * multiplier 是 NUMERIC(6,3) —— 用 "整数 × 10^3" 的形式避免 JS float:
 *   mul_scaled = BigInt(multiplier_without_dot_padded_to_3_frac_digits)
 *
 * 要 6 位小数精度就把结果放大 10^6 再除整,然后拆 whole/frac:
 *   scaled_credits_e6 = per_mtok_cents * mul_scaled * 10^6
 *                       / (10^3 * 100_000)
 *                     = per_mtok_cents * mul_scaled / 100
 *   whole = scaled_credits_e6 / 10^6
 *   frac  = scaled_credits_e6 % 10^6
 */
export function perKtokCredits(perMtokCents: bigint, multiplier: string): string {
  const [intPart, fracPartRaw = ""] = multiplier.split(".");
  const fracPart = fracPartRaw.padEnd(3, "0").slice(0, 3);
  const mulScaled = BigInt(intPart + fracPart); // e.g. "2.000" → 2000n, "1" → 1000n
  // 约分后:scaled = per_mtok_cents * mul_scaled / 100
  // 这里先乘后除避免小值归零;100 整除失败则说明上游给了极端异常数据,此处
  // 仍然截断到 6 位小数(向下取整是会计上安全的"不高估"方向)。
  const scaled = (perMtokCents * mulScaled) / 100n;
  const whole = scaled / 1_000_000n;
  const rem = scaled % 1_000_000n;
  const fracStr = rem.toString().padStart(6, "0");
  return `${whole}.${fracStr}`;
}

/**
 * 已知的 canonical model_id 列表(DB `model_pricing.model_id` 取值集合的全集 +
 * 未来可能开放的同系模型)。顺序很重要:更具体版本必须在更通用前缀前面,
 * 否则 `claude-opus-4-7` 会被 `claude-opus-4` 抢先匹配。
 *
 * 这里只覆盖"Anthropic firstParty 带日期 alias → canonical 短名"的归一化,
 * 不是通用模型别名系统;未来如需更复杂的别名映射,请专门设计而不是塞进这里。
 */
const CANONICAL_MODEL_IDS = [
  "claude-opus-4-7",
  "claude-opus-4-6",
  "claude-opus-4-5",
  "claude-opus-4-1",
  "claude-opus-4",
  "claude-sonnet-4-6",
  "claude-sonnet-4-5",
  "claude-sonnet-4",
  "claude-haiku-4-5",
] as const;

/**
 * 把 Anthropic firstParty 模型 ID 归一化成 DB 里存的 canonical 短名。
 * 例:`claude-haiku-4-5-20251001` → `claude-haiku-4-5`。
 *
 * 匹配规则:`name === id || name.startsWith(id + "-")`,即严格精确或带 `-`
 * 分隔的任意后缀(包括日期 `-20251001`、修饰 `-thinking` 等 firstParty 形式)。
 * **不用 `includes()`**:网关是边界层,要拒绝 `my-claude-opus-4-1-finetune`
 * 这类前缀垃圾输入被误匹配。
 *
 * 未识别(非 4.x 系列 / 未列入)→ 原样返回,让上层 `get()` 自然 miss → null。
 *
 * 静态 key provider(minimax/ark)的归一委托给 @openclaude/protocol 注册表 canonicalizeForPricing:
 * minimax→"MiniMax-M3"、ark(glm-5.1)→"glm-5.1";deepseek 恒返回 null(原样透传,与历史一致 — deepseek
 * 不在 DB canonical 短名表里,靠原样 model_id 直查)。新增静态 provider 零改本函数。
 */
export function canonicalizeModelId(modelId: string): string {
  for (const provider of STATIC_KEY_PROVIDERS) {
    const canonical = provider.canonicalizeForPricing(modelId);
    if (canonical) return canonical;
  }
  const name = modelId.toLowerCase();
  return CANONICAL_MODEL_IDS.find((id) => name === id || name.startsWith(`${id}-`)) ?? modelId;
}

// 0049 引入 model_pricing.visibility 列后,"对前台不可见但内部仍能用" 的语义
// 由 visibility='admin' / 'hidden' 表达,而不再由 HIDDEN_FROM_PUBLIC_LIST 这种
// 硬编码常量。例如 claude-haiku-4-5 现在 DB 中 visibility='admin' —— admin 列
// 表能看到,匿名/普通用户看不到,anthropicProxy 仍可路由(enabled=true)。
//
// 为什么不直接 `enabled=false`:
//   anthropicProxy 路由前会检查 `pricing.enabled`,关闭后容器内 WebFetch 调
//   Haiku 摘要直接 400 UNKNOWN_MODEL。"内部能用、前台不展示" 必须二态分离。

/**
 * 定价缓存 + NOTIFY 监听。单实例使用;测试可 new 多个并用 connectionString override。
 */
export class PricingCache {
  private map: Map<string, ModelPricing> = new Map();
  private listener: Client | null = null;
  private listenSubscriptions: PgListenSubscriptionHandle[] = [];
  private reloadInFlight: Promise<void> | null = null;
  /** 外部可注入 log hook(不注入时落 stderr)。 */
  onError: (err: unknown) => void = (e) => {
    // eslint-disable-next-line no-console
    console.error("[commercial/pricing]", e);
  };
  onReload: (count: number) => void = () => {};

  /**
   * 一次性加载全表。成功后替换内部 map。
   *
   * `enabled` **不读 model_pricing.enabled 镜像列**,而是从 model_catalog 的 active 行派生
   * (0143 单一权威 R2-M7)。镜像列由 DB trigger 维护、语义上恒等,但运行时判定只认权威 ——
   * 少一个可被写歪的信任源。
   */
  async load(): Promise<void> {
    const r = await query<RawRow>(
      `SELECT p.model_id, p.display_name,
              p.input_per_mtok::text       AS input_per_mtok,
              p.output_per_mtok::text      AS output_per_mtok,
              p.cache_read_per_mtok::text  AS cache_read_per_mtok,
              p.cache_write_per_mtok::text AS cache_write_per_mtok,
              p.multiplier::text           AS multiplier,
              EXISTS (
                SELECT 1 FROM model_catalog c
                 WHERE c.model_id = p.model_id AND c.state = 'active'
              ) AS enabled,
              p.sort_order, p.visibility, p.extra_system_prompt, p.default_effort, p.updated_at,
              p.min_plan_code,
              sp.tier AS min_plan_tier
         FROM model_pricing p
         LEFT JOIN subscription_plans sp ON sp.code = p.min_plan_code`,
    );
    const next = new Map<string, ModelPricing>();
    for (const row of r.rows) next.set(row.model_id, rowToPricing(row));
    this.map = next;
    this.onReload(next.size);
  }

  /** 合并重复触发:已有 load 在跑就等它。失败不冒泡到调用方,只 onError。 */
  private scheduleReload(): void {
    if (this.reloadInFlight) return;
    this.reloadInFlight = this.load()
      .catch((err) => {
        this.onError(err);
      })
      .finally(() => {
        this.reloadInFlight = null;
      });
  }

  /**
   * 开始监听 pricing_changed 通知。
   *
   * 0143 起同时监听 model_catalog_changed:可用性权威已迁到 catalog,catalog 的状态机写
   * 必须同样让本缓存失效(0143 的 epoch bump 也会补发 pricing_changed 兜底旧 master,
   * 这里显式再听一路 —— 通道名的单一权威在 modelCatalog.ts)。
   *
   * @param connectionString 可选,默认 loadConfig().DATABASE_URL
   */
  async startListener(
    connectionString?: string,
    opts?: { useSharedHub?: boolean; hub?: PgListenHub },
  ): Promise<void> {
    if (this.listener || this.listenSubscriptions.length > 0) return; // 幂等
    const cs = connectionString ?? loadConfig().DATABASE_URL;
    const useSharedHub = opts?.useSharedHub ?? !isSharedPgListenHubDisabled();
    if (useSharedHub) {
      const hub = opts?.hub ?? getSharedPgListenHub(cs);
      const handles: PgListenSubscriptionHandle[] = [];
      try {
        handles.push(
          await hub.subscribeChannel({
            channel: "pricing_changed",
            onNotification: () => this.scheduleReload(),
            onReconnect: () => this.scheduleReload(),
            onError: (err) => this.onError(err),
          }),
        );
        handles.push(
          await hub.subscribeChannel({
            channel: CATALOG_CHANNEL,
            onNotification: () => this.scheduleReload(),
            onError: (err) => this.onError(err),
          }),
        );
      } catch (err) {
        await Promise.all(handles.map((h) => h.unsubscribe().catch(() => {})));
        throw err;
      }
      this.listenSubscriptions = handles;
      return;
    }
    const c = new Client({ connectionString: cs, application_name: "openclaude-commercial-pricing" });
    c.on("notification", (msg) => {
      if (msg.channel === "pricing_changed" || msg.channel === CATALOG_CHANNEL) {
        this.scheduleReload();
      }
    });
    c.on("error", (err) => this.onError(err));
    await c.connect();
    await c.query("LISTEN pricing_changed");
    await c.query(`LISTEN ${CATALOG_CHANNEL}`);
    this.listener = c;
  }

  async stopListener(): Promise<void> {
    if (this.listenSubscriptions.length > 0) {
      const subs = this.listenSubscriptions;
      this.listenSubscriptions = [];
      await Promise.all(subs.map((s) => s.unsubscribe().catch(() => {})));
    }
    if (!this.listener) return;
    const c = this.listener;
    this.listener = null;
    try {
      await c.end();
    } catch {
      /* ignore */
    }
  }

  /** 关闭 listener + 丢弃缓存。shutdown 路径幂等。 */
  async shutdown(): Promise<void> {
    await this.stopListener();
    this.map = new Map();
  }

  /**
   * 热路径查询:固定小白名单归一化 + O(1) Map 查询,不做 I/O。
   *
   * 入参可以是 canonical 短名(`claude-haiku-4-5`)也可以是 firstParty 带日期形式
   * (`claude-haiku-4-5-20251001`)。后者通过 `canonicalizeModelId` 归一化后再查。
   * 这个归一化集中在唯一查询入口,所有调用方(anthropicProxy / preCheck / ...)
   * 自动受益,避免逐个 caller 改且漂移。
   */
  get(modelId: string): ModelPricing | null {
    const pricing = this.map.get(canonicalizeModelId(modelId)) ?? null;
    return pricing && !isModelAvailable(pricing.model_id) ? { ...pricing, enabled: false } : pricing;
  }

  /** 测试用:直接注入 pricing(跳过 DB)。 */
  _setForTests(list: ModelPricing[]): void {
    this.map = new Map(list.map((p) => [p.model_id, p]));
  }

  /** 当前缓存大小,便于观察重载。 */
  size(): number {
    return this.map.size;
  }

  private toPublicModel = (p: ModelPricing): PublicModel => {
    const baseline = this.map.get(COST_INDEX_BASELINE_MODEL_ID);
    const costX = costXVsBaseline(
      {
        inputPerMtok: p.input_per_mtok,
        cacheReadPerMtok: p.cache_read_per_mtok,
        outputPerMtok: p.output_per_mtok,
        multiplier: p.multiplier,
      },
      baseline
        ? {
            inputPerMtok: baseline.input_per_mtok,
            cacheReadPerMtok: baseline.cache_read_per_mtok,
            outputPerMtok: baseline.output_per_mtok,
            multiplier: baseline.multiplier,
          }
        : null,
    );
    return {
      id: p.model_id,
      display_name: p.display_name,
      input_per_ktok_credits: perKtokCredits(p.input_per_mtok, p.multiplier),
      output_per_ktok_credits: perKtokCredits(p.output_per_mtok, p.multiplier),
      cache_read_per_ktok_credits: perKtokCredits(p.cache_read_per_mtok, p.multiplier),
      cache_write_per_ktok_credits: perKtokCredits(p.cache_write_per_mtok, p.multiplier),
      multiplier: p.multiplier,
      supported_efforts: [...modelReasoningPolicy(p.model_id).supported],
      ...(costX !== undefined ? { cost_x: costX } : {}),
    };
  };

  /**
   * 公共可见模型列表(按 sort_order 升序),用于 `/api/public/models` 给匿名访客。
   * 仅包含 enabled=true && visibility='public'。
   */
  listPublic(): PublicModel[] {
    return [...this.map.values()]
      .filter((p) => p.enabled && isModelAvailable(p.model_id) && p.visibility === "public" && !isBoxGptWebModel(p.model_id) && !isCc5TestModel(p.model_id))
      .sort((a, b) => a.sort_order - b.sort_order)
      .map(this.toPublicModel);
  }

  /**
   * 登录用户可见模型列表 —— 0049/0050 GPT 灰度发布的核心。
   *
   * 规则(plan v3 §E1):一个模型对该用户可见,当且仅当 enabled=true 且满足下列之一:
   *   - visibility='public'
   *   - visibility='admin' AND (role='admin' OR model_id ∈ grantedModelIds)
   *   - visibility='hidden' AND model_id ∈ grantedModelIds
   *
   * 语义是 "visibility 的默认范围 OR 显式 grants",grants 总是放大可见集而非取代。
   * 这样 admin 不需要给自己手动 grant,普通 boss 通过 admin UI 给具体 user
   * 添加 grant 即可让该 user 看到 admin/hidden 模型。
   *
   * 调用方在 handlers 里把当前 user 的 role 和 grants 集合传进来。grants 集合
   * 由 admin/modelGrants.ts 的 listGrantsForUser() 提供,通常合并到 JWT context
   * 之上还要查一次 DB(per-user 数据,无 NOTIFY 重载)。
   */
  listForUser(args: {
    uid?: string | number | bigint | null;
    role: "user" | "admin";
    grantedModelIds: ReadonlySet<string>;
    deniedModelIds?: ReadonlySet<string>;
    userPlanTier?: number | null;
    orgPlanCode?: string | null;
  }): PublicModel[] {
    return [...this.map.values()]
      .filter((p) => {
        if (!p.enabled || !isModelAvailable(p.model_id)) return false;
        if (isCc5TestModel(p.model_id)) return false; // retired task model, independent of legacy flags
        if (isBoxGptWebModel(p.model_id)) {
          if (!isBoxGptWebAllowedUser(args.uid)) return false;
          if (!args.grantedModelIds.has(p.model_id)) return false;
        }
        if (args.deniedModelIds?.has(p.model_id)) return false;
        if (!meetsMinPlan({
          minPlanCode: p.min_plan_code,
          minPlanTier: p.min_plan_tier,
          userPlanTier: args.userPlanTier,
          orgPlanCode: args.orgPlanCode,
        })) return false;
        if (p.visibility === "public") return true;
        if (p.visibility === "admin") {
          return args.role === "admin" || args.grantedModelIds.has(p.model_id);
        }
        // visibility === 'hidden'
        return args.grantedModelIds.has(p.model_id);
      })
      .sort((a, b) => a.sort_order - b.sort_order)
      .map(this.toPublicModel);
  }
}

/**
 * 0060 — 给 gateway promptSlots 用的 ModelHintProvider 工厂。
 *
 * 抽出为独立函数(而不是把 lambda 内联在 commercial bootstrap 里),只为一个目的:
 * 让"raw model 入参 → canonical id 来自 DB row"这条 cardinality-DoS 防线
 * 能被单测直接覆盖,而不必启 commercial 整套 app。
 *
 * 行为契约:
 *   - 命中且 extra_system_prompt 非空 → { id: row.model_id, text: row.extra_system_prompt }
 *   - 未命中 / 字段为 null → null
 *   - canonical id 永远是 PricingCache row 的 model_id —— 不是 spawn 入参,
 *     由此严格约束 gateway modelHintAppliedTotal label 的 cardinality 上界
 *     为 model_pricing 表行数,挡住外部 raw 串投毒(详见 promptSlots.ts 注释)。
 */
export function createModelHintProvider(
  cache: PricingCache,
): (modelId: string) => { id: string; text: string } | null {
  return (modelId) => {
    const p = cache.get(modelId);
    const text = p?.extra_system_prompt ?? null;
    if (!text) return null;
    return { id: p!.model_id, text };
  };
}
