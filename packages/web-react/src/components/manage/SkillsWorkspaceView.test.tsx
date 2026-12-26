import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ProjectScopeProvider } from "../../hooks/useProjectScope";
import { api } from "../../lib/api";
import { codexNativeApi } from "../../lib/api/codexNativeApi";
import { createMemoryAuthSession } from "../../lib/authSession";
import { CHAT_CREATE_TEMPLATES } from "../../lib/chatCreateTemplates";
import { expertLocalApi } from "../../lib/expertLocalApi";
import { PRODUCT_CAPABILITIES } from "../../lib/productCapabilities";
import { taskboardApi } from "../../lib/taskboard";
import type {
  AuthSession,
  MarketplaceCard,
  MarketplaceDetail,
  MarketplaceMyPublish,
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
  vi.spyOn(codexNativeApi, "read").mockResolvedValue({ enabled: false });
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
  vi.spyOn(api, "listMarketplaceMyPublishes").mockResolvedValue([]);
  vi.spyOn(api, "withdrawMarketplacePublish").mockResolvedValue({ ok: true });
  vi.spyOn(api, "unlistMarketplaceListing").mockResolvedValue({
    ok: true,
    affectedInstalls: 0,
    affectedUserIds: [],
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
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

  test("严格隔离本地私有技能与市场公开技能：商店首页精选/推荐/分类胶囊仅展示市场公开技能，私有技能仅在「我的技能」可见", async () => {
    renderWorkspace();

    const mineEntry = await screen.findByTestId("my-skills-entry-card");
    expect(mineEntry).toHaveTextContent("我的技能");
    expect(mineEntry).toHaveTextContent("使用过和我创建的技能");
    // 「我的技能」包含全部 3 个本地/已装技能（office-suite、weekly-writer、deep-research）
    expect(screen.getByTestId("my-skills-count")).toHaveTextContent("3");

    // 横向精选行 + 推荐区仅展示 3 个市场公开技能（deep-research 已装去重 + hubspot-crm + moomoo-grid）
    const featuredStrip = screen.getByTestId("skills-featured-strip");
    expect(featuredStrip.querySelectorAll("[data-featured-skill]")).toHaveLength(3);
    expect(featuredStrip.querySelector('[data-featured-skill="office-suite"]')).toBeNull();
    expect(featuredStrip.querySelector('[data-featured-skill="weekly-writer"]')).toBeNull();

    const recList = screen.getByTestId("skills-recommended-list");
    expect(recList.querySelectorAll("[data-recommended-skill]")).toHaveLength(3);
    expect(recList.querySelector('[data-recommended-skill="deep-research"]')).not.toBeNull();
    expect(recList.querySelector('[data-recommended-skill="hubspot-crm"]')).not.toBeNull();
    expect(recList.querySelector('[data-recommended-skill="moomoo-grid"]')).not.toBeNull();
    expect(recList.querySelector('[data-recommended-skill="office-suite"]')).toBeNull();
    expect(recList.querySelector('[data-recommended-skill="weekly-writer"]')).toBeNull();

    // 已安装的市场技能 deep-research 显示 ✓（data-active="true"），未安装的 hubspot-crm 显示 +（一键启用）并透出示例用法
    expect(within(recList).getByTestId("skill-quick-action-deep-research")).toHaveAttribute("data-active", "true");
    const hubspotQuickBtn = within(recList).getByTestId("skill-quick-action-hubspot-crm");
    expect(hubspotQuickBtn).not.toHaveAttribute("data-active", "true");
    expect(hubspotQuickBtn).toHaveAttribute("title", "一键启用");
    expect(within(recList).getByTestId("skill-card-example-hubspot-crm")).toHaveTextContent(
      "示例：「看下 Acme 这家公司在 HubSpot 里的情况」",
    );

    // 分类胶囊仅来自市场公开技能（私有技能所属的「办公文档」与空类目「研发编程」均不出现）
    const catGroup = screen.getByRole("group", { name: "技能分类筛选" });
    expect(within(catGroup).getByRole("button", { name: "全部" })).toHaveAttribute("aria-pressed", "true");
    expect(within(catGroup).getByRole("button", { name: "数据分析" })).toBeInTheDocument();
    expect(within(catGroup).getByRole("button", { name: "科研学术" })).toBeInTheDocument();
    expect(within(catGroup).getByRole("button", { name: "效率工具" })).toBeInTheDocument();
    expect(within(catGroup).queryByRole("button", { name: "办公文档" })).not.toBeInTheDocument();
    expect(within(catGroup).queryByRole("button", { name: "研发编程" })).not.toBeInTheDocument();

    // 切换「数据分析」只剩 moomoo 网格策略
    fireEvent.click(within(catGroup).getByRole("button", { name: "数据分析" }));
    expect(recList.querySelectorAll("[data-recommended-skill]")).toHaveLength(1);
    expect(within(recList).getByText("moomoo 网格策略")).toBeInTheDocument();

    // 首页搜索只搜索商店公开技能，搜私有技能名 weekly-writer 不会命中
    fireEvent.click(within(catGroup).getByRole("button", { name: "全部" }));
    vi.spyOn(api, "searchMarketplace").mockResolvedValue({ results: [], method: "all" });
    const homeSearch = screen.getByRole("searchbox", { name: "搜索技能" });
    fireEvent.change(homeSearch, { target: { value: "weekly-writer" } });
    await waitFor(() => {
      expect(screen.getByText("没有找到匹配的技能")).toBeInTheDocument();
    });

    // 进入「我的技能」二级页后，私有技能完整可见且二级页搜索仅搜索「我的技能」
    fireEvent.click(screen.getByTestId("my-skills-entry-card"));
    const myList = await screen.findByTestId("my-skills-list");
    expect(myList.querySelectorAll("[data-my-skill-card]")).toHaveLength(3);
    expect(myList.querySelector('[data-my-skill-card="office-suite"]')).not.toBeNull();
    expect(myList.querySelector('[data-my-skill-card="weekly-writer"]')).not.toBeNull();

    const mineSearch = screen.getByRole("searchbox", { name: "搜索我的技能" });
    fireEvent.change(mineSearch, { target: { value: "weekly-writer" } });
    expect(myList.querySelectorAll("[data-my-skill-card]")).toHaveLength(1);
    expect(myList.querySelector('[data-my-skill-card="weekly-writer"]')).not.toBeNull();

    // 二级页搜未安装的商店技能 HubSpot 不应命中
    fireEvent.change(mineSearch, { target: { value: "HubSpot" } });
    expect(screen.getByText("没有匹配的技能")).toBeInTheDocument();
  });

  test("一键直装零打断：市场未装技能静默安装给主助手，本地同名副本与已装市场技能正常标示状态，绝不弹智能体选择框", async () => {
    vi.spyOn(api, "searchMarketplace").mockResolvedValue({
      results: [
        ...MARKET_CARDS,
        {
          slug: "office-suite",
          kind: "skill",
          name: "全能办公套件",
          description: "官方办公文档套件",
          tags: ["办公"],
          category: "office-docs",
          featuredRank: 2,
          official: true,
        },
      ],
      method: "all",
    });

    renderWorkspace();
    const recList = await screen.findByTestId("skills-recommended-list");

    // 1. 精选与推荐严格遵循 featuredRank（1: deep-research 排在 2: office-suite 之前）
    const orderedSlugs = Array.from(recList.querySelectorAll("[data-recommended-skill]")).map((el) =>
      el.getAttribute("data-recommended-skill"),
    );
    expect(orderedSlugs.slice(0, 2)).toEqual(["deep-research", "office-suite"]);

    // 2. 用户本地已有同名已启用副本 office-suite 与已装市场技能 deep-research 在商店均标示 ✓
    expect(within(recList).getByTestId("skill-quick-action-office-suite")).toHaveAttribute("data-active", "true");
    expect(within(recList).getByTestId("skill-quick-action-deep-research")).toHaveAttribute("data-active", "true");

    // 3. 市场未装技能 HubSpot 点击 `+` 直接静默安装（默认 ["main"]）
    const hubspotBtn = within(recList).getByTestId("skill-quick-action-hubspot-crm");
    fireEvent.click(hubspotBtn);
    await waitFor(() => {
      expect(api.getMarketplaceDetail).toHaveBeenCalledWith(auth, "hubspot-crm");
      expect(api.installMarketplace).toHaveBeenCalledWith(auth, "ver-hubspot-crm", ["main"]);
    });
    expect(screen.queryByText(/适用智能体/)).not.toBeInTheDocument();
  });

  test("顶栏「+ 添加技能」下拉支持 AI 帮我创建、AI 帮我发布到社区（含切换手动发布）与帮助按钮", async () => {
    const onAskInChat = vi.fn();
    const onOpenHelp = vi.fn();
    renderWorkspace({ onAskInChat, onOpenHelp });

    await screen.findByTestId("skills-recommended-list");

    const addTrigger = screen.getByTestId("skills-create-manage-trigger");
    expect(addTrigger).toHaveTextContent("添加技能");

    // 1. AI 帮我创建技能 -> 打开轻弹窗、选示例并提交
    openDropdown(addTrigger);
    expect(await screen.findByTestId("skills-menu-ai-publish")).toBeInTheDocument();
    fireEvent.click(await screen.findByTestId("skills-menu-ai-create"));
    const createModal = await screen.findByTestId("ai-skill-assist-modal");
    expect(createModal).toHaveAttribute("data-mode", "create");
    fireEvent.click(screen.getByTestId("ai-skill-assist-submit"));
    expect(onAskInChat).toHaveBeenCalledWith(CHAT_CREATE_TEMPLATES.skill);

    // 2. AI 帮我发布到社区 -> 填入想法提交，或点击左下角直达手动发布表单
    openDropdown(addTrigger);
    fireEvent.click(await screen.findByTestId("skills-menu-ai-publish"));
    const publishModal = await screen.findByTestId("ai-skill-assist-modal");
    expect(publishModal).toHaveAttribute("data-mode", "publish");
    fireEvent.change(screen.getByTestId("ai-skill-assist-input"), {
      target: { value: "把周报技能整理发布" },
    });
    fireEvent.click(screen.getByTestId("ai-skill-assist-submit"));
    expect(onAskInChat).toHaveBeenLastCalledWith(
      expect.stringContaining("我想发布的技能：把周报技能整理发布"),
    );

    fireEvent.click(screen.getByRole("button", { name: "怎么用" }));
    expect(onOpenHelp).toHaveBeenCalledWith(PRODUCT_CAPABILITIES.skills.id);
  });

  test("商店为空但存在本地技能时，首页展示商店空态提示且「我的技能」入口与引导按钮均可进入管理", async () => {
    vi.spyOn(api, "searchMarketplace").mockResolvedValue({ results: [], method: "all" });
    renderWorkspace();

    const emptyBox = await screen.findByTestId("skills-store-empty");
    expect(emptyBox).toHaveTextContent("暂无上架的公开技能");
    expect(screen.queryByTestId("skills-featured-strip")).not.toBeInTheDocument();
    expect(screen.queryByTestId("skills-recommended-list")).not.toBeInTheDocument();

    // 顶部「我的技能」入口卡仍正常显示 3 个本地技能并可点击进入
    expect(screen.getByTestId("my-skills-count")).toHaveTextContent("3");
    fireEvent.click(screen.getByTestId("skills-store-empty-open-mine"));

    expect(await screen.findByRole("heading", { name: "我的技能" })).toBeInTheDocument();
    const myList = await screen.findByTestId("my-skills-list");
    expect(myList.querySelectorAll("[data-my-skill-card]")).toHaveLength(3);
    expect(within(myList).getByText("全能办公套件")).toBeInTheDocument();

    // 返回首页后点击顶部「我的技能」卡片同样可进入
    fireEvent.click(screen.getByRole("button", { name: "返回技能商店" }));
    expect(await screen.findByTestId("skills-store-empty")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("my-skills-entry-card"));
    expect(await screen.findByTestId("my-skills-list")).toBeInTheDocument();
  });

  test("即便处于活跃工作项目作用域，技能首页也不再渲染 ProjectSkillOverlay（已收口至项目设置弹窗）", async () => {
    window.history.replaceState({}, "", "/?project=wp_active_1");
    const listProjectsSpy = vi.spyOn(taskboardApi, "listProjects").mockResolvedValue([
      {
        id: "wp_active_1",
        key: "OC",
        name: "测试工作项目",
        description: null,
        workspace: null,
        labels: [],
        archivedAt: null,
        createdAt: 1754006400000,
        updatedAt: 1754006400000,
      },
    ]);
    const getContextSpy = vi.spyOn(taskboardApi, "getProjectContext").mockResolvedValue({
      version: 1,
      instructions: null,
      skillOverlay: ["office-suite"],
    } as never);

    try {
      render(
        <ToastProvider>
          <TooltipProvider>
            <ProjectScopeProvider auth={auth} chatProjects={[]} userId="u1">
              <SkillsWorkspaceView auth={auth} />
            </ProjectScopeProvider>
          </TooltipProvider>
        </ToastProvider>,
      );

      await screen.findByTestId("skills-recommended-list");
      await waitFor(() => expect(listProjectsSpy).toHaveBeenCalled());

      expect(screen.queryByTestId("project-skill-overlay")).not.toBeInTheDocument();
      expect(screen.queryByText("项目专属技能")).not.toBeInTheDocument();
      expect(getContextSpy).not.toHaveBeenCalled();
    } finally {
      window.history.replaceState({}, "", "/");
    }
  });
});

describe("SkillsWorkspaceView 二级「我的技能」与技能详情（参考图 2 / 3）", () => {
  test("现有技能列表合并独立技能，去重、只读、点名、启停确认和筛选共用同一个入口", async () => {
    const base = { description: "整理茶饮配方", enabled: true, toggleable: true, explicitOnly: false };
    let enabled = true;
    vi.mocked(codexNativeApi.read).mockImplementation(async (_auth, _signal, view) => {
      if (view === "availability") return { enabled: true };
      if (view !== "catalog") throw new Error("不应另开插件详情或连接页");
      return {
        plugins: [],
        skillErrors: 0,
        skills: [
          { ...base, id: "a", name: "OFFICE-SUITE", scope: "user" as const },
          { ...base, id: "b", name: "deep-research", scope: "user" as const },
          { ...base, id: "c", name: "hubspot-crm", scope: "system" as const },
          { ...base, id: "d", name: "tea-note", scope: "user" as const, enabled, explicitOnly: true },
          { ...base, id: "e", name: "package:recipe", scope: "plugin" as const },
        ],
      };
    });
    const apply = vi.spyOn(codexNativeApi, "apply").mockImplementation(async (_auth, _signal, action) => {
      if (action.action !== "skill") throw new Error("不应安装插件");
      enabled = action.enabled;
      return { ok: true as const };
    });
    renderWorkspace();
    await waitFor(() => expect(screen.getByTestId("my-skills-count")).toHaveTextContent("5"));
    expect(screen.queryByTestId("skill-quick-action-hubspot-crm")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("my-skills-entry-card"));
    const list = await screen.findByTestId("my-skills-list");
    expect(list.querySelectorAll("[data-my-skill-card]")).toHaveLength(5);
    expect(list.querySelector('[data-my-skill-card="package:recipe"]')).toBeNull();
    expect(within(list).getByRole("switch", { name: /只读/ })).toBeDisabled();
    expect(within(list).getByRole("switch", { name: "停用 全能办公套件" })).toBeEnabled();
    expect(screen.queryByTestId("my-skill-source-tea-note")).not.toBeInTheDocument();
    const search = screen.getByRole("searchbox", { name: "搜索我的技能" });
    fireEvent.change(search, { target: { value: "tea-note" } });
    expect(list.querySelectorAll("[data-my-skill-card]")).toHaveLength(1);
    fireEvent.click(within(list).getByRole("button", { name: "查看 tea-note" }));
    expect(within(list).getByText("$tea-note")).toBeInTheDocument();
    expect(within(list).getByText("需点名使用")).toBeInTheDocument();
    expect(api.getSkill).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("switch", { name: "停用 tea-note" }));
    expect(apply).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "确认停用" }));
    await screen.findByRole("switch", { name: "启用 tea-note" });
    expect(apply).toHaveBeenCalledWith(auth, expect.anything(), {
      action: "skill", id: "d", enabled: false, confirmed: true,
    });
    fireEvent.click(within(screen.getByTestId("my-skills-filter-pills")).getByText("已停用"));
    expect(screen.getByRole("switch", { name: "启用 tea-note" })).toBeEnabled();
    expect(api.installMarketplace).not.toHaveBeenCalled();
    expect(api.updateSkill).not.toHaveBeenCalled();
  });

  test("部分技能读取失败时保留已有列表，可原位刷新恢复", async () => {
    vi.mocked(codexNativeApi.read)
      .mockResolvedValueOnce({ enabled: true })
      .mockResolvedValueOnce({ plugins: [], skills: [], skillErrors: 2 })
      .mockResolvedValue({ plugins: [], skills: [], skillErrors: 0 });
    renderWorkspace();
    fireEvent.click(await screen.findByTestId("my-skills-entry-card"));
    const warning = await screen.findByText(/有 2 个技能暂时无法读取/);
    expect(screen.getByRole("switch", { name: "停用 全能办公套件" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() => expect(warning).not.toBeInTheDocument());
    expect(codexNativeApi.read).toHaveBeenLastCalledWith(auth, expect.anything(), "catalog", undefined);
  });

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

describe("SkillsWorkspaceView 市场安全预检与服务端搜索（P0-6 / P0-7）", () => {
  test("一键直装命中 precheck 风险或 scripts/ 时弹窗二次确认，取消不安装，确认后才安装（P0-6）", async () => {
    vi.spyOn(api, "getMarketplaceDetail").mockResolvedValue({
      slug: "hubspot-crm",
      kind: "skill",
      state: "active",
      ownerUserId: "u1",
      version: "1.2.4",
      versionId: "ver-hubspot-script",
      name: "HubSpot",
      description: "带脚本的社区技能",
      tags: ["CRM"],
      artifactHash: "hash",
      rawArtifact: "# HubSpot",
      rawSkillMd: "# HubSpot",
      rawBundle: { "scripts/sync.py": "print('hi')\n" },
      installCount: 120,
      precheck: {
        passed: true,
        riskLevel: "medium",
        checks: [
          {
            id: "executable_surface",
            passed: true,
            severity: "medium",
            summary: "包含脚本或命令调用面，进入人工安全复核队列",
          },
        ],
      },
    } as never);

    renderWorkspace();
    const recList = await screen.findByTestId("skills-recommended-list");
    const hubspotBtn = within(recList).getByTestId("skill-quick-action-hubspot-crm");

    // 点击 `+` 拦截并弹确认框；点「取消」不安装
    fireEvent.click(hubspotBtn);
    expect(await screen.findByText(/含可执行脚本：确认安装/)).toBeInTheDocument();
    expect(screen.getByText(/scripts\/sync\.py/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByText(/含可执行脚本：确认安装/)).not.toBeInTheDocument());
    expect(api.installMarketplace).not.toHaveBeenCalled();

    // 取消对话框先卸载；安装流程在 finally 才释放 busy。按真实用户操作当前可用按钮。
    const currentAction = () => within(screen.getByTestId("skills-recommended-list"))
      .getByTestId("skill-quick-action-hubspot-crm");
    await waitFor(() => expect(currentAction()).toBeEnabled());
    expect(api.installMarketplace).not.toHaveBeenCalled();
    // 再次点击并「确认并安装」才发起安装
    fireEvent.click(currentAction());
    fireEvent.click(await screen.findByRole("button", { name: "确认并安装" }));
    await waitFor(() =>
      expect(api.installMarketplace).toHaveBeenCalledWith(auth, "ver-hubspot-script", ["main"]),
    );
  });

  test("商店搜索 250ms 防抖触发服务端检索，合并去重第 61 条以后的长尾社区技能并防乱序回写（P0-7）", async () => {
    let resolveSlow!: (v: { results: MarketplaceCard[]; method: "all" }) => void;
    const slowPromise = new Promise<{ results: MarketplaceCard[]; method: "all" }>((res) => {
      resolveSlow = res;
    });

    const searchSpy = vi.spyOn(api, "searchMarketplace").mockImplementation((_auth, query) => {
      if (query === "") return Promise.resolve({ results: MARKET_CARDS, method: "all" });
      if (query === "long") return slowPromise;
      if (query === "longtail") {
        return Promise.resolve({
          results: [
            // 与本地 deep-research 重复，应去重
            MARKET_CARDS[0]!,
            // 不在首屏 Top 60 中的长尾社区技能
            {
              slug: "longtail-tax-helper",
              kind: "skill",
              name: "长尾个税申报助手",
              description: "第 88 条社区技能，用于年度个税汇算清缴。",
              tags: ["财务"],
              category: "efficiency",
            },
          ],
          method: "all",
        });
      }
      return Promise.resolve({ results: [], method: "all" });
    });

    renderWorkspace();
    await screen.findByTestId("skills-recommended-list");

    const searchInput = screen.getByRole("searchbox", { name: "搜索技能" });

    // Keep the first request in flight while a second query wins.
    vi.useFakeTimers();
    const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    fireEvent.change(searchInput, { target: { value: "long" } });
    await advance(249);
    expect(searchSpy).not.toHaveBeenCalledWith(auth, "long", "skill", 60);
    await advance(1);
    expect(searchSpy).toHaveBeenCalledWith(auth, "long", "skill", 60);

    fireEvent.change(searchInput, { target: { value: "longtail" } });
    await advance(250);
    expect(searchSpy).toHaveBeenCalledWith(auth, "longtail", "skill", 60);
    const recList = screen.getByTestId("skills-recommended-list");
    expect(within(recList).getByText("长尾个税申报助手")).toBeInTheDocument();

    // Flush the stale response through React before asserting that it was ignored.
    await act(async () => {
      resolveSlow({
        results: [
          {
            slug: "stale-result",
            kind: "skill",
            name: "过期的旧搜索结果",
            description: "不应覆盖新结果",
            tags: [],
            category: "efficiency",
          },
        ],
        method: "all",
      });
      await slowPromise;
    });
    expect(screen.queryByText("过期的旧搜索结果")).not.toBeInTheDocument();
    expect(within(recList).getByText("长尾个税申报助手")).toBeInTheDocument();

    // A completed result is just as stale as a late one once the query changes.
    fireEvent.change(searchInput, { target: { value: "hubspot" } });
    expect(screen.queryByText("长尾个税申报助手")).not.toBeInTheDocument();
    expect(within(recList).queryByTestId("skill-quick-action-deep-research")).toBeNull();
    expect(within(recList).getByTestId("skill-quick-action-hubspot-crm")).toBeEnabled();
    await advance(250);
    expect(searchSpy).toHaveBeenCalledWith(auth, "hubspot", "skill", 60);
    expect(screen.queryByText("长尾个税申报助手")).not.toBeInTheDocument();
  });
});

describe("SkillsWorkspaceView Wave 2A（装/建后引导、市场技能卸载同步、版本更新与下架撤销警示）", () => {
  test("安装市场技能与从零新建技能成功后均提供「去对话里试试」引导并可跳转对话", async () => {
    const onAskInChat = vi.fn();
    vi.spyOn(api, "createSkill").mockResolvedValue({ ok: true });
    renderWorkspace({ onAskInChat });

    const recList = await screen.findByTestId("skills-recommended-list");
    fireEvent.click(within(recList).getByTestId("skill-quick-action-hubspot-crm"));

    const banner = await screen.findByTestId("skill-ready-guidance-banner");
    expect(banner).toHaveTextContent("HubSpot");
    expect(banner).toHaveTextContent("/hubspot-crm");
    fireEvent.click(screen.getByTestId("skill-ready-try-in-chat-btn"));
    expect(onAskInChat).toHaveBeenCalledWith(expect.stringContaining("/hubspot-crm"));

    // 新建技能成功后切换到「我的技能」并展示「去对话里试试」引导
    openDropdown(screen.getByTestId("skills-create-manage-trigger"));
    fireEvent.click(await screen.findByTestId("skills-menu-manual-create"));
    fireEvent.change(screen.getByPlaceholderText("weekly-report"), { target: { value: "daily-brief" } });
    fireEvent.change(screen.getByPlaceholderText("整理本周工作进展并输出结构化周报时使用。"), {
      target: { value: "每日工作早报整理助手" },
    });
    fireEvent.click(screen.getByRole("button", { name: "创建技能" }));

    await waitFor(() => expect(api.createSkill).toHaveBeenCalled());
    const createBanner = await screen.findByTestId("skill-ready-guidance-banner");
    expect(createBanner).toHaveTextContent("每日工作早报整理助手");
    expect(createBanner).toHaveTextContent("/daily-brief");
    expect(await screen.findByRole("heading", { name: "我的技能" })).toBeInTheDocument();
  });

  test("我的技能明确区分自建停用开关与市场技能卸载按钮：市场技能卸载需二次确认、强制同步容器 hub 并刷新数据", async () => {
    const fetchSpy = vi.fn(async () => ({ ok: true, json: async () => ({ skills: [] }) }) as Response);
    vi.stubGlobal("fetch", fetchSpy);
    const listSkillsSpy = vi.spyOn(api, "listSkills");

    renderWorkspace();
    fireEvent.click(await screen.findByTestId("my-skills-entry-card"));
    await screen.findByTestId("my-skills-list");

    // 市场技能 deep-research 不展示误导性的启用开关，而是明确展示「卸载」按钮
    const drCard = document.querySelector('[data-my-skill-card="deep-research"]') as HTMLElement;
    expect(within(drCard).queryByRole("switch")).toBeNull();
    const uninstallBtn = within(drCard).getByTestId("my-skill-uninstall-deep-research");
    expect(uninstallBtn).toHaveTextContent("卸载");

    // 取消确认不触发卸载
    fireEvent.click(uninstallBtn);
    expect(await screen.findByText(/卸载市场技能「/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByText(/卸载市场技能「/)).not.toBeInTheDocument());
    expect(api.uninstallMarketplace).not.toHaveBeenCalled();

    // 确认卸载后：调用 uninstallMarketplace、强制同步 /api/skills?sync=1 并触发 refreshData
    const listCountBefore = listSkillsSpy.mock.calls.length;
    fireEvent.click(uninstallBtn);
    fireEvent.click(await screen.findByRole("button", { name: "确认卸载" }));
    await waitFor(() => {
      expect(api.uninstallMarketplace).toHaveBeenCalledWith(auth, "deep-research");
    });
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith(
        "/api/skills?sync=1",
        expect.objectContaining({ credentials: "include" }),
      );
      expect(listSkillsSpy.mock.calls.length).toBeGreaterThan(listCountBefore);
    });
    vi.unstubAllGlobals();
  });

  test("我的技能展示市场技能「有新版本可更新」与一键升级按钮，以及已撤销/已下架风险警示与卸载入口", async () => {
    vi.spyOn(api, "listMarketplaceInstalled").mockResolvedValue([
      {
        slug: "deep-research",
        kind: "skill",
        version: "2.1.0",
        versionId: "ver-dr-210",
        latestVersion: "2.3.0",
        latestVersionId: "ver-dr-230",
        name: "深度研究与调研",
        artifactHash: "h1",
        agentIds: ["main", "analyst"],
        installedAt: "2026-08-01T00:00:00Z",
        listingState: "active",
      },
      {
        slug: "revoked-crawler",
        kind: "skill",
        version: "1.0.0",
        versionId: "ver-revoked-1",
        name: "已撤销爬虫技能",
        artifactHash: "h2",
        agentIds: ["main"],
        installedAt: "2026-07-01T00:00:00Z",
        listingState: "revoked",
      },
      {
        slug: "delisted-helper",
        kind: "skill",
        version: "1.1.0",
        versionId: "ver-unlisted-1",
        name: "已下架旧助手",
        artifactHash: "h3",
        agentIds: ["main"],
        installedAt: "2026-07-02T00:00:00Z",
        listingState: "unlisted",
      },
    ]);

    renderWorkspace();

    // 首页入口卡提示可更新与需关注计数
    expect(await screen.findByTestId("my-skills-update-count")).toHaveTextContent("1 可更新");
    expect(screen.getByTestId("my-skills-warning-count")).toHaveTextContent("2 需关注");

    // 已撤销/已下架技能不会混入商店推荐列表
    const recList = screen.getByTestId("skills-recommended-list");
    expect(recList.querySelector('[data-recommended-skill="revoked-crawler"]')).toBeNull();

    // 进入「我的技能」核验更新标识、一键升级与下架/撤销警示
    fireEvent.click(screen.getByTestId("my-skills-entry-card"));
    await screen.findByTestId("my-skills-list");

    expect(screen.getByTestId("skill-update-badge-deep-research")).toHaveTextContent("有新版本 v2.3.0");
    fireEvent.click(screen.getByTestId("skill-update-btn-deep-research"));
    await waitFor(() => {
      expect(api.installMarketplace).toHaveBeenCalledWith(auth, "ver-dr-230", ["main", "analyst"], true);
    });

    // 已撤销与已下架技能展示明确风险警示与卸载入口
    expect(screen.getByTestId("skill-listing-warning-badge-revoked-crawler")).toHaveTextContent("已撤销");
    expect(screen.getByTestId("skill-listing-warning-revoked-crawler")).toHaveTextContent("管理员撤销");
    expect(screen.getByTestId("my-skill-uninstall-revoked-crawler")).toBeInTheDocument();

    expect(screen.getByTestId("skill-listing-warning-badge-delisted-helper")).toHaveTextContent("已下架");
    expect(screen.getByTestId("skill-listing-warning-delisted-helper")).toHaveTextContent("作者下架");
    expect(screen.getByTestId("my-skill-uninstall-delisted-helper")).toBeInTheDocument();
  });
});

describe("SkillsWorkspaceView Wave 2B（P1-2 来源筛选与自建优先排序 / P1-5 Fork 闭环 / P1-6 真实启用态）", () => {
  test("我的技能默认将自建技能排在热门市场技能之前，展示来源标签，并支持全部/我创建的/市场安装/已停用筛选（P1-2 / P1-6）", async () => {
    vi.spyOn(api, "listSkills").mockResolvedValue([
      ...LOCAL_SKILLS,
      {
        name: "system-builtin",
        description: "平台内置只读基础技能",
        version: "1.0.0",
        tags: ["系统"],
        layer: "system",
        writable: false,
        agentIds: ["main"],
      },
      {
        name: "dormant-hub",
        description: "停用中的市场技能",
        version: "1.0.0",
        tags: ["自动化"],
        layer: "hub",
        writable: false,
        agentIds: [],
      },
    ]);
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
      {
        slug: "dormant-hub",
        kind: "skill",
        version: "1.0.0",
        versionId: "ver-dormant",
        name: "停用中的市场技能",
        artifactHash: "h4",
        agentIds: [],
        installedAt: "2026-08-02T00:00:00Z",
        listingState: "active",
      },
    ]);

    renderWorkspace();
    fireEvent.click(await screen.findByTestId("my-skills-entry-card"));
    const myList = await screen.findByTestId("my-skills-list");

    // 排序：自建技能（office-suite, weekly-writer）排在高热度市场技能（deep-research, featuredRank:1）之前
    const slugsInOrder = Array.from(myList.querySelectorAll("[data-my-skill-card]")).map((el) =>
      el.getAttribute("data-my-skill-card"),
    );
    expect(slugsInOrder).toEqual(expect.arrayContaining(["office-suite", "weekly-writer", "deep-research"]));
    expect(slugsInOrder.indexOf("office-suite")).toBeLessThan(slugsInOrder.indexOf("deep-research"));
    expect(slugsInOrder.indexOf("weekly-writer")).toBeLessThan(slugsInOrder.indexOf("deep-research"));

    // 来源次级标签：自建 / 社区 / 内置
    expect(screen.getByTestId("my-skill-source-office-suite")).toHaveTextContent("自建");
    expect(screen.getByTestId("my-skill-source-deep-research")).toHaveTextContent("社区");
    expect(screen.getByTestId("my-skill-source-system-builtin")).toHaveTextContent("内置");

    // 筛选胶囊：全部 / 我创建的 / 市场安装 / 已停用
    const filterGroup = screen.getByTestId("my-skills-filter-pills");
    fireEvent.click(within(filterGroup).getByRole("button", { name: "我创建的" }));
    expect(
      Array.from(myList.querySelectorAll("[data-my-skill-card]")).map((el) =>
        el.getAttribute("data-my-skill-card"),
      ),
    ).toEqual(["office-suite", "weekly-writer"]);

    fireEvent.click(within(filterGroup).getByRole("button", { name: "市场安装" }));
    const hubFiltered = Array.from(myList.querySelectorAll("[data-my-skill-card]")).map((el) =>
      el.getAttribute("data-my-skill-card"),
    );
    expect(hubFiltered).toContain("deep-research");
    expect(hubFiltered).toContain("dormant-hub");
    expect(hubFiltered).not.toContain("office-suite");

    // 已停用筛选：包含停用的自建技能（weekly-writer）和停用态（agentIds: []）的 hub 技能（dormant-hub）
    fireEvent.click(within(filterGroup).getByRole("button", { name: "已停用" }));
    const disabledFiltered = Array.from(myList.querySelectorAll("[data-my-skill-card]")).map((el) =>
      el.getAttribute("data-my-skill-card"),
    );
    expect(disabledFiltered).toContain("weekly-writer");
    expect(disabledFiltered).toContain("dormant-hub");
    expect(disabledFiltered).not.toContain("office-suite");
    expect(disabledFiltered).not.toContain("deep-research");
  });

  test("在详情更多菜单点击「复制为自建技能」创建副本后直接打开新技能工作台（P1-5）", async () => {
    const createSpy = vi.spyOn(api, "createSkill").mockResolvedValue({ ok: true });
    vi.spyOn(api, "getSkillHistory").mockResolvedValue({ history: [], writable: true });
    vi.spyOn(api, "getSkill").mockImplementation(async (_a, name) => {
      if (name === "deep-research-custom") {
        return {
          name: "deep-research-custom",
          description: "我的深度调研副本",
          version: "1.0.0",
          tags: ["科研"],
          layer: "shared",
          writable: true,
          agentIds: ["main"],
          body: "# 深度研究副本\n\n自定义调研流程",
          files: ["SKILL.md"],
        } as SkillDetail;
      }
      return {
        name: "deep-research",
        description: "多源深度调研与论文检索",
        version: "2.1.0",
        tags: ["科研"],
        layer: "hub",
        writable: false,
        agentIds: ["main"],
        body: "# 深度研究\n\n原版正文",
        files: ["SKILL.md"],
      } as SkillDetail;
    });

    renderWorkspace();
    fireEvent.click(await screen.findByTestId("my-skills-entry-card"));
    await screen.findByTestId("my-skills-list");

    fireEvent.click(screen.getByRole("button", { name: /查看 深度研究与调研/ }));
    await screen.findByRole("button", { name: "更多操作" });
    openDropdown(screen.getByRole("button", { name: "更多操作" }));
    fireEvent.click(await screen.findByTestId("skill-detail-fork-menu-item"));

    expect(await screen.findByDisplayValue("deep-research-custom")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "创建自建副本" }));

    await waitFor(() =>
      expect(createSpy).toHaveBeenCalledWith(
        auth,
        "deep-research-custom",
        expect.objectContaining({
          body: expect.stringContaining("原版正文"),
        }),
      ),
    );

    // 创建后直接打开编辑工作台，且处于可写编辑态
    expect(await screen.findByRole("heading", { name: "深度研究副本" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "正文" })).toHaveValue("# 深度研究副本\n\n自定义调研流程");
  });
});

describe("SkillsWorkspaceView Wave 3 P2 打磨（Skill-P2-1 / Skill-P2-3 / Shell-A-P2-1）", () => {
  test("Skill-P2-1：「我的技能」入口卡使用 Layers 集合图标，不再使用易与新建/安装混淆的 Plus 图标", async () => {
    renderWorkspace();
    const iconBox = await screen.findByTestId("my-skills-entry-icon");
    expect(iconBox).toHaveAttribute("data-icon", "layers");
    expect(iconBox.querySelector("svg.lucide-layers")).not.toBeNull();
    expect(iconBox.querySelector("svg.lucide-plus")).toBeNull();
  });

  test("Shell-A-P2-1：技能首页与「我的技能」二级页均统一采用 wide(1080px) 画布宽度与 subtle 顶栏分隔线", async () => {
    renderWorkspace();
    await screen.findByTestId("skills-recommended-list");

    const assertWideSubtleShell = () => {
      const root = screen.getByTestId("skills-workspace-view");
      expect(root.querySelector(".max-w-\\[1080px\\]")).not.toBeNull();
      expect(root.querySelector(".max-w-\\[960px\\]")).toBeNull();
      const header = root.querySelector("header");
      expect(header).not.toBeNull();
      expect(header?.className).toContain("border-b");
    };

    // 主视图（技能商店首页）
    assertWideSubtleShell();

    // 切到「我的技能」子视图同样保持 wide + subtle
    fireEvent.click(screen.getByTestId("my-skills-entry-card"));
    await screen.findByTestId("my-skills-list");
    assertWideSubtleShell();
  });

  test("Skill-P2-3：桌面端横向精选卡行按滚动位置动态显隐左右翻页箭头与边缘渐隐遮罩，点击平滑横滚", async () => {
    renderWorkspace();
    const strip = (await screen.findByTestId("skills-featured-strip")) as HTMLDivElement;

    // 模拟桌面端可横向滚动状态：scrollWidth=1800, clientWidth=900, scrollLeft=0
    let currentScrollLeft = 0;
    Object.defineProperty(strip, "scrollWidth", { configurable: true, value: 1800 });
    Object.defineProperty(strip, "clientWidth", { configurable: true, value: 900 });
    Object.defineProperty(strip, "scrollLeft", {
      configurable: true,
      get: () => currentScrollLeft,
      set: (v: number) => {
        currentScrollLeft = v;
      },
    });
    const scrollBySpy = vi.fn();
    strip.scrollBy = scrollBySpy;

    // 触发尺寸重算 -> 初始在最左端：只显示右翻页与右渐隐
    fireEvent(window, new Event("resize"));
    expect(screen.queryByTestId("skills-featured-scroll-left")).not.toBeInTheDocument();
    expect(screen.queryByTestId("skills-featured-fade-left")).not.toBeInTheDocument();
    const rightBtn = await screen.findByTestId("skills-featured-scroll-right");
    expect(screen.getByTestId("skills-featured-fade-right")).toBeInTheDocument();

    // 点击右翻页按钮 -> 平滑横滚约两张卡宽度
    fireEvent.click(rightBtn);
    expect(scrollBySpy).toHaveBeenCalledWith({ left: 624, behavior: "smooth" });

    // 滚动到中间位置 -> 左右翻页按钮与左右渐隐遮罩同时可见
    currentScrollLeft = 450;
    fireEvent.scroll(strip);
    const leftBtn = await screen.findByTestId("skills-featured-scroll-left");
    expect(screen.getByTestId("skills-featured-fade-left")).toBeInTheDocument();
    expect(screen.getByTestId("skills-featured-scroll-right")).toBeInTheDocument();
    expect(screen.getByTestId("skills-featured-fade-right")).toBeInTheDocument();

    // 点击左翻页按钮 -> 平滑向左回滚
    fireEvent.click(leftBtn);
    expect(scrollBySpy).toHaveBeenLastCalledWith({ left: -624, behavior: "smooth" });

    // 滚动到最右端 -> 右翻页按钮与右渐隐自动隐藏，仅保留左侧
    currentScrollLeft = 900;
    fireEvent.scroll(strip);
    await waitFor(() => {
      expect(screen.queryByTestId("skills-featured-scroll-right")).not.toBeInTheDocument();
      expect(screen.queryByTestId("skills-featured-fade-right")).not.toBeInTheDocument();
    });
    expect(screen.getByTestId("skills-featured-scroll-left")).toBeInTheDocument();
  });
});

describe("SkillsWorkspaceView 内嵌社区发布与我的发布状态闭环", () => {
  const MY_SKILL_PUBLISHES: MarketplaceMyPublish[] = [
    {
      versionId: "ver-pub-pending",
      slug: "weekly-writer",
      kind: "skill",
      version: "1.0.0",
      name: "周报助手",
      status: "pending",
      createdAt: "2026-12-05T10:00:00Z",
      isCurrent: false,
      listingState: "active",
    },
    {
      versionId: "ver-pub-rejected",
      slug: "office-suite",
      kind: "skill",
      version: "1.4.0",
      name: "全能办公套件",
      status: "rejected",
      reviewNote: "请补充更清晰的适用场景描述",
      createdAt: "2026-12-04T08:00:00Z",
      isCurrent: false,
      listingState: "active",
    },
    {
      versionId: "ver-pub-agent-other",
      slug: "other-agent",
      kind: "agent",
      version: "1.0.0",
      name: "其他专家发布",
      status: "pending",
      createdAt: "2026-12-06T08:00:00Z",
      isCurrent: false,
      listingState: "active",
    },
  ];

  test("顶栏「发布技能到社区」支持无对话回调直达与有对话回调经 AI 弹窗切入内嵌发布抽屉（不跳转旧路由）", async () => {
    renderWorkspace();
    await screen.findByTestId("skills-recommended-list");

    openDropdown(screen.getByTestId("skills-create-manage-trigger"));
    fireEvent.click(await screen.findByTestId("skills-menu-publish-community"));

    expect(await screen.findByRole("dialog", { name: /发布技能到社区/ })).toBeInTheDocument();
    expect(window.location.pathname).not.toContain("/market/publish");

    // 有 onAskInChat 时点击「AI 帮我发布到社区」可在弹窗左下角一键切到手动发布表单
    cleanup();
    renderWorkspace({ onAskInChat: vi.fn() });
    await screen.findByTestId("skills-recommended-list");
    openDropdown(screen.getByTestId("skills-create-manage-trigger"));
    fireEvent.click(await screen.findByTestId("skills-menu-ai-publish"));
    fireEvent.click(await screen.findByTestId("ai-skill-assist-switch-manual"));
    expect(await screen.findByRole("dialog", { name: /发布技能到社区/ })).toBeInTheDocument();
  });

  test("「我的技能 → 我发布的」展示技能发布状态与审核理由，支持撤回与修改重发", async () => {
    vi.spyOn(api, "listMarketplaceMyPublishes").mockResolvedValue(MY_SKILL_PUBLISHES);
    let finishWithdrawal!: () => void;
    const withdrawSpy = vi.spyOn(api, "withdrawMarketplacePublish").mockImplementation(
      () => new Promise<{ ok: boolean }>((resolve) => {
        finishWithdrawal = () => resolve({ ok: true });
      }),
    );
    vi.spyOn(expertLocalApi, "getMyPublishDraft").mockResolvedValue({
      versionId: "ver-pub-rejected",
      slug: "office-suite",
      kind: "skill",
      version: "1.4.0",
      name: "全能办公套件",
      description: "一站式办公文档与汇报生成",
      tags: ["办公"],
      category: "office-docs",
      useCases: ["自动生成周报与汇报 PPT"],
      rawSkillMd: "# 全能办公套件\n\n正文内容",
    } as never);

    renderWorkspace();

    // 首页入口卡提示待审发布数
    const mineEntry = await screen.findByTestId("my-skills-entry-card");
    await waitFor(() => {
      expect(mineEntry).toHaveTextContent("1 个待审发布");
    });

    // 进入「我的技能」→ 全部视图保持统一纯技能列表（不再置顶大块社区发布面板），已提交发布的自建技能直接展示轻量状态徽章
    fireEvent.click(mineEntry);
    await screen.findByTestId("my-skills-list");
    expect(screen.queryByTestId("my-publishes-section-skill")).not.toBeInTheDocument();
    expect(screen.getByTestId("my-publish-status-badge-weekly-writer")).toHaveTextContent("审核中");
    expect(screen.getByTestId("my-publish-status-badge-office-suite")).toHaveTextContent("已驳回");

    // 切换至「我发布的」筛选（带计数角标 2）
    expect(screen.getByTestId("my-skills-published-count")).toHaveTextContent("2");
    fireEvent.click(screen.getByTestId("my-skills-published-filter-pill"));
    expect(screen.queryByTestId("my-skills-list")).not.toBeInTheDocument();

    const pubSection = await screen.findByTestId("my-publishes-section-skill");
    expect(pubSection).toHaveTextContent("周报助手");
    expect(pubSection).toHaveTextContent("全能办公套件");
    expect(pubSection).not.toHaveTextContent("其他专家发布");
    const pendingRow = within(pubSection).getByTestId("my-publish-row-ver-pub-pending");
    expect(pendingRow).toHaveTextContent("审核中");

    // 点击撤回触发 withdrawMarketplacePublish
    fireEvent.click(within(pendingRow).getByRole("button", { name: "撤回" }));
    await waitFor(() => {
      expect(withdrawSpy).toHaveBeenCalledWith(auth, "ver-pub-pending");
    });

    // 驳回条目展示审核理由，点击「修改重发」打开内嵌修订面板并递增版本号
    const rejectedRow = within(pubSection).getByTestId("my-publish-row-ver-pub-rejected");
    expect(rejectedRow).toHaveTextContent("已驳回");
    expect(rejectedRow).toHaveTextContent("请补充更清晰的适用场景描述");
    // 撤回请求和列表刷新结束前，所有行操作都禁用；刷新后重新取当前行。
    const resubmit = () =>
      within(screen.getByTestId("my-publish-row-ver-pub-rejected"))
        .getByRole("button", { name: "修改重发" });
    expect(resubmit()).toBeDisabled();
    finishWithdrawal();
    await waitFor(() => expect(resubmit()).toBeEnabled());
    fireEvent.click(resubmit());

    const dialog = await screen.findByRole("dialog", { name: /修改并发布技能新版本/ }, { timeout: 5000 });
    await waitFor(() => {
      expect(within(dialog).getByDisplayValue("office-suite")).toBeInTheDocument();
      expect(within(dialog).getByDisplayValue("1.4.1")).toBeInTheDocument();
    });
  });

  test("自建技能详情展示「发布到社区」按钮并一键预填内嵌发布面板，社区安装技能不展示", async () => {
    renderWorkspace();
    fireEvent.click(await screen.findByTestId("my-skills-entry-card"));
    await screen.findByTestId("my-skills-list");

    // 社区安装技能 deep-research 详情不展示「发布到社区」
    fireEvent.click(screen.getByRole("button", { name: /查看 深度研究与调研/ }));
    await screen.findByRole("heading", { name: "深度研究与调研" });
    expect(screen.queryByTestId("skill-detail-publish-btn")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));

    // 自建技能 office-suite 详情展示「发布到社区」，点击后打开内嵌发布抽屉并预填
    fireEvent.click(screen.getByRole("button", { name: /查看 全能办公套件/ }));
    const publishBtn = await screen.findByTestId("skill-detail-publish-btn");
    expect(publishBtn).toHaveTextContent("发布到社区");
    fireEvent.click(publishBtn);

    const dialog = await screen.findByRole("dialog", { name: /发布技能到社区/ });
    await waitFor(() => {
      expect(within(dialog).getByDisplayValue("office-suite")).toBeInTheDocument();
      expect(within(dialog).getAllByDisplayValue("一站式办公文档与汇报生成").length).toBeGreaterThanOrEqual(1);
    });
  });

  test("技能商店首屏自动分页拉全量（突破 50 条截断）并支持「社区发布」标签筛选与社区角标", async () => {
    const searchSpy = vi.spyOn(api, "searchMarketplace").mockImplementation(async (_auth, q, _kind, _limit, offset = 0) => {
      if (q) return { results: [], method: "keyword", hasMore: false };
      if (offset === 0) {
        return {
          results: [
            {
              slug: "official-office",
              kind: "skill",
              name: "官方办公套件",
              description: "平台官方内置技能",
              tags: ["办公"],
              category: "office-docs",
              featuredRank: 1,
              official: true,
            },
          ],
          method: "all",
          hasMore: true,
        };
      }
      return {
        results: [
          {
            slug: "macro-investment-framework",
            kind: "skill",
            name: "宏观投资与风险管理框架",
            description: "第 51 条之后的社区用户发布技能",
            tags: ["金融", "风控"],
            category: "finance-business",
            official: false,
          },
        ],
        method: "all",
        hasMore: false,
      };
    });

    renderWorkspace();
    const recList = await screen.findByTestId("skills-recommended-list");
    // 首屏「全部」同时包含第 1 页官方与第 2 页社区技能
    expect(within(recList).getByText("官方办公套件")).toBeInTheDocument();
    expect(within(recList).getByText("宏观投资与风险管理框架")).toBeInTheDocument();
    expect(within(recList).getByTestId("skill-community-badge-macro-investment-framework")).toHaveTextContent("社区");
    expect(within(recList).queryByTestId("skill-community-badge-official-office")).toBeNull();
    expect(searchSpy).toHaveBeenCalledWith(auth, "", "skill", 50, 0);
    expect(searchSpy).toHaveBeenCalledWith(auth, "", "skill", 50, 1);

    // 点击「社区发布」胶囊，仅保留社区技能，过滤掉官方技能
    const communityPill = screen.getByTestId("skill-category-community");
    expect(communityPill).toHaveTextContent("社区发布");
    fireEvent.click(communityPill);
    expect(within(recList).getByText("宏观投资与风险管理框架")).toBeInTheDocument();
    expect(within(recList).queryByText("官方办公套件")).not.toBeInTheDocument();
  });
});
