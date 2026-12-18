import {
  AGENTS,
  MARKET_CARD,
  USAGE,
  orgUsage,
  usageReport,
} from "./fixtureData.ts";
import { handleCoreFixtureRoute } from "./fixturesCore.ts";
import {
  FIXED_NOW,
  type FixtureResponse,
  type SentSessionRecord,
  errorJson,
  json,
} from "./types.ts";

export function handleWorkspaceFixtureRoute(
  method: string,
  url: URL,
): FixtureResponse | null {
  const path = url.pathname;

  if (
    method === "GET" &&
    /^\/api\/me\/sessions\/[^/]+\/github-selection$/.test(path)
  )
    return json({ selected: false });
  if (
    method === "PUT" &&
    /^\/api\/me\/sessions\/[^/]+\/github-selection$/.test(path)
  )
    return json({
      selected: true,
      owner: "openclaude-demo",
      repo: "aurora-workspace",
      branch: "feature/tutorial",
      default_branch: "main",
      status: "pending",
      selection_version: 1,
    });
  if (method === "GET" && path === "/api/me/github")
    return json({
      linked: true,
      login: "openclaude-demo",
      scopes: "repo read:user",
    });
  if (method === "GET" && path === "/api/me/github/repos")
    return json({
      items: [
        {
          owner: { login: "openclaude-demo" },
          name: "aurora-workspace",
          full_name: "openclaude-demo/aurora-workspace",
          default_branch: "main",
          private: true,
          pushed_at: FIXED_NOW,
        },
        {
          owner: { login: "openclaude-demo" },
          name: "research-notes",
          full_name: "openclaude-demo/research-notes",
          default_branch: "main",
          private: false,
          pushed_at: "2026-07-14T00:00:00.000Z",
        },
      ],
    });
  if (
    method === "GET" &&
    /^\/api\/me\/github\/repos\/[^/]+\/[^/]+\/branches$/.test(path)
  )
    return json({
      items: [
        {
          name: "main",
          commit: { sha: "1111111111111111111111111111111111111111" },
        },
        {
          name: "feature/tutorial",
          commit: { sha: "2222222222222222222222222222222222222222" },
        },
      ],
    });

  if (method === "GET" && /^\/api\/agents\/[^/]+\/memory\/memory$/.test(path))
    return json({
      kind: "index",
      text: "# 长期记忆\n\n- 沟通偏好\n- 项目背景",
      version: "tutorial-v1",
      files: [
        {
          file: "communication-style.md",
          name: "沟通偏好",
          description: "先给结论，再列证据与下一步。",
          type: "user",
          mtimeMs: 1784090000000,
          size: 286,
        },
        {
          file: "aurora-launch.md",
          name: "Aurora 发布项目",
          description: "移动端发布的长期背景与验收标准。",
          type: "project",
          mtimeMs: 1784080000000,
          size: 512,
        },
      ],
    });
  if (method === "GET" && /^\/api\/agents\/[^/]+\/memory\/user$/.test(path))
    return json({
      kind: "user",
      text: "# 用户画像\n\n负责 AI 产品与商业化，偏好简洁、可核验的结论。",
      version: "tutorial-user-v1",
    });
  if (
    method === "GET" &&
    /^\/api\/agents\/[^/]+\/memory\/files\/aurora-launch\.md$/.test(path)
  )
    return json({
      content:
        "---\nname: Aurora 发布项目\ndescription: 移动端发布的长期背景与验收标准。\ntype: project\n---\n\n发布前核对移动端教程、真实录制素材与回归测试。",
      version: "tutorial-file-v1",
    });
  if (
    method === "GET" &&
    /^\/api\/agents\/[^/]+\/auto-dream-report$/.test(path)
  )
    return json({
      status: "success",
      pendingSessions: 1,
      lastReport: {
        status: "success",
        finishedAt: FIXED_NOW,
        sessionsReviewed: 7,
        summary: "已复盘近期任务，更新一条项目记忆并保留沟通偏好。",
        created: [
          { file: "launch-checklist.md", action: "created", type: "project" },
        ],
        updated: [
          { file: "aurora-launch.md", action: "updated", type: "project" },
        ],
        deleted: [],
      },
    });
  if (method === "GET" && path === "/api/cron")
    return json({
      jobs: [
        {
          id: "tutorial-cron-1",
          schedule: "0 9 * * 1-5",
          prompt: "汇总过去 24 小时行业动态，只保留官方来源。",
          deliver: "webchat",
          enabled: true,
          oneshot: false,
          label: "每日行业摘要",
          nextRunAt: "2026-07-16T01:00:00.000Z",
          lastRunAt: FIXED_NOW,
        },
        {
          id: "tutorial-cron-2",
          schedule: "30 17 * * 5",
          prompt: "总结本周完成项、风险和下周第一优先级。",
          deliver: "webchat",
          enabled: true,
          oneshot: false,
          label: "每周项目复盘",
          nextRunAt: "2026-07-17T09:30:00.000Z",
          lastRunAt: "2026-07-10T09:30:00.000Z",
        },
      ],
    });
  if (method === "GET" && path === "/api/skills")
    return json({
      skills: [
        {
          name: "evidence-research",
          description: "检索一手资料并生成可回查引用。",
          version: "2.1.0",
          tags: ["研究", "引用"],
          source: "user",
          layer: "user",
          writable: true,
          agentIds: ["main", "research-assistant"],
        },
      ],
    });
  if (method === "GET" && path === "/api/skills/evidence-research")
    return json({
      skill: {
        name: "evidence-research",
        description: "检索一手资料并生成可回查引用。",
        version: "2.1.0",
        tags: ["研究", "引用"],
        source: "user",
        layer: "user",
        writable: true,
        agentIds: ["main", "research-assistant"],
        body: "# Evidence Research\n\n优先官方与论文，逐条核对日期、结论和引用。",
        files: ["SKILL.md", "evals/evals.json"],
      },
    });
  if (method === "GET" && path === "/api/skills/evidence-research/evals")
    return json({
      evals: {
        cases: [
          {
            id: "official-source",
            prompt: "核对产品发布日期",
            assertions: ["引用官方公告"],
          },
        ],
        autoRegression: true,
      },
      lastRun: {
        id: "tutorial-eval",
        status: "done",
        passed: 8,
        total: 9,
        startedAt: "2026-07-14T02:00:00.000Z",
        finishedAt: "2026-07-14T02:03:00.000Z",
      },
    });
  if (method === "GET" && path === "/api/skill-training")
    return json({
      runs: [
        {
          id: "tutorial-training",
          skillName: "evidence-research",
          status: "done",
          startedAt: "2026-07-13T02:00:00.000Z",
          finishedAt: "2026-07-13T02:08:00.000Z",
          summary: "基于失败用例生成 1 个改进草稿。",
        },
      ],
    });

  if (method === "GET" && path === "/api/me/research/library")
    return json({
      documents: [
        {
          docId: "tutorial-doc-001",
          title: "AI 办公产品 2026 趋势报告",
          lang: "zh",
          spanCount: 84,
          createdAt: "2026-07-14T06:00:00.000Z",
        },
        {
          docId: "tutorial-doc-002",
          title: "Agent Evaluation Methods",
          lang: "en",
          spanCount: 62,
          createdAt: "2026-07-13T06:00:00.000Z",
        },
      ],
    });
  if (method === "POST" && path === "/api/me/research/library")
    return json({
      docId: "tutorial-doc-003",
      title: url.searchParams.get("filename"),
      spanCount: 12,
      needsOcr: false,
    });

  if (method === "GET" && path === "/api/connectors")
    return json({
      providers: [
        {
          id: "notion",
          label: "Notion",
          description: "读取与更新授权的 Notion 页面。",
          authKind: "token",
          formFields: [
            {
              key: "token",
              label: "Internal Integration Token",
              type: "password",
              required: true,
            },
          ],
        },
        {
          id: "feishu",
          label: "飞书",
          description: "读取文档并向群聊发送内容。",
          authKind: "oauth2_byoa",
          formFields: [],
        },
        {
          id: "github",
          label: "GitHub",
          description: "读取仓库并协作开发。",
          authKind: "token",
          formFields: [],
        },
      ],
      connections: [
        {
          id: "tutorial-connection-1",
          provider: "notion",
          displayName: "产品知识库",
          accountHint: "Tutorial Workspace",
          status: "active",
          lastErrorCode: null,
          createdAt: FIXED_NOW,
        },
      ],
    });
  if (method === "GET" && path === "/api/connectors/declarative/management")
    return json({ connectors: [], connections: [] });

  if (method === "GET" && path === "/api/marketplace/search")
    return json({
      results: [MARKET_CARD],
      method: url.searchParams.get("q") ? "keyword" : "all",
    });
  if (method === "GET" && path === "/api/marketplace/installed")
    return json({ installed: [] });
  if (method === "GET" && path === "/api/marketplace/evidence-research")
    return json({
      detail: {
        ...MARKET_CARD,
        state: "active",
        ownerUserId: "tutorial-publisher",
        version: "2.1.0",
        versionId: "tutorial-market-version",
        artifactHash: "tutorial-artifact-hash",
        rawArtifact: "# Evidence Research\n\n优先官方来源并输出可回查引用。",
        rawSkillMd: "# Evidence Research",
        riskFlags: [],
        humanMd: "适合需要时效性、证据链和来源核查的研究任务。",
        outcomeExamples: ["给出竞品列表 → 得到带发布日期和官方链接的对比表"],
      },
    });
  if (method === "GET" && path === "/api/marketplace/my-publishes")
    return json({
      publishes: [
        {
          versionId: "tutorial-publish-v1",
          slug: "weekly-brief",
          kind: "skill",
          version: "1.2.0",
          name: "每周简报",
          status: "approved",
          reviewNote: null,
          createdAt: "2026-07-12T04:00:00.000Z",
          reviewedAt: "2026-07-12T04:02:00.000Z",
          isCurrent: true,
          listingState: "active",
        },
      ],
    });

  return null;
}

export function handleAdminAndBoardFixtureRoute(
  method: string,
  url: URL,
): FixtureResponse | null {
  const path = url.pathname;

  if (method === "GET" && path === "/api/subscription/me")
    return json({
      ok: true,
      data: {
        subscription: {
          plan_code: "max",
          plan_name: "Max",
          status: "active",
          period_start: "2026-07-01T00:00:00.000Z",
          period_end: "2026-08-01T00:00:00.000Z",
          period_credits: "2180",
          monthly_credits: "5000",
          price_cents: "19900",
          tier: 3,
          paid: true,
        },
        balance: { wallet: "500", period: "2180", total: "2680" },
      },
    });
  if (method === "GET" && path === "/api/me/usage") return json(USAGE);
  if (method === "GET" && path === "/api/me/usage/report")
    return json(usageReport(url.searchParams.get("window") ?? "7d"));
  if (method === "GET" && path === "/api/me/api-keys")
    return errorJson(403, "FORBIDDEN", "此账号未开放 API Key");

  if (method === "GET" && path === "/api/org")
    return json({
      org: {
        id: "tutorial-org",
        name: "示例研发组",
        status: "active",
        role: "owner",
        billing_enabled: true,
        member_count: 2,
        max_members: 5,
        credits: "12600",
      },
    });
  if (method === "GET" && path === "/api/org/subscription")
    return json({
      subscription: {
        plan_code: "team",
        status: "active",
        seats: 5,
        period_start: "2026-07-01T00:00:00.000Z",
        period_end: "2026-08-01T00:00:00.000Z",
        period_credits: "18600",
      },
      plans: [
        {
          code: "team",
          name: "Team",
          seat_price_cents: "9900",
          per_seat_credits: "5000",
          min_seats: 3,
          period_days: 30,
        },
      ],
    });
  if (method === "GET" && path === "/api/org/usage")
    return json(orgUsage(url.searchParams.get("window") ?? "24h"));
  if (method === "GET" && path === "/api/org/members")
    return json({
      members: [
        {
          user_id: "tutorial-user",
          email: "learner@example.invalid",
          display_name: "教程用户",
          org_role: "owner",
          status: "active",
          billing_enabled: true,
          billing_delegate: false,
          monthly_org_budget: null,
          month_org_spent: "670",
          user_status: "active",
          invited_by: null,
          joined_at: "2026-07-01T00:00:00.000Z",
        },
      ],
    });
  if (method === "GET" && path === "/api/org/invitations")
    return json({ invitations: [] });
  if (method === "GET" && path === "/api/org/skills")
    return json({
      installed: [
        { slug: "evidence-research", name: "证据研究助手", version: "2.1.0" },
      ],
      available: [],
    });
  if (method === "GET" && path === "/api/org/orders") return json({ rows: [] });
  if (method === "GET" && path === "/api/org/ledger") return json({ rows: [] });
  if (method === "GET" && path === "/api/org/invoice-profile")
    return json({ profile: null });
  if (method === "GET" && path === "/api/org/invoices")
    return json({ invoices: [] });

  if (method === "POST" && path === "/api/feedback")
    return json({ ok: true, feedback_id: "tutorial-feedback-id" });
  if (method === "GET" && path === "/api/chat-projects")
    return json({
      projects: [
        {
          id: "tutorial-board-project",
          name: "示例任务项目",
          instructions: null,
          color: null,
          sortOrder: 0,
          createdAt: Date.parse(FIXED_NOW),
          updatedAt: Date.parse(FIXED_NOW),
          sessionCount: 1,
          boardProjectId: "tutorial-board-project",
        },
      ],
    });
  if (method === "GET" && path === "/api/media-generation/capabilities")
    return json({ available: false });
  if (method === "GET" && /^\/api\/agents\/[^/]+\/auto-dream-optimizer$/.test(path))
    return json({
      schemaVersion: 2,
      status: "idle",
      sessionsReviewed: 0,
      pagesReviewed: 0,
      proposals: [],
    });
  if (method === "POST" && /^\/api\/sessions\/[^/]+\/read$/.test(path))
    return json({ ok: true, updated: 1 });
  if (method === "GET" && path.startsWith("/api/session-goals/"))
    return json({ goal: null });
  if (path.startsWith("/api/board/")) {
    if (
      (method === "GET" && path === "/api/board/projects") ||
      (method === "GET" && path.startsWith("/api/board/projects?"))
    ) {
      return json({
        items: [
          {
            id: "tutorial-board-project",
            key: "TUT",
            name: "示例任务项目",
            description: null,
            workspace: null,
            labels: [],
            archivedAt: null,
            createdAt: Date.parse(FIXED_NOW),
            updatedAt: Date.parse(FIXED_NOW),
          },
        ],
      });
    }
    if (method === "GET" && path === "/api/board/agents") {
      return json({
        items: AGENTS.map((agent) => ({
          id: agent.id,
          name: agent.name,
          description: agent.description,
        })),
      });
    }
    if (method === "GET" && path === "/api/board/settings") {
      return json({
        schemaVersion: 1,
        defaultTicketType: "feature",
      });
    }
    if (method === "GET" && path.startsWith("/api/board/tickets")) {
      return json({ items: [], total: 0 });
    }
    if (method === "GET" && path.startsWith("/api/board/pipelines")) {
      return json({
        items: [
          {
            id: "tutorial-pipe",
            projectId: "tutorial-board-project",
            name: "功能默认线",
            ticketType: "feature",
            isDefault: true,
            createdAt: Date.parse(FIXED_NOW),
            updatedAt: Date.parse(FIXED_NOW),
            stages: [
              {
                id: "tutorial-stage-ready",
                name: "待办",
                key: "ready",
                position: 0,
              },
              {
                id: "tutorial-stage-running",
                name: "进行中",
                key: "running",
                position: 1,
              },
            ],
          },
        ],
      });
    }
    if (method === "GET" && /\/board(?:\?|$)/.test(path)) {
      return json({
        columns: [
          { id: "tutorial-stage-ready", name: "待办", tickets: [] },
          { id: "tutorial-stage-running", name: "进行中", tickets: [] },
        ],
      });
    }
    return json({ items: [] });
  }

  return null;
}

export async function fixtureFor(
  method: string,
  url: URL,
  request: any,
  imagePng: Buffer,
  sentSessions: Map<string, SentSessionRecord>,
): Promise<FixtureResponse> {
  const core = handleCoreFixtureRoute(
    method,
    url,
    request,
    imagePng,
    sentSessions,
  );
  if (core) return core;
  const workspace = handleWorkspaceFixtureRoute(method, url);
  if (workspace) return workspace;
  const admin = handleAdminAndBoardFixtureRoute(method, url);
  if (admin) return admin;
  throw new Error(`未知教程 fixture：${method} ${url.pathname}${url.search}`);
}
