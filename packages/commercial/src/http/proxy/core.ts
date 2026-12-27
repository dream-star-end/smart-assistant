import { BoxEgressNotConfiguredError } from "./boxAccountResolver.js";
/**
 * V3 Phase 4(2026-05-18 anthropicProxy.ts 三层拆分 §4.6):upstream round-trip 核心。
 *
 * 物理迁移自 anthropicProxy.ts L1421-1639(步骤 10/11 — abort 绑定 + fetch +
 * SSE 透传 + finalize + post-commit 广播 + zeroize)。语义零变化。
 *
 * 设计要点(Codex plan v3 PASS 后定型,见 docs/V3_ANTHROPIC_PROXY_SPLIT_PLAN_2026-05-18.md):
 *
 *   - **AbortController 在 core 内部全生命周期**:不暴露 ac / onClose 给 handler,
 *     避免双方都得知道何时该 off("close") —— 这条边界要 core 独立持有,否则任何
 *     新加 early-return 都得手动 cleanup,极易漏。
 *
 *   - **case (c) release 责任**:本函数 **不**负责 case (c)(journal fail 前
 *     release session)。case (c) 发生在 finalize 装配前,留在 handler 里。
 *     本函数开跑时 finalize 已装好 = release 的唯一调用点。
 *
 *   - **sessionId 单一来源**:由 handler 算一次 `extractSessionId(body.metadata)`
 *     并存入 ctx.sessionId,本函数只读 ctx.sessionId(避免和 finalize 配置
 *     里的 sessionId 走两条不同的提取路径)。
 *
 *   - **post-commit 顺序锁**:appendCostCredits **先**,broadcastToUser **后**。
 *     refresh-after-reply 才能拿到和 broadcast 同步的 credits 数。persist 失败
 *     仅 log,不阻塞 broadcast(注释见函数内)。
 *
 *   - **零内存泄漏**:try/catch/finally 中 req.off / res.off + session.zeroizeSecrets()
 *     是不可移除的兜底,任何路径 return 都必经此 finally。
 */

import { attachPoolOutcome, classifyHttpOutcome, parseRetryAfterMs } from "../../account-pool/policy/outcome.js";
import { reportApiKeyOutcome } from "../../account-pool/apiKeyPool.js";
import type { Pool } from "pg";
import type { IncomingMessage, ServerResponse } from "node:http";

import {
  type Logger,
  type UsageObservation,
  type ProxyBody,
  HttpError,
  REQUEST_ID_HEADER,
  buildSafeUpstreamHeaders,
  isAnthropicContextTooLongError,
  isAnthropicInvalidRequestError,
  isProviderBoundHistoryError,
  isClientAbort,
  pipeStreamWithUsageCapture,
  streamInterruptedSseFrame,
  sendJsonError,
  stripProviderBoundAssistantBlocks,
  errSummary,
} from "./shared.js";
import type { PickUpstreamDeps, PreparedUpstreamSession } from "./upstream.js";
import { withStaticKeyHandoff } from "./staticKeyHandoff.js";
import { isSelfContainedRequest } from "../../account-pool/policy/requestHandoff.js";
import { createGeminiGoFetch } from "./geminiGoBridge.js";
import { createOpenAIChatGoFetch } from "./openAiChatGoBridge.js";
import { createOpenAIResponsesGoFetch } from "./openAiResponsesGoBridge.js";
import type { BoundWebSearch } from "./webSearchServerTool.js";
import {
  assertClaudeOAuthIdentity,
  ClaudeIdentityGuardError,
} from "./claudeIdentityGuard.js";
import type { FinalizerHandle, FinalizeOutcome } from "../../billing/proxyBilling.js";
import { maybeUpdateAccountQuota } from "../../account-pool/quota.js";
import {
  observeAnthropicProxyTtft,
  observeAnthropicProxyStreamDuration,
  incrAnthropicProxySettle,
  incrAnthropicProxyReject,
} from "../../admin/metrics.js";
import { recordProviderHealthSample } from "./providerHealthSink.js";
import { recordUpstreamPerformance } from "../../admin/turnObservations.js";
import { findRouteProviderForModel, isBoxApiModel, usesM4StreamRecovery } from "@openclaude/protocol";
import { observeDurableHistogram } from "../../admin/durableMetricRollups.js";
import { BoxDurableJournalError } from "./boxDurableJournal.js";
import { BoxContinuationDecisionError, isContinuationConflict } from "./boxPreparedContinuation.js";
import { BoxTextFetchError } from "./boxTextFetch.js";
import { BoxInvocationConflict } from "./boxInvocationRegistry.js";
import type { BoxFirstFailure } from "./boxFailureEvidence.js";
import { BOX_CLI_UPSTREAM_RATE_LIMITED, isBoxCliUpstreamRefusalCode, type BoxCliUpstreamRefusalCode } from "./boxCliUpstreamRefusal.js";

function extractBoxUpstreamRefusal(err: unknown): BoxCliUpstreamRefusalCode | null {
  const code = (err as { code?: unknown } | null)?.code;
  if (isBoxCliUpstreamRefusalCode(code)) return code;
  const msg = (err as { message?: unknown } | null)?.message;
  return isBoxCliUpstreamRefusalCode(msg) ? msg : null;
}
import {
  clearProviderQuotaBlock,
  isMoonshotBillingQuotaExhausted,
  markProviderQuotaExhausted,
  providerQuotaRetryAt,
} from "../../admin/providerQuotaCircuit.js";
import {
  invalidateDegradedProvidersCache,
} from "../../admin/providerHealthGate.js";

// ─── 上下文 ────────────────────────────────────────────────────────────────

/**
 * `runUpstreamRoundTrip` 入参。13 字段一次性给齐,函数内不再访问 handler 全局:
 *
 *   1. `pgPool`              — maybeUpdateAccountQuota 用,需要 Pool 不是 transaction-bound 句柄
 *   2. `fetchFn`             — handler 已注入(deps.fetchImpl ?? fetch),core 不再读
 *   3. `appendCostCredits?`  — 持久化 costCredits 到 client_sessions.messages.usage.costCredits
 *   4. `broadcastToUser?`    — 推 outbound.cost_charged 到该 uid 的 WS
 *   5. `req`                 — 用于 on("close")/off("close") 绑 abort
 *   6. `res`                 — 写 SSE / writeHead / sendJsonError 都走它
 *   7. `requestId`           — 写入响应 X-Request-Id + 错误响应 + WS broadcast
 *   8. `uid`                 — broadcastToUser(uid, payload) 的目标用户 + appendCostCredits userId
 *   9. `body`                — proxy 请求 body(已 strict-validated),用于上游 messages 重组
 *  10. `session`             — handler pick 完毕、journal 已写,release 由 finalize 接管
 *  11. `finalize`            — handler 装好的 single-shot finalizer 句柄
 *  12. `sessionId`           — 由 handler 算一次,broadcast payload 引用,口径锁定
 *  13. `userLog`             — 已绑 uid/containerId 的 logger
 *
 * 没列入的(故意不放):
 *   - `pricing` / `containerIdBig` / `scheduler` / `preCheckRedis` / `pre` —
 *     这些都已闭包进 `finalize`,core 没必要二次持有。
 *   - `ac` / `onClose` — 内部全生命周期,handler 无感知。
 */
/** The client-facing answer to a Box CLI upstream refusal: nothing was charged. */
export function sendBoxUpstreamRefusal(res: ServerResponse, code: string, requestId: string): void {
  const limited = code === BOX_CLI_UPSTREAM_RATE_LIMITED;
  sendJsonError(res, 503, limited ? "BOX_UPSTREAM_RATE_LIMITED" : "BOX_UPSTREAM_REFUSED",
    limited ? "Box Claude usage window is exhausted; nothing was charged, retry later"
      : "Box Claude upstream refused the request; nothing was charged", requestId,
    { "retry-after": limited ? "300" : "30" });
}

/** A proved failed attempt is an error replay, never another paid invocation. */
export function sendBoxFallbackFailure(res: ServerResponse,
  failure: Pick<BoxFirstFailure, "code">, requestId: string): void {
  if (isBoxCliUpstreamRefusalCode(failure.code)) {
    sendBoxUpstreamRefusal(res, failure.code, requestId);
    return;
  }
  const stopped = failure.code === "BOX_SPOOL_KEEPER_STOPPED";
  sendJsonError(res, stopped ? 409 : 503, failure.code,
    stopped ? "The previous Box request has stopped"
      : "Box Claude could not complete this request",
    requestId);
}

export interface RoundTripCtx {
  /** Called once when the Box CLI refused the call (see sendBoxUpstreamRefusal). */
  onBoxRefusal?: (code: string) => void;
  pgPool: Pool;
  fetchFn: typeof fetch;
  appendCostCredits?: (
    requestId: string,
    userId: string,
    costCredits: string,
    sessionId?: string | null,
    parentSessionId?: string | null,
    delegateAgentId?: string | null,
    turnKey?: string | null,
    parentTurnKey?: string | null,
  ) => Promise<unknown>;
  broadcastToUser?: (uid: bigint, payload: unknown) => void;
  req: IncomingMessage;
  res: ServerResponse;
  requestId: string;
  uid: bigint;
  body: ProxyBody;
  /**
   * Platform search executor bound to this request's container identity. Used by
   * the OpenCode Go chat/responses bridges to fulfill the official Claude Code
   * WebSearch side request (`web_search_*` server tool). Absent → the tool is
   * stripped and the model call proceeds (no 400, no server-side results).
   */
  webSearch?: BoundWebSearch;
  session: PreparedUpstreamSession;
  /**
   * OCV5-482: prepares a session on the static route's declared fallback upstream. Set only when the
   * session is the route's primary and a fallback is declared; core retries once on it when the
   * primary refuses (429/402/5xx) before anything streamed.
   */
  fallbackSession?: () => Promise<PreparedUpstreamSession | null>;
  /** Only the scoped static selector is eligible; never a subscription or Box slot. */
  staticKeySelector?: PickUpstreamDeps["selectApiKey"];
  reportKeyOutcome?: typeof reportApiKeyOutcome;
  /** OCV5-482: keep the serving provider/model in the usage price snapshot. */
  recordServedUpstream?: boolean;
  /** Box CLI calls are non-replayable: never strip signed history and invoke it again. */
  noHistoryRewriteRetry?: boolean;
  /** Set only for the one request that atomically won an expired quota probe lease. */
  quotaProbeProviderId: string | null;
  finalize: FinalizerHandle;
  sessionId: string | null;
  /**
   * delegate 子会话的父**客户端**会话 id(web-*)。仅 attribution.mode==='delegate'
   * 时非空(extractUsageAttribution 已保证非 delegate 恒 null)。
   *   - `appendCostCredits` park key:委派成本按此归并到队长助手行(durable,Fix A);
   *     普通 chat null → 走既有 session_id / by-user drain,零影响。
   *   - `outbound.cost_charged` 广播:前端据此把委派成本精确路由到父客户端会话
   *     (Fix B,消 60s TTL 脆弱);普通 chat null → 前端回落既有启发式。
   */
  parentSessionId: string | null;
  /** P2 债D — delegate 子会话的目标 agent id(= attribution.delegateAgentId)。仅
   *  delegate 模式非空。随 appendCostCredits park 进 pending.delegate_agent_id,供
   *  drain 时产出队长助手行 usage.delegates[] 的 per-agent 明细。普通 chat 恒 null。 */
  delegateAgentId: string | null;
  /** Exact logical turn billing join keys. */
  turnKey?: string | null;
  parentTurnKey?: string | null;
  userLog: Logger;
}

// ─── 主流程 ────────────────────────────────────────────────────────────────

/**
 * 执行上游 round-trip 全流程:
 *   - 双向 abort 绑定(req/res close → ac.abort)
 *   - 上游 fetch(applyUpstreamAuth + sanitizeMessages + dispatcher)
 *   - 上游非 2xx / no-body 错误:finalize.fail or failClient(取决于 isClientBadRequest)
 *   - SSE byte-pipe + usage capture
 *   - finalize.commit / fail / failClient(取决于 result.error & isClientAbort)
 *   - 成功 commit → 持久折叠 usage locator；debited>0 才 broadcastToUser
 *   - settle metric
 *   - finally: req.off / res.off / session.zeroizeSecrets()
 *
 * 返回 void —— 所有响应已写出。caller 不需要再 sendJsonError / res.end()。
 *
 * **错误形状不变**:任何 release 责任全部由 finalize 接管(本函数不直调 scheduler.release),
 * session.zeroizeSecrets() 在 finally 兜底(release 路径里也会 zero,idempotent)。
 */
export async function runUpstreamRoundTrip(ctx: RoundTripCtx): Promise<void> {
  const {
    pgPool,
    fetchFn,
    appendCostCredits,
    broadcastToUser,
    req,
    res,
    requestId,
    uid,
    body,
    quotaProbeProviderId,
    finalize,
    sessionId,
    parentSessionId,
    delegateAgentId,
    turnKey,
    parentTurnKey,
    userLog,
  } = ctx;

  // Normal request/response completion also emits close. Only an incomplete
  // transport cancels upstream; a transport close is not proof of user Stop.
  const ac = new AbortController();
  const cancel = (source: "request_aborted" | "request_incomplete" | "response_incomplete"): void => {
    if (ac.signal.aborted) return;
    userLog.info("proxy_transport_cancelled", { source,
      requestComplete: req.complete === true, requestAborted: req.aborted === true,
      responseEnded: res.writableEnded === true });
    ac.abort();
  };
  const onRequestAbort = (): void => cancel("request_aborted");
  const onRequestClose = (): void => {
    if (req.aborted || !req.complete) cancel("request_incomplete");
  };
  const onResponseClose = (): void => {
    if (!res.writableEnded) cancel("response_incomplete");
  };
  req.on("aborted", onRequestAbort);
  req.on("close", onRequestClose);
  res.on("close", onResponseClose);

  let session = ctx.session;
  let observed: UsageObservation = { kind: "none" };
  try {
    // safe headers + Authorization
    let safeHeaders: Record<string, string>;
    try {
      safeHeaders = buildSafeUpstreamHeaders(req.headers);
    } catch (err) {
      if (err instanceof HttpError) {
        incrAnthropicProxyReject("bad_headers");
        await finalize.fail(observed, err, "INVALID_REQUEST");
        sendJsonError(res, err.status, err.code, err.message, requestId);
        return;
      }
      throw err;
    }
    // Authorization + anthropic-beta + (OAuth)device_id pin → session.applyUpstreamAuth
    // body sanitize(OAuth strip malformed thinking;DeepSeek noop)→ session.sanitizeMessages
    // 详见 proxy/upstream.ts 中两个实现的注释。
    try {
      session.applyUpstreamAuth(safeHeaders, body, userLog);
      if (session.accountId != null) {
        await assertClaudeOAuthIdentity({
          accountId: session.accountId,
          pinnedUserId: session.pinnedUserId,
          personaTimezone: session.personaTimezone,
          userAgent: safeHeaders["user-agent"] ?? safeHeaders["User-Agent"],
          xApp: safeHeaders["x-app"],
          metadataUserId: body.metadata?.user_id,
          dispatcher: session.dispatcher,
        });
      }
    } catch (err) {
      if (err instanceof ClaudeIdentityGuardError) {
        incrAnthropicProxyReject("bad_headers");
        userLog.warn("proxy_egress_identity_blocked", {
          code: err.code,
          detail: err.cause,
        });
        await finalize.failClient(observed, err, "INVALID_REQUEST");
        sendJsonError(res, 503, "EGRESS_IDENTITY_MISMATCH", err.publicMessage, requestId);
        return;
      }
      throw err;
    }
    const upstreamMessages = session.sanitizeMessages(body.messages, body.model, userLog);
    const serializeUpstreamBody = (messages: unknown[]): string => JSON.stringify({
        ...body,
        // 上游 model 名与平台 model id 分离(模型权威批次 §1.3):session.upstreamModel =
        // catalog 的 upstream_model_id ?? model_id;无 catalog 时恒等于 body.model(逐字节
        // 等于旧行为)。**计费/授权/指标一律继续用 body.model**(平台 id),只有发往上游的
        // 这一份 JSON 用 upstreamModel —— 两个 id 面不可混用。
        model: session.upstreamModel,
        messages,
        stream: true,
      });
    const upstreamBodyJson = serializeUpstreamBody(upstreamMessages);

    const fetchInit: RequestInit & { dispatcher?: unknown } = {
      method: "POST",
      headers: safeHeaders,
      body: upstreamBodyJson,
      signal: ac.signal,
    };
    // HIGH#5:绑账号 egress_proxy。session.dispatcher === undefined → 走默认出口。
    // dispatcher 由 egressDispatcher 缓存,同 account 的 chat / refresh 共享
    // 同一 ProxyAgent,确保稳定 source IP。dispatcher 在 ProxyAgent.close()
    // 时会等流结束 —— pipeStreamWithUsageCapture finally 块里 cancel reader,
    // 这条流不会让 admin 改 proxy 时 hang(参 egressDispatcher.ts 注释)。
    if (session.dispatcher) fetchInit.dispatcher = session.dispatcher;

    let fetchAttempt = 0;
    const observedFetch = async (kind: string, fetcher: typeof fetch, endpoint: string,
      init: RequestInit): Promise<Response> => {
      const attempt = ++fetchAttempt;
      const startedAt = performance.now();
      userLog.info("proxy_fetch_timing", { requestId, model: body.model, provider: session.providerId,
        attempt, kind, stage: "fetch_started", elapsedMs: 0 });
      try {
        const response = await fetcher(endpoint, init);
        userLog.info("proxy_fetch_timing", { requestId, model: body.model, provider: session.providerId,
          attempt, kind, stage: "headers_received", status: response.status, elapsedMs: performance.now() - startedAt });
        return response;
      } catch (error) {
        userLog.info("proxy_fetch_timing", { requestId, model: body.model, provider: session.providerId,
          attempt, kind, stage: "fetch_failed", elapsedMs: performance.now() - startedAt });
        throw error;
      }
    };
    const fetchStartMs = Date.now();
    const webSearch = ctx.webSearch
      ? (input: Parameters<BoundWebSearch>[0]) => ctx.webSearch!(input, ac.signal)
      : undefined;
    // A locally fulfilled WebSearch side request returns a synthetic 200. It
    // must not be reported as model/provider/key health or latency.
    let localFulfillment = false;
    const bridgeOptions = {
      webSearch,
      onLocalFulfillment: () => {
        localFulfillment = true;
      },
    };
    const reportKey = ctx.reportKeyOutcome ?? reportApiKeyOutcome;
    const committed = () => res.headersSent || res.writableEnded || res.destroyed || req.aborted;
    let keySwapped = false;
    let keyQuota = false;
    const primaryFetch = withStaticKeyHandoff(fetchFn, {
      session, body, uid, sessionId, signal: ac.signal, committed,
      select: ctx.staticKeySelector, report: reportKey,
      onQuota: () => { keyQuota = true; },
      onSwitch: (poolMember, status) => {
        keySwapped = true;
        keyQuota = false;
        session = { ...session, poolMember };
        userLog.info("proxy_static_key_handoff", { provider: session.providerId, status });
      },
    });
    const roundTripFetch =
      session.transport === "gemini-go"
        ? createGeminiGoFetch(primaryFetch)
        : session.transport === "openai-chat-go"
          ? createOpenAIChatGoFetch(primaryFetch, bridgeOptions)
          : session.transport === "openai-responses-go"
            ? createOpenAIResponsesGoFetch(primaryFetch, bridgeOptions)
            : primaryFetch;
    let upstream = await observedFetch("primary", roundTripFetch, session.endpoint, fetchInit);
    let upstreamErrorPreview: string | null = null;
    if (upstream.status === 400) {
      try {
        upstreamErrorPreview = (await upstream.text()).slice(0, 500);
      } catch {
        upstreamErrorPreview = "";
      }
      if (!keySwapped && !ctx.noHistoryRewriteRetry && session.transport === undefined && isProviderBoundHistoryError(upstreamErrorPreview)) {
        const stripped = stripProviderBoundAssistantBlocks(upstreamMessages);
        if (stripped.blocksStripped > 0) {
          userLog.info("proxy_provider_bound_history_retry", {
            model: body.model,
            count: stripped.blocksStripped,
          });
          upstream = await observedFetch("history_rewrite", fetchFn, session.endpoint, {
            ...fetchInit,
            body: serializeUpstreamBody(stripped.messages),
          });
          upstreamErrorPreview = null;
        }
      }
    }
    // OCV5-482:主上游(如 OpenCode Go 周额度用尽 429)拒绝且路由声明了回落上游 → 尚未向客户端
    // 写任何字节，先把主 key 的结果交池策略(冷却;池恢复后自动回主上游)，本请求在回落上游重试一次。
    if (ctx.fallbackSession && !keySwapped && fetchAttempt === 1 && !ac.signal.aborted && !committed() &&
        (upstream.status === 429 || upstream.status === 402 || upstream.status >= 500) &&
        isSelfContainedRequest(body)) {
      const primaryPreview = upstreamErrorPreview ?? (await upstream.text().catch(() => "")).slice(0, 500);
      upstreamErrorPreview = primaryPreview;
      const fallback = await ctx.fallbackSession().catch((err: unknown) => {
        userLog.warn("proxy_static_fallback_prepare_failed", { err: errSummary(err) });
        return null;
      });
      if (fallback && (ac.signal.aborted || committed())) {
        fallback.zeroizeSecrets();
      } else if (fallback) {
        if (session.poolMember) {
          void reportKey(
            session.poolMember.memberId,
            classifyHttpOutcome(upstream.status, upstream.headers, new Date(), {
              quotaHint: keyQuota || /GoUsageLimitError|usage limit/i.test(primaryPreview),
            }),
          );
        }
        userLog.info("proxy_static_fallback", {
          model: body.model,
          provider: session.providerId,
          fallback: fallback.providerId,
          status: upstream.status,
          reason: "upstream_refused",
        });
        session.zeroizeSecrets();
        session = fallback;
        keyQuota = false;
        const fallbackHeaders = buildSafeUpstreamHeaders(req.headers);
        session.applyUpstreamAuth(fallbackHeaders, body, userLog);
        upstream = await observedFetch("declared_fallback", fetchFn, session.endpoint, {
          ...fetchInit,
          headers: fallbackHeaders,
          body: serializeUpstreamBody(session.sanitizeMessages(body.messages, body.model, userLog)),
          dispatcher: session.dispatcher,
        } as RequestInit & { dispatcher?: unknown });
        upstreamErrorPreview = null;
      }
    }
    if (upstream.status < 200 || upstream.status >= 300) {
      // 上游 4xx/5xx — body 只在内存中做协议分类。禁止把 provider 响应正文
      // 写进 journal/log：其中可能含请求片段或供应商内部细节。
      let preview = upstreamErrorPreview ?? "";
      if (upstreamErrorPreview === null) {
        try {
          preview = (await upstream.text()).slice(0, 500);
        } catch {
          /* ignore */
        }
      }
      // 上游 400 invalid_request_error = 客户端 body 损坏(典型:thinking
      // signature 不合法)。账号本身没问题,走 client_error 不扣健康分,
      // 防止 boss 自己客户端 bug 反复打到账号 cooldown。
      const isClientBadRequest =
        upstream.status === 400 && isAnthropicInvalidRequestError(preview);
      const isContextTooLong =
        isClientBadRequest && isAnthropicContextTooLongError(preview);
      const routeProvider = findRouteProviderForModel(body.model);
      const isQuotaExhausted =
        routeProvider?.id === "moonshot" &&
        isMoonshotBillingQuotaExhausted(upstream.status, preview);
      const upstreamClass = isClientBadRequest
        ? "INVALID_REQUEST"
        : upstream.status === 429
          ? "RATE_LIMITED"
          : upstream.status >= 500
            ? "UPSTREAM_UNAVAILABLE"
            : "UPSTREAM_REJECTED";
      const err = new Error(`upstream returned ${upstream.status} (${upstreamClass})`);
      // OCV5-424:把已分类结果挂到 err 上,finalize → scheduler.release 交共享 policy/decide
      // (429 按 Retry-After 冷却该号、配额窗口用尽按 reset 冷却、401 进 auth 冷却并自动探测)。
      // 订阅号仍不在同一请求内换号重试(见下方 429 透传说明)。
      const poolOutcome = isClientBadRequest
        ? ({ kind: "client_error", detail: "invalid_request" } as const)
        : classifyHttpOutcome(upstream.status, upstream.headers, new Date(), { quotaHint: isQuotaExhausted || keyQuota });
      attachPoolOutcome(err, poolOutcome);
      // API-key 池成员(无 claude_accounts 槽位,finalize 不经 scheduler.release)直接上报。
      if (session.poolMember) {
        void reportKey(session.poolMember.memberId, poolOutcome);
      }
      if (isClientBadRequest) {
        userLog.warn("proxy_upstream_invalid_request", {
          status: upstream.status,
          errorClass: upstreamClass,
        });
        await finalize.failClient(observed, err, "INVALID_REQUEST");
      } else {
        await finalize.fail(
          observed,
          err,
          upstreamClass === "RATE_LIMITED"
            ? "RATE_LIMITED"
            : upstreamClass === "UPSTREAM_UNAVAILABLE"
              ? "UPSTREAM_UNAVAILABLE"
              : "UPSTREAM_REJECTED",
        );
      }
      incrAnthropicProxySettle("aborted");
      if (isQuotaExhausted && routeProvider) {
        const retryAt = providerQuotaRetryAt(upstream.headers);
        try {
          await markProviderQuotaExhausted(routeProvider.id, retryAt);
          invalidateDegradedProvidersCache();
        } catch (quotaErr) {
          // Fail-soft:the current exact rejection remains non-retryable even
          // if PG is unavailable; a later request may re-establish durability.
          userLog.warn("provider_quota_block_persist_failed", {
            provider: routeProvider.id,
            err: errSummary(quotaErr),
          });
        }
        const retryMs = Math.max(1_000, retryAt.getTime() - Date.now());
        sendJsonError(
          res,
          400,
          "PROVIDER_QUOTA_EXHAUSTED",
          "Moonshot 当前订阅周期额度已用完,请改用其他模型;系统会自动检测恢复",
          requestId,
          { "Retry-After": String(Math.max(1, Math.ceil(retryMs / 1_000))) },
          { provider: routeProvider.id, retry_after_ms: retryMs },
        );
        return;
      }
      if (isContextTooLong) {
        sendJsonError(
          res,
          413,
          "PROMPT_TOO_LONG",
          "Prompt exceeds the model context window",
          requestId,
        );
        return;
      }
      if (isClientBadRequest) {
        sendJsonError(
          res,
          400,
          "INVALID_REQUEST",
          "The upstream provider rejected this request",
          requestId,
        );
        return;
      }
      // P3.2 健康信号:上游 5xx / 429(过载)算 provider 侧失败;4xx(含 400 客户端 body 损坏、
      // 内容策略拒绝)不归 provider 健康,避免误判(fire-and-forget,只静态 provider 记)。
      if (!isClientBadRequest && (upstream.status >= 500 || upstream.status === 429)) {
        recordProviderHealthSample(body.model, "upstream_5xx", session.providerId);
      }
      // 反封复盘 2026-08 — 上游 429 **透传为 429**(带 Retry-After),不再伪装成 502。
      //
      // 旧行为把 Anthropic 的 429 映射成 502 UPSTREAM_ERROR。容器内 CCB 不是订阅态
      // (用 oc-v3 容器身份 token,isClaudeAISubscriber()=false),对 5xx 会按
      // CLAUDE_CODE_MAX_RETRIES 重试(默认 10)——等于把"被限流"放大成"同一账号 +
      // 同一出口 IP 短时间反复撞 Anthropic",这正是号商/规避限额的封号特征。
      //
      // 透传真实 429 后:
      //   - 语义正确:客户端拿到标准 429 + Retry-After,按限流退避而非当故障狂重试。
      //   - 配合容器 CLAUDE_CODE_MAX_RETRIES 收紧(见 v3supervisor.ts),放大被封顶。
      //   - 账号健康分已由上面 finalize.fail(RATE_LIMITED) 扣减,连续失败自动进 cooldown,
      //     无需在此额外切号(切号 = 规避限额,反而增封号风险)。
      // Preserve valid seconds/HTTP-date headers; absent hints leave the gateway's
      // single retry owner on its exponential backoff with jitter.
      if (upstream.status === 429) {
        const upstreamRetryAfter = upstream.headers.get("retry-after");
        const retryAfterMs = parseRetryAfterMs(upstreamRetryAfter, new Date());
        sendJsonError(
          res,
          429,
          "UPSTREAM_RATE_LIMITED",
          "upstream rate limited; retry after the indicated delay",
          requestId,
          retryAfterMs === null || upstreamRetryAfter === null ? undefined : { "Retry-After": upstreamRetryAfter },
          retryAfterMs === null ? undefined : { retry_after_ms: retryAfterMs },
        );
        return;
      }
      sendJsonError(res, 502, "UPSTREAM_ERROR", `upstream returned ${upstream.status}`, requestId);
      return;
    }
    if (!upstream.body) {
      const err = new Error(`upstream ${upstream.status} but no body`);
      await finalize.fail(observed, err, "UPSTREAM_UNAVAILABLE");
      incrAnthropicProxySettle("aborted");
      recordProviderHealthSample(body.model, "upstream_5xx", session.providerId); // 2xx 却无 body = provider 返回畸形
      sendJsonError(res, 502, "UPSTREAM_NO_BODY", "upstream returned no body", requestId);
      return;
    }
    // A half-open quota probe is complete as soon as healthy 2xx headers and
    // a body arrive. Clear its durable block before exposing streaming bytes.
    if (!localFulfillment && quotaProbeProviderId) {
      try {
        await clearProviderQuotaBlock(quotaProbeProviderId);
        invalidateDegradedProvidersCache();
      } catch (quotaErr) {
        userLog.warn("provider_quota_block_clear_failed", {
          provider: quotaProbeProviderId,
          err: errSummary(quotaErr),
        });
      }
    }
    if (!localFulfillment && ctx.recordServedUpstream && session.providerId) {
      finalize.setUpstream?.({ provider: session.providerId, model: session.upstreamModel });
    }
    // OCV5-424:API-key 池成员拿到健康 2xx 头 → 成功上报(health 回升、退避级别归零)。
    // 本地搜索合成 200 没有碰过模型 key,不能拿来证明 provider 健康。
    if (!localFulfillment && session.poolMember) {
      void reportKey(session.poolMember.memberId, { kind: "success" });
    }
    // M9 配额可见性 — 从上游响应头抽 5h/7d utilization + reset,fire-and-forget
    // UPDATE accounts。30s 进程内 throttle + SQL WHERE + 全局 cap 32 三层防护,
    // 详见 quota.ts 文件头。maybeUpdateAccountQuota 内部已吞所有错,这里 .catch
    // 仅做最后兜底(理论不会触发),保留以防未来重构破坏内部 swallow 语义。
    // session.shouldUpdateQuotaFromResponse=false(DeepSeek)→ 整段跳过。
    if (!localFulfillment && session.shouldUpdateQuotaFromResponse && session.accountId !== null) {
      maybeUpdateAccountQuota(pgPool, session.accountId, upstream.headers).catch((err) => {
        userLog.warn("proxy_quota_update_failed", { err: errSummary(err) });
      });
    }
    // 写 SSE 响应头,开始 byte-pipe
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      [REQUEST_ID_HEADER]: requestId,
    });
    const result = await pipeStreamWithUsageCapture(
      upstream.body as ReadableStream<Uint8Array>,
      res,
      ac.signal,
    );
    // The pipe deliberately resolves with result.error rather than throwing.
    // This is the usual mid-stream refusal path, so the outer catch alone
    // cannot preserve the cause for CCB's subsequent non-streaming fallback.
    if (isBoxApiModel(body.model)
      && isBoxCliUpstreamRefusalCode((result.error as { code?: unknown } | null)?.code)) {
      ctx.onBoxRefusal?.((result.error as { code: string }).code);
    }
    userLog.info("proxy_stream_timing", { requestId, model: body.model, provider: session.providerId,
      firstByteMs: result.firstByteAtMs === null ? null : result.firstByteAtMs - fetchStartMs,
      firstTextMs: result.firstTextAtMs === null ? null : result.firstTextAtMs - fetchStartMs });
    observed = result.observation;
    const streamEndMs = Date.now();
    // A clean HTTP EOF can still be an incomplete M4 inference. Never turn
    // unknown usage into a cache miss or alter the billing observation.
    const m4 = !localFulfillment && usesM4StreamRecovery(body.model);
    const incompleteM4 = m4 && (result.error !== null || observed.kind !== "final" ||
      Number(observed.usage.output_tokens) === 0);
    if (m4) {
      const kind = incompleteM4 ? "incomplete" : "complete";
      const usage = observed.kind === "none" ? null : observed.usage;
      const read = usage ? Number(usage.cache_read_tokens) : null;
      const total = usage && read !== null
        ? Number(usage.input_tokens) + read + Number(usage.cache_write_tokens) : null;
      userLog.info("m4_prompt_usage", { requestId, kind, observed: observed.kind,
        streamRequested: body.stream === true, read, total });
      if (total !== null && read !== null) {
        // Sum both over the same bucket before dividing (not mean request %).
        observeDurableHistogram("m4_prompt_tokens", kind + "_read", [], read, streamEndMs);
        observeDurableHistogram("m4_prompt_tokens", kind + "_total", [], total, streamEndMs);
      } else {
        observeDurableHistogram("m4_prompt_tokens", "unknown", [], 0, streamEndMs);
      }
    }
    // 2I-2 metrics:TTFT 是 fetch 起到第一字节;stream duration 是 fetch 起到最后一字节。
    // 任意一项 < 0 / NaN 由 metrics observe 自动丢弃,无需在这里防御。
    // Synthetic local search responses carry no model TTFT/latency: keep them
    // out of the provider performance series.
    if (!localFulfillment) {
      if (result.firstByteAtMs !== null) {
        observeAnthropicProxyTtft(body.model, (result.firstByteAtMs - fetchStartMs) / 1000);
      }
      observeAnthropicProxyStreamDuration(body.model, (streamEndMs - fetchStartMs) / 1000);
      recordUpstreamPerformance(
        pgPool,
        (message, fields) => userLog.warn(message, fields),
        {
          requestId,
          userId: uid,
          model: body.model,
          ttftMs: result.firstByteAtMs === null ? null : result.firstByteAtMs - fetchStartMs,
          streamMs: streamEndMs - fetchStartMs,
          outcome: m4 && isClientAbort(result.error) ? "aborted"
            : result.error === null && !incompleteM4 ? "success" : "error",
        },
      );
    }
    // OCV5-328: an upstream that broke off mid-message must not read as a
    // finished response. Not after a client abort (nobody is listening) and
    // not once the terminal frames went out (the message is complete).
    if (result.error !== null && !isClientAbort(result.error) && observed.kind !== "final") {
      try {
        res.write(streamInterruptedSseFrame(requestId));
      } catch {
        /* downstream already gone */
      }
    }
    try {
      res.end();
    } catch {
      /* ignore */
    }
    // 中途断流(result.error != null)走 fail,但 observation 已捕获 partial 状态。
    // 客户端主动断流(req/res close → ac.abort → pipeStream 抛 ProxyAbortError /
    // fetch 抛 AbortError)不该扣账号健康分:走 failClient(client_error)。
    // 注意:不能看 ac.signal.aborted,res.end() 自身会触发 close → abort,
    // 那时 signal 已为 true,会把所有 mid-stream 错都误判成 client(Codex MAJOR)。
    let outcome: FinalizeOutcome;
    if (result.error !== null) {
      if (isBoxApiModel(body.model)) {
        const boxUpstreamRefusal = extractBoxUpstreamRefusal(result.error);
        if (boxUpstreamRefusal) ctx.onBoxRefusal?.(boxUpstreamRefusal);
      }
      if (isClientAbort(result.error)) {
        outcome = await finalize.failClient(observed, result.error, "CLIENT_ABORT");
        if (!localFulfillment)
          recordProviderHealthSample(body.model, "aborted", session.providerId); // 客户端断:judgement 排除,不算 provider 失败
      } else {
        outcome = await finalize.fail(observed, result.error, "STREAM_FAILED");
        if (!localFulfillment)
          recordProviderHealthSample(body.model, "partial", session.providerId); // 中途断流 = provider 侧失败
      }
    } else {
      outcome = await finalize.commit(observed);
      // 本地搜索合成 200 不代表模型上游健康。
      if (!localFulfillment)
        recordProviderHealthSample(body.model, incompleteM4 ? "partial" : "final", session.providerId);
    }
    // 把真实扣费的积分 + 扣费后余额推给该 uid 的前端 WS,前端会替换响应 meta
    // 行里 $0.xxxx(容器侧估算,口径不一致)为真实扣费积分。
    //
    // **只用 debitedCredits,不要用 finalCredits**:
    //   - billing_failed 路径(obs.kind='partial') ledger 根本没 debit,
    //     finalCredits 可能 > 0 但用户没被扣到 → debitedCredits=null → 跳过广播
    //   - clamp(余额不足)路径 finalCredits=标称,debitedCredits=实际扣款(<标称),
    //     必须发实际扣款值,否则用户面板看到的 meta 和左上角余额对不上
    //   - 23505 重入路径 debitedCredits=null → 跳过广播,前端靠 refreshBalance 兜底
    // Every newly committed usage row with a turn locator carries an exact
    // attribution amount. Zero is not "nothing": it joins waived/error usage
    // to the tape while contributing no credits. The pending locator was
    // already committed atomically with usage_records/ledger; this call folds
    // it immediately and bumps the live GoalState snapshot.
    const persistedUsageCredits =
      outcome.attributionCredits !== null && outcome.attributionCredits !== undefined
        ? outcome.attributionCredits
        : outcome.debitedCredits !== null && outcome.debitedCredits > 0n
          ? outcome.debitedCredits
          : null;
    if (outcome.state === "committed" && persistedUsageCredits !== null && appendCostCredits) {
      try {
        await appendCostCredits(
            requestId,
            uid.toString(),
            persistedUsageCredits.toString(),
            // agent session id(ccb getSessionId,= cost 帧 sessionId)→ park 进 pending.session_id,
            // 供 ccb 助手落库按 session 精确 drain(per-turn 精确,消除 by-user 跨会话归并)。
            sessionId,
            // delegate 子会话:父客户端会话 id(web-*)→ park 进 pending.parent_session_id,
            // 供队长助手行落库按父客户端会话精确归并(Fix A durable)。普通 chat 恒 null,
            // 走上面的 session_id / by-user drain,零影响。
            parentSessionId,
            // P2 债D — 委派目标 agent id → park 进 pending.delegate_agent_id,drain 时按 agent
            // 分组产出 usage.delegates[] 明细。普通 chat 恒 null(不进 delegates[])。
            delegateAgentId,
            turnKey,
            parentTurnKey,
        );
      } catch (err) {
        userLog.warn("proxy_persist_costcredits_failed", {
          err: errSummary(err),
          requestId,
        });
      }
    }
    if (
      outcome.state === "committed"
      && outcome.debitedCredits !== null
      && outcome.debitedCredits > 0n
    ) {
      // Broadcast — in-page fast-path. Stays fire-and-broadcast even
      //    when persistence fails (see comment above).
      if (broadcastToUser) {
        try {
          broadcastToUser(uid, {
            type: "outbound.cost_charged",
            requestId,
            // credits 用字符串序列化,保留 BigInt 精度,避免 JS Number 53bit 边界。
            // (虽然单笔不太可能上亿积分,但 balance_after 累计可能。)
            costCredits: outcome.debitedCredits.toString(),
            balanceAfter: outcome.balanceAfter === null
              ? null
              : outcome.balanceAfter.toString(),
            sessionId,
            // Fix B — delegate 成本的父客户端会话 id(web-*)。前端据此把 cost_charged
            // 精确路由到父会话(消 60s TTL / 多会话并发误算);普通 chat null → 回落启发式。
            parentSessionId,
          });
        } catch (err) {
          userLog.warn("proxy_broadcast_cost_failed", { err: errSummary(err) });
        }
      }
    }
    // settle 三态(2I-2 codex 审核结论:partial 必须基于 observed.kind 判断,
    // 不能因 pipeStream 抛错就直接归 aborted —— observation 捕获了部分 usage):
    //   final   = stream 正常结束 + message_stop event 给齐 usage
    //   partial = stream 中途断 / 仅看到 message_delta,有部分 usage
    //   aborted = stream 没看到任何 usage(最早期就断)
    if (observed.kind === "final") incrAnthropicProxySettle("final");
    else if (observed.kind === "partial") incrAnthropicProxySettle("partial");
    else incrAnthropicProxySettle("aborted");
  } catch (err) {
    const boxEgressNotConfigured = err instanceof BoxEgressNotConfiguredError
      || (err instanceof BoxTextFetchError
        && ["BOX_UID_PROXY_UNAVAILABLE", "BOX_UID_PROXY_INVALID"].includes(err.code));
    const continuationConflict = err instanceof BoxContinuationDecisionError
      || (err instanceof BoxDurableJournalError && isContinuationConflict(err.code));
    const boxCapacityHeld = isBoxApiModel(body.model)
      && ((err instanceof BoxDurableJournalError
        || err instanceof BoxTextFetchError) && err.code === "BOX_CAPACITY_HELD"
        || err instanceof BoxInvocationConflict
          && ["BOX_USER_CAPACITY_FULL", "BOX_ACCOUNT_CAPACITY_FULL",
            "BOX_SESSION_BUSY"].includes(err.code));
    // A generic refusal is not necessarily quota exhaustion. Remember its
    // typed cause before finalization, even after SSE headers were sent.
    const boxUpstreamRefusal = isBoxApiModel(body.model)
      ? extractBoxUpstreamRefusal(err) : null;
    if (boxUpstreamRefusal) ctx.onBoxRefusal?.(boxUpstreamRefusal);
    // 客户端断流(req/res close → ac.abort → fetch AbortError)走 client_error。
    // 仅按 err 形状判定,见 isClientAbort 注释。
    if (boxEgressNotConfigured || continuationConflict) {
      await finalize.failClient(observed, err, "INVALID_REQUEST");
    } else if (boxCapacityHeld) {
      await finalize.failClient(observed, err, "INVALID_REQUEST");
    } else if (isClientAbort(err)) {
      await finalize.failClient(observed, err, "CLIENT_ABORT");
      recordProviderHealthSample(body.model, "aborted", session.providerId); // 客户端断:judgement 排除
    } else {
      await finalize.fail(observed, err, "UPSTREAM_UNAVAILABLE");
      recordProviderHealthSample(body.model, "timeout", session.providerId); // fetch 抛错:超时/DNS/socket = provider 不可达
    }
    incrAnthropicProxySettle("aborted");
    recordUpstreamPerformance(
      pgPool,
      (message, fields) => userLog.warn(message, fields),
      {
        requestId,
        userId: uid,
        model: body.model,
        ttftMs: null,
        streamMs: null,
        outcome: boxEgressNotConfigured || continuationConflict || isClientAbort(err) ? "aborted" : "error",
      },
    );
    // 字节是否已 flush 决定怎么发错误
    if (!res.headersSent) {
      if (boxEgressNotConfigured) {
        sendJsonError(res, 409, "BOX_EGRESS_NOT_CONFIGURED",
          "BOX_EGRESS_NOT_CONFIGURED: model egress is not configured; contact administrator", requestId);
      } else if (continuationConflict) {
        const code = err instanceof BoxContinuationDecisionError || err instanceof BoxDurableJournalError
          ? err.code : "BOX_PREPARED_REJECT";
        sendJsonError(res, 409, code, "continuation not republished", requestId);
      } else if (boxCapacityHeld) {
        sendJsonError(res, 409, "BOX_CAPACITY_HELD", "Box slot busy", requestId);
      } else if (boxUpstreamRefusal) {
        sendBoxUpstreamRefusal(res, boxUpstreamRefusal, requestId);
      } else sendJsonError(res, 500, "INTERNAL", "internal error", requestId);
    } else {
      try {
        res.end();
      } catch {
        /* ignore */
      }
    }
  } finally {
    req.off("aborted", onRequestAbort);
    req.off("close", onRequestClose);
    res.off("close", onResponseClose);
    ac.abort();
    // session.zeroizeSecrets 内部 idempotent:即便 release 路径已经 zero 过也安全。
    // DeepSeek session 为 noop。
    session.zeroizeSecrets();
  }
}
