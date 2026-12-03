import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render as rtlRender, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, expect, test, vi } from "vitest";
import type { AuthSession, MarketplaceDetail, MarketplaceMyAgent } from "../../lib/types";
import { createMemoryAuthSession } from "../../lib/authSession";
import { TooltipProvider } from "../ui";

/** 审核徽章的解释走 Tooltip(K-14):与 main.tsx / admin 根一样,测试也在根上给 TooltipProvider。 */
function render(ui: ReactElement) {
  const view = rtlRender(<TooltipProvider>{ui}</TooltipProvider>);
  return {
    ...view,
    rerender: (next: ReactElement) => view.rerender(<TooltipProvider>{next}</TooltipProvider>),
  };
}

const getMarketplaceDetail = vi.fn();
const listMyAgents = vi.fn();
const installMarketplace = vi.fn();
const reportClientFriction = vi.hoisted(() => vi.fn());
vi.mock("../../lib/api", () => ({
  ApiError: class ApiError extends Error {},
  api: {
    getMarketplaceDetail: (...a: unknown[]) => getMarketplaceDetail(...a),
    listMyAgents: (...a: unknown[]) => listMyAgents(...a),
    installMarketplace: (...a: unknown[]) => installMarketplace(...a),
  },
  apiErrorMessage: (_cause: unknown, fallback: string) => fallback,
}));
vi.mock("../../lib/clientFriction", () => ({ reportClientFriction }));
// 富介绍走既有 <Markdown>(懒加载真实实现)。测试里用轻量桩直出文本,避免异步 chunk flake。
vi.mock("../Markdown", () => ({
  Markdown: ({ children }: { children: string }) => <div data-testid="md">{children}</div>,
}));

import { DetailModal } from "./DetailModal";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const auth: AuthSession = createMemoryAuthSession(() => {}, "tok");

function detail(over: Partial<MarketplaceDetail> = {}): MarketplaceDetail {
  return {
    slug: "academic-translate",
    kind: "skill",
    state: "active",
    ownerUserId: "1",
    version: "1.0.0",
    versionId: "v1",
    name: "学术翻译",
    description: "一句话描述",
    tags: ["翻译"],
    artifactHash: "h",
    rawArtifact: "# SKILL\nMODEL-FACING-BODY",
    riskFlags: [],
    installCount: 3,
    category: "office-docs",
    useCases: ["把中文论文摘要翻译成地道英文", "润色英文摘要"],
    outcomeExamples: ["给中文摘要 → 得到地道英文摘要"],
    humanMd: "这是富介绍正文段落",
    ...over,
  };
}

test("详情页人向重排:适用场景 / 效果 / 详细介绍 / 分类徽章都渲染", async () => {
  getMarketplaceDetail.mockResolvedValue(detail());
  listMyAgents.mockResolvedValue([] as MarketplaceMyAgent[]);

  render(<DetailModal slug="academic-translate" auth={auth} onClose={() => {}} onInstalled={() => {}} />);

  expect(await screen.findByText("适用场景")).toBeInTheDocument();
  expect(screen.getByText("把中文论文摘要翻译成地道英文")).toBeInTheDocument();
  expect(screen.getByText("能达成什么效果")).toBeInTheDocument();
  expect(screen.getByText("给中文摘要 → 得到地道英文摘要")).toBeInTheDocument();
  expect(screen.getByText("详细介绍")).toBeInTheDocument();
  expect(screen.getByText("这是富介绍正文段落")).toBeInTheDocument();
  // 分类 label 徽章
  expect(screen.getByText("办公文档")).toBeInTheDocument();
  expect(reportClientFriction).toHaveBeenCalledWith(
    expect.objectContaining({
      surface: "marketplace",
      stage: "detail_view",
      outcome: "succeeded",
      entitySlug: "academic-translate",
    }),
    "tok",
  );
});

test("公开详情即使收到旧服务端 riskFlags 也不展示内部扫描诊断", async () => {
  getMarketplaceDetail.mockResolvedValue(
    detail({
      riskFlags: [
        {
          category: "injection",
          severity: "warning",
          code: "PROMPT_INJECTION",
          message: "internal scanner detail",
          block: false,
        },
      ],
    }),
  );
  listMyAgents.mockResolvedValue([] as MarketplaceMyAgent[]);
  render(<DetailModal slug="academic-translate" auth={auth} onClose={() => {}} onInstalled={() => {}} />);

  expect(await screen.findByText("学术翻译")).toBeInTheDocument();
  expect(screen.queryByText("疑似提示词注入")).not.toBeInTheDocument();
  expect(screen.queryByText("internal scanner detail")).not.toBeInTheDocument();
});

test("Agent 详情展示 typed capabilities、就绪状态与 Plugin 授权入口", async () => {
  getMarketplaceDetail.mockResolvedValue(
    detail({
      slug: "research-agent",
      kind: "agent",
      name: "科研智能体",
      manifest: {
        model: "glm-5.2",
        toolsets: ["core"],
        capabilities: [
          { kind: "skill", slug: "paper-read", optional: false },
          { kind: "plugin", slug: "paper-search", optional: false },
        ],
        skillDeps: ["paper-read"],
        persona: "严谨研究",
      },
      capabilityReadiness: {
        installed: true,
        ready: false,
        needsAuthorization: ["paper-search"],
        requirements: [
          {
            kind: "skill",
            slug: "paper-read",
            optional: false,
            installed: true,
            bound: true,
            status: "ready",
          },
          {
            kind: "plugin",
            slug: "paper-search",
            optional: false,
            installed: true,
            bound: true,
            status: "needs_authorization",
          },
        ],
      },
    }),
  );
  listMyAgents.mockResolvedValue([]);
  const open = vi.fn();
  render(
    <DetailModal
      slug="research-agent"
      auth={auth}
      onClose={() => {}}
      onInstalled={() => {}}
      onOpenConnectors={open}
    />,
  );

  expect(await screen.findByText(/技能 · paper-read · 必需 · 已就绪/)).toBeInTheDocument();
  expect(screen.getByText(/插件 · paper-search · 必需 · 待授权/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "管理插件账号" }));
  expect(open).toHaveBeenCalledTimes(1);
  expect(screen.getByText(/不是逐智能体的插件权限隔离/)).toBeInTheDocument();
});

test("已安装 Agent 缺少必需 Skill 时提供整包修复动作", async () => {
  getMarketplaceDetail.mockResolvedValue(
    detail({
      slug: "repair-agent",
      kind: "agent",
      versionId: "agent-v1",
      name: "待修复助手",
      manifest: {
        model: "glm-5.2",
        toolsets: ["core"],
        capabilities: [{ kind: "skill", slug: "required-skill", optional: false }],
        persona: "测试",
      },
      capabilityReadiness: {
        installed: true,
        ready: false,
        needsAuthorization: [],
        requirements: [
          {
            kind: "skill",
            slug: "required-skill",
            optional: false,
            installed: false,
            bound: true,
            status: "missing",
            repairable: true,
          },
        ],
      },
    }),
  );
  listMyAgents.mockResolvedValue([]);
  installMarketplace.mockResolvedValue({
    ok: true,
    slug: "repair-agent",
    kind: "agent",
    version: "1.0.0",
    installedDeps: 1,
    installedCapabilities: [{ kind: "skill", slug: "required-skill", optional: false }],
    skippedOptional: [],
    needsAuthorization: [],
    ready: true,
    note: "repaired",
  });
  const onInstalled = vi.fn();
  render(
    <DetailModal
      slug="repair-agent"
      auth={auth}
      installed={{
        slug: "repair-agent",
        kind: "agent",
        version: "1.0.0",
        versionId: "agent-v1",
        name: "待修复助手",
        artifactHash: "agent-hash",
        installedAt: "2026-07-15T00:00:00Z",
        listingState: "active",
      }}
      onClose={() => {}}
      onInstalled={onInstalled}
    />,
  );

  const repair = await screen.findByRole("button", { name: "重新安装整包修复" });
  fireEvent.click(repair);
  expect(installMarketplace).toHaveBeenCalledWith(auth, "agent-v1", undefined);
  expect(await screen.findByText("安装成功")).toBeInTheDocument();
  expect(onInstalled).toHaveBeenCalledTimes(1);
});

test("Agent 的旧 Plugin pin 已失效时允许重装整包切到当前可信版本", async () => {
  getMarketplaceDetail.mockResolvedValue(
    detail({
      slug: "stale-plugin-agent",
      kind: "agent",
      versionId: "agent-v1",
      name: "插件待修复助手",
      manifest: {
        model: "glm-5.2",
        toolsets: ["core"],
        capabilities: [{ kind: "plugin", slug: "search-plugin", optional: false }],
        persona: "测试",
      },
      capabilityReadiness: {
        installed: true,
        ready: false,
        needsAuthorization: [],
        requirements: [
          {
            kind: "plugin",
            slug: "search-plugin",
            optional: false,
            installed: true,
            bound: true,
            status: "revoked",
            repairable: true,
          },
        ],
      },
    }),
  );
  listMyAgents.mockResolvedValue([]);
  installMarketplace.mockResolvedValue({
    ok: true,
    slug: "stale-plugin-agent",
    kind: "agent",
    version: "1.0.0",
    installedDeps: 1,
    installedCapabilities: [{ kind: "plugin", slug: "search-plugin", optional: false }],
    skippedOptional: [],
    needsAuthorization: [],
    ready: true,
    note: "repaired",
  });
  render(
    <DetailModal
      slug="stale-plugin-agent"
      auth={auth}
      installed={{
        slug: "stale-plugin-agent",
        kind: "agent",
        version: "1.0.0",
        versionId: "agent-v1",
        name: "插件待修复助手",
        artifactHash: "agent-hash",
        installedAt: "2026-07-15T00:00:00Z",
        listingState: "active",
      }}
      onClose={() => {}}
      onInstalled={() => {}}
    />,
  );

  fireEvent.click(await screen.findByRole("button", { name: "重新安装整包修复" }));
  expect(installMarketplace).toHaveBeenCalledWith(auth, "agent-v1", undefined);
});

test("Agent 的必需 Plugin 已下架时不展示无法成功的修复动作", async () => {
  getMarketplaceDetail.mockResolvedValue(
    detail({
      slug: "unavailable-plugin-agent",
      kind: "agent",
      versionId: "agent-v1",
      name: "插件已下架助手",
      manifest: {
        model: "glm-5.2",
        toolsets: ["core"],
        capabilities: [{ kind: "plugin", slug: "removed-plugin", optional: false }],
        persona: "测试",
      },
      capabilityReadiness: {
        installed: true,
        ready: false,
        needsAuthorization: [],
        requirements: [
          {
            kind: "plugin",
            slug: "removed-plugin",
            optional: false,
            installed: true,
            bound: true,
            status: "revoked",
            repairable: false,
          },
        ],
      },
    }),
  );
  listMyAgents.mockResolvedValue([]);
  render(
    <DetailModal
      slug="unavailable-plugin-agent"
      auth={auth}
      installed={{
        slug: "unavailable-plugin-agent",
        kind: "agent",
        version: "1.0.0",
        versionId: "agent-v1",
        name: "插件已下架助手",
        artifactHash: "agent-hash",
        installedAt: "2026-07-15T00:00:00Z",
        listingState: "active",
      }}
      onClose={() => {}}
      onInstalled={() => {}}
    />,
  );

  expect(await screen.findByText(/必需能力已被下架或撤销/)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "重新安装整包修复" })).not.toBeInTheDocument();
  expect(screen.getByText("已安装")).toBeInTheDocument();
});

test("可选 Plugin 待授权时 Agent 仍可用，但完成态保留明确授权入口", async () => {
  getMarketplaceDetail.mockResolvedValue(
    detail({
      slug: "optional-plugin-agent",
      kind: "agent",
      versionId: "agent-v2",
      name: "可选插件助手",
      manifest: {
        model: "glm-5.2",
        toolsets: ["core"],
        capabilities: [{ kind: "plugin", slug: "optional-search", optional: true }],
        persona: "测试",
      },
      capabilityReadiness: {
        installed: false,
        ready: false,
        needsAuthorization: [],
        requirements: [],
      },
    }),
  );
  listMyAgents.mockResolvedValue([]);
  installMarketplace.mockResolvedValue({
    ok: true,
    slug: "optional-plugin-agent",
    kind: "agent",
    version: "1.0.0",
    installedDeps: 1,
    installedCapabilities: [{ kind: "plugin", slug: "optional-search", optional: true }],
    skippedOptional: [],
    needsAuthorization: ["optional-search"],
    ready: true,
    note: "installed",
  });
  const open = vi.fn();
  render(
    <DetailModal
      slug="optional-plugin-agent"
      auth={auth}
      onClose={() => {}}
      onInstalled={() => {}}
      onOpenConnectors={open}
    />,
  );

  fireEvent.click(await screen.findByRole("button", { name: "安装" }));
  expect(await screen.findByText("安装完成，仍有插件待授权")).toBeInTheDocument();
  expect(screen.getByText(/智能体已经可用；另有 1 项可选插件/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "管理插件账号" }));
  expect(open).toHaveBeenCalledTimes(1);
});

test("更新依赖带来的 Skill 时只保留手动归属，不把兼容投影写成 manual", async () => {
  getMarketplaceDetail.mockResolvedValue(detail({ version: "2.0.0", versionId: "skill-v2" }));
  listMyAgents.mockResolvedValue([]);
  installMarketplace.mockResolvedValue({
    ok: true,
    slug: "academic-translate",
    kind: "skill",
    version: "2.0.0",
    installedDeps: 0,
    installedCapabilities: [],
    skippedOptional: [],
    needsAuthorization: [],
    ready: true,
    note: "updated",
  });
  render(
    <DetailModal
      slug="academic-translate"
      auth={auth}
      installed={{
        slug: "academic-translate",
        kind: "skill",
        version: "1.0.0",
        versionId: "skill-v1",
        name: "学术翻译",
        artifactHash: "old-hash",
        manualAgentIds: [],
        agentIds: ["research-agent"],
        installedAt: "2026-07-15T00:00:00Z",
        listingState: "active",
      }}
      onClose={() => {}}
      onInstalled={() => {}}
    />,
  );

  fireEvent.click(await screen.findByRole("button", { name: "更新到 v2.0.0" }));
  expect(installMarketplace).toHaveBeenCalledWith(auth, "skill-v2", ["research-agent"], true);
});

test("切换市场条目会重置未保存的 Skill 归属，不泄漏到下一条安装", async () => {
  getMarketplaceDetail.mockImplementation((_auth: AuthSession, slug: string) =>
    Promise.resolve(
      detail({
        slug,
        name: slug === "first-skill" ? "第一个 Skill" : "第二个 Skill",
        description: slug === "first-skill" ? "第一个详情" : "第二个详情",
      }),
    ),
  );
  listMyAgents.mockResolvedValue([
    { id: "main", slug: "main", name: "全能助手", description: "", installed: true, isDefault: true },
    { id: "writer", slug: "writer", name: "写作助手", description: "", installed: true },
  ] as MarketplaceMyAgent[]);

  const view = render(
    <DetailModal slug="first-skill" auth={auth} onClose={() => {}} onInstalled={() => {}} />,
  );
  await screen.findByText("第一个详情");
  const writer = screen.getByRole("button", { name: /写作助手/ });
  fireEvent.click(writer);
  expect(writer).toHaveAttribute("aria-pressed", "true");

  view.rerender(
    <DetailModal slug="second-skill" auth={auth} onClose={() => {}} onInstalled={() => {}} />,
  );
  await screen.findByText("第二个详情");
  expect(screen.getByRole("button", { name: /写作助手/ })).toHaveAttribute(
    "aria-pressed",
    "false",
  );
  expect(screen.getByRole("button", { name: /全能助手/ })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
});

test("SKILL.md 原文默认折叠进「技术详情」<details>(默认收起)", async () => {
  getMarketplaceDetail.mockResolvedValue(detail());
  listMyAgents.mockResolvedValue([]);

  render(<DetailModal slug="academic-translate" auth={auth} onClose={() => {}} onInstalled={() => {}} />);

  const summary = await screen.findByText("技术详情（SKILL.md 原文）");
  const details = summary.closest("details") as HTMLDetailsElement | null;
  expect(details).not.toBeNull();
  // 默认收起(无 open 属性)
  expect(details?.open).toBe(false);
});

test("缺人向字段的存量详情不白屏,只渲染已有内容(无适用场景块)", async () => {
  getMarketplaceDetail.mockResolvedValue(
    detail({ useCases: undefined, outcomeExamples: undefined, humanMd: null, category: null }),
  );
  listMyAgents.mockResolvedValue([]);

  render(<DetailModal slug="academic-translate" auth={auth} onClose={() => {}} onInstalled={() => {}} />);

  // description 仍在(未白屏),但没有「适用场景」块
  expect(await screen.findByText("一句话描述")).toBeInTheDocument();
  expect(screen.queryByText("适用场景")).not.toBeInTheDocument();
});

test("信号徽章:usage30d/users30d/安装数/rating 都渲染,rating 文案诚实(非背书百分比)", async () => {
  getMarketplaceDetail.mockResolvedValue(
    detail({ installCount: 20, usage30d: 42, users30d: 9, rating: { up: 8, down: 1 } }),
  );
  listMyAgents.mockResolvedValue([]);

  render(<DetailModal slug="academic-translate" auth={auth} onClose={() => {}} onInstalled={() => {}} />);

  expect(await screen.findByText("30天 42 次使用")).toBeInTheDocument();
  expect(screen.getByText("30天 9 人在用")).toBeInTheDocument();
  expect(screen.getByText("已安装 20")).toBeInTheDocument();
  // 评分徽章 + 诚实旁注,不做「好评率 89%」式背书大字;图标走 lucide(ThumbsUp),不再是表情 👍
  const badge = screen.getByText("8/9");
  // 解释只写在下方明文注脚里,不再另藏一份只有鼠标能看的 title(K-14)
  expect(badge).not.toHaveAttribute("title");
  expect(badge.querySelector("svg")).not.toBeNull();
  expect(screen.queryByText(/👍/)).not.toBeInTheDocument();
  expect(screen.getByText("来自 9 次使用反馈")).toBeInTheDocument();
  expect(screen.queryByText(/好评率/)).not.toBeInTheDocument();
});

test("审核背书徽章:解释走 Tooltip(可聚焦触发器)+ 明文注脚,不再是 title-only(K-14)", async () => {
  getMarketplaceDetail.mockResolvedValue(
    detail({ reviewSource: "manual", benchmark: { withPassRate: 0.8, withoutPassRate: 0.4, cases: 5 } }),
  );
  listMyAgents.mockResolvedValue([]);

  render(<DetailModal slug="academic-translate" auth={auth} onClose={() => {}} onInstalled={() => {}} />);

  const badge = await screen.findByText("人工审核");
  expect(badge).not.toHaveAttribute("title");
  // 键盘用户要能 Tab 到触发器才看得到 Tooltip
  expect(badge).toHaveAttribute("tabindex", "0");
  // 触屏 / 读屏:同一句话在徽章下方以明文注脚出现
  expect(
    screen.getByText("人工审核：已通过平台危险模式扫描与管理员人工审核。"),
  ).toBeInTheDocument();
  // 实测徽章的 title 同样撤掉:注脚已经写明出处
  expect(screen.getByText("实测 40%→80%")).not.toHaveAttribute("title");
  expect(screen.getByText("实测 5 个用例，由发布者提供、未经平台验证")).toBeInTheDocument();
});

test("详细介绍的 Markdown 标题层级不倒挂:容器把 h1–h4 压到段标题同档、正文压回 text-body(K-15)", async () => {
  getMarketplaceDetail.mockResolvedValue(detail({ humanMd: "## 它适合谁\n\n正文" }));
  listMyAgents.mockResolvedValue([]);

  render(<DetailModal slug="academic-translate" auth={auth} onClose={() => {}} onInstalled={() => {}} />);

  await screen.findByText("详细介绍");
  const wrap = screen.getByTestId("human-md");
  // styles.css 的 .prose 是未分层规则,只能用 ! 覆盖;jsdom 不算样式,守住类名契约
  expect(wrap.className).toContain("[&_:is(h1,h2,h3,h4)]:text-section!");
  expect(wrap.className).toContain("[&_.prose]:text-body!");
  expect(wrap).toContainElement(screen.getByTestId("md"));
});

test("API 插件详情:认证方式与动作范围用人话,不再裸露 authMode 枚举与动作 id(K-19)", async () => {
  getMarketplaceDetail.mockResolvedValue(
    detail({
      slug: "notion-sync",
      kind: "connector",
      name: "Notion 同步",
      rawArtifact: "{}",
      connectorContract: {
        authMode: "oauth2-auth-code",
        approvedOrigins: ["https://api.notion.com"],
        actions: [
          { id: "search_pages", effect: "read" },
          { id: "createPage", effect: "write" },
        ],
      },
    }),
  );
  listMyAgents.mockResolvedValue([]);

  render(<DetailModal slug="notion-sync" auth={auth} onClose={() => {}} onInstalled={() => {}} />);

  expect(await screen.findByText("认证方式：OAuth 授权登录")).toBeInTheDocument();
  expect(screen.getByText("search pages · 读取")).toBeInTheDocument();
  expect(screen.getByText("create page · 写入")).toBeInTheDocument();
  expect(screen.queryByText(/oauth2-auth-code/)).not.toBeInTheDocument();
  expect(screen.queryByText(/search_pages/)).not.toBeInTheDocument();
  expect(screen.getByText(/已批准网络：/)).toHaveTextContent("https://api.notion.com");
});

test("footer 窄屏契约:「关闭」让位给右上 ✕,动作按钮并排各占一半,Badge 不被拉成全宽(K-04 / K-20)", async () => {
  getMarketplaceDetail.mockResolvedValue(detail());
  listMyAgents.mockResolvedValue([]);

  render(<DetailModal slug="academic-translate" auth={auth} onClose={() => {}} onInstalled={() => {}} onAskAiInChat={() => {}} />);
  const install = await screen.findByRole("button", { name: /安装/ });
  // 标题栏 ✕ 与 footer「关闭」同名:footer 那枚是有可见文字的。
  const close = screen.getAllByRole("button", { name: "关闭" }).find((b) => b.textContent?.trim() === "关闭") as HTMLElement;
  expect(close).toHaveClass("max-sm:hidden");
  const actions = install.parentElement as HTMLElement;
  expect(actions.className).toContain("max-sm:[&>button]:flex-1");
  expect(actions.className).not.toContain("[&>*]:w-full");
  expect(actions.className).not.toContain("flex-col-reverse");
});

test("footer「在对话中试用」→ 回调带预填(含名称与 slug),供 AI 装好并给示例", async () => {
  getMarketplaceDetail.mockResolvedValue(detail());
  listMyAgents.mockResolvedValue([]);
  const onAsk = vi.fn();

  render(
    <DetailModal
      slug="academic-translate"
      auth={auth}
      onClose={() => {}}
      onInstalled={() => {}}
      onAskAiInChat={onAsk}
    />,
  );

  const btn = await screen.findByRole("button", { name: "在对话中试用" });
  fireEvent.click(btn);
  expect(onAsk).toHaveBeenCalledTimes(1);
  const text = onAsk.mock.calls[0][0] as string;
  expect(text).toContain("「学术翻译」");
  expect(text).toContain("slug: academic-translate");
});

test("未传 onAskAiInChat → 不渲染「在对话中试用」按钮", async () => {
  getMarketplaceDetail.mockResolvedValue(detail());
  listMyAgents.mockResolvedValue([]);

  render(<DetailModal slug="academic-translate" auth={auth} onClose={() => {}} onInstalled={() => {}} />);
  await screen.findByText("适用场景");
  expect(screen.queryByRole("button", { name: "在对话中试用" })).not.toBeInTheDocument();
});

test("信号徽章:旧后端缺字段 → 不渲染 usage/rating,仅保留安装数(优雅降级)", async () => {
  getMarketplaceDetail.mockResolvedValue(
    detail({ installCount: 5, usage30d: undefined, users30d: undefined, rating: null }),
  );
  listMyAgents.mockResolvedValue([]);

  render(<DetailModal slug="academic-translate" auth={auth} onClose={() => {}} onInstalled={() => {}} />);

  expect(await screen.findByText("已安装 5")).toBeInTheDocument();
  expect(screen.queryByText(/次使用/)).not.toBeInTheDocument();
  expect(screen.queryByText(/👍/)).not.toBeInTheDocument();
});

test("官方但非预装的 Plugin 仍显示安装按钮并可恢复安装", async () => {
  getMarketplaceDetail.mockResolvedValue(
    detail({
      slug: "knowledge-planet",
      kind: "connector",
      artifactKind: "plugin",
      pluginType: "managed-browser",
      name: "知识星球",
      versionId: "1606",
      official: true,
      preinstalled: false,
    }),
  );
  listMyAgents.mockResolvedValue([]);
  installMarketplace.mockResolvedValue({
    ok: true,
    slug: "knowledge-planet",
    kind: "connector",
    artifactKind: "plugin",
    pluginType: "managed-browser",
    version: "1.0.0",
    installedDeps: 0,
    installedCapabilities: [],
    skippedOptional: [],
    needsAuthorization: ["knowledge-planet"],
    ready: false,
    note: "installed",
  });
  const onInstalled = vi.fn();
  const onOpenConnectors = vi.fn();

  render(
    <DetailModal
      slug="knowledge-planet"
      auth={auth}
      onClose={() => {}}
      onInstalled={onInstalled}
      onOpenConnectors={onOpenConnectors}
    />,
  );

  const install = await screen.findByRole("button", { name: "安装" });
  expect(screen.queryByText(/已预装/)).not.toBeInTheDocument();
  fireEvent.click(install);
  expect(await screen.findByText("安装成功")).toBeInTheDocument();
  expect(installMarketplace).toHaveBeenCalledWith(auth, "1606", undefined);
  expect(onInstalled).toHaveBeenCalledTimes(1);
  // 成功不再自动关掉市场跳走(用户会看不到任何成功反馈);绑定入口改成显式的下一步按钮。
  expect(onOpenConnectors).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "去绑定账号" }));
  expect(onOpenConnectors).toHaveBeenCalledWith("knowledge-planet");
});

test("安装失败时错误贴在底部动作区,且可原地重试", async () => {
  getMarketplaceDetail.mockResolvedValue(detail());
  listMyAgents.mockResolvedValue([]);
  installMarketplace.mockRejectedValueOnce(new Error("boom")).mockResolvedValueOnce({
    ok: true,
    slug: "academic-translate",
    kind: "skill",
    version: "1.0.0",
    installedDeps: 0,
    installedCapabilities: [],
    skippedOptional: [],
    needsAuthorization: [],
    ready: true,
    note: "installed",
  });

  render(
    <DetailModal slug="academic-translate" auth={auth} onClose={() => {}} onInstalled={() => {}} />,
  );

  fireEvent.click(await screen.findByRole("button", { name: "安装" }));
  // 失败提示与「重试」出口同在 footer,而不是几屏之外的滚动区顶部
  expect(await screen.findByText("操作没有完成")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  expect(await screen.findByText("安装成功")).toBeInTheDocument();
  expect(screen.queryByText("操作没有完成")).not.toBeInTheDocument();
});

test("精确预装 Plugin 不提供市场安装，只引导到管理中心", async () => {
  getMarketplaceDetail.mockResolvedValue(
    detail({
      slug: "notion",
      kind: "connector",
      artifactKind: "plugin",
      pluginType: "declarative-http",
      name: "Notion",
      official: true,
      preinstalled: true,
    }),
  );
  listMyAgents.mockResolvedValue([]);
  const openConnectors = vi.fn();

  render(
    <DetailModal
      slug="notion"
      auth={auth}
      onClose={() => {}}
      onInstalled={() => {}}
      onOpenConnectors={openConnectors}
    />,
  );

  expect(await screen.findByText("官方插件 · 已预装")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "安装" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "去绑定账号" }));
  expect(openConnectors).toHaveBeenCalledTimes(1);
  expect(installMarketplace).not.toHaveBeenCalled();
});

test.each([
  ["ai", /AI 自动审核/, /管理员人工审核/],
  ["manual", /管理员人工审核/, /AI 自动审核/],
  ["platform", /平台官方内容/, /管理员人工审核/],
  [undefined, /发布审核/, /管理员人工审核/],
] as const)("脚本信任文案按 reviewSource=%s 如实展示", async (source, expected, forbidden) => {
  getMarketplaceDetail.mockResolvedValue(
    detail({
      reviewSource: source,
      rawBundle: { "scripts/run.sh": "echo ok" },
    }),
  );
  listMyAgents.mockResolvedValue([]);

  render(
    <DetailModal
      slug="academic-translate"
      auth={auth}
      onClose={() => {}}
      onInstalled={() => {}}
    />,
  );

  // 风险与文件清单已合并成同一个「包含内容」块:醒目度由 warning 徽章 + 脚本芯片描边承担
  expect(await screen.findByText(/含 1 个可执行脚本/)).toBeInTheDocument();
  // 同一句信任文案出现两处:徽章下的明文注脚(K-14)+ 脚本说明;两处口径必须一致
  expect(screen.getAllByText(expected).length).toBeGreaterThanOrEqual(2);
  expect(screen.queryByText(forbidden)).not.toBeInTheDocument();
});

test("默认以右侧 Sheet 抽屉承载详情（消除弹窗套弹窗），并保留 presentation=modal 向后兼容", async () => {
  getMarketplaceDetail.mockResolvedValue(detail());
  listMyAgents.mockResolvedValue([]);

  const { rerender } = render(
    <DetailModal slug="academic-translate" auth={auth} onClose={() => {}} onInstalled={() => {}} />,
  );
  expect(await screen.findByText("学术翻译")).toBeInTheDocument();
  const sheetDialog = screen.getByRole("dialog");
  expect(sheetDialog).toHaveClass("marketplace-detail", "right-0");
  expect(sheetDialog).not.toHaveClass("oc-center-dialog");

  rerender(
    <DetailModal
      slug="academic-translate"
      auth={auth}
      presentation="modal"
      onClose={() => {}}
      onInstalled={() => {}}
    />,
  );
  const modalDialog = screen.getByRole("dialog");
  expect(modalDialog).toHaveClass("marketplace-detail", "oc-center-dialog");
});
