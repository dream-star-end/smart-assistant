/**
 * V3 Phase 3 — Upstream session 抽象。
 *
 * 物理切出自 http/anthropicProxy.ts(2026-05-18 V3_ANTHROPIC_PROXY_SPLIT_PLAN §3.4 / §5.4 / §6.3)。
 *
 * 把 handler 主流程里"upstream 选择 + dispatcher + refresh + 头注入 + body sanitize +
 * device_id pin + token 零化"等散落跨度收敛进:
 *
 *   - `selectUpstreamRoute(model)`     —— preCheck 前的纯路由判定(static[deepseek/minimax/ark]/oauth)
 *   - `validateUpstreamConfig(...)`    —— preCheck 前的轻校验(静态 API key 缺失)
 *   - `pickUpstream(deps, body, route, log)` —— preCheck **后**的真正 session 形成
 *   - `PreparedUpstreamSession`        —— 完整 session 接口:OAuth pool / DeepSeek / MiniMax
 *   - `releaseUpstreamSession(...)`    —— **仅** finalizer 创建前的 case (c) 补偿
 *
 * Release ownership(plan §5.4 4 段铁律):
 *   (a) pick 自身失败                          → 不调 release(无 account)
 *   (b₁) refresh 失败                          → upstream 层内部 release(transient_network|failure)
 *   (b₂) dispatcher / preparation 期其他 throw → upstream 层内部 release(failure)
 *   (c) session 已 ready 但 finalizer 建立前    → handler 调 releaseUpstreamSession(...)
 *   (d) finalizer 已建立                       → release 唯一权归 finalizer
 *
 * Secret hygiene:
 *   - refresh 成功时,**老** pick.token / pick.refresh 立即 fill(0)
 *   - 任何 (b) 失败路径,upstream 层在 release 后 fill(0)
 *   - handler finally 调 session.zeroizeSecrets() 处理 **新** pick(refresh 后的)的 token / refresh
 *   - DeepSeek / MiniMax session zeroizeSecrets 是 noop(apiKey 来自配置注入,不归 session)
 *   - zeroizeSecrets 幂等(内部 zeroized flag)
 *
 * Phase 3 不引 ProxyCore;`releaseUpstreamSession` 是自由函数,Phase 4 会 wrap 进
 * `ProxyCore.releaseBeforeFinalizer`。"仅 finalizer 前窗口"的硬约束直接 carry over。
 */

import { enforceProviderHealth } from "../../configRegistry/providerMonitoring.js";
import { randomUUID } from "node:crypto";
import type { Dispatcher } from "undici";

import type { Logger } from "../../logging/logger.js";
import type { AccountGroupKind, AccountGroupProvider, AccountGroupRow } from "../../account-pool/groups.js";
import { errMessageShort, errSummary } from "../util.js";
import {
  AccountPoolBusyError,
  AccountPoolUnavailableError,
  SessionPinUnboundError,
  SessionPinTemporarilyUnavailableError,
} from "../../types/poolAdmissionErrors.js";
import type { AccountScheduler, PickResult, SessionPinMode } from "../../account-pool/scheduler.js";
import {
  shouldRefresh,
  refreshAccountToken,
  RefreshError,
  DEFAULT_REFRESH_SKEW_MS,
  type RefreshDeps,
} from "../../account-pool/refresh.js";
import {
  getDispatcherForAccount,
  resolveAccountEgressDispatcher,
} from "../../providers/accountEgress.js";
import { directEgressDispatcher } from "./upstreamDirectEgress.js";
import { STATIC_PROVIDER_META } from "../../types/staticProviderCommercial.js";
import { getHealthDegradedProviders } from "../../providers/providerAvailability.js";
import type { SelectedApiKey } from "../../account-pool/apiKeyPool.js";
import {
  findRouteProviderForModel,
  getStaticProvider,
  staticRouteFallback,
  isOpenCodeGoChatUpstream,
  isOpenCodeGoResponsesUpstream,
  isOpenCodeGoFastUpstream,
  OPENAI_FAST_SERVICE_TIER,
  staticProviderOutputConfigEfforts,
  staticProviderSupportsVision,
  type StaticKeyProviderSpec,
  type StaticProviderId,
  type StaticProviderKeys,
} from "@openclaude/protocol";

// 历史导入兼容:StaticProviderKeys 已上移到 @openclaude/protocol,这里 re-export 供仍从
// upstream.js 取该类型的 caller/测试使用。
export type { StaticProviderKeys };
import {
  DEFAULT_UPSTREAM_ENDPOINT, injectPersonaHeaders, stripMalformedThinkingBlocks,
} from "../../providers/anthropicPayload.js";
import {
  extractSessionId, rewriteMetadataAccountUuid, rewriteMetadataDeviceId,
} from "../../providers/requestMetadata.js";
import { isUuidLike } from "../../types/anthropicAccountId.js";
import type { ProxyBody } from "./shared.js";
import { isSelfhostLocalCcDisabled } from "../../configRegistry/modelAvailability.js";
import { HttpError } from "../util.js";
import { ClaudeIdentityGuardError } from "../../types/claudeIdentityFailure.js";

// ─── 路由决策 + 早拒绝 ────────────────────────────────────────────────────────

export type UpstreamRoute =
  | { kind: "oauth"; upstreamModel?: string }
  | { kind: "static"; provider: StaticKeyProviderSpec; upstreamModel?: string }
  | { kind: "box"; upstreamModel: string };

/** Never hand this sentinel to a network fetch. The injected Box transport
 * checks it and uses authenticated Connect Exec instead. */
export const BOX_INTERNAL_ENDPOINT = "box-cli://messages";

/**
 * catalog 行给出的路由事实(模型权威批次 · 方案 §1.3 / R1-B4)。
 *
 * 语义分工(必须记牢,否则会重新长出第二权威源):
 *   - **哪个 provider / 上游用什么 model 名**:DB catalog 说了算(本结构);
 *   - **该 provider 的机制**(endpoint / 鉴权风格 / strip 规则 / 能力上限):protocol
 *     STATIC_KEY_PROVIDERS 说了算(凭据与端点不 DB 化,方案 §1 冷面边界)。
 */
export interface CatalogRouteHint {
  /** engine='ccb' 时非空;'anthropic' = OAuth 池虚拟条目;其余 = 静态 provider 机制 id。 */
  providerId: string | null;
  /** 转发给上游的 model 名(catalog 的 upstream_model_id ?? model_id,调用方已解析)。 */
  upstreamModelId: string;
}

/** catalog 声明了一个本进程不认识的 provider 机制 → fail-closed(不猜、不回落 OAuth)。 */
export class UnroutableProviderError extends Error {
  constructor(readonly providerId: string) {
    super(`model catalog declares unknown provider mechanism '${providerId}'`);
    this.name = "UnroutableProviderError";
  }
}

/** OAuth 账号池在 catalog 里的虚拟 provider id(非静态 key provider)。 */
const OAUTH_PROVIDER_ID = "anthropic";

const STATIC_PROVIDER_IDS: ReadonlySet<string> = new Set<StaticProviderId>([
  "deepseek",
  "minimax",
  "ark",
  "scnet",
  "opencodego",
  "kimi",
  "ark-k3",
  "moonshot",
  "bailian",
]);

/**
 * 纯函数,决定走哪条 upstream。**preCheck 前**调用。
 *
 * **权威优先级(方案 §1.3 数据驱动路由)**:
 *   1. `hint`(catalog active 行)存在 → 按 `provider_id` 选 provider **机制**,上游 model 名
 *      取 `upstream_model_id ?? model_id` —— 新增模型/换上游只改 DB,不改代码,也不再依赖
 *      `matchesRoute` 那套"按 id 猜 provider"的字符串规则。
 *   2. 无 hint(flag 未开 / 影子期 / 非 catalog 路径)→ 现状 `findRouteProviderForModel`
 *      (matchesRoute)。**它自此降级为迁移期的兼容回落,不再是路由权威**。
 *
 * hint 里的 providerId 不认识 → 抛 UnroutableProviderError(handler → 503):静默回落
 * OAuth 会把"配错 provider 的新模型"发到 Anthropic 账号池上烧真钱。
 */
/** A name the Box model route may serve: `box-api-*` (claude -p) or `box-claude-*` (interactive runner,
 * OCV5-378). Only a prefix test for the pre-catalog fences; routing itself reads the signed catalog. */
export function isBoxRouteModelName(model: string): boolean {
  return model.startsWith("box-api-") || model.startsWith("box-claude-");
}

export function selectUpstreamRoute(model: string, hint?: CatalogRouteHint): UpstreamRoute {
  if (hint) {
    const pid = hint.providerId;
    if (pid === null || pid === OAUTH_PROVIDER_ID) {
      return { kind: "oauth", upstreamModel: hint.upstreamModelId };
    }
    if (pid === "box_cli") {
      return { kind: "box", upstreamModel: hint.upstreamModelId };
    }
    if (!STATIC_PROVIDER_IDS.has(pid)) {
      throw new UnroutableProviderError(pid);
    }
    return {
      kind: "static",
      provider: getStaticProvider(pid as StaticProviderId),
      upstreamModel: hint.upstreamModelId,
    };
  }
  // Without an enforced catalog, a known Box API model must not fall through
  // to the Anthropic OAuth pool merely because it is not a static-key model.
  if (isBoxRouteModelName(model)) throw new UnroutableProviderError("box_cli_authority_required");
  const provider = findRouteProviderForModel(model);
  if (!provider) return { kind: "oauth" };
  const upstreamModel = provider.upstreamModelForRequest?.(model);
  return upstreamModel === undefined
    ? { kind: "static", provider }
    : { kind: "static", provider, upstreamModel };
}

// ─── 能力上限(catalog capability ⊆ provider 机制上限)────────────────────────

/**
 * provider **机制**能给到的能力天花板(方案 §4 "能力上限校验")。
 *
 * 这是一条机制事实,不是产品选择:catalog 可以声明比它**窄**的能力(如某 glm 型号只开
 * high 一档),但绝不能声明比它**宽**的(声明 vision=true 而上游是纯文本端点 → 图片直接
 * 400 打死会话;声明 effort 档位而上游 strip 掉 output_config → 用户选了没效果)。
 *
 * 规则与 protocol `modelReasoningPolicy` 的 provider 分支同源(那里是 per-model 入口,
 * 这里是 per-provider 机制上限)。**两处必须同步** —— 新增 provider 或改 spec 的
 * allowedOutputConfigEfforts / stripBodyFields 时,`__tests__/modelAuthorityRouting.test.ts`
 * 的 parity 断言会挡住漂移。
 */
export interface ProviderCapabilityCeiling {
  supportsVision: boolean;
  /** null = 平台全部档位(无机制限制);数组 = 仅这些档位。 */
  efforts: readonly string[] | null;
}

export const BOX_ROUTE_EFFORTS: readonly string[] = ["low", "medium", "high", "xhigh", "max"];

export function providerCapabilityCeiling(route: UpstreamRoute): ProviderCapabilityCeiling {
  // OCV5-305: the Box CLI maps every platform effort to its native `--effort`
  // (boxToolCatalog.BOX_CLI_EFFORTS; equality pinned by test).
  if (route.kind === "box") return { supportsVision: false, efforts: BOX_ROUTE_EFFORTS };
  if (route.kind === "oauth") {
    // OAuth(Anthropic 官方)端点:原生多模态,无 output_config 白名单机制。
    return { supportsVision: true, efforts: null };
  }
  const spec = route.provider;
  // Model-scoped list (OCV5-425) > provider allowlist > [] when output_config is stripped.
  const efforts = staticProviderOutputConfigEfforts(spec, route.upstreamModel);
  return { supportsVision: staticProviderSupportsVision(spec, route.upstreamModel), efforts };
}

/**
 * catalog 行的 capability ⊆ provider 机制上限?返回违规说明(null = 通过)。
 * 启动 / 激活期断言 + proxy 每请求消费(便宜:两个集合比较)。
 */
export function checkCapabilityWithinCeiling(
  capability: { supportsVision: boolean; supportedEfforts: readonly string[] },
  ceiling: ProviderCapabilityCeiling,
): string | null {
  if (capability.supportsVision && !ceiling.supportsVision) {
    return "capability declares vision but provider mechanism is text-only";
  }
  if (ceiling.efforts !== null) {
    const allowed = new Set(ceiling.efforts);
    const over = capability.supportedEfforts.filter((e) => !allowed.has(e));
    if (over.length > 0) {
      return `capability declares efforts [${over.join(",")}] beyond provider mechanism limit`;
    }
  }
  return null;
}

/**
 * 全量快照的能力上限体检(**启动断言 + 每次激活/重建**;方案 §4)。
 *
 * 请求级的 gate 只体检"这一条请求用到的模型";这里在快照层把**所有 active 行**过一遍 ——
 * 一个配错的 catalog 行(声明 vision 而上游纯文本 / effort 超出白名单 / provider 机制不存在)
 * 应该在它被第一个用户撞到之前就被喊出来。
 *
 * 返回违规说明数组(空 = 全部合规)。codex engine 行不参与(它不走 anthropic proxy 机制)。
 */
export function checkSnapshotCapabilities(snapshot: {
  entries: readonly {
    modelId: string;
    engine: string;
    providerId: string | null;
    upstreamModelId?: string | null;
    state: string;
    placement?: string;
    capabilityProfile: {
      supportsVision: boolean;
      reasoning: { supported: readonly string[] };
    };
  }[];
}): string[] {
  const violations: string[] = [];
  for (const e of snapshot.entries) {
    if (e.state !== "active" || e.engine !== "ccb") continue;
    // Remote-pool rows run on their pool node through a lane, never through this proxy.
    if (e.placement === "remote_pool") continue;
    let route: UpstreamRoute;
    try {
      route = selectUpstreamRoute(e.modelId, {
        providerId: e.providerId,
        // The catalog's upstream id decides model-scoped efforts (`kimi-k3-go` → `kimi-k3`).
        upstreamModelId: e.upstreamModelId ?? e.modelId,
      });
    } catch (err) {
      violations.push(
        `${e.modelId}: ${err instanceof UnroutableProviderError ? err.message : String(err)}`,
      );
      continue;
    }
    const v = checkCapabilityWithinCeiling(
      {
        supportsVision: e.capabilityProfile.supportsVision,
        supportedEfforts: e.capabilityProfile.reasoning.supported,
      },
      providerCapabilityCeiling(route),
    );
    if (v) violations.push(`${e.modelId}: ${v}`);
  }
  return violations;
}

/**
 * 路由配置错误:静态 API-key upstream 未配置。
 *
 * handler 拿到后映射:503(STATIC_PROVIDER_META[providerId].notConfiguredHttpCode)
 * + 对应结构化 log + reject metric。
 */
export type ConfigError =
  | { kind: "static_not_configured"; providerId: StaticProviderId }
  | { kind: "box_not_configured" };

/**
 * preCheck **前**调:路由级早拒绝。返回 null 表示该路由当前部署可走。
 *
 * 行为锁(对应原 handler L1262-1272):静态 provider 缺 key 必须**在 preCheck 之前**返回,
 * 不能让请求先 reserve credits 再 rollback。
 */
export function validateUpstreamConfig(
  route: UpstreamRoute,
  deps: {
    staticProviderKeys?: StaticProviderKeys;
    boxConfigured?: boolean;
    /** OCV5-424:该服务池(pool_api_keys)是否有非管理员停用的成员。 */
    apiKeyPoolConfigured?: (service: string) => boolean;
  },
): ConfigError | null {
  if (route.kind === "box" && deps.boxConfigured !== true) return { kind: "box_not_configured" };
  if (
    route.kind === "static" &&
    !deps.staticProviderKeys?.[route.provider.id] &&
    deps.apiKeyPoolConfigured?.(route.provider.id) !== true
  ) {
    return { kind: "static_not_configured", providerId: route.provider.id };
  }
  return null;
}

// ─── PreparedUpstreamSession ──────────────────────────────────────────────────

/**
 * `pickUpstream` 成功返回后的完整 upstream 会话。
 *
 * 副作用契约:
 *   - `applyUpstreamAuth` mutate `safeHeaders` + `body.metadata`(in-place,与原 handler 字节等价)
 *   - `sanitizeMessages` 不 mutate 入参,返回新数组(strip 时)或原 ref(无 strip 时)
 *   - `zeroizeSecrets` mutate 内部持有的 token / refresh Buffer,idempotent
 */
export interface PreparedUpstreamSession {
  /** account_pool account_id;`null` = 静态 key 路径(deepseek/minimax/ark,无 OAuth 池) */
  readonly accountId: bigint | null;
  /**
   * pick() 的 per-slot 租约 id。OAuth 路径 = pick.slotId(非 null);
   * 静态 key 路径(deepseek/minimax/ark,无池)= null。release/finalizer 必须按此精确还槽。
   * 不变量:accountId 与 slotId 同生死 —— 两者皆非 null 或皆 null。
   */
  readonly slotId: string | null;
  /** 反风控锚定 device_id;`null` = 静态 key 路径 */
  readonly pinnedUserId: string | null;
  /** OAuth persona IANA 时区；静态 key 路径为 null */
  readonly personaTimezone: string | null;
  /** 上游 URL;OAuth = `deps.upstreamEndpoint ?? DEFAULT`;静态 = `spec.upstreamEndpoint` */
  readonly endpoint: string;
  /** Exact, trusted static-provider transport selection, never a client flag. */
  readonly transport?: "gemini-go" | "openai-chat-go" | "openai-responses-go";
  /** Static-key provider that serves this session (OCV5-482: may be the route's fallback). */
  readonly providerId?: string;
  /**
   * **转发给上游的 model 名**(模型权威批次 §1.3)。
   *
   * = catalog 的 `upstream_model_id ?? model_id`;无 catalog hint 时 = 调用方 body.model
   * (逐字节等于本批次之前的行为 —— 那时上游永远原样透传 caller 的 model)。
   *
   * 为什么要与 `body.model` 分离:平台对外的 id(计费/授权/展示的键)与上游真实型号名不必
   * 相同(上游改名 / 同一上游型号在平台起两个档位)。分离后"换上游型号"只改 DB 一行,
   * 而计费与授权继续认平台 id —— 不再靠"平台 id 必须恰好等于上游 id"这条隐式耦合。
   * core.ts 在构造 upstream body 时用它覆盖 `model` 字段。
   */
  readonly upstreamModel: string;
  /**
   * undici dispatcher。OAuth = 绑账号 egress IP(account egress dispatcher)。
   * 静态 = 按 STATIC_PROVIDER_META[spec.id].egress:"direct" 挂无代理直连 dispatcher
   * (绕开 gateway 全局 EnvHttpProxyAgent/日本节点),"proxy" 为 undefined 落全局默认出口。
   */
  readonly dispatcher: Dispatcher | undefined;
  /** 上游响应是否值得抓 quota(OAuth=true;静态=false) */
  readonly shouldUpdateQuotaFromResponse: boolean;
  /**
   * OCV5-424:本次请求所用的 API-key 池成员(pool_api_keys);core 据此把上游结果交共享
   * 策略(冷却/恢复)。env key、OAuth、Box 路径为 undefined。
   */
  readonly poolMember?: { readonly service: string; readonly memberId: string } | null;

  /**
   * 写入 Authorization + Anthropic beta 头 + (OAuth)body.metadata.user_id device_id pin。
   *
   * OAuth:
   *   - `safeHeaders.authorization = Bearer ${pick.token utf8}`
   *   - `anthropic-beta` merge `oauth-2025-04-20`(允许多 token 共存,不覆盖)
   *   - `body.metadata.user_id` rewrite via `rewriteMetadataDeviceId`(pinned hex 合法时);
   *     pinned schema breach 时 fail-closed（ClaudeIdentityGuardError），不出站。
   *
   * 静态 key(deepseek/minimax/ark,见 makeStaticKeyUpstream):
   *   - `safeHeaders.authorization = Bearer ${apiKey}`
   *   - `delete` spec.stripHeaders(永含 `anthropic-beta`,第三方兼容端点不识别该头)
   *   - `delete` spec.stripBodyFields(firstParty-only 字段;deepseek 无,minimax/ark 各 3 个=均**保留 thinking**,二者都是 thinking 模型)
   *   - 不动 body.metadata、不注入 oauth beta
   *
   * @param safeHeaders 已经过 `buildSafeUpstreamHeaders` 白名单的 fetch headers,mutate in-place
   * @param body fetch body 的解析后视图;OAuth path 可能 mutate `body.metadata`;静态 path 可能 strip body 字段
   * @param log scoped logger(uid/containerId 等已 child)
   */
  applyUpstreamAuth(
    safeHeaders: Record<string, string>,
    body: ProxyBody,
    log: Logger,
  ): void;

  /**
   * 对历史 messages 做上游特定 sanitize。
   *
   * OAuth:`stripMalformedThinkingBlocks` 清掉 signature 不足的 thinking / redacted_thinking
   *        block(Anthropic 风控会拒)。strip > 0 → log.warn `proxy_malformed_thinking_blocks_stripped`。
   * 静态 key:此处 noop 原样返回。文本 provider 的 text-only 非文本块(image/document)strip
   *        已在 handler(http/proxy/index.ts)estimateInputTokens **之前**完成 —— 必须早于静态
   *        input cap / preCheck,否则历史大 base64 图会被误判 413 + 高估预留 cost。
   */
  sanitizeMessages(messages: unknown[], model: string, log: Logger): unknown[];

  /**
   * 零化所有内存中的 secret。**idempotent** —— handler finally 必调一次,refresh/release
   * 失败路径上游层也会调,二次调用安全。
   *
   * OAuth:`pick.token.fill(0)` + `pick.refresh?.fill(0)`(若 refresh 不为 null)。
   * 静态 key:noop(apiKey 是配置注入,生命周期归配置不归 session)。
   */
  zeroizeSecrets(): void;
}

// ─── PickError + Deps ─────────────────────────────────────────────────────────

/**
 * pickUpstream 失败模式。handler 一对一映射到状态码/log/metric:
 *
 * - `pool_busy`            → 429 ACCOUNT_POOL_BUSY     reject `account_pool_busy`
 * - `pool_unavailable`     → 503 ACCOUNT_POOL_UNAVAILABLE reject `account_pool`
 * - `refresh_failed`       → 502 UPSTREAM_AUTH_REFRESH_FAILED reject `upstream_auth`
 * - `preparation_failed`   → 502 UPSTREAM_PREPARATION_FAILED  reject `upstream_auth`
 *
 * release 已在 upstream 层 fire(case b₁/b₂),handler 只做 preCheck rollback + 错误响应。
 * pool_busy / pool_unavailable(case a)无 account 持有,release 自然不调。
 */
export type PickError =
  | { kind: "pool_busy"; err: AccountPoolBusyError }
  | { kind: "pool_unavailable"; err: AccountPoolUnavailableError }
  | { kind: "refresh_failed"; transient: boolean; err: unknown }
  | { kind: "preparation_failed"; err: unknown }
  /**
   * v3 反关联根治 — session pin 已 unbind(账号被 ban → cascade)。
   * handler 映射 409 + `{ error: { type: 'session_pin_unbound', action: 'reset_session' } }`。
   * 前端必须新建一个 chat session 才能继续(不允许同 session 切到新账号)。
   */
  | { kind: "session_pin_unbound"; err: SessionPinUnboundError }
  /**
   * v3 反关联根治 — session pin 指向账号瞬时不可用(cooldown / cap)。
   * handler 映射 503 + Retry-After,前端 backoff retry。
   */
  | { kind: "session_pin_temporarily_unavailable"; err: SessionPinTemporarilyUnavailableError };

export interface PickUpstreamDeps {
  scheduler: Pick<AccountScheduler, "pick" | "release">;
  /** refreshAccountToken 内部 http+pg 依赖。undefined → 即使到期也不刷(测试场景)。 */
  refreshDeps?: RefreshDeps;
  /**
   * 静态 key provider 的 key 解析表(deepseek/minimax/ark)。production 由 wiring 从 config 注入,
   * 各装配点可只注入自己支持的子集(如 external API-key proxy 只放 deepseek)。OAuth route 不消费。
   */
  staticProviderKeys?: StaticProviderKeys;
  /**
   * OCV5-424:静态 provider 的 API-key 服务池选 key(多 key、共享策略冷却/恢复)。
   * 未注入或池为空 → 用 staticProviderKeys 的 env key(旧行为)。
   */
  /** OCV5-424: userId enables user-level affinity inside the pool. */
  selectApiKey?: (service: string, stickyKey: string, userId?: bigint, excludeMemberId?: string) => Promise<SelectedApiKey | null>;
  /**
   * OCV5-424:该服务池是否已有成员(任何状态)。有成员时池是权威:选不到可用 key(全部
   * 冷却 / 管理员停用)就返回 pool_unavailable,不回落 env key。
   */
  apiKeyPoolHasMembers?: (service: string) => boolean;
  /** OAuth 上游 URL 覆盖;undefined → DEFAULT_UPSTREAM_ENDPOINT。测试 seam。 */
  upstreamEndpoint?: string;
  /** OCV5-482: health-degraded static providers (test seam; default reads the provider health gate). */
  healthDegradedProviders?: () => Promise<Set<string>>;
  /**
   * Dispatcher 工厂 test seam(同 Phase 2 recordHostRequest 模式)。
   * Production wiring **不**注入,upstream 层走默认 `getDispatcherForAccount`,
   * 该函数有模块级 dispatcher cache。测试注入 stub 避免 cache 污染 + 验证 dispatcher
   * 真的被传给 refreshAccountToken(HIGH#5 同出口锚定)。
   */
  getDispatcher?: typeof getDispatcherForAccount;
  /**
   * refreshAccountToken test seam。Production wiring **不**注入,upstream 层走默认
   * `refreshAccountToken`(内部要 PG + KMS,unit test 拉这套依赖代价过高)。
   *
   * 仅测试场景注入:用于直接验证"upstream 层在 refresh 成功/transient/non-transient
   * 各分支下的协调行为"(release kind / token zeroization / dispatcher 覆盖),
   * 不再耦合到真实 refresh 实现的 DB / KMS / OAuth http 细节(那是 refresh.ts 自己的
   * unit/integ 责任)。
   *
   * 真实 refresh 行为本身由 refresh.ts 的测试覆盖,本 seam 只验"调用边界"。
   */
  refreshAccountTokenImpl?: typeof refreshAccountToken;
  /**
   * Phase 6 H6 — `phase6_account_uuid_enforce` 运行时 getter(v1.0.207 起从
   * `system_settings` 表读取,30s TTL cache,admin UI 立即可改)。
   *   - `off`(默认):applyUpstreamAuth account_uuid 分支早退,builder HMAC 占位透出
   *   - `fail_open`:hook 重写非 null;null 时跳过(HMAC 占位)
   *   - `fail_closed`:hook 强制重写;scheduler 已过滤掉 null 候选,理论上不到 null 分支
   *
   * pickUpstream 入口 `await` 一次后冻结到局部常量 — scheduler.pick({...,enforceAccountUuid})
   * 和闭包给 makeOAuthPoolUpstream 同值消费,避免运行期 admin 切换时两处读不一致
   * (plan §5.5.4 race guard 仍生效)。
   */
  getPhase6AccountUuidEnforce?: () => Promise<"off" | "fail_open" | "fail_closed">;
  /**
   * v3 反关联根治 — chat_session_account_pin 三态执行模式的运行时 getter
   * (v1.0.207 起从 system_settings 读取,30s TTL cache)。
   *
   * `off`(默认):scheduler 走旧 WRH-only 路径,不查/不写 csap。
   * `observe`:    跑 WRH + 对比 pin 是否一致,打点日志,**不**写 csap。
   * `enforce`:    pin 命中走 sticky;pin unbound 抛 SessionPinUnboundError(409);
   *                pin miss 走"既往足迹优先"WRH + race-safe INSERT 持久化 pin。
   *
   * 灰度路线见 SessionPinMode 注释。observe/enforce 需要 caller 同时透传 userId,
   * 否则 scheduler 内部降级 off + warn。
   */
  getSessionPinMode?: () => Promise<SessionPinMode>;
  listEnabledAccountGroupsForModel?: (args: {
    modelId: string;
    kind?: AccountGroupKind;
    provider?: AccountGroupProvider;
  }) => Promise<AccountGroupRow[]>;
}

type Phase6AccountUuidEnforce = "off" | "fail_open" | "fail_closed";

// ─── 内部工厂 ──────────────────────────────────────────────────────────────────
//
// 这两个工厂**不导出** —— production 只通过 pickUpstream 拿到 session,test 内部 import
// 也走 pickUpstream(plan Codex round 1 反馈:测试覆盖统一走 pickUpstream,避免测试触达
// 内部工厂导致"抽象信号"与"被测内部"边界混淆)。

/**
 * 泛化静态 key upstream 工厂。把原 makeDeepSeekUpstream / makeMiniMaxUpstream 收敛为一处:
 * endpoint / strip 规则全部由 @openclaude/protocol 注册表 spec 驱动,新增 provider 零改本函数。
 *
 * 等价保证(与原两工厂逐字节一致):
 *   - accountId/pinnedUserId=null、shouldUpdateQuota=false(不占 OAuth 池)
 *   - dispatcher:按 STATIC_PROVIDER_META[spec.id].egress 决定 —— "direct" 显式挂无代理直连
 *     dispatcher(绕开 gateway 全局 EnvHttpProxyAgent/日本节点,见 staticProviderMeta.egress 注释),
 *     "proxy" 仍为 undefined 落全局默认出口。当前 deepseek/minimax/ark 三家均 "direct"。
 *     (注:这是 2026-06-17 修复"国内模型绕日本→长流式半路断"引入,非原逐字节行为)
 *   - applyUpstreamAuth: Authorization Bearer + strip spec.stripHeaders(永含 anthropic-beta)
 *     + strip spec.stripBodyFields(deepseek:[];minimax:output_config/context_management/service_tier;
 *     ark:context_management/service_tier —— minimax/ark 均**保留 thinking**,glm 与 MiniMax-M3 都是
 *     thinking 模型,2026-06-16) —— 避免第三方 strict 兼容层报未知 beta/参数
 *   - 若 spec.allowedOutputConfigEfforts 存在(ark glm):output_config 不整体 strip,而是**只留合法 effort**
 *     (思考深度档位透传火山,见 protocol 注释);非法/缺失则整删。其余 provider 无此字段,行为不变。
 *   - 不注入 oauth-2025-04-20、不动 metadata、不做 persona/device_id pin(那些是 OAuth 专属)
 *   - sanitizeMessages noop 原样返回(文本 provider 的 text-only 非文本块 strip 在 handler
 *     estimateInputTokens 之前完成,见 http/proxy/index.ts)、zeroizeSecrets noop(apiKey 来自配置注入,不归 session)
 */
function makeStaticKeyUpstream(
  spec: StaticKeyProviderSpec,
  apiKey: string,
  upstreamModel: string,
  poolMember: { service: string; memberId: string } | null = null,
): PreparedUpstreamSession {
  // 出口策略(commercial 部署拓扑权威源):国内/亚洲静态 provider 必须显式直连,绕开 gateway
  // 启动装的全局 EnvHttpProxyAgent(给 Anthropic 出海的日本节点),否则双重跨境长流式易半路断。
  const dispatcher =
    STATIC_PROVIDER_META[spec.id].egress === "direct"
      ? directEgressDispatcher()
      : undefined;
  return {
    accountId: null,
    slotId: null,
    pinnedUserId: null,
    personaTimezone: null,
    endpoint: spec.upstreamEndpoint,
    providerId: spec.id,
    ...(spec.id === "opencodego" && upstreamModel.toLowerCase() === "gemini-4-argon-contributor"
      ? { transport: "gemini-go" as const }
      : spec.id === "opencodego" && isOpenCodeGoChatUpstream(upstreamModel)
        ? { transport: "openai-chat-go" as const }
        : spec.id === "opencodego" && isOpenCodeGoResponsesUpstream(upstreamModel)
          ? { transport: "openai-responses-go" as const }
          : {}),
    upstreamModel,
    dispatcher,
    shouldUpdateQuotaFromResponse: false,
    poolMember,
    applyUpstreamAuth(safeHeaders, body, _log) {
      // 鉴权头风格由 protocol spec 声明:缺省 bearer(deepseek/minimax/ark 逐字节不变);
      // opencodego 的 /messages 只认 x-api-key(Bearer→401,2026-07-05 实测)。
      // safeHeaders 出自 buildSafeUpstreamHeaders 白名单构造,进来时不含 authorization,
      // 故 x-api-key 分支只设自己的头即可,无残留泄漏面。
      if (spec.authScheme === "x-api-key") {
        safeHeaders["x-api-key"] = apiKey;
      } else {
        safeHeaders.authorization = `Bearer ${apiKey}`;
      }
      // 上游要求的稳定会话 id 头(OpenCode Go `x-opencode-session`,2026-09-07 起缺失即 400
      // MissingSessionID)。值取引擎原生 session id(与计费归因同源 extractSessionId),同一
      // 会话恒定 → 上游可做路由/prompt cache 亲和;拿不到时退化为随机 UUID 保证请求可路由。
      // 先于 stripHeaders 设置:该头不在任何 provider 的 strip 列表里,顺序只为可读。
      if (spec.sessionIdHeader) {
        safeHeaders[spec.sessionIdHeader] = extractSessionId(body.metadata) ?? randomUUID();
      }
      for (const header of spec.stripHeaders) {
        delete safeHeaders[header];
      }
      const mutableBody = body as Record<string, unknown>;
      // Model-scoped effort (OCV5-425): read before the provider-wide strip removes it.
      const modelEfforts = spec.modelOutputConfigEfforts?.[upstreamModel.toLowerCase()];
      const requestedOutputConfig = mutableBody.output_config;
      // OCV5-434 GPT Fast: index.ts already kept "priority" only for the OpenCode Go Fast models;
      // read it before the provider-wide strip and restore it for those upstreams alone.
      const requestedServiceTier = mutableBody.service_tier;
      for (const field of spec.stripBodyFields) {
        delete mutableBody[field];
      }
      if (
        spec.id === "opencodego" &&
        requestedServiceTier === OPENAI_FAST_SERVICE_TIER &&
        isOpenCodeGoFastUpstream(upstreamModel)
      ) {
        mutableBody.service_tier = OPENAI_FAST_SERVICE_TIER;
      }
      // 恒思考模型兜底：provider-wide(kimi-k2.7-code)或 model-scoped(glm-5.3)
      // 不支持 thinking:{type:'disabled'}；删参退回上游默认(照常思考)。model-scoped
      // 必须按 catalog 已解析的 upstreamModel 判定，不能误改同 provider 的兼容型号。
      const stripDisabledThinking =
        spec.stripDisabledThinking === true ||
        spec.stripDisabledThinkingModels?.some(
          (model) => model.toLowerCase() === upstreamModel.toLowerCase(),
        ) === true;
      if (stripDisabledThinking) {
        const th = mutableBody.thinking;
        if (
          th !== null &&
          typeof th === "object" &&
          !Array.isArray(th) &&
          (th as Record<string, unknown>).type === "disabled"
        ) {
          delete mutableBody.thinking;
        }
      }
      // outputConfig effort 白名单(火山 ark glm):output_config 不整体 strip,但**只保留合法 effort**。
      // 火山端点仅识别 output_config.effort(其余 CCB firstParty-only 子字段 task_budget/format 等会拒/忽略),
      // 且 glm-5.2 产品只暴露高/最高两档。按 protocol 权威白名单收口:effort ∈ allowlist → 重建为 { effort };
      // 否则(非法值/缺失/非 string/非 object)删掉整个 output_config,退回火山默认思考,避免 400 与产品档位漂移。
      // A model-scoped list (OCV5-425) reads the body from before the provider-wide strip.
      const effortAllowlist = modelEfforts ?? spec.allowedOutputConfigEfforts;
      if (effortAllowlist) {
        const oc = modelEfforts ? requestedOutputConfig : mutableBody.output_config;
        const effort =
          oc !== null && typeof oc === "object" && !Array.isArray(oc)
            ? (oc as Record<string, unknown>).effort
            : undefined;
        if (typeof effort === "string" && effortAllowlist.includes(effort)) {
          mutableBody.output_config = { effort };
        } else {
          delete mutableBody.output_config;
        }
      }
    },
    sanitizeMessages(messages, _model, _log) {
      // 静态 key 文本 provider 的 text-only 非文本块 strip 在 handler(http/proxy/index.ts)
      // estimateInputTokens **之前**完成(否则历史里残留的大 base64 图会被静态 input cap
      // 误判 413 + 高估 preCheck cost)。合法 thinking 可能是同 provider 上一轮
      // 的签名证据，必须原样保留；只有上游明确返回签名错误时 core 才会用副本重试。
      return messages;
    },
    zeroizeSecrets() {
      /* noop: 静态 provider key 来自配置注入,不归 session */
    },
  };
}

// ─── 反封复盘 2026-08 — 账号时区一致化 ──────────────────────────────────────
//
// CCB 会把本地日历日期以 `Today's date is YYYY-MM-DD`(跨日再来一句
// `... is now YYYY-MM-DD`)注入到发往 /v1/messages 的 <system-reminder> 里,按
// CCB 进程 TZ(selfhost 默认 Asia/Tokyo)算。这与账号 persona 的 accept_language /
// 出口住宅 IP 地域不一致(如 en-US + 美国 IP 却报东京日期),是跨区指纹。
//
// 时区是容器进程级(spawn 时定)、账号是每请求选的,所以唯一能按账号对齐的地方
// 是转发层:用账号 persona.timezone 重算本地日期,改写 reminder 里的日期串。
// 只在 <system-reminder> 且含 "Today's date is" 的文本里替换,避免误改用户正文。

const REMINDER_DATE_RE = /(Today's date is (?:now )?)\d{4}-\d{2}-\d{2}/g;

/** 给定 IANA 时区,返回该时区的本地 YYYY-MM-DD。en-CA locale 天然输出 ISO 日期。 */
export function formatIsoDateInTimezone(tz: string, now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

function rewriteReminderText(text: string, isoDate: string): string {
  // 双重护栏:必须同时命中 <system-reminder> 与日期串,才动手 —— 绝不碰用户正文里
  // 恰好写了 "Today's date is 2020-01-01" 的情况。
  if (!text.includes("<system-reminder>") || !text.includes("Today's date is")) {
    return text;
  }
  return text.replace(REMINDER_DATE_RE, `$1${isoDate}`);
}

/**
 * 把 messages 里 <system-reminder> 内的本地日期改写为 isoDate。copy-on-write:
 * 无改动则原样返回入参引用(不破坏 caller 的 body,也不制造多余分配)。
 */
export function rewriteReminderDatesInMessages(
  messages: unknown[],
  isoDate: string,
): unknown[] {
  let changed = false;
  const out = messages.map((msg) => {
    if (msg === null || typeof msg !== "object") return msg;
    const m = msg as { content?: unknown };
    const content = m.content;
    if (typeof content === "string") {
      const nc = rewriteReminderText(content, isoDate);
      if (nc !== content) {
        changed = true;
        return { ...m, content: nc };
      }
      return msg;
    }
    if (Array.isArray(content)) {
      let blockChanged = false;
      const nb = content.map((block) => {
        if (
          block !== null &&
          typeof block === "object" &&
          (block as { type?: unknown }).type === "text" &&
          typeof (block as { text?: unknown }).text === "string"
        ) {
          const b = block as { text: string };
          const nt = rewriteReminderText(b.text, isoDate);
          if (nt !== b.text) {
            blockChanged = true;
            return { ...b, text: nt };
          }
        }
        return block;
      });
      if (blockChanged) {
        changed = true;
        return { ...m, content: nb };
      }
      return msg;
    }
    return msg;
  });
  return changed ? out : messages;
}


/**
 * OCV5-424 — claude 服务池的 API-key 成员(pool_api_keys service='claude')。
 * Anthropic 官方 API:x-api-key 鉴权;不注入 oauth beta、不做 persona/device pin(那些
 * 只属于订阅号);出口走全局默认(与未绑出口的 OAuth 号相同);消息清洗与 OAuth 同源。
 */
function makeAnthropicKeyUpstream(
  member: SelectedApiKey,
  endpoint: string,
  upstreamModel: string,
): PreparedUpstreamSession {
  return {
    accountId: null,
    slotId: null,
    pinnedUserId: null,
    personaTimezone: null,
    endpoint,
    upstreamModel,
    dispatcher: undefined,
    shouldUpdateQuotaFromResponse: false,
    providerId: member.service,
    poolMember: { service: member.service, memberId: member.memberId },
    applyUpstreamAuth(safeHeaders) {
      // safeHeaders 来自 buildSafeUpstreamHeaders 白名单,不含 authorization;只设 x-api-key。
      safeHeaders["x-api-key"] = member.apiKey;
      const beta = (safeHeaders["anthropic-beta"] ?? "")
        .split(",")
        .map((b) => b.trim())
        .filter((b) => b.length > 0 && b !== "oauth-2025-04-20");
      if (beta.length > 0) safeHeaders["anthropic-beta"] = beta.join(",");
      else Reflect.deleteProperty(safeHeaders, "anthropic-beta");
    },
    sanitizeMessages(messages, model, log) {
      const r = stripMalformedThinkingBlocks(messages);
      if (r.thinkingStripped + r.redactedThinkingStripped > 0) {
        log.warn("proxy_malformed_thinking_blocks_stripped", {
          model,
          thinking: r.thinkingStripped,
          redactedThinking: r.redactedThinkingStripped,
        });
      }
      return r.messages;
    },
    zeroizeSecrets() {
      /* the key string lives only in this closure for the request */
    },
  };
}
function makeOAuthPoolUpstream(
  pick: PickResult,
  dispatcher: Dispatcher | undefined,
  endpoint: string,
  phase6Enforce: Phase6AccountUuidEnforce,
  upstreamModel: string,
): PreparedUpstreamSession {
  // 注意 `pick` 通过闭包持有;refresh 成功后 pickUpstream 内部 **rebind** 旧引用
  // 已经被 fill(0) → 这里持有的就是新 buffer。zeroizeSecrets idempotent 由 flag 守。
  // phase6Enforce 也通过闭包持有 — pickUpstream 入口读一次 config,确保 scheduler.pick
  // 和 hook 拿到的是同一个值(plan §5.5.4 防止热改竞态)。
  let zeroized = false;
  return {
    accountId: pick.account_id,
    slotId: pick.slotId,
    pinnedUserId: pick.pinned_user_id,
    personaTimezone: pick.persona?.timezone ?? null,
    endpoint,
    upstreamModel,
    dispatcher,
    shouldUpdateQuotaFromResponse: true,
    applyUpstreamAuth(safeHeaders, body, log) {
      // (i) Bearer
      safeHeaders.authorization = `Bearer ${pick.token.toString("utf8")}`;
      // (ii) v3 反关联根治 — persona 差异化注入(必须早于 anthropic-beta merge)
      //   每个 account 持有自己的稳定 persona(0073/0074 migration + persona.ts);
      //   把 user-agent / x-stainless-* / accept-language 9 个头按账号差异化,
      //   让 Anthropic 网关看到的指纹**按账号差异化**(不再 byte-identical 全池)。
      //   顺序选择:authorization → persona → anthropic-beta —— 跟原生 stainless
      //   SDK 自然发包顺序对齐(标识头先于功能头);HTTP/2 wire 层 hash map 本不
      //   敏感顺序,这里求"语义对齐"避免未来网关侧出现"按顺序签名/校验"型
      //   反检测策略时落坑。
      //   null = 0074 SET NOT NULL 前的 backfill 窗口或 schema drift。
      //   **fail-closed**(反封复盘 2026-08):persona 缺失时若继续发,会落回 undici
      //   默认 UA(`undici/x.x.x`)—— 比伪造 CLI 更像脚本/爬虫,是最糟的指纹。宁可
      //   本请求 fail(外层 catch → finalize.fail 释放 slot + zero token + 500),
      //   也不把裸 undici 画像推到 Anthropic 网关引发风控。0074 之后合法账号 persona
      //   恒非 null,此分支只在脏数据 / schema drift 时触发,fail-closed 正确。
      if (pick.persona === null) {
        log.warn("account_persona_missing", {
          account_id: pick.account_id.toString(),
        });
        throw new Error(
          `account ${pick.account_id.toString()} has null persona; refusing to send with default undici fingerprint`,
        );
      }
      injectPersonaHeaders(safeHeaders, pick.persona);
      // 反封复盘 2026-08 — 真实 Claude Code CLI 恒带 `x-app: cli`(见
      // claude-code-best/src/services/api/client.ts defaultHeaders)。旧实现把它
      // 连同 stainless 头一起剥光,导致 Anthropic 网关看到"有 stainless 头但没
      // x-app:cli"= 用 SDK 而非官方 CLI 的画像。补回该常量头(所有 Claude Code
      // 请求一致,非账号差异化维度),让入站形态贴齐原生 CLI。
      safeHeaders["x-app"] = "cli";
      // (iii) anthropic-beta merge "oauth-2025-04-20"(persona 之后,语义对齐)
      const existing = (safeHeaders["anthropic-beta"] ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (!existing.includes("oauth-2025-04-20")) existing.unshift("oauth-2025-04-20");
      safeHeaders["anthropic-beta"] = existing.join(",");
      // (iii) device_id pin —— pinned_user_id 由 0067 schema 强约束;
      //       breach 时 fail-closed，避免短命 device_id 打到 Anthropic。
      const pinned = pick.pinned_user_id;
      if (typeof pinned === "string" && /^[0-9a-f]{64}$/.test(pinned)) {
        body.metadata ??= {};
        body.metadata.user_id = rewriteMetadataDeviceId(body.metadata.user_id, pinned);
      } else {
        log.warn("pinned_user_id_invariant_breach", {
          account_id: pick.account_id.toString(),
          pinned_type: typeof pinned,
        });
        throw new ClaudeIdentityGuardError(
          "device_mismatch",
          "pinned_user_id missing or not 64-hex",
        );
      }
      // (iv) Phase 6 account_uuid pin —— 锚定 OAuth account 真 UUID(0070 migration)。
      //
      //   off          → hook 不跑(builder HMAC 占位透出,deploy 1 默认值)
      //   fail_open    → pick.account_uuid 存在则重写;NULL 时跳过(HMAC 占位透出)
      //   fail_closed  → pickUpstream 上游已 defense-in-depth reject NULL → 这里 NULL
      //                  分支理论不可达;若到这 = 上游逻辑被人改坏,fail-close 兜底
      //                  (Codex round 2 MINOR 1)
      //
      // 脏数据(非 null 但非合法 UUID)→ 不重写 + log.warn,fail-open 防把诡异输入
      // 推到 Anthropic 网关引发新风控。
      if (phase6Enforce !== "off") {
        const pinnedAcct = pick.account_uuid;
        if (typeof pinnedAcct === "string" && isUuidLike(pinnedAcct)) {
          body.metadata ??= {};
          // strict=true 仅在 fail_closed:H6 invariant 强保证,malformed / 非
          // object metadata.user_id 也强制 normalize 到 {account_uuid}。
          // fail_open 保留客户端原值,避免诡异输入推上游引发风控。
          // (Codex round 1 BLOCKER 1)
          body.metadata.user_id = rewriteMetadataAccountUuid(
            body.metadata.user_id,
            pinnedAcct,
            phase6Enforce === "fail_closed",
          );
        } else if (pinnedAcct === null) {
          // fail_open + null → 静默跳过,符合预期(HMAC 占位透出)
          // fail_closed + null → 上游 pickUpstream defense-in-depth 已拦,此分支
          //   理论不可达;若到这是 H6 invariant 真被破坏,抛错让请求 500 而非静默放过,
          //   绝不允许 fail_closed 模式下 NULL uuid 推到 Anthropic 上游。
          if (phase6Enforce === "fail_closed") {
            log.error("account_uuid_null_reached_apply_in_fail_closed", {
              account_id: pick.account_id.toString(),
            });
            throw new Error(
              "fail_closed invariant breach: account_uuid is null at applyUpstreamAuth",
            );
          }
        } else {
          log.warn("account_uuid_invariant_breach", {
            account_id: pick.account_id.toString(),
            pinned_type: typeof pinnedAcct,
          });
        }
      }
    },
    sanitizeMessages(messages, model, log) {
      // 长度/形状合法的 signed thinking 可能属于当前 OAuth provider/account，
      // 首发必须保留。跨 provider/credential 的签名只在上游明确拒绝后由 core
      // copy-on-write 剥离并重试一次，避免正常续聊无声丢掉推理上下文。
      const r = stripMalformedThinkingBlocks(messages);
      if (r.thinkingStripped + r.redactedThinkingStripped > 0) {
        log.warn("proxy_malformed_thinking_blocks_stripped", {
          model,
          thinking: r.thinkingStripped,
          redactedThinking: r.redactedThinkingStripped,
        });
      }
      // 反封复盘 2026-08 — 按账号 persona 时区改写 reminder 里的本地日期。
      // persona 缺 timezone(理论不可达:0074 后合法账号恒有;此处 fail-open 跳过
      // 而非 throw —— 日期没归一化只是退回旧行为,不是安全泄漏)。
      const tz = pick.persona?.timezone;
      if (!tz) return r.messages;
      return rewriteReminderDatesInMessages(r.messages, formatIsoDateInTimezone(tz));
    },
    zeroizeSecrets() {
      if (zeroized) return;
      zeroized = true;
      try {
        pick.token.fill(0);
      } catch {
        /* ignore */
      }
      try {
        pick.refresh?.fill(0);
      } catch {
        /* ignore */
      }
    },
  };
}

// ─── pickUpstream ─────────────────────────────────────────────────────────────

/**
 * preCheck **后**调用。返回 `{ ok: true, session }` 或 `{ ok: false, error }`。
 *
 * **任何已持有 account 后的失败(case b₁/b₂)**,本函数内部完成:
 *   - `scheduler.release({account_id, result: {kind, error}})`(catch swallow)
 *   - 旧 pick 的 token / refresh 零化
 * 然后转 `PickError` 返回。handler 不再需要(也不应)处理 release。
 *
 * pool_busy / pool_unavailable(case a)无 account 持有,直接转 PickError 无副作用。
 *
 * 静态 key 路径(route.kind==="static",deepseek/minimax/ark):直接返回静态 API-key upstream,无 pool 访问。
 */
export async function pickUpstream(
  deps: PickUpstreamDeps,
  body: ProxyBody,
  route: UpstreamRoute,
  log: Logger,
  /**
   * v3 反关联根治 — 已认证用户 id。csap pin 强制锚定到 (userId, sessionId);
   * runtime flag `session_pin_mode='off'` 时调用方可省略,但建议**始终传**(灰度切到
   * observe 不需要改 handler)。route.kind==="static" 路径完全不消费 — 透传 undefined 安全。
   */
  userId?: bigint,
  /**
   * v3 反关联根治 UX 闭环 — 客户端"强制 repin"信号(来自 HTTP 头 `x-force-repin: 1`)。
   *
   * 仅在 runtime flag `session_pin_mode='enforce'` 路径有意义:
   *   - true → 跳过 prelude unbound 检查,允许 scheduler 在同 session 上覆盖原 unbound pin
   *     直接选新账号,无需用户走"开新会话"路径(保留对话历史)。
   *   - false / 未传 → 走正常 prelude(unbound → 抛 SessionPinUnboundError 让客户端决策)。
   *
   * deepseek / non-OAuth / `session_pin_mode != 'enforce'` 路径透传也安全(scheduler 静默忽略)。
   */
  forceRepin?: boolean,
): Promise<
  | { ok: true; session: PreparedUpstreamSession }
  | { ok: false; error: PickError }
> {
  if (route.kind === "box") {
    return { ok: true, session: {
      accountId: null, slotId: null, pinnedUserId: null, personaTimezone: null,
      endpoint: BOX_INTERNAL_ENDPOINT, upstreamModel: route.upstreamModel,
      dispatcher: undefined, shouldUpdateQuotaFromResponse: false,
      applyUpstreamAuth() { /* identity and Box account auth stay in the injected transport */ },
      sanitizeMessages(messages) { return messages; },
      zeroizeSecrets() { /* no credential is held by this synthetic proxy session */ },
    } };
  }
  if (route.kind === "static") {
    // validateUpstreamConfig 已保证该 provider 的 key 非空(handler preCheck 前 gate)。
    // 这里若仍 undefined 是 wiring bug — 退化为空字符串 Bearer 比 throw 安全(让上游 401)。
    // OCV5-424:先问该服务的 API-key 池(按会话粘性 WRH,只选 active 成员);池为空或
    // 读池失败 → 回落 env key(旧行为)。
    let pooled: SelectedApiKey | null = null;
    if (deps.selectApiKey) {
      try {
        pooled = await deps.selectApiKey(
          route.provider.id,
          extractSessionId(body.metadata) ?? (userId !== undefined ? `u:${userId.toString()}` : randomUUID()),
          userId,
        );
      } catch (err) {
        log.warn("proxy_api_key_pool_select_failed", { provider: route.provider.id, err: errSummary(err) });
      }
    }
    if (!pooled && deps.selectApiKey && deps.apiKeyPoolHasMembers?.(route.provider.id) === true) {
      // OCV5-482:声明了回落上游的路由，本池暂无可用成员时由回落上游接手(池恢复后自动回主上游)。
      const fallback = await pickStaticFallbackUpstream(deps, body, route, log, userId);
      if (fallback) {
        log.info("proxy_static_fallback", { provider: route.provider.id, fallback: fallback.providerId, reason: "pool_unavailable" });
        return { ok: true, session: fallback };
      }
      // 池里有成员但都不可用:env key 也已导入为池成员,回落它会绕过管理员停用与冷却。
      return {
        ok: false,
        error: {
          kind: "pool_unavailable",
          err: new AccountPoolUnavailableError(`no usable API key in the ${route.provider.id} pool`),
        },
      };
    }
    const apiKey = pooled?.apiKey ?? deps.staticProviderKeys?.[route.provider.id] ?? "";
    // upstreamModel:catalog 有 hint → upstream_model_id ?? model_id;无 hint(legacy 路径)
    // → 原样透传 body.model(与本批次之前逐字节一致)。
    return {
      ok: true,
      session: makeStaticKeyUpstream(
        route.provider,
        apiKey,
        route.upstreamModel ?? body.model,
        pooled ? { service: pooled.service, memberId: pooled.memberId } : null,
      ),
    };
  }

  if (isSelfhostLocalCcDisabled()) {
    throw new HttpError(
      503,
      "MODEL_NOT_AVAILABLE",
      "本地 Claude Code 通道已下线，请切换至 Box Claude 或远端 Claude 模型",
    );
  }

  const oauth = await pickOAuthUpstream(deps, body, route, log, userId, forceRepin);
  // OCV5-424:claude 服务池的 API-key 层(tier 1)。订阅号层(tier 0)整体不可用
  // (pool_unavailable,不含 busy / pin 语义错误)时才用池里的 Anthropic API key;
  // 订阅号仍在时绝不改走 API key(计费/封号策略不变)。
  if (oauth.ok || oauth.error.kind !== "pool_unavailable" || !deps.selectApiKey) return oauth;
  let anthropicKey: SelectedApiKey | null = null;
  try {
    anthropicKey = await deps.selectApiKey(
      "claude",
      extractSessionId(body.metadata) ?? (userId !== undefined ? `u:${userId.toString()}` : randomUUID()),
      userId,
    );
  } catch (err) {
    log.warn("proxy_api_key_pool_select_failed", { provider: "claude", err: errSummary(err) });
  }
  if (!anthropicKey) return oauth;
  log.info("proxy_claude_api_key_tier", { memberId: anthropicKey.memberId });
  return {
    ok: true,
    session: makeAnthropicKeyUpstream(
      anthropicKey,
      deps.upstreamEndpoint ?? DEFAULT_UPSTREAM_ENDPOINT,
      route.upstreamModel ?? body.model,
    ),
  };
}

/**
 * OCV5-482: a session on the static route's declared fallback upstream (protocol staticRouteFallback),
 * or null when none is declared, the fallback is health-degraded while the health gate is enforced,
 * or the fallback has no usable key. Key rules match the primary: the fallback provider's pool first,
 * its env key only when that pool has no members.
 */
export async function pickStaticFallbackUpstream(
  deps: PickUpstreamDeps,
  body: ProxyBody,
  route: Extract<UpstreamRoute, { kind: "static" }>,
  log: Logger,
  userId?: bigint,
): Promise<PreparedUpstreamSession | null> {
  const fallback = staticRouteFallback(route.provider.id, route.upstreamModel ?? body.model);
  if (!fallback) return null;
  // Every fallback entry (empty primary pool, primary refusal) honours the same health gate as the primary.
  if (enforceProviderHealth()
    && (await (deps.healthDegradedProviders ?? getHealthDegradedProviders)()).has(fallback.providerId)) {
    log.info("proxy_static_fallback_skipped", { provider: route.provider.id, fallback: fallback.providerId, reason: "fallback_degraded" });
    return null;
  }
  const spec = getStaticProvider(fallback.providerId);
  let pooled: SelectedApiKey | null = null;
  if (deps.selectApiKey) {
    try {
      pooled = await deps.selectApiKey(
        spec.id,
        extractSessionId(body.metadata) ?? (userId !== undefined ? `u:${userId.toString()}` : randomUUID()),
        userId,
      );
    } catch (err) {
      log.warn("proxy_api_key_pool_select_failed", { provider: spec.id, err: errSummary(err) });
    }
  }
  if (!pooled && deps.selectApiKey && deps.apiKeyPoolHasMembers?.(spec.id) === true) return null;
  const apiKey = pooled?.apiKey ?? deps.staticProviderKeys?.[spec.id] ?? "";
  if (!apiKey) return null;
  return makeStaticKeyUpstream(
    spec,
    apiKey,
    fallback.upstreamModel,
    pooled ? { service: pooled.service, memberId: pooled.memberId } : null,
  );
}

/** OAuth 订阅号层(原 pickUpstream 主体,OCV5-424 抽出以便接 API-key 层)。 */
async function pickOAuthUpstream(
  deps: PickUpstreamDeps,
  body: ProxyBody,
  route: Extract<UpstreamRoute, { kind: "oauth" }>,
  log: Logger,
  userId?: bigint,
  forceRepin?: boolean,
): Promise<
  | { ok: true; session: PreparedUpstreamSession }
  | { ok: false; error: PickError }
> {
  // Phase 6 flag 在 OAuth 路径开头 await 一次,scheduler.pick + makeOAuthPoolUpstream
  // 同值传入,避免热改时两处读不一致(plan §5.5.4)。默认 "off" — getter 未注入
  // 或 cache miss 后 DB row 缺失时,getSystemSetting 内部已兜底 DEFAULTS["off"]。
  // v1.0.207:从 env-only 迁移到 system_settings 后,这两次 await 是 30s TTL cache
  // hit 同步路径(<1ms),cache miss 1-2ms DB,可接受。
  const phase6Enforce: Phase6AccountUuidEnforce =
    (await deps.getPhase6AccountUuidEnforce?.()) ?? "off";
  const sessionPinMode: SessionPinMode =
    (await deps.getSessionPinMode?.()) ?? "off";

  // OAuth path —— account groups are tried by priority when a resolver is injected.
  // Tests and legacy wiring may omit it, in which case scheduler keeps historical whole-pool behavior.
  let groupIds: Array<bigint | null> = [null];
  if (deps.listEnabledAccountGroupsForModel) {
    const groups = await deps.listEnabledAccountGroupsForModel({
      modelId: body.model,
      kind: "official_oauth",
      provider: "claude",
    });
    if (groups.length === 0) {
      return {
        ok: false,
        error: {
          kind: "pool_unavailable",
          err: new AccountPoolUnavailableError("no_enabled_group"),
        },
      };
    }
    groupIds = groups.map((g) => g.id);
  }

  let pick: PickResult | null = null;
  let lastBusy: AccountPoolBusyError | null = null;
  let lastUnavailable: AccountPoolUnavailableError | null = null;
  let lastPinTemporarilyUnavailable: SessionPinTemporarilyUnavailableError | null = null;
  for (const groupId of groupIds) {
    try {
      pick = await deps.scheduler.pick({
        mode: "chat",
        sessionId: extractSessionId(body.metadata) ?? undefined,
        model: body.model,
        groupId,
        enforceAccountUuid: phase6Enforce === "fail_closed",
        pinMode: sessionPinMode,
        userId,
        forceRepin,
      });
      break;
    } catch (err) {
      if (err instanceof AccountPoolBusyError) {
        lastBusy = err;
        continue;
      }
      if (err instanceof AccountPoolUnavailableError) {
        lastUnavailable = err;
        continue;
      }
      if (err instanceof SessionPinUnboundError) {
        return { ok: false, error: { kind: "session_pin_unbound", err } };
      }
      if (err instanceof SessionPinTemporarilyUnavailableError) {
        lastPinTemporarilyUnavailable = err;
        continue;
      }
      throw err; // unknown — handler 外层 500
    }
  }
  if (pick === null) {
    if (lastBusy) return { ok: false, error: { kind: "pool_busy", err: lastBusy } };
    if (lastPinTemporarilyUnavailable) {
      return {
        ok: false,
        error: {
          kind: "session_pin_temporarily_unavailable",
          err: lastPinTemporarilyUnavailable,
        },
      };
    }
    return {
      ok: false,
      error: {
        kind: "pool_unavailable",
        err: lastUnavailable ?? new AccountPoolUnavailableError("no_group_candidate"),
      },
    };
  }

  // Phase 6 H6 — fail_closed defense-in-depth(Codex round 2 MINOR 1):
  //
  // scheduler 在 enforceAccountUuid=true 时已过滤 account_uuid IS NULL 候选,理论上
  // pick.account_uuid 必非空。但若 scheduler / hook 之间 flag 读不一致 / 未来代码
  // 路径漂移 → race condition 可能让 NULL 漏到这里。fail_closed 必须 fail closed,
  // 而不是 log + 继续。把 pick release + 返回 pool_unavailable("no_uuid_post_scheduler"),
  // 复用现有 503 ACCOUNT_POOL_UNAVAILABLE 契约,index.ts 把 reason 映射到
  // account_pool_no_uuid metric label。
  if (phase6Enforce === "fail_closed" && pick.account_uuid === null) {
    log.warn("account_uuid_null_post_scheduler_in_fail_closed", {
      accountId: pick.account_id.toString(),
    });
    await deps.scheduler
      .release({
        account_id: pick.account_id,
        slotId: pick.slotId,
        result: { kind: "failure", error: "account_uuid_null_in_fail_closed" },
      })
      .catch(() => {
        /* best-effort */
      });
    try {
      pick.token.fill(0);
    } catch {
      /* ignore */
    }
    try {
      pick.refresh?.fill(0);
    } catch {
      /* ignore */
    }
    return {
      ok: false,
      error: {
        kind: "pool_unavailable",
        err: new AccountPoolUnavailableError("no_uuid_post_scheduler"),
      },
    };
  }

  // pick 后到 session 返回前 —— 整段单一 preparation guard。
  // (b₁) refresh 失败有专属 catch:release kind 区分 transient/failure。
  // (b₂) dispatcher 或其他 preparation throw —— outer guard 统一 release(failure)。
  try {
    const getDispatcher = deps.getDispatcher ?? getDispatcherForAccount;
    // A2 fail-closed:已绑账号若解析不出 dispatcher,绝不退默认/全局出口(去匿名化泄露)。
    // resolver 用绑定权威源(egress_proxy_id/egress_host_uuid)消歧"未绑"与"已绑但解析失败"。
    const egress = await resolveAccountEgressDispatcher(
      pick.account_id,
      {
        egressProxy: pick.egress_proxy,
        egressTarget: pick.egress_target,
        egressProxyId: pick.egress_proxy_id,
        egressHostUuid: pick.egress_host_uuid,
      },
      getDispatcher,
    );
    if (egress.kind === "unavailable") {
      // 已绑但出口不可用 → fail-closed。release(transient_network):纯出口/网络层
      // 故障不扣账号健康分(避免"代理一抖烧全池"),仅 dec inflight 槽位。
      log.warn("proxy_egress_unavailable", {
        accountId: pick.account_id.toString(),
        reason: egress.reason,
      });
      await deps.scheduler
        .release({
          account_id: pick.account_id,
          slotId: pick.slotId,
          result: { kind: "transient_network", error: "egress_unavailable" },
        })
        .catch(() => {
          /* best-effort, swallow */
        });
      try {
        pick.token.fill(0);
      } catch {
        /* ignore */
      }
      try {
        pick.refresh?.fill(0);
      } catch {
        /* ignore */
      }
      return {
        ok: false,
        error: {
          kind: "pool_unavailable",
          err: new AccountPoolUnavailableError("egress_unavailable"),
        },
      };
    }
    const dispatcher = egress.kind === "ready" ? egress.dispatcher : undefined;

    if (
      deps.refreshDeps &&
      pick.expires_at &&
      shouldRefresh(pick.expires_at, new Date(), DEFAULT_REFRESH_SKEW_MS)
    ) {
      try {
        // HIGH#5:同 account 的 chat 与 refresh 必须从同一出口 IP 出去 —— 显式覆盖
        // refreshDeps.dispatcher,即使 caller 塞了别的 dispatcher 也用 account 固定出口。
        const refreshImpl = deps.refreshAccountTokenImpl ?? refreshAccountToken;
        const r = await refreshImpl(pick.account_id, {
          ...deps.refreshDeps,
          dispatcher,
        });
        // 释放老 token(零化),用新 token rebind pick(闭包持有的是 const 局部变量,
        // 这里 reassign 后续 makeOAuthPoolUpstream 闭包就抓到 new)。
        try {
          pick.token.fill(0);
        } catch {
          /* ignore */
        }
        try {
          pick.refresh?.fill(0);
        } catch {
          /* ignore */
        }
        pick = {
          account_id: pick.account_id,
          // refresh rebind:槽未释放(同账号仅换 token)→ slotId 必须原样保留,
          // 否则 finalizer 拿不到 slotId → 还槽失败 → 泄漏(B7 自伤)。
          slotId: pick.slotId,
          plan: pick.plan,
          token: r.token,
          refresh: r.refresh,
          expires_at: r.expires_at,
          egress_proxy: pick.egress_proxy,
          egress_target: pick.egress_target,
          // A2 — refresh rebind 必须保留出口绑定权威源,否则续期后 pick 丢失
          // egress_proxy_id/egress_host_uuid(类型不完整 + 下游若再判定 fail-closed 会误判未绑)。
          egress_proxy_id: pick.egress_proxy_id,
          egress_host_uuid: pick.egress_host_uuid,
          pinned_user_id: pick.pinned_user_id,
          // Phase 6 H6.D — refresh rebind 必须显式带 account_uuid。仅依赖
          // PickResult 字段约束不够,测试 mock/`as` 容易绕过去(Codex round 2 反馈)。
          account_uuid: pick.account_uuid,
          // v3 反关联根治 0073/0074 — refresh rebind 必须保留 persona,
          // 否则 token 续期后该 turn 的 stainless 头会丢失漂移属性。
          persona: pick.persona,
        };
      } catch (err) {
        // (b₁) refresh 失败:
        //   - network_transient(#H9):纯网络抖动,不扣健康分,仅 dec inflight
        //   - 其它(http_error / bad_response / persist_error / 未知):failure 扣分
        const isTransient =
          err instanceof RefreshError && err.code === "network_transient";
        log.warn("proxy_refresh_failed", {
          accountId: pick.account_id.toString(),
          code: err instanceof RefreshError ? err.code : "unknown",
          msg: err instanceof Error ? err.message : String(err),
          transient: isTransient,
        });
        await deps.scheduler
          .release({
            account_id: pick.account_id,
            slotId: pick.slotId,
            result: isTransient
              ? { kind: "transient_network", error: errMessageShort(err) }
              : { kind: "failure", error: errMessageShort(err) },
          })
          .catch(() => {
            /* best-effort, swallow */
          });
        try {
          pick.token.fill(0);
        } catch {
          /* ignore */
        }
        try {
          pick.refresh?.fill(0);
        } catch {
          /* ignore */
        }
        return {
          ok: false,
          error: { kind: "refresh_failed", transient: isTransient, err },
        };
      }
    }

    const endpoint = deps.upstreamEndpoint ?? DEFAULT_UPSTREAM_ENDPOINT;
    return {
      ok: true,
      session: makeOAuthPoolUpstream(
        pick,
        dispatcher,
        endpoint,
        phase6Enforce,
        route.upstreamModel ?? body.model,
      ),
    };
  } catch (err) {
    // (b₂) preparation 期任意 throw 兜底:
    //   - getDispatcherForAccount throw(plain proxy URL parse / PSK 解密 / mTLS load 等;
    //     实际上 egressDispatcher 内部已 fail-soft 返 undefined,理论不抛 — 但我们仍兜底)
    //   - makeOAuthPoolUpstream 自身 throw(理论不会,但合约级保险)
    //   - 任何未来加进 preparation 段的代码默认走 failure 释放
    log.warn("proxy_upstream_preparation_failed", {
      accountId: pick.account_id.toString(),
      err: errSummary(err),
    });
    await deps.scheduler
      .release({
        account_id: pick.account_id,
        slotId: pick.slotId,
        result: { kind: "failure", error: errMessageShort(err) },
      })
      .catch(() => {
        /* best-effort, swallow */
      });
    try {
      pick.token.fill(0);
    } catch {
      /* ignore */
    }
    try {
      pick.refresh?.fill(0);
    } catch {
      /* ignore */
    }
    return { ok: false, error: { kind: "preparation_failed", err } };
  }
}

// ─── releaseUpstreamSession(case c)──────────────────────────────────────────

/**
 * **仅** finalizer 创建前的 case (c) 窗口(目前 = `startInflightJournal` fail)使用。
 *
 * 不变量:finalizer **已**创建后,release 唯一权归 finalizer,**绝不**再调本函数。
 * Phase 4 会把本函数 wrap 进 `ProxyCore.releaseBeforeFinalizer`,该约束直接 carry over。
 *
 * 行为:
 *   - OAuth session(`accountId !== null`)→ `scheduler.release({account_id, result})`
 *   - 静态 key session(`accountId === null`,deepseek/minimax/ark)→ noop(无 pool 状态可释放)
 *   - scheduler.release 失败 → 不抛,log `proxy_release_upstream_failed`(原 `.catch(() => {})` + 等价 log)
 *
 * **不**调 `session.zeroizeSecrets()` —— token 生命周期归 session 内部 + handler finally,
 * 此函数只管 pool 释放,职责单一。caller(handler)负责自己调 zeroizeSecrets。
 */
export async function releaseUpstreamSession(
  scheduler: Pick<AccountScheduler, "release">,
  session: PreparedUpstreamSession,
  reason:
    | { kind: "failure"; error?: string | null }
    | { kind: "client_error"; error?: string | null },
  log: Logger,
): Promise<void> {
  // accountId 与 slotId 同生死(OAuth 两者非 null;DeepSeek/MiniMax 两者 null)。
  // 配对判 null 既保 DeepSeek noop 语义,又让 TS 收窄 slotId 为非 null(避免裸 `!`)。
  if (session.accountId === null || session.slotId === null) return;
  try {
    await scheduler.release({
      account_id: session.accountId,
      slotId: session.slotId,
      result: reason,
    });
  } catch (err) {
    log.warn("proxy_release_upstream_failed", { err: errSummary(err) });
  }
}
