/**
 * Non-first-screen memory, auto-dream, context hygiene, archives, cron,
 * and skills CRUD/files/history REST implementations.
 * Loaded on demand via `memorySkillsApi` lazy proxies.
 */
import type {
  AuthSession,
  CronCreateInput,
  CronJob,
  CronRunRecord,
  WebhookCreateInput,
  WebhookItem,
  WebhookUpdateInput,
  SkillDetail,
  SkillFileResponse,
  SkillSummary,
  MemoryDocResponse,
  MemoryConflict,
  PutMemoryResult,
  MemoryIndexResponse,
  MemoryContextView,
  MemoryUsageDashboard,
  AutoDreamReportResponse,
  AutoDreamOptimizerState,
  ArchivedMemoryEntry,
  ArchivedSkillEntry,
  ContextHealthReport,
  ContextHygieneRunOptions,
  ContextHygieneRunRecord,
  MemoryFileContent,
  MemoryFileMeta,
  PutMemoryFileResult,
  CommunityTutorialCategory,
  CommunityTutorialDraft,
  SkillEvalsFile,
  TutorialKind,
  TutorialSnapshotDraft,
} from "../types";
import {
  callWithRefresh,
  assertAuthResponseCurrent,
  bearerHeaders,
  withReqId,
  ApiError,
  jsonOrThrow,
  fetchWithExecutionGuard,
  type RequestExecutionGuard,
} from "./http";
import { withCardBusinessApi } from "./cardBusinessLoader";

export type PausedMemoryMeta = MemoryFileMeta & {
  paused: true;
  version: string;
  expires?: string | null;
};
type MemoryDetail = MemoryFileContent & {
  file?: string;
  paused?: boolean;
  sourceSessionId?: string | null;
  sourceSessionVerified?: boolean;
};
export type MemoryPauseAction = "pause" | "resume" | "forget-paused";

export const memorySkillsLazyImpl = {
  // ── 容器内管理（记忆 / 定时任务 / 技能；经 commercial router 自动代理进用户容器） ──
  //
  // 这些 host 级路径对商业用户本会 403 BLOCKED，但命中 bridgeApiAllowlist 的
  // proxyFromCommercial 条目后由 router 注入 bridge nonce 转发到用户容器内 gateway
  // (127.0.0.1:18789，按 userId 隔离)。前端只需普通 Bearer fetch，无需特殊 header。
  // 容器未就绪时 router 会先 ensureContainerReady（可能冷启 ~40s），失败返 503/4503。

  /** 取用户画像文档（GET /api/agents/:id/memory/user）。
   *  用户画像 = 共享的 user.md,单文档纯 markdown;limit = 字符预算(后端权威,前端展示)；
   *  version = 乐观锁令牌,PUT 回传以检测并发写。核心记忆走 getMemoryIndex/文件子路由。 */
  getMemory: (a: AuthSession, agentId: string, target: "user") =>
    jsonOrThrow<MemoryDocResponse>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/agents/${encodeURIComponent(agentId)}/memory/${target}`, {
          credentials: "include",
          headers: bearerHeaders(t),
        }),
      ),
    ),

  /**
   * 写用户画像文档（PUT /api/agents/:id/memory/user）。核心记忆 PUT 已 410(改文件子路由)。
   * 带乐观锁 version：后端在 version 落后时返 409 `{ conflict }`（智能体在用户编辑期间改了画像）。
   * 409 不当作错误抛,解析 conflict 交回上层刷新基线；其余非 2xx 仍走统一 ApiError。
   */
  putMemory: async (
    a: AuthSession,
    agentId: string,
    target: "user",
    text: string,
    version?: string,
  ): Promise<PutMemoryResult> => {
    const res = await callWithRefresh(a, (t) =>
      fetchWithExecutionGuard(`/api/agents/${encodeURIComponent(agentId)}/memory/${target}`, {
        method: "PUT",
        credentials: "include",
        headers: bearerHeaders(t, true),
        body: JSON.stringify(version !== undefined ? { text, version } : { text }),
      }),
    );
    if (res.status === 409) {
      const body = (await res.json().catch(() => null)) as {
        conflict?: Partial<MemoryConflict>;
      } | null;
      assertAuthResponseCurrent(res);
      const c = body?.conflict;
      if (c && typeof c.text === "string") {
        return {
          ok: false,
          conflict: {
            text: c.text,
            version: String(c.version ?? ""),
            charCount: Number(c.charCount ?? 0),
            limit: Number(c.limit ?? 0),
          },
        };
      }
      // 非预期的 409（无 conflict 载荷）：按普通错误抛，保持统一错误信封。
      throw new ApiError({ status: 409, message: withReqId("记忆写入冲突", res), body });
    }
    const out = await jsonOrThrow<{
      ok: boolean;
      version: string;
      charCount?: number;
      limit?: number;
    }>(res);
    return { ok: true, version: out.version, charCount: out.charCount, limit: out.limit };
  },

  /** 取某 agent 的核心记忆索引 + 文件列表（GET /api/agents/:id/memory/memory）。
   *  memdir 范式:返回只读索引文本 + 每条记忆文件的元数据(name/description/type/mtime)。
   *  正文按需经 getMemoryFile 单取(渐进披露,不一次拉全部正文)。 */
  getMemoryIndex: (a: AuthSession, agentId: string) =>
    jsonOrThrow<MemoryIndexResponse & { pausedSupported?: boolean; personalRecallEnabled?: boolean }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/agents/${encodeURIComponent(agentId)}/memory/memory`, {
          credentials: "include",
          headers: bearerHeaders(t),
        }),
      ),
    ),

  setPersonalMemoryRecall: async (a: AuthSession, personalRecallEnabled: boolean) => {
    const data = await jsonOrThrow<{ ok: boolean; personalRecallEnabled: boolean }>(
      callWithRefresh(a, (t) => fetchWithExecutionGuard("/api/agents/main/memory/memory", {
        method: "PUT", credentials: "include", headers: bearerHeaders(t, true),
        body: JSON.stringify({ personalRecallEnabled }),
      })),
    );
    if (data.ok !== true || data.personalRecallEnabled !== personalRecallEnabled) {
      throw new Error("未能核对个人记忆设置");
    }
    return data.personalRecallEnabled;
  },

  /** 逐会话记忆使用统计（精确事件，不解析工具文本；days=1..90）。 */
  getMemoryUsage: (a: AuthSession, agentId: string, days = 30) =>
    jsonOrThrow<MemoryUsageDashboard>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(
          `/api/agents/${encodeURIComponent(agentId)}/memory/usage?days=${Math.max(1, Math.min(90, Math.floor(days)))}`,
          { credentials: "include", headers: bearerHeaders(t) },
        ),
      ),
    ),

  /** 智能体当前能用到的记忆来源（GET /api/agents/:id/memory/context；只读元信息，展开时才取）。 */
  getMemoryContext: (a: AuthSession, agentId: string) =>
    jsonOrThrow<MemoryContextView>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/agents/${encodeURIComponent(agentId)}/memory/context`, {
          credentials: "include",
          headers: bearerHeaders(t),
        }),
      ),
    ),

  /** Auto-Dream 最近一次梦境报告与当前进度；响应经过容器端严格白名单投影。 */
  getAutoDreamReport: (a: AuthSession, agentId: string) =>
    jsonOrThrow<AutoDreamReportResponse>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/agents/${encodeURIComponent(agentId)}/auto-dream-report`, {
          credentials: "include",
          headers: bearerHeaders(t),
        }),
      ),
    ),

  // Auto‑Dream 全面优化:前端调用方(管理中心「优化」分区 / 侧栏待确认计数)已下线(OCV5-360);
  // 方法保留以便回滚恢复,后端路由与状态文件未动。
  getAutoDreamOptimizer: (a: AuthSession, agentId: string) =>
    jsonOrThrow<AutoDreamOptimizerState>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/agents/${encodeURIComponent(agentId)}/auto-dream-optimizer`, {
          credentials: "include",
          headers: bearerHeaders(t),
        }),
      ),
    ),

  runAutoDreamOptimizer: (a: AuthSession, agentId: string) =>
    jsonOrThrow<AutoDreamOptimizerState>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/agents/${encodeURIComponent(agentId)}/auto-dream-optimizer`, {
          method: "POST",
          credentials: "include",
          headers: bearerHeaders(t, true),
          body: "{}",
        }),
      ),
    ),

  cancelAutoDreamOptimizer: (a: AuthSession, agentId: string) =>
    jsonOrThrow<AutoDreamOptimizerState>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/agents/${encodeURIComponent(agentId)}/auto-dream-optimizer/cancel`, {
          method: "POST",
          credentials: "include",
          headers: bearerHeaders(t, true),
          body: "{}",
        }),
      ),
    ),

  mutateAutoDreamProposal: (
    a: AuthSession,
    agentId: string,
    proposalId: string,
    action: "apply" | "dismiss",
  ) =>
    jsonOrThrow<AutoDreamOptimizerState>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(
          `/api/agents/${encodeURIComponent(agentId)}/auto-dream-optimizer/proposals/${proposalId}/${action}`,
          {
            method: "POST",
            credentials: "include",
            headers: bearerHeaders(t, true),
            body: "{}",
          },
        ),
      ),
    ),

  /** Paused records are never mixed into the active index. Reject older gateways ignoring view. */
  getPausedMemories: async (a: AuthSession, agentId: string) => {
    const data = await jsonOrThrow<{ kind: string; files: PausedMemoryMeta[] }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/agents/${encodeURIComponent(agentId)}/memory/memory?view=paused`, {
          credentials: "include", headers: bearerHeaders(t),
        }),
      ),
    );
    if (data.kind !== "paused" || !Array.isArray(data.files)
      || data.files.some((f) => f?.paused !== true || !f.file || !f.version)) {
      throw new Error("未能核对已暂停的记忆");
    }
    return data.files;
  },

  /** 只对当前查看的版本执行状态操作，旧服务会因版本前缀不匹配拒绝普通写入。 */
  changeMemoryPause: async (
    a: AuthSession, agentId: string, file: string, action: MemoryPauseAction, version: string,
  ) => {
    if (!version) throw new Error("请先重新打开记忆");
    const result = await jsonOrThrow<{ ok: boolean; file: string; paused: boolean; removed?: boolean }>(
      callWithRefresh(a, (t) => fetchWithExecutionGuard(
        `/api/agents/${encodeURIComponent(agentId)}/memory/files/${encodeURIComponent(file)}`,
        { method: "PUT", credentials: "include", headers: bearerHeaders(t, true),
          body: JSON.stringify({ action, version: `state:${version}` }) },
      )),
    );
    if (result.ok !== true || result.file !== file || (action === "forget-paused"
      ? result.removed !== true : result.paused !== (action === "pause"))) {
      throw new Error("未能核对记忆状态");
    }
  },

  /** 取单个记忆文件正文（GET /api/agents/:id/memory/files/:file）。version=乐观锁令牌。 */
  getMemoryFile: async (a: AuthSession, agentId: string, file: string, view?: "paused") => {
    const data = await jsonOrThrow<MemoryDetail>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(
          `/api/agents/${encodeURIComponent(agentId)}/memory/files/${encodeURIComponent(file)}${view ? "?view=paused" : ""}`,
          { credentials: "include", headers: bearerHeaders(t) },
        ),
      ),
    );
    if ((data.file != null && data.file !== file) || (view
      ? data.paused !== true || data.file !== file || !data.version
      : data.paused === true)) throw new Error("记忆状态已变化");
    return data;
  },

  /**
   * 写单个记忆文件（PUT /api/agents/:id/memory/files/:file，body `{ content, version? }`）。
   * 新建传 version=undefined(不做版本校验)；编辑带 version 做乐观锁。version 落后 → 409
   * `{ conflict:{ content|current|text, version } }`(文件已被别处修改):不当错误抛,交回上层
   * 刷新基线并保留用户未保存文本。其余非 2xx 走统一 ApiError。
   */
  putMemoryFile: async (
    a: AuthSession,
    agentId: string,
    file: string,
    content: string,
    version?: string,
  ): Promise<PutMemoryFileResult> => {
    const res = await callWithRefresh(a, (t) =>
      fetchWithExecutionGuard(`/api/agents/${encodeURIComponent(agentId)}/memory/files/${encodeURIComponent(file)}`, {
        method: "PUT",
        credentials: "include",
        headers: bearerHeaders(t, true),
        body: JSON.stringify(version !== undefined ? { content, version } : { content }),
      }),
    );
    if (res.status === 409) {
      const body = (await res.json().catch(() => null)) as {
        conflict?: { content?: string; current?: string; text?: string; version?: unknown };
      } | null;
      assertAuthResponseCurrent(res);
      const c = body?.conflict;
      // 存储层 conflict 用 `current`,路由若对齐 user 用 `text`,一律兼容取正文。
      const latest = c ? (c.content ?? c.current ?? c.text) : undefined;
      if (c && typeof latest === "string") {
        return { ok: false, conflict: { content: latest, version: String(c.version ?? "") } };
      }
      throw new ApiError({ status: 409, message: withReqId("记忆文件写入冲突", res), body });
    }
    const out = await jsonOrThrow<{ ok: boolean; version: string }>(res);
    return { ok: true, version: out.version };
  },

  /** 删除单个记忆文件（DELETE /api/agents/:id/memory/files/:file）。返回是否删除成功。 */
  deleteMemoryFile: async (a: AuthSession, agentId: string, file: string): Promise<boolean> => {
    const out = await jsonOrThrow<{ ok?: boolean; deleted?: boolean }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(
          `/api/agents/${encodeURIComponent(agentId)}/memory/files/${encodeURIComponent(file)}`,
          { method: "DELETE", credentials: "include", headers: bearerHeaders(t) },
        ),
      ),
    );
    return out.deleted ?? out.ok ?? true;
  },

  /**
   * 批量永久删除核心记忆文件（POST /api/agents/:id/memory/files/batch-delete）。
   * 滚动升级或旧网关/代理未开放 batch-delete 时（403/404/405）自动回落逐条 DELETE。
   */
  batchDeleteMemoryFiles: async (
    a: AuthSession,
    agentId: string,
    files: string[],
  ): Promise<{ deleted: string[]; failed: Array<{ file: string; error: string }> }> => {
    const res = await callWithRefresh(a, (t) =>
      fetchWithExecutionGuard(
        `/api/agents/${encodeURIComponent(agentId)}/memory/files/batch-delete`,
        {
          method: "POST",
          credentials: "include",
          headers: bearerHeaders(t, true),
          body: JSON.stringify({ files }),
        },
      ),
    );
    if (res.status === 403 || res.status === 404 || res.status === 405) {
      assertAuthResponseCurrent(res);
      const deleted: string[] = [];
      const failed: Array<{ file: string; error: string }> = [];
      for (const file of files) {
        try {
          await memorySkillsLazyImpl.deleteMemoryFile(a, agentId, file);
          deleted.push(file);
        } catch (err) {
          failed.push({
            file,
            error: err instanceof Error ? err.message : "delete failed",
          });
        }
      }
      return { deleted, failed };
    }
    const out = await jsonOrThrow<{
      ok?: boolean;
      deleted?: string[];
      failed?: Array<{ file: string; error: string }>;
    }>(res);
    return {
      deleted: Array.isArray(out.deleted) ? out.deleted : [],
      failed: Array.isArray(out.failed) ? out.failed : [],
    };
  },

  // ── OCV5-840: 上下文健康体检、确定性清理与可逆归档箱 ────────────────────────

  /** 常驻上下文健康体检报告（GET /api/agents/:id/context-health[?scope=memory]）。 */
  getContextHealth: (a: AuthSession, agentId: string, opts?: { scope?: "memory" | "all" }) => {
    const qs = opts?.scope === "memory" ? "?scope=memory" : "";
    return jsonOrThrow<ContextHealthReport>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/agents/${encodeURIComponent(agentId)}/context-health${qs}`, {
          credentials: "include",
          headers: bearerHeaders(t),
        }),
      ),
    );
  },

  /**
   * 立即执行一次确定性上下文体检/安全归档清理（POST /api/agents/:id/context-hygiene/run）。
   * 支持 `pruneSkillHistoryNames` / `pruneArchivalIds` 精确选择集，避免误删未勾选项。
   */
  runContextHygiene: (a: AuthSession, agentId: string, options: ContextHygieneRunOptions = {}) => {
    const body: ContextHygieneRunOptions = {
      ...options,
      ...(options.pruneSkillHistoryNames !== undefined
        ? { pruneSkillHistoryNames: options.pruneSkillHistoryNames }
        : {}),
      ...(options.pruneArchivalIds !== undefined
        ? { pruneArchivalIds: options.pruneArchivalIds }
        : {}),
    };
    return jsonOrThrow<{ ok: boolean; run: ContextHygieneRunRecord }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/agents/${encodeURIComponent(agentId)}/context-hygiene/run`, {
          method: "POST",
          credentials: "include",
          headers: bearerHeaders(t, true),
          body: JSON.stringify(body),
        }),
      ),
    );
  },

  /** 最近上下文清理回执列表（GET /api/agents/:id/context-hygiene/history）。 */
  getContextHygieneHistory: (a: AuthSession, agentId: string, limit = 10) =>
    jsonOrThrow<{ runs: ContextHygieneRunRecord[] }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(
          `/api/agents/${encodeURIComponent(agentId)}/context-hygiene/history?limit=${Math.max(1, Math.min(50, Math.floor(limit)))}`,
          { credentials: "include", headers: bearerHeaders(t) },
        ),
      ),
    ),

  /** 列出核心记忆归档箱（GET /api/agents/:id/memory/archive）。 */
  listArchivedMemories: (a: AuthSession, agentId: string) =>
    jsonOrThrow<{ items: ArchivedMemoryEntry[] }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/agents/${encodeURIComponent(agentId)}/memory/archive`, {
          credentials: "include",
          headers: bearerHeaders(t),
        }),
      ),
    ),

  /** 批量安全归档核心记忆文件（POST /api/agents/:id/memory/archive）。 */
  archiveMemoryFiles: (a: AuthSession, agentId: string, files: string[], reason?: string) =>
    jsonOrThrow<{ ok: boolean; batchId: string; archived: ArchivedMemoryEntry[]; skipped: unknown[]; bytesSaved: number }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/agents/${encodeURIComponent(agentId)}/memory/archive`, {
          method: "POST",
          credentials: "include",
          headers: bearerHeaders(t, true),
          body: JSON.stringify({ files, ...(reason ? { reason } : {}) }),
        }),
      ),
    ),

  /** 一键还原归档核心记忆（支持单条 id 或整批 batchId；POST /api/agents/:id/memory/archive/restore）。 */
  restoreArchivedMemories: (a: AuthSession, agentId: string, opts: { id?: string; batchId?: string }) =>
    jsonOrThrow<{
      ok: boolean;
      restored: ArchivedMemoryEntry[];
      skipped: unknown[];
      preservedEditedFiles?: string[];
    }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/agents/${encodeURIComponent(agentId)}/memory/archive/restore`, {
          method: "POST",
          credentials: "include",
          headers: bearerHeaders(t, true),
          body: JSON.stringify(opts),
        }),
      ),
    ),

  /** 列出技能归档箱（GET /api/skills/archive）。 */
  listArchivedSkills: (a: AuthSession) =>
    jsonOrThrow<{ items: ArchivedSkillEntry[] }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard("/api/skills/archive", { credentials: "include", headers: bearerHeaders(t) }),
      ),
    ),

  /** 将指定用户技能移入可逆归档箱（POST /api/skills/:name/archive）。 */
  archiveSkill: (a: AuthSession, name: string, reason?: string) =>
    jsonOrThrow<{ ok: boolean; batchId: string; entry?: ArchivedSkillEntry; skippedReason?: string }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/skills/${encodeURIComponent(name)}/archive`, {
          method: "POST",
          credentials: "include",
          headers: bearerHeaders(t, true),
          body: JSON.stringify(reason ? { reason } : {}),
        }),
      ),
    ),

  /** 一键还原归档技能（支持单条 id/name 或整批 batchId；POST /api/skills/archive/restore）。 */
  restoreArchivedSkills: (a: AuthSession, opts: { id?: string; name?: string; batchId?: string }) =>
    jsonOrThrow<{
      ok: boolean;
      restored: ArchivedSkillEntry[];
      skipped: unknown[];
      preservedEditedFiles?: string[];
    }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard("/api/skills/archive/restore", {
          method: "POST",
          credentials: "include",
          headers: bearerHeaders(t, true),
          body: JSON.stringify(opts),
        }),
      ),
    ),

  /** 定时任务列表（GET /api/cron）。 */
  listCron: (a: AuthSession, q?: { boardProjectId?: string }) => {
    const qs = q?.boardProjectId ? `?boardProjectId=${encodeURIComponent(q.boardProjectId)}` : "";
    return jsonOrThrow<{ jobs: CronJob[] }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/cron${qs}`, { credentials: "include", headers: bearerHeaders(t) }),
      ),
    ).then((b) => b.jobs || []);
  },

  /** 可用送达通道（GET /api/cron/channels）。失败由调用方回退写死三项。 */
  listCronChannels: (a: AuthSession) =>
    jsonOrThrow<{ channels: Array<{ value: string; available: boolean }> }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard("/api/cron/channels", { credentials: "include", headers: bearerHeaders(t) }),
      ),
    ).then((b) => b.channels || []),

  /** 新建定时任务（POST /api/cron）。 */
  createCron: (a: AuthSession, body: CronCreateInput & { sourceSessionKey?: string; model?: string; effort?: string }) =>
    jsonOrThrow<{ ok: boolean; job?: CronJob }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard("/api/cron", {
          method: "POST",
          credentials: "include",
          headers: bearerHeaders(t, true),
          body: JSON.stringify(body),
        }),
      ),
    ),

  /** 改定时任务（PUT /api/cron/:id，如 {enabled}）。 */
  updateCron: (a: AuthSession, id: string, patch: Record<string, unknown>) =>
    jsonOrThrow<{ ok: boolean }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/cron/${encodeURIComponent(id)}`, {
          method: "PUT",
          credentials: "include",
          headers: bearerHeaders(t, true),
          body: JSON.stringify(patch),
        }),
      ),
    ),

  /** 删除定时任务（DELETE /api/cron/:id）。 */
  deleteCron: (a: AuthSession, id: string) =>
    jsonOrThrow<{ ok: boolean }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/cron/${encodeURIComponent(id)}`, {
          method: "DELETE",
          credentials: "include",
          headers: bearerHeaders(t),
        }),
      ),
    ),

  /** 立即试跑定时任务（POST /api/cron/:id/run）。 */
  runCronNow: (a: AuthSession, id: string) =>
    jsonOrThrow<{ ok: boolean; run: CronRunRecord }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/cron/${encodeURIComponent(id)}/run`, {
          method: "POST",
          credentials: "include",
          headers: bearerHeaders(t, true),
          body: "{}",
        }),
      ),
    ),

  /** 查询定时任务历史执行记录（GET /api/cron/:id/runs）。 */
  listCronRuns: (a: AuthSession, id: string, limit = 20): Promise<CronRunRecord[]> => {
    const qs = `?limit=${encodeURIComponent(String(limit))}`;
    return jsonOrThrow<{ runs?: CronRunRecord[] }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/cron/${encodeURIComponent(id)}/runs${qs}`, {
          credentials: "include",
          headers: bearerHeaders(t),
        }),
      ),
    ).then((b) => b.runs ?? []);
  },

  /** Webhook 触发器列表（GET /api/webhooks）。 */
  listWebhooks: (a: AuthSession): Promise<WebhookItem[]> =>
    jsonOrThrow<{ webhooks?: WebhookItem[] }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard("/api/webhooks", {
          credentials: "include",
          headers: bearerHeaders(t),
        }),
      ),
    ).then((b) => b.webhooks ?? []),

  /** 新建 Webhook 触发器（POST /api/webhooks）。 */
  createWebhook: (a: AuthSession, body: WebhookCreateInput): Promise<WebhookItem> =>
    jsonOrThrow<{ ok?: boolean; webhook: WebhookItem }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard("/api/webhooks", {
          method: "POST",
          credentials: "include",
          headers: bearerHeaders(t, true),
          body: JSON.stringify(body),
        }),
      ),
    ).then((b) => b.webhook),

  /** 更新 Webhook 触发器（PUT /api/webhooks/:id）。 */
  updateWebhook: (a: AuthSession, id: string, body: WebhookUpdateInput): Promise<WebhookItem> =>
    jsonOrThrow<{ ok?: boolean; webhook: WebhookItem }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/webhooks/${encodeURIComponent(id)}`, {
          method: "PUT",
          credentials: "include",
          headers: bearerHeaders(t, true),
          body: JSON.stringify(body),
        }),
      ),
    ).then((b) => b.webhook),

  /** 删除 Webhook 触发器（DELETE /api/webhooks/:id）。 */
  deleteWebhook: (a: AuthSession, id: string): Promise<void> =>
    jsonOrThrow<{ ok?: boolean }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/webhooks/${encodeURIComponent(id)}`, {
          method: "DELETE",
          credentials: "include",
          headers: bearerHeaders(t),
        }),
      ),
    ).then(() => undefined),

  /** 发送测试事件到指定 Webhook 触发器（POST /api/webhooks/:id/test）。 */
  testWebhook: (
    a: AuthSession,
    id: string,
    payload?: unknown,
  ): Promise<{ ok: boolean; webhook?: WebhookItem }> =>
    jsonOrThrow<{ ok: boolean; webhook?: WebhookItem }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/webhooks/${encodeURIComponent(id)}/test`, {
          method: "POST",
          credentials: "include",
          headers: bearerHeaders(t, true),
          body: JSON.stringify(payload !== undefined ? { payload } : {}),
        }),
      ),
    ),

  /** 技能列表（GET /api/skills）。 */
  listSkills: (a: AuthSession) =>
    jsonOrThrow<{ skills: SkillSummary[] }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard("/api/skills", { credentials: "include", headers: bearerHeaders(t) }),
      ),
    ).then((b) => b.skills || []),

  /** 技能详情（GET /api/skills/:name）。 */
  getSkill: (a: AuthSession, name: string) =>
    jsonOrThrow<{ skill: SkillDetail }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/skills/${encodeURIComponent(name)}`, {
          credentials: "include",
          headers: bearerHeaders(t),
        }),
      ),
    ).then((b) => b.skill),

  /** 删除技能（DELETE /api/skills/:name）。 */
  deleteSkill: (a: AuthSession, name: string) =>
    jsonOrThrow<{ ok: boolean }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/skills/${encodeURIComponent(name)}`, {
          method: "DELETE",
          credentials: "include",
          headers: bearerHeaders(t),
        }),
      ),
    ),

  /** 更新技能(描述/正文/标签;PUT /api/skills/:name,旧版自动入 history)。 */
  updateSkill: (
    a: AuthSession,
    name: string,
    body: { description?: string; body?: string; tags?: string[]; agentIds?: string[] },
  ) =>
    jsonOrThrow<{ ok: boolean }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/skills/${encodeURIComponent(name)}`, {
          method: "PUT",
          credentials: "include",
          headers: bearerHeaders(t, true),
          body: JSON.stringify(body),
        }),
      ),
    ),

  /** 新建技能，同名已存在时服务端拒绝（PUT body createOnly，412 → ApiError.status 412）。 */
  createSkill: (a: AuthSession, name: string, body: { description?: string; body?: string; tags?: string[] }) =>
    jsonOrThrow<{ ok: boolean }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/skills/${encodeURIComponent(name)}`, {
          method: "PUT",
          credentials: "include",
          headers: bearerHeaders(t, true),
          body: JSON.stringify({ ...body, createOnly: true }),
        }),
      ),
    ),

  /** 读技能目录内单个文件（GET /api/skills/:name?file=<rel>）。 */
  getSkillFile: (a: AuthSession, name: string, path: string) =>
    jsonOrThrow<SkillFileResponse>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/skills/${encodeURIComponent(name)}?file=${encodeURIComponent(path)}`, {
          credentials: "include",
          headers: bearerHeaders(t),
        }),
      ),
    ),

  /** 写技能辅助文件（PUT /api/skills/:name/files;references/assets/evals/scripts）。 */
  putSkillFile: (a: AuthSession, name: string, path: string, content: string) =>
    jsonOrThrow<{ ok: boolean }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/skills/${encodeURIComponent(name)}/files`, {
          method: "PUT",
          credentials: "include",
          headers: bearerHeaders(t, true),
          body: JSON.stringify({ path, content }),
        }),
      ),
    ),

  /** 删技能辅助文件。 */
  deleteSkillFile: (a: AuthSession, name: string, path: string) =>
    jsonOrThrow<{ ok: boolean }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/skills/${encodeURIComponent(name)}/files?path=${encodeURIComponent(path)}`, {
          method: "DELETE",
          credentials: "include",
          headers: bearerHeaders(t),
        }),
      ),
    ),

  /** 技能版本历史（GET /api/skills/:name/history;快照覆盖 SKILL.md 正文）。 */
  getSkillHistory: (a: AuthSession, name: string) =>
    jsonOrThrow<{ history: Array<{ version: string; timestamp: string }>; writable: boolean }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/skills/${encodeURIComponent(name)}/history`, {
          credentials: "include",
          headers: bearerHeaders(t),
        }),
      ),
    ),

  /** 恢复历史版本（POST /api/skills/:name/restore;以新版本号写回,可再回滚）。 */
  restoreSkillVersion: (a: AuthSession, name: string, version: string) =>
    jsonOrThrow<{ ok: boolean }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/skills/${encodeURIComponent(name)}/restore`, {
          method: "POST",
          credentials: "include",
          headers: bearerHeaders(t, true),
          body: JSON.stringify({ version }),
        }),
      ),
    ),

  getSkillEvals: (a: AuthSession, name: string) =>
    withCardBusinessApi(a, undefined, (client) => client.getSkillEvals(a, name)),
  putSkillEvals: (a: AuthSession, name: string, evals: SkillEvalsFile) => {
    const frozen = structuredClone(evals);
    return withCardBusinessApi(a, undefined, (client) => client.putSkillEvals(a, name, frozen));
  },
  startSkillEvalRun: (a: AuthSession, name: string, body?: { mode?: "baseline" | "draft"; trainRunId?: string }) => {
    const frozen = body ? { ...body } : undefined;
    return withCardBusinessApi(a, undefined, (client) => client.startSkillEvalRun(a, name, frozen));
  },
  getSkillEvalRun: (a: AuthSession, runId: string) =>
    withCardBusinessApi(a, undefined, (client) => client.getSkillEvalRun(a, runId)),
  generateSkillEvals: (a: AuthSession, name: string) =>
    withCardBusinessApi(a, undefined, (client) => client.generateSkillEvals(a, name)),
  getSkillEvalGen: (a: AuthSession, runId: string) =>
    withCardBusinessApi(a, undefined, (client) => client.getSkillEvalGen(a, runId)),
  getReleaseJob: (a: AuthSession, id: string) =>
    withCardBusinessApi(a, undefined, (client) => client.getReleaseJob(a, id)),
  startSkillTrain: (a: AuthSession, name: string, body?: { focus?: string; autoEval?: boolean }) => {
    const frozen = body ? { ...body } : undefined;
    return withCardBusinessApi(a, undefined, (client) => client.startSkillTrain(a, name, frozen));
  },
  listSkillTrainRuns: (a: AuthSession) =>
    withCardBusinessApi(a, undefined, (client) => client.listSkillTrainRuns(a)),
  getSkillTrainRun: (a: AuthSession, runId: string) =>
    withCardBusinessApi(a, undefined, (client) => client.getSkillTrainRun(a, runId)),
  discardSkillTrainRun: (a: AuthSession, runId: string) =>
    withCardBusinessApi(a, undefined, (client) => client.discardSkillTrainRun(a, runId)),
  listSkillDrafts: (a: AuthSession, runId: string) =>
    withCardBusinessApi(a, undefined, (client) => client.listSkillDrafts(a, runId)),
  getSkillDraft: (a: AuthSession, runId: string, name: string) =>
    withCardBusinessApi(a, undefined, (client) => client.getSkillDraft(a, runId, name)),
  commentSkillDraft: (a: AuthSession, runId: string, name: string, comment: string) =>
    withCardBusinessApi(a, undefined, (client) => client.commentSkillDraft(a, runId, name, comment)),
  mergeSkillTrainRun: (a: AuthSession, runId: string, name?: string) =>
    withCardBusinessApi(a, undefined, (client) => client.mergeSkillTrainRun(a, runId, name)),
  listCommunityTutorials: (opts?: {
    cursor?: string | null;
    query?: string;
    category?: CommunityTutorialCategory | null;
    limit?: number;
    kind?: TutorialKind | null;
  }) => {
    const frozen = opts ? { ...opts } : undefined;
    return import("./cardBusinessApi").then((m) => m.cardBusinessApi.listCommunityTutorials(frozen));
  },
  getCommunityTutorial: (id: string) =>
    import("./cardBusinessApi").then((m) => m.cardBusinessApi.getCommunityTutorial(id)),
  submitCommunityTutorial: (a: AuthSession, draft: CommunityTutorialDraft, guard?: RequestExecutionGuard) => {
    const frozen = { ...draft };
    return withCardBusinessApi(a, guard, (client) => client.submitCommunityTutorial(a, frozen, guard));
  },
  submitTutorialSnapshot: (a: AuthSession, draft: TutorialSnapshotDraft) => {
    const frozen = { ...draft, selectedArtifacts: draft.selectedArtifacts.map((item) => ({ ...item })) };
    return withCardBusinessApi(a, undefined, (client) => client.submitTutorialSnapshot(a, frozen));
  },
  listMyCommunityTutorials: (a: AuthSession, cursor?: string | null) =>
    withCardBusinessApi(a, undefined, (client) => client.listMyCommunityTutorials(a, cursor)),
  precheckCommunityTutorial: (a: AuthSession, draft: CommunityTutorialDraft, guard?: RequestExecutionGuard) => {
    const frozen = { ...draft };
    return withCardBusinessApi(a, guard, (client) => client.precheckCommunityTutorial(a, frozen, guard));
  },
  getMyCommunityTutorial: (a: AuthSession, id: string, guard?: RequestExecutionGuard) =>
    withCardBusinessApi(a, guard, (client) => client.getMyCommunityTutorial(a, id, guard)),
  uploadTutorialImage: (a: AuthSession, file: Blob, guard?: RequestExecutionGuard) =>
    withCardBusinessApi(a, guard, (client) => client.uploadTutorialImage(a, file, guard)),
  fetchTutorialImage: async (a: AuthSession, sha256: string): Promise<Blob> =>
    withCardBusinessApi(a, undefined, (client) => client.fetchTutorialImage(a, sha256)),
  reviseCommunityTutorial: (a: AuthSession, id: string, draft: CommunityTutorialDraft) => {
    const frozen = { ...draft };
    return withCardBusinessApi(a, undefined, (client) => client.reviseCommunityTutorial(a, id, frozen));
  },
  withdrawCommunityTutorial: (a: AuthSession, id: string) =>
    withCardBusinessApi(a, undefined, (client) => client.withdrawCommunityTutorial(a, id)),
};
