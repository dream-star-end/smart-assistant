import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../../lib/api";
import { createMemoryAuthSession } from "../../lib/authSession";
import { CHAT_CREATE_TEMPLATES } from "../../lib/chatCreateTemplates";
import { PRODUCT_CAPABILITIES } from "../../lib/productCapabilities";
import type {
  AuthSession,
  MarketplaceCard,
  MarketplaceDetail,
  SkillDetail,
  SkillSummary,
} from "../../lib/types";
import { ToastProvider, TooltipProvider } from "../ui";
import { SkillsWorkspaceView, type SkillsWorkspaceViewProps } from "./SkillsWorkspaceView";

const auth: AuthSession = createMemoryAuthSession(() => {}, "tok");

const LOCAL_SKILLS: SkillSummary[] = [
  {
    name: "office-suite",
    description: "一站式办公文档与汇报生成",
    version: "1.4.0",
    tags: ["办公"],
    layer: "shared",
    writable: true,
    agentIds: ["main"],
    useCount30d: 32,
  },
  {
    name: "weekly-writer",
    description: "自动汇总周报与工作亮点",
    version: "1.0.2",
    tags: ["写作"],
    layer: "shared",
    writable: true,
    agentIds: [],
  },
  {
    name: "deep-research",
    description: "多源深度调研与论文检索",
    version: "2.1.0",
    tags: ["科研"],
    layer: "hub",
    writable: false,
    agentIds: ["main"],
  },
];

const MARKET_CARDS: MarketplaceCard[] = [
  // 与本地 deep-research 同 slug，应合并去重而非重复出现
  {
    slug: "deep-research",
    kind: "skill",
    name: "深度研究与调研",
    description: "结构化深度调研报告",
    tags: ["科研"],
    category: "research",
    featuredRank: 1,
  },
  {
    slug: "hubspot-crm",
    kind: "skill",
    name: "HubSpot",
    description: "读取与检索 HubSpot CRM 联系人、公司与商机阶段。",
    tags: ["效率工具", "CRM"],
    category: "efficiency",
    useCases: ["看下 Acme 这家公司在 HubSpot 里的情况"],
    installCount: 120,
  },
  {
    slug: "moomoo-grid",
    kind: "skill",
    name: "moomoo 网格策略",
    description: "指导 AI 在 moomoo OpenAPI 上实现单标的基准价网格交易程序。",
    tags: ["量化", "数据"],
    category: "data",
    installCount: 88,
  },
];

function openDropdown(trigger: HTMLElement) {
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: "mouse" });
}

function renderWorkspace(props: Partial<SkillsWorkspaceViewProps> = {}) {
  return render(
    <ToastProvider>
      <TooltipProvider>
        <SkillsWorkspaceView auth={auth} {...props} />
      </TooltipProvider>
    </ToastProvider>,
  );
}

beforeEach(() => {
  vi.spyOn(api, "getPublicModels").mockResolvedValue({ models: [], lockedModels: [] });
  vi.spyOn(api, "listSkills").mockResolvedValue(LOCAL_SKILLS);
  vi.spyOn(api, "searchMarketplace").mockResolvedValue({ results: MARKET_CARDS, method: "all" });
  vi.spyOn(api, "listMarketplaceInstalled").mockResolvedValue([
    {
      slug: "deep-research",
      kind: "skill",
      version: "2.1.0",
      versionId: "ver-dr-210",
      name: "深度研究与调研",
      artifactHash: "h1",
      agentIds: ["main"],
      installedAt: "2026-08-01T00:00:00Z",
      listingState: "active",
    },
  ]);
  vi.spyOn(api, "listMyAgents").mockResolvedValue([
    { id: "main", slug: "main", name: "全能助手", description: "", installed: true, isDefault: true },
  ]);
  vi.spyOn(api, "getSkill").mockImplementation(
    async (_a, name) =>
      ({
        ...(LOCAL_SKILLS.find((s) => s.name === name) ?? { name, writable: false }),
        body: `# ${name}\n\n正文内容`,
        files: ["SKILL.md"],
      }) as SkillDetail,
  );
  vi.spyOn(api, "getSkillEvals").mockResolvedValue({ writable: true, evals: null, lastRun: null });
  vi.spyOn(api, "getMarketplaceDetail").mockImplementation(
    async (_a, slug) =>
      ({
        slug,
        kind: "skill",
        state: "active",
        ownerUserId: "u1",
        version: "1.2.4",
        versionId: `ver-${slug}`,
        name: MARKET_CARDS.find((c) => c.slug === slug)?.name ?? slug,
        description: MARKET_CARDS.find((c) => c.slug === slug)?.description ?? "社区技能简介",
        tags: MARKET_CARDS.find((c) => c.slug === slug)?.tags ?? [],
        artifactHash: "hash",
        rawArtifact: "---\nname: hubspot-crm\n---\n# HubSpot",
        rawSkillMd: "---\nname: hubspot-crm\n---\n# HubSpot",
        installCount: 120,
        category: MARKET_CARDS.find((c) => c.slug === slug)?.category ?? "efficiency",
        useCases: MARKET_CARDS.find((c) => c.slug === slug)?.useCases ?? [],
      }) as MarketplaceDetail,
  );
  vi.spyOn(api, "installMarketplace").mockResolvedValue({
    ok: true,
    slug: "hubspot-crm",
    kind: "skill",
    version: "1.2.4",
    note: "",
    installedDeps: 0,
    installedCapabilities: [],
    skippedOptional: [],
    needsAuthorization: [],
    ready: true,
  });
  vi.spyOn(api, "updateSkill").mockResolvedValue({ ok: true });
  vi.spyOn(api, "uninstallMarketplace").mockResolvedValue({ ok: true });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("SkillsWorkspaceView 技能商店首页（参考图 1）", () => {
  test("未登录态渲染登录引导并触发 onRequireLogin", () => {
    const onRequireLogin = vi.fn();
    renderWorkspace({ auth: null, onRequireLogin });

    expect(screen.getByText("登录后即可探索与管理技能")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "去登录" }));
    expect(onRequireLogin).toHaveBeenCalledTimes(1);
  });

  test("合并去重本地技能与社区市场，渲染「我的技能」入口卡、横向精选行、动态分类胶囊与推荐列表", async () => {
    renderWorkspace();

    const mineEntry = await screen.findByTestId("my-skills-entry-card");
    expect(mineEntry).toHaveTextContent("我的技能");
    expect(mineEntry).toHaveTextContent("使用过和我创建的技能");
    expect(screen.getByTestId("my-skills-count")).toHaveTextContent("3");

    // 横向精选行 + 推荐区去重（共 5 个唯一技能：3 本地 + 2 新增市场）
    expect(screen.getByTestId("skills-featured-strip")).toBeInTheDocument();
    const recList = screen.getByTestId("skills-recommended-list");
    expect(recList.querySelectorAll("[data-recommended-skill]")).toHaveLength(5);

    // 分类胶囊动态隐藏空类目（本批数据不含「研发编程」和「内容创作」）
    const catGroup = screen.getByRole("group", { name: "技能分类筛选" });
    expect(within(catGroup).getByRole("button", { name: "全部" })).toHaveAttribute("aria-pressed", "true");
    expect(within(catGroup).getByRole("button", { name: "数据分析" })).toBeInTheDocument();
    expect(within(catGroup).queryByRole("button", { name: "研发编程" })).not.toBeInTheDocument();

    // 切换「数据分析」只剩 moomoo 网格策略
    fireEvent.click(within(catGroup).getByRole("button", { name: "数据分析" }));
    expect(recList.querySelectorAll("[data-recommended-skill]")).toHaveLength(1);
    expect(within(recList).getByText("moomoo 网格策略")).toBeInTheDocument();
  });

  test("一键直装零打断：社区未装技能静默安装给主助手，本地停用技能静默启用，绝不弹智能体选择框", async () => {
    renderWorkspace();
    const recList = await screen.findByTestId("skills-recommended-list");

    // 1. 社区技能 HubSpot 点击 `+` 直接静默安装（默认 ["main"]）
    const hubspotBtn = within(recList).getByTestId("skill-quick-action-hubspot-crm");
    fireEvent.click(hubspotBtn);
    await waitFor(() => {
      expect(api.getMarketplaceDetail).toHaveBeenCalledWith(auth, "hubspot-crm");
      expect(api.installMarketplace).toHaveBeenCalledWith(auth, "ver-hubspot-crm", ["main"]);
    });
    expect(screen.queryByText(/适用智能体/)).not.toBeInTheDocument();

    // 2. 本地停用技能 weekly-writer 点击 `+` 直接启用
    const writerBtn = within(recList).getByTestId("skill-quick-action-weekly-writer");
    fireEvent.click(writerBtn);
    await waitFor(() => {
      expect(api.updateSkill).toHaveBeenCalledWith(auth, "weekly-writer", { agentIds: ["main"] });
    });
  });

  test("顶栏「新建」下拉支持对话引导创建、发布技能到社区与帮助按钮", async () => {
    const onAskInChat = vi.fn();
    const onOpenPublish = vi.fn();
    const onOpenHelp = vi.fn();
    renderWorkspace({ onAskInChat, onOpenPublish, onOpenHelp });

    await screen.findByTestId("skills-recommended-list");

    openDropdown(screen.getByTestId("skills-create-manage-trigger"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "对话引导创建" }));
    expect(onAskInChat).toHaveBeenCalledWith(CHAT_CREATE_TEMPLATES.skill);

    openDropdown(screen.getByTestId("skills-create-manage-trigger"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "发布技能到社区" }));
    expect(onOpenPublish).toHaveBeenCalledWith("skill");

    fireEvent.click(screen.getByRole("button", { name: "怎么用" }));
    expect(onOpenHelp).toHaveBeenCalledWith(PRODUCT_CAPABILITIES.skills.id);
  });

  test("社区市场为空时仍完整展示本地/平台技能流", async () => {
    vi.spyOn(api, "searchMarketplace").mockResolvedValue({ results: [], method: "all" });
    renderWorkspace();

    const recList = await screen.findByTestId("skills-recommended-list");
    expect(recList.querySelectorAll("[data-recommended-skill]")).toHaveLength(3);
    expect(within(recList).getByText("全能办公套件")).toBeInTheDocument();
  });
});

describe("SkillsWorkspaceView 二级「我的技能」与技能详情（参考图 2 / 3）", () => {
  test("点击「我的技能」进入二级视图，翡翠绿开关乐观启停，并可返回商店首页", async () => {
    renderWorkspace();
    fireEvent.click(await screen.findByTestId("my-skills-entry-card"));

    expect(await screen.findByRole("heading", { name: "我的技能" })).toBeInTheDocument();
    const myList = await screen.findByTestId("my-skills-list");
    expect(myList.querySelectorAll("[data-my-skill-card]")).toHaveLength(3);

    // 翡翠绿开关：关闭已启用的全能办公套件
    const officeSwitch = screen.getByRole("switch", { name: "停用 全能办公套件" });
    expect(officeSwitch).toHaveAttribute("aria-checked", "true");
    expect(officeSwitch.className).toContain("oc-skill-emerald-switch");
    fireEvent.click(officeSwitch);
    await waitFor(() => {
      expect(api.updateSkill).toHaveBeenCalledWith(auth, "office-suite", { agentIds: [] });
    });

    // 返回商店首页
    fireEvent.click(screen.getByRole("button", { name: "返回技能商店" }));
    expect(await screen.findByTestId("my-skills-entry-card")).toBeInTheDocument();
  });

  test("点击未安装社区技能卡片打开参考图 3 详情，点击「试试这样问我」直接跳对话，点击吸底「安装」静默安装", async () => {
    const onAskInChat = vi.fn();
    renderWorkspace({ onAskInChat });

    const recList = await screen.findByTestId("skills-recommended-list");
    fireEvent.click(within(recList).getByText("HubSpot"));

    expect(await screen.findByRole("heading", { name: "HubSpot" })).toBeInTheDocument();
    expect(screen.getByText("技能介绍")).toBeInTheDocument();
    expect(screen.getByText("擅长领域")).toBeInTheDocument();
    expect(screen.getByText("试试这样问我")).toBeInTheDocument();

    // 点击吸底全宽「安装」按钮
    const installBtn = screen.getByRole("button", { name: "安装" });
    fireEvent.click(installBtn);
    await waitFor(() => {
      expect(api.installMarketplace).toHaveBeenCalledWith(auth, "ver-hubspot-crm", ["main"]);
    });

    // 点击示例问句直接调用 onAskInChat
    const prompts = document.querySelectorAll<HTMLButtonElement>("[data-skill-example-prompt]");
    expect(prompts).toHaveLength(3);
    fireEvent.click(prompts[0]!);
    expect(onAskInChat).toHaveBeenCalledTimes(1);
  });
});
