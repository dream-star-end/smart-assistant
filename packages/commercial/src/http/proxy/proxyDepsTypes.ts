/**
 * Handler dependency contract (`AnthropicProxyDeps`) for the Anthropic HTTP proxy.
 *
 * Kept separate from `shared.ts` so `shared.ts` stays a strict leaf without
 * referencing Box continuation/compaction/replay or cursorExternal modules.
 */
import type { AuthorityKeyring, StaticProviderKeys } from "@openclaude/protocol";
import type { Pool } from "pg";
import type {
  AccountGroupKind,
  AccountGroupProvider,
  AccountGroupRow,
} from "../../account-pool/groups.js";
import type { RefreshDeps } from "../../account-pool/refresh.js";
import type { AccountScheduler, SessionPinMode } from "../../account-pool/scheduler.js";
import type { IdentityStrategy } from "../../auth/proxyIdentity.js";
import type { UserModelAuthzLoader } from "../../auth/userModelAuthz.js";
import type { ModelCatalogCache } from "../../billing/modelCatalog.js";
import type { PreCheckRedis } from "../../billing/preCheck.js";
import type { PricingCache } from "../../billing/pricing.js";
import type { Logger } from "../../logging/logger.js";
import type { RateLimitConfig, RateLimitRedis } from "../../middleware/rateLimit.js";
import type { PlatformContextLoader } from "../../platform/platformContextLoader.js";
import type { BoxContextTransport } from "./boxContextTransport.js";
import type { AuthorityProjection, PreparedContinuation } from "./boxPreparedContinuation.js";
import type { BoxReplayLookup } from "./boxReplayCompleted.js";
import type { BoxSwitchDeps } from "./boxSwitchCompaction.js";
import type { CursorExternalRoute } from "./cursorExternal.js";
import type { ConcurrencyLimiter, FallbackRateLimiter, ProxyBody } from "./shared.js";
import type { WebSearchExecutor } from "./webSearchServerTool.js";

export interface AnthropicProxyDeps {
  pgPool: Pool;
  pricing: PricingCache;
  preCheckRedis: PreCheckRedis;
  scheduler: AccountScheduler;
  /**
   * 身份层 strategy(2026-05-18 Phase 2 物理切出引入)。
   *
   * 通过 strategy 完成三件事(handler 不再直 import containerIdentity / authzModels /
   * hostReqCounter):
   *   - `resolve(req, ctx)`:容器身份双因子 + post-auth 流量计数(recordHostRequest)
   *   - `authorize(identity, pricing, model)`:role + grants + canUseModel
   *
   * 默认实现见 `makeContainerIdentityStrategy`(auth/proxyIdentity.ts);
   * wiring 在 index.ts 注入。失败模式:IdentityError → 401 / AuthzLoadError → 500 /
   * AuthzDeniedError → 403。
   */
  identity: IdentityStrategy;
  /** Journal ctx.runtimeKind. Omit for docker (legacy). */
  runtimeKind?: "docker" | "desktop";
  /**
   * Optional process-wide per-uid concurrency limiter. When omitted the handler
   * constructs a private instance (flag-off docker equivalence). Master/egress
   * inject one shared instance into both docker and desktop handlers.
   */
  concurrencyLimiter?: ConcurrencyLimiter;
  /**
   * Optional process-wide Redis-fallback limiter. Same sharing rules as
   * concurrencyLimiter.
   */
  fallbackLimiter?: FallbackRateLimiter;
  /** OCV5-297: per-uid pool for Box-routed requests (from BoxCapacityPolicy).
   * A Box request moves from the shared slot to this pool once the route is
   * known. Omitted → Box stays on the shared per-uid pool (commercial). */
  boxConcurrencyLimiter?: ConcurrencyLimiter;
  /** OCV5-297: Box-route rate limit, counted on its own key after routing.
   * Omitted → single shared rate limit, unchanged. */
  boxRateLimit?: RateLimitConfig;
  /** identity authorize 与 model-authority gate 共用的 epoch-aware 权威加载器。 */
  loadUserModelAuthz: UserModelAuthzLoader;
  rateLimitRedis: RateLimitRedis;
  /** 注入 fetch(测试用)。 */
  fetchImpl?: typeof fetch;
  /**
   * Platform executor for Anthropic server-side `web_search_*` tools (official
   * Claude Code WebSearch side requests) on the OpenCode Go chat/responses
   * bridges. Omitted (master without egress) → the tool is stripped and the
   * request still reaches the model instead of failing with 400.
   */
  webSearch?: WebSearchExecutor;
  /** Optional, off-by-default Box CLI model transport. The proxy retains
   * identity/authority/precheck/finalizer; this component owns only the Box
   * invocation and its independent cross-HTTP account-capacity lease. */
  boxModel?: {
    toolBridgeReady?: boolean;
    fetch(args: { uid: bigint; sessionId: string | null; requestId: string;
      canonicalModel: string; canonicalBody: ProxyBody; upstreamModel: string;
      url: string; init: RequestInit;
      prepared?: PreparedContinuation }): Promise<Response>;
    /** A running chat that must leave its login is compacted by Haiku first (boxSwitchCompaction). */
    switchCompaction?: Omit<BoxSwitchDeps,
      "pgPool" | "preCheckRedis" | "scheduler" | "endpoint" | "log">;
  };
  /** Private, bounded data cache. Never grants model execution authority. */
  boxContextTransport?: BoxContextTransport;
  /** Read-only same-round capsule replay, independent of the Box launch flag. */
  boxReplay?: {
    lookup(args: { uid: bigint; canonicalModel: string; canonicalBody: ProxyBody;
      upstreamModel: string;
      trustedAuthority?: AuthorityProjection;
      prepared?: PreparedContinuation }): Promise<BoxReplayLookup>;
    /** OCV5-306: how long a same-request retry waits for a still-resolving
     * Box call before answering BOX_REPLAY_PENDING. Absent = do not wait. */
    pendingWait?: { budgetMs: number; intervalMs: number };
  };
  /** 上游 endpoint;默认 api.anthropic.com */
  upstreamEndpoint?: string;
  /** 限流配置覆盖 */
  rateLimit?: RateLimitConfig;
  /** per-uid 并发上限 */
  maxConcurrentPerUid?: number;
  /** body 上限 byteLength */
  maxBodyBytes?: number;
  /** OAuth refresh deps;不给 → 不刷新(假设 token 还没过期) */
  refreshDeps?: RefreshDeps;
  /** 根 logger */
  logger?: Logger;
  /**
   * 可选:扣费成功后把实际 credits / balance 推到该 uid 的前端 WS。
   * 典型实现:userChatBridge.broadcastToUser。前端靠此帧把响应 meta 行的
   * "$0.xxxx" 替换成真实扣费积分(容器侧的 m.cost 是 USD 估算,与商用扣费不一致)。
   * 不传 → 扣费仍正常发生,只是前端看到的还是估算 $;deploy 时必须注入。
   */
  broadcastToUser?: (uid: bigint, payload: unknown) => void;
  /**
   * Persist costCredits into master's `client_sessions.messages[i].usage.costCredits`
   * via the storage `appendCostCredits` helper. Called immediately before
   * `broadcastToUser({ type: 'outbound.cost_charged', ... })` — the broadcast is
   * still the in-page fast-path, but persistence is what survives a refresh.
   *
   * Signature is intentionally minimal (just requestId + userId + costCredits) —
   * the storage layer owns the (sessionId, msgId) lookup via
   * `server_authored_request_map`, and falls back to `pending_usage_patches`
   * when the assistant row hasn't been sunk yet. See plan §4.1 改动 3.
   *
   * Failure mode: throw is caught, logged, metric'd; broadcast still fires.
   * Pending GC sweep eventually reports stragglers.
   *
   * Not injected → persistence is a no-op (broadcast still works). deploy
   * must inject; tests MAY omit.
   */
  appendCostCredits?: (
    requestId: string,
    userId: string,
    costCredits: string,
    // agent 引擎会话 id(ccb getSessionId)→ pending.session_id,ccb 助手落库按 session 精确 drain。
    sessionId?: string | null,
    // delegate 子会话的父客户端会话 id(web-*)→ pending.parent_session_id,队长助手行按父会话归并。
    parentSessionId?: string | null,
    delegateAgentId?: string | null,
    turnKey?: string | null,
    parentTurnKey?: string | null,
  ) => Promise<unknown>;
  /**
   * 静态 key 文本 provider(deepseek/minimax/ark)的 key 解析表。
   *
   * 配置时 anthropicProxy 收到 model 命中某 provider matchesRoute 的请求 → forward 到该 provider
   * 上游(spec.upstreamEndpoint),Authorization: Bearer <对应 key>,不占 OAuth 池。
   *
   * 某 provider 未配 key → 命中其模型的请求在 preCheck 前返回 503 +
   * reject reason(STATIC_PROVIDER_META[id].rejectMetricLabel,如 'deepseek_config'/'ark_config')。
   *
   * 各装配点可只注入自己支持的子集:internal proxy 注全(deepseek+minimax+ark),external API-key
   * proxy 只注 deepseek。key 只在 master 进程环境变量中存在,**绝不注入用户容器**,避免商业版用户
   * 通过 shell/日志拿到平台订阅 key。
   *
   * 与 process.env 完全解耦:wiring 在 index.ts 显式从 loadConfig() 取对应字段并注入,proxy 内不读 process.env。
   */
  staticProviderKeys?: StaticProviderKeys;
  /**
   * OCV5-424:启用静态 provider 的 API-key 服务池(pool_api_keys,多 key + 共享策略)。
   * true enables all services; a service list limits pool use (ordinary egress: Go only).
   * Tests/external proxies leave this unset to retain their static keys.
   */
  apiKeyPoolEnabled?: boolean | readonly string[];
  /**
   * 模型执行 catalog(模型权威批次 · 方案 §1.2/§4)。**注入 = 本进程参与 catalog 判定**。
   *
   * 装配点(两个进程各持一份,LISTEN 同一 NOTIFY 通道):
   *   - egress/main.ts —— 生产 `/v1/messages` 的独占进程,fence 真正生效的地方;
   *   - index.ts 的 internalProxyHandler —— 非 split 拓扑(dev/测试)。
   *
   * 不注入 → 完全走本批次之前的 legacy 判定(pricing.enabled + matchesRoute),零行为变化。
   */
  modelCatalog?: ModelCatalogCache;
  /**
   * authority 公钥 keyring 的取数函数(每请求现取 —— 轮换五步里 ring 会变,不能闭包快照)。
   *
   * master 私钥在 ws/authoritySigner.ts;egress 与 master 同机读同一份 keyring 文件,
   * 只取公钥用于**验签**。不注入 → bridge 签名凭据一律拒(fail-closed)。
   */
  authorityKeyring?: () => AuthorityKeyring;
  /**
   * `OC_MODEL_AUTHORITY=1`(方案 §7 步 4)。
   *
   * - false(默认)= **影子期**:catalog 判定照跑并与 legacy 判定对比打日志(零漂移锚),
   *   但拒绝权仍在 legacy —— 部署 catalog 基建不改变任何用户可见行为(§7 步 2);
   * - true = **强制**:每请求 epoch fence + authority 校验 + provider_id 驱动路由,
   *   无凭据/漂移/不可路由一律拒。
   */
  modelAuthorityEnforce?: boolean;
  /**
   * Phase 5 platform envelope rewriter(2026-05-21,取代 Phase 7 v1 envelope)。
   *
   * 在外接 ApiKey 路径 + OAuth 上游双重命中时,把 outbound body 改写成 CC 容器
   * 形态(强制 system[0]/[1] + PII strip + 注入 USER.md attribution +
   * 替换 messages[0] system-reminder + metadata.user_id 收紧到 3 key)。
   *
   * 见 packages/commercial/src/platform/platformEnvelopeBuilder.ts 与
   * docs/V3_CC_EXTERNAL_ENDPOINT_PHASE5_PLAN_2026-05-21.md §3。
   *
   * **Optional** 而非 required:internal proxy(容器双因子)永远 `containerId !== null`,
   * 触发条件不命中,装配时不需要给。但 external ApiKey proxy 装配必须两个都给齐 —
   * 缺其一时 handler 在触发条件命中时 fail-closed 503,避免 silent skip 透传 PII。
   * 两个字段 atomic 共生:有 loader 必须有 secret,反之亦然(运行时 check)。
   */
  platformContextLoader?: PlatformContextLoader;
  /**
   * HMAC server secret(Phase 5 envelope rewriter)。
   *
   * 派生 fp3(3 hex char)+ account_uuid(UUID v4 from HMAC),用 sha256;同一 secret
   * 必须跨多 master 一致,否则同一 ApiKey 在不同 master 上派生出不同指纹 → Anthropic
   * anti-abuse 看到漂移 → 整池 429。≥ 32 字符长度。生产由 systemd EnvironmentFile 注入。
   */
  platformServerSecret?: Buffer | string;
  /**
   * Phase 6 — `account_uuid` 锚定执行模式(0070 migration + plan §3.0)的运行时 getter。
   *
   *   - `off`(默认):applyUpstreamAuth hook 完全早退,builder HMAC 占位透出
   *     (Phase 5 行为,deploy 1 默认值)
   *   - `fail_open`:hook 重写;pick.account_uuid 为 null(回填未跑完)时跳过
   *   - `fail_closed`:scheduler 过滤掉 null 候选 + hook 强制重写;池空 → 503
   *
   * v1.0.207 起 wiring 从 `system_settings.phase6_account_uuid_enforce` 读取(admin UI
   * 立即可改),通过 `admin/runtimeFlags.ts` 的 30s TTL cache 包装。pickUpstream 入口
   * await 一次后冻结到局部常量,scheduler.pick 与 hook 闭包同值消费,保留 plan §5.5.4
   * 的竞态防护设计。getter 为 undefined → pickUpstream 兜底 "off"。
   */
  getPhase6AccountUuidEnforce?: () => Promise<"off" | "fail_open" | "fail_closed">;
  /**
   * v3 反关联根治 — chat_session_account_pin 三态执行模式的运行时 getter。
   *
   *   - `off`(默认):scheduler 走旧 WRH 路径,不查/不写 csap
   *   - `observe`:    跑 WRH + 观察 pin 一致性打点(metric `session_pin_observe`),不写 csap
   *   - `enforce`:    pin 命中 sticky;pin unbound 抛 409;pin miss 走"既往足迹优先"+ race-safe INSERT
   *
   * v1.0.207 起从 `system_settings.session_pin_mode` 读取(admin UI 立即可改),
   * 30s TTL cache。灰度路线 off → observe(收集 metric)→ enforce。
   */
  getSessionPinMode?: () => Promise<SessionPinMode>;
  /**
   * External API-key proxy only: serve `cursor-*` models on the master via
   * `CursorSandRelay` + `settleCursorExternalUsage` (see proxy/cursorExternal.ts).
   * Handler branches to it right after body parsing when
   * `resolveCursorPublicModel(body.model, output_config.effort)` names a cursor
   * variant — public family id (`fable-5.1`) + client effort, effort-suffixed
   * public id, or legacy internal id. Not injected → cursor models fall through
   * to the legacy oauth/static routing (and are rejected there), zero change.
   */
  cursorExternal?: CursorExternalRoute;
  /**
   * Accept `POST /v1/messages/count_tokens` (Claude Code calls it for context
   * estimation) and answer with a byte-based estimate after identity resolves.
   * Off by default so the internal container proxy keeps its strict whitelist.
   */
  allowCountTokens?: boolean;
  /** Optional group resolver for official_oauth+claude routing. */
  listEnabledAccountGroupsForModel?: (args: {
    modelId: string;
    kind?: AccountGroupKind;
    provider?: AccountGroupProvider;
  }) => Promise<AccountGroupRow[]>;
}
