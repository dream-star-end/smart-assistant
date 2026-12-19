import { basename } from "node:path";
import {
  AGENTS,
  MODELS,
  RICH_MESSAGES,
  SESSION_ROWS,
  USER,
  collabFixtureDoc,
} from "./fixtureData.ts";
import {
  type CollabFixtureState,
  FIXED_NOW,
  type FixtureResponse,
  PREVIEW_VIEWPORT,
  type SentSessionRecord,
  errorJson,
  json,
} from "./types.ts";

// 协作配置（/api/collaboration-config）：按 gateway handleCollaborationConfig 的响应形状回放，
// 会话级 mode 由 PUT 落地、GET 读回；状态挂在本场景的 sentSessions 上，场景之间互不串。
const COLLAB_FIXTURE_STATE = new WeakMap<object, CollabFixtureState>();

export function handleCoreFixtureRoute(
  method: string,
  url: URL,
  request: any,
  imagePng: Buffer,
  sentSessions: Map<string, SentSessionRecord>,
): FixtureResponse | null {
  const path = url.pathname;
  if (method === "POST" && path === "/api/auth/refresh")
    return json({
      access_token: "tutorial-access-token",
      access_exp: 4102444800,
      remember: true,
    });
  if (method === "GET" && path === "/api/public/config")
    return json({
      turnstile_site_key: "",
      turnstile_bypass: true,
      require_email_verified: false,
      feature_remote_ssh: false,
      feature_image2: true,
      feature_session_goals: true,
      allow_registration: true,
    });
  if (method === "GET" && path === "/api/public/models") return json(MODELS);
  if (path === "/api/collaboration-config") {
    let state = COLLAB_FIXTURE_STATE.get(sentSessions);
    if (!state) {
      state = { rev: 1, sessions: new Map() };
      COLLAB_FIXTURE_STATE.set(sentSessions, state);
    }
    if (method === "GET")
      return json(
        collabFixtureDoc(state, url.searchParams.get("sessionId") ?? undefined),
      );
    if (method === "PUT") {
      const body = JSON.parse(request.postData() || "{}");
      if (!["solo", "advisor", "team"].includes(body.mode))
        return errorJson(400, "BAD_REQUEST", "mode must be solo|advisor|team");
      const sessionId =
        typeof body.sessionId === "string" ? body.sessionId : undefined;
      if (sessionId)
        state.sessions.set(sessionId, {
          mode: body.mode,
          advisorModel:
            body.mode === "advisor" ? (body.advisorModel ?? null) : null,
        });
      state.rev += 1;
      return json(collabFixtureDoc(state, sessionId));
    }
  }
  if (method === "POST" && path === "/api/response-rating")
    return json({ ok: true });
  if (method === "GET" && /^\/api\/sessions\/[^/]+\/inflight-delegates$/.test(path))
    return json({ items: [] });
  if (method === "GET" && /^\/api\/sessions\/[^/]+\/live-frames$/.test(path))
    return json({ frames: [], nextCursor: null, hasMore: false });
  if (method === "PATCH" && /^\/api\/sessions\/[^/]+$/.test(path))
    return json({ ok: true });
  if (method === "GET" && path === "/api/me")
    return json({ user: USER, lane: null });
  if (path === "/api/me/preferences" && method === "GET")
    return json({
      prefs: {
        theme: "light",
        default_model: "gpt-5.6-sol",
        default_effort: "medium",
        notify_email: true,
        notify_telegram: false,
        auto_dream_enabled: true,
      },
      features: {
        auto_dream: {
          eligible: true,
          available: true,
          enabled: true,
          effective: true,
          minimum_plan_code: "max",
          min_interval_hours: 24,
          min_new_sessions: 5,
        },
      },
    });
  if (path === "/api/me/preferences" && method === "PATCH")
    return json({
      prefs: {
        theme: "dark",
        default_model: "gpt-5.6-sol",
        default_effort: "medium",
        notify_email: true,
        notify_telegram: false,
        auto_dream_enabled: true,
      },
      features: {
        auto_dream: {
          eligible: true,
          available: true,
          enabled: true,
          effective: true,
          minimum_plan_code: "max",
          min_interval_hours: 24,
          min_new_sessions: 5,
        },
      },
    });
  if (method === "GET" && path === "/api/agent/status")
    return json({
      runtime_ready: true,
      ondemand: true,
      subscription: null,
      container: {
        id: "tutorial-container",
        subscription_id: null,
        docker_id: "tutorial-docker",
        docker_name: "tutorial-runtime",
        image: "tutorial-image",
        status: "running",
        last_started_at: FIXED_NOW,
        last_stopped_at: null,
        volume_gc_at: null,
        last_error: null,
      },
    });
  if (method === "GET" && path === "/api/sessions/list")
    return json({ sessions: SESSION_ROWS });
  if (method === "GET" && /^\/api\/sessions\/[^/]+$/.test(path)) {
    const id = basename(path);
    const sent = sentSessions.get(id);
    const messages =
      sent?.messages ??
      (id === "session-quarterly-report"
        ? RICH_MESSAGES
        : id === "session-preview-review"
          ? [
              {
                id: `${id}-u`,
                role: "user",
                text: "请启动前端开发服务器，我会检查桌面布局并按元素给修改意见。",
                ts: 1784066340000,
                _seq: 1,
                _source: "server",
                status: "sent",
              },
              {
                id: `${id}-a`,
                role: "assistant",
                text: "开发服务器已就绪：\n\n[打开 Aurora 项目看板](http://127.0.0.1:4173/)\n\n请在容器预览中操作页面，或切换到“选元素评论”精确标注需要修改的控件。",
                ts: 1784066400000,
                _seq: 2,
                _source: "server",
              },
            ]
          : [
              {
                id: `${id}-u`,
                role: "user",
                text: id.includes("client")
                  ? "对比三家产品最近发布的企业功能。"
                  : "继续完成这个任务。",
                ts: 1784090000000,
                _seq: 1,
                _source: "server",
                status: "sent",
              },
              {
                id: `${id}-a`,
                role: "assistant",
                text: id.includes("client")
                  ? "已完成三家产品的企业能力对比：\n\n| 产品 | 最近变化 | 适用团队 |\n|---|---|---|\n| 星河办公 | 新增知识库权限 | 中型团队 |\n| 云杉协作 | 上线审批流 | 跨部门团队 |\n| 北辰文档 | 强化审计日志 | 合规团队 |\n\n**结论：**先按权限、审批和审计三个维度安排试用，再核对官方发布日期。"
                  : "已恢复上下文，可以从上次结果继续。",
                ts: 1784090060000,
                _seq: 2,
                _source: "server",
              },
            ]);
    const agentId =
      sent?.agentId ??
      (id.includes("client")
        ? "research-assistant"
        : id === "session-preview-review"
          ? "coding-assistant"
          : "main");
    return json({
      id,
      userId: "tutorial-user",
      agentId,
      title: SESSION_ROWS.find((row) => row.id === id)?.title ?? "教程会话",
      pinned: false,
      createdAt: 1784059200000,
      lastAt: 1784100600000,
      messages,
      updatedAt: 1784100600000,
      isPartial: false,
      totalMessageCount: messages.length,
      maxSeq: messages.length,
      archivedCount: 0,
      archivedThroughSeq: 0,
      historyRevision: 0,
      timelineGeneration: 1,
    });
  }
  if (method === "GET" && path.endsWith("/archive"))
    return json({ messages: [], hasMore: false, oldestSeq: null });
  if (method === "PUT" && /^\/api\/sessions\/[^/]+$/.test(path))
    return json({ ok: true, applied: true, updatedAt: Date.parse(FIXED_NOW) });
  if (method === "POST" && /^\/api\/sessions\/[^/]+\/user-message$/.test(path))
    return json({ ok: true });
  if (method === "GET" && path === "/api/marketplace/my-agents")
    return json({ agents: AGENTS });
  if (method === "GET" && path === "/api/me/messages/unread_count")
    return json({ unread_count: 2 });
  if (method === "GET" && path === "/api/me/messages")
    return json({
      messages: [
        {
          id: "tutorial-message-1",
          audience: "user",
          user_id: "tutorial-user",
          title: "定时任务已完成",
          body_md: "“每日行业摘要”已运行完成，研究结论已送达到对应会话。",
          level: "notice",
          created_by: "system",
          created_at: FIXED_NOW,
          expires_at: null,
          read: false,
        },
        {
          id: "tutorial-message-2",
          audience: "all",
          user_id: null,
          title: "本周产品更新",
          body_md: "管理中心新增了更清晰的技能评测与训练记录。",
          level: "info",
          created_by: "system",
          created_at: "2026-07-14T03:00:00.000Z",
          expires_at: null,
          read: false,
        },
      ],
      unread_count: 2,
    });
  if (method === "POST" && /^\/api\/me\/messages\/[^/]+\/read$/.test(path))
    return json({ ok: true, already: false });
  if (method === "POST" && path === "/api/me/messages/read_all")
    return json({ ok: true, inserted: 2 });
  if (method === "GET" && path === "/api/response-rating")
    return json({ ratings: [] });
  if (method === "POST" && path === "/api/client-errors")
    return json({ ok: true });

  if (method === "POST" && path === "/api/uploads")
    return json({
      url: "/api/media/tutorial-upload.xlsx",
      digest: "tutorial-upload",
      size: Number(request.headers()["content-length"] ?? 32),
      mimeType:
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });
  if (method === "POST" && path === "/api/media-sign") {
    const input = request.postDataJSON?.() ?? { paths: [] };
    const paths = Array.isArray(input.paths) ? input.paths : [];
    return json({
      urls: Object.fromEntries(
        paths.map((item: string) => [
          item,
          item.endsWith(".png")
            ? "/tutorial-fixture/launch-visual.png"
            : `/tutorial-fixture/download?name=${encodeURIComponent(basename(item))}`,
        ]),
      ),
      expMs: 4102444800000,
    });
  }
  if (method === "GET" && path === "/tutorial-fixture/launch-visual.png")
    return { status: 200, contentType: "image/png", body: imagePng };
  if (method === "GET" && path === "/tutorial-fixture/download")
    return {
      status: 200,
      contentType: "application/octet-stream",
      headers: { "content-length": "40" },
      body: Buffer.from("OpenClaude tutorial fixture artifact\n"),
    };
  if (method === "POST" && path === "/api/container-preview/ticket") {
    const input = request.postDataJSON?.() ?? {};
    return json({
      ticket: "tutorial-container-preview-ticket",
      expiresAt: Date.parse(FIXED_NOW) + 30_000,
      url: input.url ?? "http://127.0.0.1:4173/",
      viewport: input.viewport ?? PREVIEW_VIEWPORT,
      protocol: "preview-v1",
    });
  }

  return null;
}
