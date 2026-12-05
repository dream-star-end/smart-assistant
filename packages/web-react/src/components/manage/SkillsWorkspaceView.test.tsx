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

    // 再次点击并「确认并安装」才发起安装
    fireEvent.click(hubspotBtn);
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

    // 第一次输入 "long" -> 等 250ms 发出慢请求
    fireEvent.change(searchInput, { target: { value: "long" } });
    await waitFor(() => expect(searchSpy).toHaveBeenCalledWith(auth, "long", "skill", 60), {
      timeout: 1500,
    });

    // 第二次输入 "longtail" -> 快请求先返回长尾技能
    fireEvent.change(searchInput, { target: { value: "longtail" } });
    await waitFor(() => expect(searchSpy).toHaveBeenCalledWith(auth, "longtail", "skill", 60), {
      timeout: 1500,
    });

    const recList = await screen.findByTestId("skills-recommended-list");
    expect(await within(recList).findByText("长尾个税申报助手")).toBeInTheDocument();

    // 迟到的旧请求 "long" 返回其他结果，应被请求序号丢弃，不能覆盖当前 "longtail" 结果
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
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByText("过期的旧搜索结果")).not.toBeInTheDocument();
    expect(within(recList).getByText("长尾个税申报助手")).toBeInTheDocument();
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
    fireEvent.click(await screen.findByRole("menuitem", { name: "从零新建技能" }));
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
