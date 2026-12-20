/**
 * Non-first-screen settings / usage / API keys / QQ binding / feedback /
 * container preview / desktop enroll REST implementations.
 * Loaded on demand via `createLazyApiDomain` so these endpoints stay out of
 * the first-screen static closure.
 */
import type { ContainerPreviewViewport } from "@openclaude/protocol/containerPreview";
import type { ModelSwitchCostQuote, ModelSwitchCostRequest } from "@openclaude/protocol/browser";
import type { GoalStateSnapshot } from "@openclaude/protocol/goalState";
import type {
  AgentCancelResult,
  AgentOpenResult,
  AgentStatus,
  ApiKeyPatch,
  ApiKeySummary,
  ApiKeyUsageReport,
  AuthSession,
  CreateApiKeyInput,
  CreatedApiKey,
  DeveloperApiModelsResponse,
  RegisterResult,
  SessionArchivePage,
  SessionBatchInput,
  SessionBatchResult,
  SessionSearchResponse,
  SessionTimelinePage,
  TapeRecordPayload,
  UsageQuery,
  UsageReport,
  UsageReportWindow,
  UsageResponse,
} from "../types";
import type {
  ChangelogResponse,
  ContainerPreviewTicketResponse,
  FeedbackSubmitInput,
  FeedbackSubmitResult,
  QqBindingStart,
  QqBindingStatus,
  RatingNudgeState,
  ResponseRatingInput,
  ResponseRatingNudgeInput,
  SessionRatingSnapshot,
  SessionRatingsMap,
} from "../api";
import { getExactDeferredPayload } from "./exactDeferredPayload";
import {
  ApiError,
  bearerHeaders,
  callWithRefresh,
  fetchWithExecutionGuard,
  jsonOrThrow,
  sleep,
} from "./http";

function fetchAgentStatusForPoll(a: AuthSession): Promise<AgentStatus> {
  return jsonOrThrow<{
    runtime_ready: boolean;
    ondemand?: boolean;
    subscription: {
      id: string;
      plan: string;
      status: string;
      start_at: string;
      end_at: string;
      auto_renew: boolean;
      last_renewed_at: string | null;
    } | null;
    container: {
      id: string;
      subscription_id: string | null;
      docker_id: string | null;
      docker_name: string | null;
      image: string | null;
      status: string;
      last_started_at: string | null;
      last_stopped_at: string | null;
      volume_gc_at: string | null;
      last_error: string | null;
    } | null;
  }>(
    callWithRefresh(a, (t) =>
      fetchWithExecutionGuard("/api/agent/status", {
        credentials: "include",
        headers: bearerHeaders(t),
      }),
    ),
  ).then((b) => ({
    runtimeReady: b.runtime_ready,
    ondemand: Boolean(b.ondemand),
    subscription: b.subscription
      ? {
          id: b.subscription.id,
          plan: b.subscription.plan,
          status: b.subscription.status,
          startAt: b.subscription.start_at,
          endAt: b.subscription.end_at,
          autoRenew: b.subscription.auto_renew,
          lastRenewedAt: b.subscription.last_renewed_at,
        }
      : null,
    container: b.container
      ? {
          id: b.container.id,
          subscriptionId: b.container.subscription_id,
          dockerId: b.container.docker_id,
          dockerName: b.container.docker_name,
          image: b.container.image,
          status: b.container.status,
          lastStartedAt: b.container.last_started_at,
          lastStoppedAt: b.container.last_stopped_at,
          volumeGcAt: b.container.volume_gc_at,
          lastError: b.container.last_error,
        }
      : null,
  }));
}

/** /api/me/api-keys 线上形状（snake_case）；list / PATCH 共用。 */
type ApiKeyWire = {
  id: string;
  label: string;
  key_prefix: string;
  created_at: string;
  last_used_at: string | null;
  disabled_at?: string | null;
  credit_limit?: string | null;
  spent_credits?: string;
  expires_at?: string | null;
  allowed_models?: string[] | null;
  rpm_limit?: number | null;
};

function apiKeyFromWire(k: ApiKeyWire): ApiKeySummary {
  return {
    id: k.id,
    label: k.label,
    keyPrefix: k.key_prefix,
    createdAt: k.created_at,
    lastUsedAt: k.last_used_at,
    disabledAt: k.disabled_at ?? null,
    creditLimit: k.credit_limit ?? null,
    spentCredits: k.spent_credits ?? "0",
    expiresAt: k.expires_at ?? null,
    allowedModels: Array.isArray(k.allowed_models) ? k.allowed_models : null,
    rpmLimit: typeof k.rpm_limit === "number" ? k.rpm_limit : null,
  };
}

export const secondaryAccountApiImpl = {
  getQqBinding: (a: AuthSession) =>
    jsonOrThrow<QqBindingStatus>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard("/api/me/qq-binding", {
          credentials: "include",
          headers: bearerHeaders(t),
        }),
      ),
    ),

  startQqBinding: (a: AuthSession) =>
    jsonOrThrow<QqBindingStart>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard("/api/me/qq-binding/start", {
          method: "POST",
          credentials: "include",
          headers: bearerHeaders(t, true),
          body: "{}",
        }),
      ),
    ),

  deleteQqBinding: (a: AuthSession) =>
    jsonOrThrow<{ ok: boolean; unbound: boolean }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard("/api/me/qq-binding", {
          method: "DELETE",
          credentials: "include",
          headers: bearerHeaders(t),
        }),
      ),
    ),

  submitFeedback: (a: AuthSession, input: FeedbackSubmitInput): Promise<FeedbackSubmitResult> =>
    jsonOrThrow<FeedbackSubmitResult>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard("/api/feedback", {
          method: "POST",
          credentials: "include",
          headers: bearerHeaders(t, true),
          body: JSON.stringify(
            input.category !== "response"
              ? {
                  category: input.category,
                  description: input.description,
                  ...(input.version ? { version: input.version } : {}),
                  ...(input.requestId ? { request_id: input.requestId } : {}),
                  ...(input.sessionId ? { session_id: input.sessionId } : {}),
                  meta: {
                    source: "settings",
                    ...(input.meta.locale ? { locale: input.meta.locale } : {}),
                    ...(input.meta.timezone ? { timezone: input.meta.timezone } : {}),
                  },
                }
              : {
                  category: "response",
                  description: input.description,
                  ...(input.requestId ? { request_id: input.requestId } : {}),
                  ...(input.sessionId ? { session_id: input.sessionId } : {}),
                  meta: {
                    source: "message",
                    message_id: input.meta.messageId,
                    role: input.meta.role,
                    ...(input.meta.errorCode ? { error_code: input.meta.errorCode } : {}),
                    ...(input.meta.reason ? { reason: input.meta.reason } : {}),
                    ...(input.meta.responseExcerpt
                      ? { response_excerpt: input.meta.responseExcerpt }
                      : {}),
                  },
                },
          ),
        }),
      ),
    ),

  /**
   * 用量统计（GET /api/me/usage，Bearer）。summary + 分页 sessions（offset）+
   * keyset ledger（before）+ savings。**所有大数字段为字符串，勿数值化。**
   * 抛 ApiError（含 400 INVALID_USAGE_QUERY）—— 调用方自行兜底，不再吞成 null。
   */
  getUsage: (a: AuthSession, q?: UsageQuery): Promise<UsageResponse> => {
    const qs = new URLSearchParams();
    if (q?.sessionsLimit != null) qs.set("sessions_limit", String(q.sessionsLimit));
    if (q?.sessionsOffset != null) qs.set("sessions_offset", String(q.sessionsOffset));
    if (q?.ledgerLimit != null) qs.set("ledger_limit", String(q.ledgerLimit));
    if (q?.ledgerBefore) qs.set("ledger_before", q.ledgerBefore);
    if (q?.boardProjectId) qs.set("boardProjectId", q.boardProjectId);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return jsonOrThrow<UsageResponse>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/me/usage${suffix}`, {
          credentials: "include",
          headers: bearerHeaders(t),
        }),
      ),
    );
  },

  /**
   * 用量报表（GET /api/me/usage/report，Bearer，图表化窗口口径）。summary + 趋势 +
   * 按模型 + 账本（收支趋势 / 支出构成），window 默认由后端取 7d。trend 已补零升序。
   * **所有数字字段为字符串大数，勿数值化后当权威。** 抛 ApiError 由调用方兜底。
   */
  getMyUsageReport: (
    a: AuthSession,
    window: UsageReportWindow,
    q?: { boardProjectId?: string },
  ): Promise<UsageReport> => {
    const qs = new URLSearchParams({ window });
    if (q?.boardProjectId) qs.set("boardProjectId", q.boardProjectId);
    return jsonOrThrow<UsageReport>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/me/usage/report?${qs.toString()}`, {
          credentials: "include",
          headers: bearerHeaders(t),
        }),
      ),
    );
  },

  // ── API Keys（个人版默认对全体登录用户开放；商业版按服务端开关控制） ─────────

  /** 列出我的 API key（GET /api/me/api-keys，Bearer）。不含明文。 */
  listApiKeys: (a: AuthSession): Promise<ApiKeySummary[]> =>
    jsonOrThrow<{ keys: ApiKeyWire[] }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard("/api/me/api-keys", {
          credentials: "include",
          headers: bearerHeaders(t),
        }),
      ),
    ).then((b) => b.keys.map(apiKeyFromWire)),

  /** 列出开发者 API 可用模型与端点元数据（GET /api/me/api-keys/models，Bearer）。 */
  listDeveloperApiModels: (a: AuthSession): Promise<DeveloperApiModelsResponse> =>
    jsonOrThrow<DeveloperApiModelsResponse>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard("/api/me/api-keys/models", {
          credentials: "include",
          headers: bearerHeaders(t),
        }),
      ),
    ),

  /**
   * 改名 / 临时禁用 / 单 key 积分上限 / 过期时间 / 模型白名单 / RPM 限流（PATCH /api/me/api-keys/:id，Bearer）。
   * 400 INVALID_LABEL / INVALID_LIMIT / INVALID_BODY，404 不存在或非本人，经 ApiError 抛。
   */
  updateApiKey: (a: AuthSession, id: string, patch: ApiKeyPatch): Promise<ApiKeySummary> => {
    const body: Record<string, unknown> = {};
    if (patch.label !== undefined) body.label = patch.label;
    if (patch.disabled !== undefined) body.disabled = patch.disabled;
    if (patch.creditLimit !== undefined) body.credit_limit = patch.creditLimit;
    if (patch.expiresAt !== undefined) body.expires_at = patch.expiresAt;
    if (patch.allowedModels !== undefined) body.allowed_models = patch.allowedModels;
    if (patch.rpmLimit !== undefined) body.rpm_limit = patch.rpmLimit;
    return jsonOrThrow<ApiKeyWire>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/me/api-keys/${encodeURIComponent(id)}`, {
          method: "PATCH",
          credentials: "include",
          headers: bearerHeaders(t, true),
          body: JSON.stringify(body),
        }),
      ),
    ).then(apiKeyFromWire);
  },

  /**
   * 0277：经 API key 的消耗报表（GET /api/me/api-keys/usage，Bearer）。
   * summary + 趋势 + 按 key + 按模型 + 最近明细；keyId 可选钉单 key。
   * **所有数字字段为字符串大数。**
   */
  getApiKeyUsage: (
    a: AuthSession,
    window: UsageReportWindow,
    keyId?: string | null,
  ): Promise<ApiKeyUsageReport> => {
    const qs = new URLSearchParams({ window });
    if (keyId) qs.set("key_id", keyId);
    return jsonOrThrow<ApiKeyUsageReport>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/me/api-keys/usage?${qs.toString()}`, {
          credentials: "include",
          headers: bearerHeaders(t),
        }),
      ),
    );
  },

  /**
   * 新建 API key（POST /api/me/api-keys，201，Bearer）。返完整明文 plaintext **仅一次**，
   * 必须立即引导用户复制保存；后端永远无法重新生成。支持可选限制参数（保留 2 参数兼容调用）。
   */
  createApiKey: (
    a: AuthSession,
    label: string,
    opts?: CreateApiKeyInput,
  ): Promise<CreatedApiKey> => {
    const body: Record<string, unknown> = { label };
    if (opts?.creditLimit !== undefined) body.credit_limit = opts.creditLimit;
    if (opts?.expiresAt !== undefined) body.expires_at = opts.expiresAt;
    if (opts?.allowedModels !== undefined) body.allowed_models = opts.allowedModels;
    if (opts?.rpmLimit !== undefined) body.rpm_limit = opts.rpmLimit;
    return jsonOrThrow<ApiKeyWire & { plaintext: string }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard("/api/me/api-keys", {
          method: "POST",
          credentials: "include",
          headers: bearerHeaders(t, true),
          body: JSON.stringify(body),
        }),
      ),
    ).then((b) => ({
      ...apiKeyFromWire(b),
      plaintext: b.plaintext,
    }));
  },

  /**
   * 撤销 API key（DELETE /api/me/api-keys/:id，Bearer）。软撤销，幂等。
   * 不存在 / 已撤销 / 非本人一律 404（不暴露存在性），经 ApiError 抛。
   */
  deleteApiKey: (a: AuthSession, id: string): Promise<void> =>
    jsonOrThrow<{ ok: true }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/me/api-keys/${encodeURIComponent(id)}`, {
          method: "DELETE",
          credentials: "include",
          headers: bearerHeaders(t),
        }),
      ),
    ).then(() => undefined),

  /** Mint a 30-second, single-use ticket for a container-local Chromium preview. */
  createContainerPreviewTicket: (
    a: AuthSession,
    url: string,
    viewport: ContainerPreviewViewport,
    options?: { direct?: boolean; resumeOnly?: true },
  ): Promise<ContainerPreviewTicketResponse> =>
    jsonOrThrow<ContainerPreviewTicketResponse>(
      callWithRefresh(a, (token) =>
        fetchWithExecutionGuard("/api/container-preview/ticket", {
          method: "POST",
          credentials: "include",
          headers: bearerHeaders(token, true),
          body: JSON.stringify({ url, viewport, ...options }),
        }),
      ),
    ),

  heartbeatContainerPreview: (a: AuthSession, sessionId: string): Promise<void> =>
    jsonOrThrow<{ ok: true }>(
      callWithRefresh(a, (token) =>
        fetchWithExecutionGuard("/api/container-preview/heartbeat", {
          method: "POST",
          credentials: "include",
          headers: bearerHeaders(token, true),
          body: JSON.stringify({ sessionId }),
        }),
      ),
    ).then(() => undefined),

  revokeContainerPreview: (a: AuthSession, sessionId: string): Promise<void> =>
    jsonOrThrow<{ ok: true }>(
      callWithRefresh(a, (token) =>
        fetchWithExecutionGuard("/api/container-preview/revoke", {
          method: "POST",
          credentials: "include",
          headers: bearerHeaders(token, true),
          body: JSON.stringify({ sessionId }),
          keepalive: true,
        }),
      ),
    ).then(() => undefined),

  /**
   * 确认桌面 enrollment（POST /api/desktop/enroll/confirm，Bearer）。
   * 成功 200 `{enrollment_id, code, deep_link}`；sim 平台 `deep_link` 为 null。
   * `code` 只用于服务端拼深链，本 helper **不**把 code 交给调用方，以免误渲染。
   * 失败经 ApiError 抛（401 / 403 DESKTOP_NOT_ENTITLED / 409 DEVICE_LIMIT|ENROLL_INVALID / 404 / 429）。
   */
  confirmDesktopEnroll: (
    a: AuthSession,
    enrollmentId: string,
  ): Promise<{ enrollmentId: string; deepLink: string | null }> =>
    jsonOrThrow<{ enrollment_id: string; code?: string; deep_link?: string | null }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard("/api/desktop/enroll/confirm", {
          method: "POST",
          credentials: "include",
          headers: bearerHeaders(t, true),
          body: JSON.stringify({ enrollment_id: enrollmentId }),
        }),
      ),
    ).then((b) => ({
      enrollmentId: b.enrollment_id,
      deepLink: typeof b.deep_link === "string" && b.deep_link ? b.deep_link : null,
    })),

  register(input: {
    email: string;
    password: string;
    turnstileToken?: string;
    displayName?: string;
    termsVersion?: string;
  }): Promise<RegisterResult> {
    return jsonOrThrow<{ user_id: string; verify_email_sent: boolean }>(
      fetchWithExecutionGuard("/api/auth/register", {
        method: "POST",
        credentials: "include",
        headers: { Accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify({
          email: input.email,
          password: input.password,
          ...(input.turnstileToken ? { turnstile_token: input.turnstileToken } : {}),
          ...(input.displayName ? { display_name: input.displayName } : {}),
          ...(input.termsVersion ? { terms_version: input.termsVersion } : {}),
        }),
      }),
    ).then((b) => ({ userId: b.user_id, verifyEmailSent: b.verify_email_sent }));
  },

  resendVerification(email: string): Promise<{ accepted: boolean; emailSent: boolean }> {
    return jsonOrThrow<{ accepted: boolean; email_sent?: boolean }>(
      fetchWithExecutionGuard("/api/auth/resend-verification", {
        method: "POST",
        headers: { Accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify({ email }),
      }),
    ).then((b) => ({ accepted: b.accepted, emailSent: b.email_sent !== false }));
  },

  checkVerification(email: string): Promise<{ verified: boolean }> {
    return jsonOrThrow<{ verified: boolean }>(
      fetchWithExecutionGuard(`/api/auth/check-verification?email=${encodeURIComponent(email)}`, {
        headers: { Accept: "application/json" },
      }),
    );
  },

  requestPasswordReset(email: string, turnstileToken?: string): Promise<{ accepted: boolean }> {
    return jsonOrThrow<{ accepted: boolean }>(
      fetchWithExecutionGuard("/api/auth/request-password-reset", {
        method: "POST",
        credentials: "include",
        headers: { Accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify({
          email,
          ...(turnstileToken ? { turnstile_token: turnstileToken } : {}),
        }),
      }),
    );
  },

  confirmPasswordReset(
    token: string,
    newPassword: string,
  ): Promise<{ userId: string; revokedRefreshTokens: number }> {
    return jsonOrThrow<{ user_id: string; revoked_refresh_tokens: number }>(
      fetchWithExecutionGuard("/api/auth/confirm-password-reset", {
        method: "POST",
        credentials: "include",
        headers: { Accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify({ token, new_password: newPassword }),
      }),
    ).then((b) => ({ userId: b.user_id, revokedRefreshTokens: b.revoked_refresh_tokens }));
  },

  openAgent: (a: AuthSession): Promise<AgentOpenResult> =>
    jsonOrThrow<{
      subscription_id: string;
      container_id: string;
      status: string;
      start_at: string;
      end_at: string;
      balance_after: string;
      ledger_id: string;
      docker_name: string;
      workspace_volume: string;
      home_volume: string;
    }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard("/api/agent/open", {
          method: "POST",
          credentials: "include",
          headers: bearerHeaders(t),
        }),
      ),
    ).then((b) => ({
      subscriptionId: b.subscription_id,
      containerId: b.container_id,
      status: b.status,
      startAt: b.start_at,
      endAt: b.end_at,
      balanceAfter: b.balance_after,
      ledgerId: b.ledger_id,
      dockerName: b.docker_name,
      workspaceVolume: b.workspace_volume,
      homeVolume: b.home_volume,
    })),

  agentCancel: (a: AuthSession): Promise<AgentCancelResult> =>
    jsonOrThrow<{
      subscription_id: string;
      end_at: string;
      auto_renew: false;
      was_auto_renew: boolean;
    }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard("/api/agent/cancel", {
          method: "POST",
          credentials: "include",
          headers: bearerHeaders(t),
        }),
      ),
    ).then((b) => ({
      subscriptionId: b.subscription_id,
      endAt: b.end_at,
      autoRenew: false as const,
      wasAutoRenew: b.was_auto_renew,
    })),

  searchSessions: (
    a: AuthSession,
    q: string,
    opts?: {
      limit?: number;
      includeArchived?: boolean;
      signal?: AbortSignal;
      projectId?: string | null;
    },
  ): Promise<SessionSearchResponse> => {
    const params = new URLSearchParams();
    params.set("q", q);
    params.set("limit", String(opts?.limit ?? 30));
    params.set("includeArchived", opts?.includeArchived ? "1" : "0");
    if (opts && "projectId" in opts) {
      params.set(
        "projectId",
        opts.projectId === null || opts.projectId === undefined ? "none" : opts.projectId,
      );
    }
    return jsonOrThrow<SessionSearchResponse>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/sessions/search?${params.toString()}`, {
          credentials: "include",
          headers: bearerHeaders(t),
          signal: opts?.signal,
        }),
      ),
    ).then((b) => ({ results: Array.isArray(b.results) ? b.results : [] }));
  },

  batchSessions: (a: AuthSession, body: SessionBatchInput): Promise<SessionBatchResult> =>
    jsonOrThrow<SessionBatchResult>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard("/api/sessions/batch", {
          method: "POST",
          credentials: "include",
          headers: bearerHeaders(t, true),
          body: JSON.stringify(body),
        }),
      ),
    ),

  markAllSessionsRead: (a: AuthSession): Promise<{ ok: true; updated: number }> =>
    jsonOrThrow<{ ok: true; updated: number }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard("/api/sessions/read-all", {
          method: "POST",
          credentials: "include",
          headers: bearerHeaders(t, true),
        }),
      ),
    ),

  getLiveFramePayload: (
    a: AuthSession,
    id: string,
    ref: { recordId?: string; sha256?: string },
  ): Promise<{ source: "live" | "tape"; payload: unknown; sha256?: string }> => {
    const params = new URLSearchParams();
    if (ref.recordId) params.set("recordId", ref.recordId);
    if (ref.sha256) params.set("sha256", ref.sha256);
    return jsonOrThrow(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(
          `/api/sessions/${encodeURIComponent(id)}/live-frames/payload?${params.toString()}`,
          {
            credentials: "include",
            headers: bearerHeaders(t),
          },
        ),
      ),
    );
  },

  getSessionGoal: (a: AuthSession, id: string): Promise<GoalStateSnapshot | null> =>
    jsonOrThrow<{ goal: GoalStateSnapshot | null }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/session-goals/${encodeURIComponent(id)}`, {
          credentials: "include",
          headers: bearerHeaders(t),
        }),
      ),
    ).then((body) => body.goal),

  setSessionGoal: (
    a: AuthSession,
    id: string,
    input: {
      objective: string;
      tokenBudget: number | null;
      creditBudget: string | null;
      expectedStateRevision: number;
    },
  ): Promise<GoalStateSnapshot> =>
    jsonOrThrow<{ goal: GoalStateSnapshot }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/session-goals/${encodeURIComponent(id)}`, {
          method: "PUT",
          credentials: "include",
          headers: bearerHeaders(t, true),
          body: JSON.stringify(input),
        }),
      ),
    ).then((body) => body.goal),

  transitionSessionGoal: (
    a: AuthSession,
    id: string,
    action: "pause" | "resume" | "complete" | "clear",
    expectedStateRevision: number,
  ): Promise<GoalStateSnapshot | null> =>
    jsonOrThrow<{ goal: GoalStateSnapshot | null }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/session-goals/${encodeURIComponent(id)}/${action}`, {
          method: "POST",
          credentials: "include",
          headers: bearerHeaders(t, true),
          body: JSON.stringify({ expectedStateRevision }),
        }),
      ),
    ).then((body) => body.goal),

  getSessionArchive: (
    a: AuthSession,
    id: string,
    beforeSeq = 0,
    limit = 100,
  ): Promise<SessionArchivePage> => {
    const params = new URLSearchParams();
    if (beforeSeq > 0) params.set("before", String(beforeSeq));
    if (limit > 0) params.set("limit", String(limit));
    const qs = params.toString();
    return jsonOrThrow<SessionArchivePage>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(
          `/api/sessions/${encodeURIComponent(id)}/archive${qs ? `?${qs}` : ""}`,
          {
            credentials: "include",
            headers: bearerHeaders(t),
          },
        ),
      ),
    );
  },

  getSessionTimelinePage: (
    a: AuthSession,
    id: string,
    cursor: string,
    limit = 100,
  ): Promise<SessionTimelinePage> => {
    const params = new URLSearchParams({ cursor });
    if (limit > 0) params.set("limit", String(limit));
    return jsonOrThrow<SessionTimelinePage>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/sessions/${encodeURIComponent(id)}/timeline?${params}`, {
          credentials: "include",
          headers: bearerHeaders(t),
        }),
      ),
    );
  },

  submitResponseRating: (a: AuthSession, input: ResponseRatingInput): Promise<void> =>
    jsonOrThrow<{ ok: true }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard("/api/response-rating", {
          method: "POST",
          credentials: "include",
          headers: bearerHeaders(t, true),
          body: JSON.stringify(input),
        }),
      ),
    ).then(() => undefined),

  submitResponseRatingNudge: (
    a: AuthSession,
    input: ResponseRatingNudgeInput,
  ): Promise<{ state: RatingNudgeState; newlyExposed: boolean }> =>
    jsonOrThrow<{ ok: true; state: RatingNudgeState; newlyExposed: boolean }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard("/api/response-rating", {
          method: "POST",
          credentials: "include",
          headers: bearerHeaders(t, true),
          body: JSON.stringify(input),
        }),
      ),
    ).then((body) => ({ state: body.state, newlyExposed: body.newlyExposed })),

  getSessionRatings: (a: AuthSession, sessionId: string): Promise<SessionRatingSnapshot> =>
    jsonOrThrow<{ ratings?: SessionRatingsMap; nudges?: Record<string, RatingNudgeState> }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/response-rating?sessionId=${encodeURIComponent(sessionId)}`, {
          credentials: "include",
          headers: bearerHeaders(t),
        }),
      ),
    ).then((b) => ({ ratings: b.ratings || {}, nudges: b.nudges || {} })),

  async pollAgentReady(
    a: AuthSession,
    opts?: { intervalMs?: number; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<AgentStatus> {
    const intervalMs = opts?.intervalMs ?? 2000;
    const timeoutMs = opts?.timeoutMs ?? 120_000;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (opts?.signal?.aborted) throw new DOMException("aborted", "AbortError");
      const status = await fetchAgentStatusForPoll(a);
      const cs = status.container?.status;
      if (cs === "running") return status;
      if (cs === "error") {
        throw new ApiError({
          status: 503,
          code: "CONTAINER_ERROR",
          message: status.container?.lastError || "容器开机失败，请稍后重试或联系支持。",
        });
      }
      if (Date.now() + intervalMs >= deadline) {
        throw new ApiError({
          status: 504,
          code: "PROVISION_TIMEOUT",
          message: "容器开机超时，请稍后重试。",
        });
      }
      await sleep(intervalMs, opts?.signal);
    }
  },

  putCollaborationConfig: (
    a: AuthSession,
    body: {
      sessionId?: string;
      mode: "solo" | "advisor" | "team" | "swarm";
      advisorModel?: string | null;
      expectedRev?: number;
      asDefault?: boolean;
    },
  ) =>
    jsonOrThrow<{
      rev: number;
      defaultMode: "solo" | "advisor" | "team" | "swarm";
      defaultAdvisorModel: string | null;
      session: {
        mode: "solo" | "advisor" | "team" | "swarm";
        advisorModel: string | null;
        configVersion: string;
        source: "session" | "default";
      };
      advisorModels?: Array<{ id: string; label: string; engine: string }>;
      advisorUnavailableReason?: string;
      advisorConsultParents?: string[];
      advisorConsultParentReason?: string;
      advisorConsultAllowed?: boolean;
      parentEngine?: string;
    }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard("/api/collaboration-config", {
          method: "PUT",
          credentials: "include",
          headers: bearerHeaders(t, true),
          body: JSON.stringify(body),
        }),
      ),
    ),

  patchSessionModel: (
    a: AuthSession,
    id: string,
    modelId: string,
  ): Promise<{ ok: true; updatedAt: number }> =>
    jsonOrThrow<{ ok: true; updatedAt: number }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/sessions/${encodeURIComponent(id)}`, {
          method: "PATCH",
          credentials: "include",
          headers: bearerHeaders(t, true),
          body: JSON.stringify({ modelId }),
        }),
      ),
    ),

  deleteSession: (a: AuthSession, id: string): Promise<void> =>
    jsonOrThrow<{ ok: true }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/sessions/${encodeURIComponent(id)}`, {
          method: "DELETE",
          credentials: "include",
          headers: bearerHeaders(t),
        }),
      ),
    ).then(() => undefined),

  getMediaCapabilities: (a: AuthSession): Promise<{ available?: boolean }> =>
    jsonOrThrow<{ available?: boolean }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard("/api/media-generation/capabilities", {
          credentials: "include",
          headers: bearerHeaders(t),
        }),
      ),
    ),

  getAgentStatus: fetchAgentStatusForPoll,

  getTapeRecordPayload: (
    a: AuthSession,
    id: string,
    tapeId: string,
    recordOrdinal: number,
    signal?: AbortSignal,
  ): Promise<TapeRecordPayload> =>
    getExactDeferredPayload(
      a,
      `/api/sessions/${encodeURIComponent(id)}/tape/${encodeURIComponent(tapeId)}/records/${recordOrdinal}/payload`,
      signal,
    ),

  getUserMessagePayload: (
    a: AuthSession,
    id: string,
    messageId: string,
    signal?: AbortSignal,
  ): Promise<TapeRecordPayload> =>
    getExactDeferredPayload(
      a,
      `/api/sessions/${encodeURIComponent(id)}/messages/${encodeURIComponent(messageId)}/payload`,
      signal,
    ),

  getChangelog: (signal?: AbortSignal): Promise<ChangelogResponse> =>
    jsonOrThrow<ChangelogResponse>(
      fetch("/api/public/changelog", {
        headers: { Accept: "application/json" },
        cache: "no-cache",
        signal,
      }),
    ),

  async modelSwitchCost(
    auth: AuthSession,
    input: ModelSwitchCostRequest,
    proof?: { consent?: string; quoteToken?: string },
  ): Promise<ModelSwitchCostQuote> {
    const ac = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        ac.abort();
        reject(
          new ApiError({
            status: 503,
            code: "MODEL_SWITCH_UNAVAILABLE",
            message: "费用确认暂不可用，请重试",
          }),
        );
      }, 5_000);
    });
    const work = jsonOrThrow<ModelSwitchCostQuote>(
      callWithRefresh(auth, (token) =>
        fetchWithExecutionGuard(
          `/api/me/sessions/${encodeURIComponent(input.sessionId)}/model-switch-estimate`,
          {
            method: "POST",
            credentials: "include",
            signal: ac.signal,
            headers: { ...bearerHeaders(token), "content-type": "application/json" },
            body: JSON.stringify({ ...input, ...proof }),
          },
        ),
      ),
    );
    void work.catch(() => {});
    try {
      return await Promise.race([work, timeout]);
    } catch (err) {
      if (ac.signal.aborted) {
        throw new ApiError({
          status: 503,
          code: "MODEL_SWITCH_UNAVAILABLE",
          message: "费用确认暂不可用，请重试",
        });
      }
      throw err;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  },
};
