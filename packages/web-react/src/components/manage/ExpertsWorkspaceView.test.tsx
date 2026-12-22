import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { MAIN_AGENT } from "../../lib/agents";
import { api } from "../../lib/api";
import { createMemoryAuthSession } from "../../lib/authSession";
import { CHAT_CREATE_TEMPLATES } from "../../lib/chatCreateTemplates";
import { setDeveloperModeEnabled } from "../../lib/developerMode";
import { expertLocalApi } from "../../lib/expertLocalApi";
import { PRODUCT_CAPABILITIES } from "../../lib/productCapabilities";
import type {
  AuthSession,
  MarketplaceCard,
  MarketplaceDetail,
  MarketplaceInstallResult,
  MarketplaceInstalled,
  MarketplaceMyAgent,
  MarketplaceMyPublish,
} from "../../lib/types";
import { ToastProvider, TooltipProvider } from "../ui";
import { formatPluginAuthDisplayName } from "./ExpertDetailView";
import {
  ExpertsWorkspaceView,
  type ExpertsWorkspaceViewProps,
} from "./ExpertsWorkspaceView";

const auth: AuthSession = createMemoryAuthSession(() => {}, "tok");

const MY_AGENTS: MarketplaceMyAgent[] = [
  {
    id: "main",
    slug: "main",
    name: "全能助手",
    description: "默认全能智能体",
    installed: true,
    isDefault: true,
  },
  {
    id: "coding-assistant",
    slug: "coding-assistant",
    name: "编程专家",
    description: "一站式编程助手",
    installed: true,
    preset: true,
  },
  {
    id: "research-assistant",
    slug: "research-assistant",
    name: "科研专家",
    description: "一站式科研文献专家",
    installed: true,
    preset: true,
  },
  {
    id: "office-assistant",
    slug: "office-assistant",
    name: "办公专家",
    description: "周报与汇报文档交付专家",
    installed: true,
    preset: true,
  },
  {
    id: "general-assistant",
    slug: "general-assistant",
    name: "通用专家",
    description: "跨领域日常协作搭档",
    installed: true,
    preset: true,
  },
  {
    id: "security-architect",
    slug: "security-architect",
    name: "架构与安全审计专家",
    description: "只读安全与架构体检专家",
    avatarEmoji: "🛡️",
    installed: true,
    preset: true,
  },
  {
    id: "business-research-analyst",
    slug: "business-research-analyst",
    name: "商业研报与投研分析师",
    description: "商业与行业研究专家",
    avatarEmoji: "📑",
    installed: true,
    preset: true,
  },
  {
    id: "product-manager",
    slug: "product-manager",
    name: "产品经理专家",
    description: "结构化产品策划专家",
    avatarEmoji: "📋",
    installed: true,
    preset: true,
  },
];

const MARKET_CARDS: MarketplaceCard[] = [
  {
    slug: "coding-assistant",
    kind: "agent",
    name: "编程专家",
    description: "一站式编程助手",
    tags: ["编程", "代码"],
    preset: true,
    category: "coding-dev",
  },
  {
    slug: "job-advisor",
    kind: "agent",
    name: "求职顾问",
    description: "自动搜索匹配职位、智能定制简历、生成结构化投递清单。",
    tags: ["职位搜索", "简历定制", "投递管理"],
    category: "office-docs",
    installCount: 128,
  },
];

function openDropdown(trigger: HTMLElement) {
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: "mouse" });
}

function renderView(props: Partial<ExpertsWorkspaceViewProps> = {}) {
  const onSummonExpert = props.onSummonExpert ?? vi.fn();
  return {
    onSummonExpert,
    ...render(
      <ToastProvider>
        <TooltipProvider>
          <ExpertsWorkspaceView
            auth={auth}
            currentAgent={MAIN_AGENT}
            onSummonExpert={onSummonExpert}
            {...props}
          />
        </TooltipProvider>
      </ToastProvider>,
    ),
  };
}

beforeEach(() => {
  vi.spyOn(api, "listMyAgents").mockResolvedValue(MY_AGENTS);
  vi.spyOn(api, "listMarketplaceInstalled").mockResolvedValue([]);
  vi.spyOn(api, "searchMarketplace").mockResolvedValue({
    results: MARKET_CARDS,
    method: "all",
  });
  vi.spyOn(api, "getPublicModels").mockResolvedValue({
    models: [{ id: "glm-5.3-zai", display_name: "GLM 5.3", engine: "ccb" }],
    lockedModels: [],
  });
  vi.spyOn(api, "getMarketplaceDetail").mockRejectedValue(new Error("no detail mock"));
  vi.spyOn(api, "listMarketplaceMyPublishes").mockResolvedValue([]);
  vi.spyOn(expertLocalApi, "listLocalAgents").mockResolvedValue([]);
  vi.spyOn(expertLocalApi, "getAgentPersona").mockResolvedValue({ text: "", path: "" });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  setDeveloperModeEnabled(false);
});

describe("ExpertsWorkspaceView", () => {
  test("未登录态渲染登录引导并触发 onRequireLogin", () => {
    const onRequireLogin = vi.fn();
    renderView({ auth: null, onRequireLogin });

    expect(screen.getByText("登录后即可浏览并召唤专家")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "去登录" }));
    expect(onRequireLogin).toHaveBeenCalledTimes(1);
  });

  test("严格按后端权威目录渲染（无 3 位幽灵预设），去重合并且头像失败降级不含 🤖", async () => {
    renderView();

    expect(await screen.findByTestId("expert-scenarios-strip")).toBeInTheDocument();
    expect(screen.getByTestId("expert-scenario-scene-research")).toBeInTheDocument();
    expect(screen.getByTestId("expert-scenario-scene-coding")).toBeInTheDocument();
    expect(screen.getByTestId("expert-scenario-scene-office")).toBeInTheDocument();
    expect(screen.getByTestId("expert-scenario-scene-daily")).toBeInTheDocument();

    const grid = await screen.findByTestId("experts-grid");
    expect(grid.querySelectorAll('[data-testid="expert-card-coding-assistant"]')).toHaveLength(1);
    expect(await screen.findByTestId("expert-card-job-advisor")).toBeInTheDocument();
    expect(screen.getByText("求职顾问")).toBeInTheDocument();

    // 遗留 P0-1：绝不出现无后端 seed 的幽灵专家
    expect(screen.queryByTestId("expert-card-auditor")).not.toBeInTheDocument();
    expect(screen.queryByTestId("expert-card-explorer")).not.toBeInTheDocument();
    expect(screen.queryByTestId("expert-card-personal-butler")).not.toBeInTheDocument();

    // 图片加载失败优雅降级为渐变+首字且不含 🤖
    const codingCard = screen.getByTestId("expert-card-coding-assistant");
    const img = codingCard.querySelector("img");
    expect(img).toHaveAttribute("src", "/assets/experts/coding-assistant.webp");
    fireEvent.error(img!);
    expect(codingCard.querySelector("img")).toBeNull();
    expect(codingCard.textContent).not.toContain("🤖");
    expect(codingCard.querySelector('[data-avatar-fallback="true"]')).toBeInTheDocument();
  });

  test("后端关闭科研门控（listMyAgents 不返回 research-assistant）时自动隐藏科研专家与科研专家团", async () => {
    vi.spyOn(api, "listMyAgents").mockResolvedValue(
      MY_AGENTS.filter((row) => row.id !== "research-assistant"),
    );
    vi.spyOn(api, "searchMarketplace").mockResolvedValue({
      results: [
        ...MARKET_CARDS,
        {
          slug: "research-assistant",
          kind: "agent",
          name: "科研专家",
          description: "科研文献专家",
          tags: ["科研"],
          preset: true,
          category: "research-academic",
        },
      ],
      method: "all",
    });

    renderView();

    await screen.findByTestId("expert-card-coding-assistant");
    expect(screen.queryByTestId("expert-card-research-assistant")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("experts-tab-teams"));
    await screen.findByTestId("expert-teams-grid");
    expect(screen.queryByTestId("expert-team-card-team-research")).not.toBeInTheDocument();
    expect(screen.getByTestId("expert-team-card-team-engineering")).toBeInTheDocument();
    expect(screen.getByTestId("expert-team-card-team-office")).toBeInTheDocument();
  });

  test("支持专家 / 专家团切换、自动隐藏空类目，以及场景卡直达详情并召唤专家团", async () => {
    const { onSummonExpert } = renderView();

    await screen.findByTestId("expert-card-research-assistant");

    fireEvent.click(screen.getByTestId("experts-tab-teams"));
    expect(await screen.findByTestId("expert-teams-grid")).toBeInTheDocument();
    expect(screen.getByTestId("expert-team-card-team-research")).toBeInTheDocument();
    expect(screen.getByTestId("expert-team-card-team-engineering")).toBeInTheDocument();
    expect(screen.getByTestId("expert-team-mode-team-research")).toHaveTextContent("并行蜂群");
    expect(screen.getByTestId("expert-team-mode-team-council-review")).toHaveTextContent("圆桌会诊");
    expect(screen.getByTestId("expert-team-mode-team-office")).toHaveTextContent("专家协作");
    expect(screen.queryByTestId("expert-category-office-docs")).not.toBeInTheDocument();
    expect(screen.getByTestId("expert-category-research-academic")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("scenario-item-team-research"));
    expect(await screen.findByTestId("expert-detail-view")).toBeInTheDocument();
    expect(screen.getByText("专家团详情")).toBeInTheDocument();
    expect(screen.getByText("多源文献深研与核验团")).toBeInTheDocument();
    expect(screen.getByTestId("expert-team-detail-mode-badge")).toHaveTextContent("并行蜂群");
    expect(screen.getByTestId("expert-team-guardrail-card")).toBeInTheDocument();
    expect(screen.getByTestId("expert-team-roles-list")).toHaveTextContent("@fact-verifier");

    fireEvent.click(screen.getByTestId("expert-summon-button"));
    expect(onSummonExpert).toHaveBeenCalledTimes(1);
    expect(onSummonExpert).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: expect.objectContaining({ id: "research-assistant" }),
        teamPreset: expect.objectContaining({
          id: "team-research",
          collabMode: "swarm",
          playbookId: "multi-source-lit-verify",
          executionMode: "swarm_playbook",
        }),
      }),
    );
  });

  test("详情页拉取并展示社区专家 manifest（绑定模型、工具权限、组合能力、审核背书、安装量与可展开人设）", async () => {
    const longPersona = `${"你是一位资深求职与职业规划顾问，擅长岗位拆解、简历量化改写与模拟面试。".repeat(10)}尾段验证标记`;
    vi.spyOn(api, "getMarketplaceDetail").mockResolvedValue({
      slug: "job-advisor",
      kind: "agent",
      state: "active",
      ownerUserId: "u1",
      version: "1.2.0",
      versionId: "ver-job-manifest",
      name: "求职顾问",
      description: "自动搜索匹配职位",
      tags: ["职位搜索"],
      artifactHash: "hash-m",
      rawArtifact: "{}",
      installCount: 1280,
      reviewSource: "manual",
      manifest: {
        model: "glm-5.3-zai",
        toolsets: ["core", "web_context"],
        capabilities: [
          { kind: "skill", slug: "resume-polish", optional: false },
          { kind: "plugin", slug: "boss-jobs", optional: true },
        ],
        persona: longPersona,
      },
      capabilityReadiness: {
        ready: true,
        requirements: [
          { kind: "skill", slug: "resume-polish", optional: false, status: "ready" },
          { kind: "plugin", slug: "boss-jobs", optional: true, status: "needs_authorization" },
        ],
        needsAuthorization: [],
      },
    } as unknown as MarketplaceDetail);

    renderView();
    fireEvent.click(await screen.findByTestId("expert-card-job-advisor"));

    // 普通用户默认折叠原始 toolsets / capability slugs 在「高级配置 / 查看源码」之后，突出简介与示例问句
    const advDetails = (await screen.findByTestId(
      "expert-advanced-config-details",
    )) as HTMLDetailsElement;
    expect(advDetails.open).toBe(false);
    expect(within(advDetails).getByText("高级配置 / 查看源码")).toBeInTheDocument();

    const manifestSection = await screen.findByTestId("expert-manifest-section");
    expect(advDetails).toContainElement(manifestSection);
    expect(screen.getByTestId("expert-manifest-review-badge")).toHaveTextContent("人工审核通过");
    expect(screen.getByTestId("expert-manifest-version")).toHaveTextContent("v1.2.0");
    expect(screen.getByTestId("expert-manifest-install-count")).toHaveTextContent("次安装");
    expect(screen.getByTestId("expert-manifest-model")).toHaveTextContent("glm-5.3-zai");
    expect(screen.getByTestId("expert-manifest-toolsets")).toHaveTextContent("核心工具");
    expect(screen.getByTestId("expert-manifest-toolsets")).toHaveTextContent("网页提取");
    expect(screen.getByTestId("expert-manifest-capabilities")).toHaveTextContent("技能: resume-polish · 已就绪");
    expect(screen.getByTestId("expert-manifest-capabilities")).toHaveTextContent("插件: boss-jobs（可选） · 待授权");

    // 开启开发者模式后自动展开「高级配置 / 查看源码」
    setDeveloperModeEnabled(true);
    await waitFor(() => expect(advDetails.open).toBe(true));

    // 人设默认折叠，点击展开后显示尾段标记
    expect(screen.getByTestId("expert-manifest-persona").textContent).not.toContain("尾段验证标记");
    fireEvent.click(screen.getByTestId("expert-manifest-persona-toggle"));
    expect(screen.getByTestId("expert-manifest-persona").textContent).toContain("尾段验证标记");
  });

  test("已装社区专家支持新版本「立即更新」与二次确认「卸载专家」闭环", async () => {
    const onAgentsChanged = vi.fn();
    const installedAgentRow: MarketplaceMyAgent = {
      id: "job-advisor",
      slug: "job-advisor",
      name: "求职顾问",
      description: "自动搜索匹配职位",
      installed: true,
      preset: false,
    };
    const installedMeta: MarketplaceInstalled = {
      slug: "job-advisor",
      kind: "agent",
      version: "1.0.0",
      versionId: "ver-old-1",
      latestVersion: "2.0.0",
      latestVersionId: "ver-new-2",
      name: "求职顾问",
      artifactHash: "h1",
      installedAt: "2026-12-01T00:00:00Z",
      listingState: "active",
    };

    vi.spyOn(api, "listMyAgents").mockResolvedValue([...MY_AGENTS, installedAgentRow]);
    vi.spyOn(api, "listMarketplaceInstalled").mockResolvedValue([installedMeta]);
    const installSpy = vi.spyOn(api, "installMarketplace").mockResolvedValue({
      ok: true,
      slug: "job-advisor",
      kind: "agent",
      version: "2.0.0",
      note: "updated",
      installedDeps: 0,
      installedCapabilities: [],
      skippedOptional: [],
      needsAuthorization: [],
      ready: true,
    } as MarketplaceInstallResult);
    const uninstallSpy = vi
      .spyOn(api, "uninstallMarketplace")
      .mockResolvedValue({ ok: true });

    renderView({ onAgentsChanged });

    const card = await screen.findByTestId("expert-card-job-advisor");
    expect(card).toHaveTextContent("可更新");
    fireEvent.click(card);

    // 发现新版本提示与更新闭环
    const updateNotice = await screen.findByTestId("expert-update-notice");
    expect(updateNotice).toHaveTextContent("v2.0.0");
    fireEvent.click(screen.getByRole("button", { name: "立即更新" }));
    await waitFor(() => {
      expect(installSpy).toHaveBeenCalledWith(auth, "ver-new-2");
    });
    await waitFor(() => {
      expect(screen.getByTestId("expert-uninstall-trigger")).not.toBeDisabled();
    });

    // 卸载两步确认闭环
    fireEvent.click(screen.getByTestId("expert-uninstall-trigger"));
    fireEvent.click(await screen.findByTestId("expert-uninstall-confirm"));
    await waitFor(() => {
      expect(uninstallSpy).toHaveBeenCalledWith(auth, "job-advisor");
      expect(screen.queryByTestId("expert-detail-view")).not.toBeInTheDocument();
    });
    expect(onAgentsChanged).toHaveBeenCalled();
  });

  test("私用专家极简创建/编辑/删除表单直连 /api/agents 并即时刷新目录", async () => {
    const onAgentsChanged = vi.fn();
    const privateStore: Array<{
      id: string;
      displayName: string;
      description: string;
      avatarEmoji: string;
      model: string;
      source: "private";
      personaText: string;
    }> = [];

    vi.spyOn(expertLocalApi, "listLocalAgents").mockImplementation(async () =>
      privateStore.map((item) => ({
        id: item.id,
        displayName: item.displayName,
        description: item.description,
        avatarEmoji: item.avatarEmoji,
        model: item.model,
        source: item.source,
      })),
    );
    const createSpy = vi
      .spyOn(expertLocalApi, "createPrivateAgent")
      .mockImplementation(async (_auth, input) => {
        const rec = {
          id: input.id,
          displayName: input.displayName,
          description: input.description ?? "",
          avatarEmoji: input.avatarEmoji ?? "✨",
          model: input.model ?? "auto",
          source: "private" as const,
          personaText: input.personaText ?? "",
        };
        privateStore.push(rec);
        return rec;
      });
    const updateSpy = vi
      .spyOn(expertLocalApi, "updatePrivateAgent")
      .mockImplementation(async (_auth, id, input) => {
        const target = privateStore.find((item) => item.id === id)!;
        if (input.displayName) target.displayName = input.displayName;
        if (input.description !== undefined) target.description = input.description;
        if (input.personaText !== undefined) target.personaText = input.personaText;
        return target;
      });
    const deleteSpy = vi
      .spyOn(expertLocalApi, "deletePrivateAgent")
      .mockImplementation(async (_auth, id) => {
        const idx = privateStore.findIndex((item) => item.id === id);
        if (idx >= 0) privateStore.splice(idx, 1);
      });
    vi.spyOn(expertLocalApi, "getAgentPersona").mockImplementation(async (_auth, id) => {
      const target = privateStore.find((item) => item.id === id);
      return { text: target?.personaText ?? "", path: "" };
    });

    renderView({ onAgentsChanged });
    await screen.findByTestId("experts-grid");

    // 1. 通过顶栏「+ 添加专家 → 手动新建私用专家」创建个人私用专家
    openDropdown(screen.getByTestId("experts-add-menu-trigger"));
    fireEvent.click(await screen.findByTestId("experts-menu-manual-create"));
    expect(await screen.findByTestId("expert-private-form")).toBeInTheDocument();
    fireEvent.change(screen.getByTestId("expert-private-name-input"), {
      target: { value: "Weekly Writer" },
    });
    fireEvent.change(screen.getByTestId("expert-private-desc-input"), {
      target: { value: "把零散记录整理成结构化周报" },
    });
    fireEvent.change(screen.getByTestId("expert-private-persona-input"), {
      target: { value: "你是我的专属周报助理，保持简洁。" },
    });
    fireEvent.click(screen.getByTestId("expert-private-submit"));

    await waitFor(() => {
      expect(createSpy).toHaveBeenCalledWith(
        auth,
        expect.objectContaining({
          id: "weekly-writer",
          displayName: "Weekly Writer",
          description: "把零散记录整理成结构化周报",
          model: "auto",
          personaText: "你是我的专属周报助理，保持简洁。",
        }),
      );
    });

    const createdCard = await screen.findByTestId("expert-card-weekly-writer");
    expect(createdCard).toHaveTextContent("Weekly Writer");
    expect(createdCard).toHaveTextContent("私用");

    // 2. 打开私用专家详情并编辑
    fireEvent.click(createdCard);
    expect(await screen.findByTestId("expert-private-config-section")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("expert-edit-private-button"));
    const nameInput = await screen.findByTestId("expert-private-name-input");
    fireEvent.change(nameInput, { target: { value: "周报精炼官" } });
    fireEvent.click(screen.getByTestId("expert-private-submit"));

    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledWith(
        auth,
        "weekly-writer",
        expect.objectContaining({ displayName: "周报精炼官" }),
      );
    });

    // 3. 删除私用专家
    fireEvent.click(screen.getByTestId("expert-delete-private-trigger"));
    fireEvent.click(screen.getByTestId("expert-delete-private-confirm"));
    await waitFor(() => {
      expect(deleteSpy).toHaveBeenCalledWith(auth, "weekly-writer");
      expect(screen.queryByTestId("expert-card-weekly-writer")).not.toBeInTheDocument();
    });
    expect(onAgentsChanged).toHaveBeenCalled();
  });

  test("详情页点击「试试这样问我」可召唤内置专家并预填对应问题", async () => {
    const { onSummonExpert } = renderView();

    fireEvent.click(await screen.findByTestId("expert-card-research-assistant"));
    expect(await screen.findByTestId("expert-detail-view")).toBeInTheDocument();
    expect(screen.getByText("能力介绍")).toBeInTheDocument();
    expect(screen.getByText("擅长领域")).toBeInTheDocument();
    expect(screen.getByText("试试这样问我")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("expert-sample-prompt-0"));
    expect(onSummonExpert).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: expect.objectContaining({ id: "research-assistant" }),
        prompt: expect.stringContaining("文献"),
        teamPreset: null,
      }),
    );
  });

  test("未安装社区专家点击「试试这样问我」时自动静默安装并召唤", async () => {
    const onAgentsChanged = vi.fn();
    const { onSummonExpert } = renderView({ onAgentsChanged });

    const getDetailSpy = vi.spyOn(api, "getMarketplaceDetail").mockResolvedValue({
      slug: "job-advisor",
      kind: "agent",
      state: "active",
      ownerUserId: "u1",
      version: "1.0.0",
      versionId: "ver-job-1",
      name: "求职顾问",
      description: "自动搜索匹配职位",
      tags: ["职位搜索"],
      artifactHash: "hash1",
      rawArtifact: "{}",
      installCount: 128,
    } as MarketplaceDetail);

    const installSpy = vi.spyOn(api, "installMarketplace").mockResolvedValue({
      ok: true,
      slug: "job-advisor",
      kind: "agent",
      version: "1.0.0",
      note: "ok",
      installedDeps: 0,
      installedCapabilities: [],
      skippedOptional: [],
      needsAuthorization: [],
      ready: true,
    } as MarketplaceInstallResult);

    fireEvent.click(await screen.findByTestId("expert-card-job-advisor"));
    expect(await screen.findByText("社区专家 · 召唤时自动安装")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("expert-sample-prompt-1"));

    await waitFor(() => {
      expect(getDetailSpy).toHaveBeenCalledWith(auth, "job-advisor");
      expect(installSpy).toHaveBeenCalledWith(auth, "ver-job-1");
      expect(onAgentsChanged).toHaveBeenCalledTimes(1);
      expect(onSummonExpert).toHaveBeenCalledWith(
        expect.objectContaining({
          agent: expect.objectContaining({ id: "job-advisor", installed: true }),
          prompt: expect.any(String),
          teamPreset: null,
        }),
      );
    });
  });

  test("静默安装若返回 ready=false（必需插件未授权），禁止继续召唤并仅保留去授权主操作（专家 P0-3）", async () => {
    const onOpenPluginAuth = vi.fn();
    const { onSummonExpert } = renderView({ onOpenPluginAuth });

    vi.spyOn(api, "getMarketplaceDetail").mockResolvedValue({
      slug: "job-advisor",
      kind: "agent",
      state: "active",
      ownerUserId: "u1",
      version: "1.0.0",
      versionId: "ver-job-2",
      name: "求职顾问",
      description: "自动搜索匹配职位",
      tags: ["职位搜索"],
      artifactHash: "hash2",
      rawArtifact: "{}",
      installCount: 128,
    } as MarketplaceDetail);

    vi.spyOn(api, "installMarketplace").mockResolvedValue({
      ok: true,
      slug: "job-advisor",
      kind: "agent",
      version: "1.0.0",
      note: "ok",
      installedDeps: 1,
      installedCapabilities: [],
      skippedOptional: [],
      needsAuthorization: ["notion"],
      ready: false,
    } as MarketplaceInstallResult);

    fireEvent.click(await screen.findByTestId("expert-card-job-advisor"));
    fireEvent.click(screen.getByTestId("expert-summon-button"));

    const notice = await screen.findByTestId("expert-auth-notice");
    expect(notice).toHaveTextContent("完成必需插件授权后即可启用");
    expect(onSummonExpert).not.toHaveBeenCalled();

    expect(screen.queryByRole("button", { name: "继续召唤专家" })).not.toBeInTheDocument();
    expect(screen.getByTestId("expert-summon-button")).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "去授权插件" }));
    expect(onOpenPluginAuth).toHaveBeenCalledWith("notion");
    expect(onSummonExpert).not.toHaveBeenCalled();
  });

  test("静默安装若仅可选插件待授权（ready=true），支持去授权或继续召唤（专家 P0-3）", async () => {
    const onOpenPluginAuth = vi.fn();
    const { onSummonExpert } = renderView({ onOpenPluginAuth });

    vi.spyOn(api, "getMarketplaceDetail").mockResolvedValue({
      slug: "job-advisor",
      kind: "agent",
      state: "active",
      ownerUserId: "u1",
      version: "1.0.0",
      versionId: "ver-job-3",
      name: "求职顾问",
      description: "自动搜索匹配职位",
      tags: ["职位搜索"],
      artifactHash: "hash3",
      rawArtifact: "{}",
      installCount: 128,
    } as MarketplaceDetail);

    vi.spyOn(api, "installMarketplace").mockResolvedValue({
      ok: true,
      slug: "job-advisor",
      kind: "agent",
      version: "1.0.0",
      note: "ok",
      installedDeps: 1,
      installedCapabilities: [],
      skippedOptional: [],
      needsAuthorization: ["notion"],
      ready: true,
    } as MarketplaceInstallResult);

    fireEvent.click(await screen.findByTestId("expert-card-job-advisor"));
    fireEvent.click(screen.getByTestId("expert-summon-button"));

    expect(await screen.findByTestId("expert-auth-notice")).toBeInTheDocument();
    expect(onSummonExpert).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "去授权插件" }));
    expect(onOpenPluginAuth).toHaveBeenCalledWith("notion");

    fireEvent.click(screen.getByRole("button", { name: "继续召唤专家" }));
    expect(onSummonExpert).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: expect.objectContaining({ id: "job-advisor", installed: true, ready: true }),
      }),
    );
  });

  test("顶栏统一为「+ 添加专家」Agent-first 下拉菜单与胶囊搜索框，「我的专家」升级为首页独立入口卡与双列二级页", async () => {
    const onAskInChat = vi.fn();
    const onOpenHelp = vi.fn();
    renderView({ onAskInChat, onOpenHelp });

    expect(await screen.findByTestId("expert-card-job-advisor")).toBeInTheDocument();

    // 胶囊搜索框（rounded-full）与唯一主下拉按钮（无重复的独立新建/管理按钮）
    const desktopSearch = screen.getByRole("searchbox", { name: "搜索专家或专家团" });
    expect(desktopSearch.className).toContain("rounded-full");
    expect(screen.queryByTestId("experts-create-private-btn")).not.toBeInTheDocument();
    expect(screen.queryByTestId("experts-manage-trigger")).not.toBeInTheDocument();

    // 分段切换栏只保留「专家」「专家团」，不再内嵌「我的专家」Tab
    expect(screen.getByTestId("experts-tab-experts")).toBeInTheDocument();
    expect(screen.getByTestId("experts-tab-teams")).toBeInTheDocument();
    expect(screen.queryByTestId("experts-mine-toggle")).not.toBeInTheDocument();

    // 首页顶部独立「我的专家」入口卡展示数量与头像预览，点击进入独立双列二级页
    const entryCard = screen.getByTestId("my-experts-entry-card");
    expect(entryCard).toHaveTextContent("我的专家");
    expect(screen.getByTestId("my-experts-count")).toHaveTextContent(String(MY_AGENTS.length));
    expect(screen.getByTestId("experts-installed-strip")).toBeInTheDocument();

    fireEvent.click(entryCard);
    expect(await screen.findByTestId("my-experts-header")).toBeInTheDocument();
    const myGrid = await screen.findByTestId("my-experts-grid");
    expect(myGrid.className).toContain("grid-cols-1");
    expect(myGrid.className).toContain("md:grid-cols-2");
    expect(screen.queryByTestId("expert-card-job-advisor")).not.toBeInTheDocument();
    expect(screen.getByTestId("expert-card-coding-assistant")).toBeInTheDocument();

    // 点击返回按钮回到专家商店首页
    fireEvent.click(screen.getByTestId("my-experts-back"));
    expect(await screen.findByTestId("expert-card-job-advisor")).toBeInTheDocument();

    // 帮助按钮直接可见并触发回调
    fireEvent.click(screen.getByRole("button", { name: "怎么用" }));
    expect(onOpenHelp).toHaveBeenCalledWith(PRODUCT_CAPABILITIES.agents.id);

    // 顶栏「+ 添加专家」菜单：AI 帮我定制专家 -> 轻弹窗提交发回对话
    const addTrigger = screen.getByTestId("experts-add-menu-trigger");
    expect(addTrigger).toHaveTextContent("添加专家");
    openDropdown(addTrigger);
    expect(await screen.findByTestId("experts-menu-ai-publish")).toBeInTheDocument();
    fireEvent.click(await screen.findByTestId("experts-menu-ai-create"));
    const assistModal = await screen.findByTestId("ai-agent-assist-modal");
    expect(assistModal).toHaveAttribute("data-mode", "create");
    fireEvent.click(screen.getByTestId("ai-agent-assist-submit"));
    expect(onAskInChat).toHaveBeenCalledWith(CHAT_CREATE_TEMPLATES.agent);

    // AI 帮我发布到社区 -> 填入需求发回对话
    openDropdown(addTrigger);
    fireEvent.click(await screen.findByTestId("experts-menu-ai-publish"));
    const publishAssist = await screen.findByTestId("ai-agent-assist-modal");
    expect(publishAssist).toHaveAttribute("data-mode", "publish");
    fireEvent.change(screen.getByTestId("ai-agent-assist-input"), {
      target: { value: "把周报整理专家分享给社区" },
    });
    fireEvent.click(screen.getByTestId("ai-agent-assist-submit"));
    expect(onAskInChat).toHaveBeenLastCalledWith(
      expect.stringContaining("我想发布的专家：把周报整理专家分享给社区"),
    );
  });

  test("已就绪专家卡片渲染一键开聊按钮且无嵌套 button，点击直接触发 onSummonExpert 且不进详情页", async () => {
    const { onSummonExpert } = renderView();

    const mainQuickChat = await screen.findByTestId("expert-quick-chat-main");
    const codingQuickChat = screen.getByTestId("expert-quick-chat-coding-assistant");
    const researchQuickChat = screen.getByTestId("expert-quick-chat-research-assistant");

    expect(mainQuickChat).toHaveTextContent("继续对话");
    expect(codingQuickChat).toHaveTextContent("对话");
    expect(researchQuickChat).toHaveTextContent("对话");

    // 卡片外层为语义化容器（严禁 button 嵌套 button）
    const codingCard = screen.getByTestId("expert-card-coding-assistant");
    expect(codingCard.tagName).toBe("ARTICLE");
    expect(codingQuickChat.closest("button")?.parentElement?.closest("button")).toBeNull();

    // 点击一键开聊直接召唤，不进入详情页
    fireEvent.click(codingQuickChat);
    expect(onSummonExpert).toHaveBeenCalledTimes(1);
    expect(onSummonExpert).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: expect.objectContaining({ id: "coding-assistant" }),
        teamPreset: null,
      }),
    );
    expect(screen.queryByTestId("expert-detail-view")).not.toBeInTheDocument();

    // 点击卡片主体仍正常打开详情页
    fireEvent.click(codingCard);
    expect(await screen.findByTestId("expert-detail-view")).toBeInTheDocument();
  });

  test("未安装、待授权或 ready=false 的专家卡片不渲染一键开聊按钮，点击卡片仍可进入详情页", async () => {
    vi.spyOn(api, "listMyAgents").mockResolvedValue([
      ...MY_AGENTS,
      {
        id: "pending-auth-expert",
        slug: "pending-auth-expert",
        name: "待授权专家",
        description: "需要插件授权后才能一键开聊",
        installed: true,
        capabilityReadiness: {
          installed: true,
          ready: true,
          requirements: [],
          needsAuthorization: ["notion"],
        },
      },
      {
        id: "unready-expert",
        slug: "unready-expert",
        name: "不可用专家",
        description: "必需能力尚未就绪",
        installed: true,
        capabilityReadiness: {
          installed: true,
          ready: false,
          requirements: [],
          needsAuthorization: ["github"],
        },
      },
    ]);

    const { onSummonExpert } = renderView();

    // 等待列表数据加载完毕
    const jobCard = await screen.findByTestId("expert-card-job-advisor");
    const pendingAuthCard = await screen.findByTestId("expert-card-pending-auth-expert");
    const unreadyCard = await screen.findByTestId("expert-card-unready-expert");

    // 三类未就绪/未安装/待授权卡片均不展示一键开聊按钮
    expect(screen.queryByTestId("expert-quick-chat-job-advisor")).not.toBeInTheDocument();
    expect(screen.queryByTestId("expert-quick-chat-pending-auth-expert")).not.toBeInTheDocument();
    expect(screen.queryByTestId("expert-quick-chat-unready-expert")).not.toBeInTheDocument();

    // 点击未安装卡片正常进入详情页
    fireEvent.click(jobCard);
    expect(await screen.findByTestId("expert-detail-view")).toBeInTheDocument();
    expect(onSummonExpert).not.toHaveBeenCalled();

    // 返回列表后，点击待授权卡片与不可用卡片同样进入详情页
    fireEvent.click(screen.getByTestId("expert-detail-back"));
    fireEvent.click(await screen.findByTestId("expert-card-pending-auth-expert"));
    expect(await screen.findByTestId("expert-auth-notice")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("expert-detail-back"));
    fireEvent.click(await screen.findByTestId("expert-card-unready-expert"));
    expect(await screen.findByTestId("expert-auth-notice")).toBeInTheDocument();
    expect(screen.getByTestId("expert-summon-button")).toBeDisabled();
    expect(pendingAuthCard).not.toBeInTheDocument();
    expect(unreadyCard).not.toBeInTheDocument();
  });

  test("已就绪专家团卡片一键开聊直接触发 onSummonExpert 带 teamPreset，队长待授权时不渲染快捷按钮", async () => {
    const { onSummonExpert } = renderView();

    fireEvent.click(screen.getByTestId("experts-tab-teams"));
    const teamQuickChat = await screen.findByTestId("expert-team-quick-chat-team-research");
    const teamCard = screen.getByTestId("expert-team-card-team-research");
    expect(teamCard.tagName).toBe("ARTICLE");

    fireEvent.click(teamQuickChat);
    expect(onSummonExpert).toHaveBeenCalledTimes(1);
    expect(onSummonExpert).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: expect.objectContaining({ id: "research-assistant" }),
        teamPreset: expect.objectContaining({
          id: "team-research",
          collabMode: "swarm",
        }),
      }),
    );
    expect(screen.queryByTestId("expert-detail-view")).not.toBeInTheDocument();

    // 重新渲染：队长专家处于待授权状态时，该团队卡片不显示一键开聊，点击卡片仍可进详情
    cleanup();
    vi.spyOn(api, "listMyAgents").mockResolvedValue([
      ...MY_AGENTS,
      {
        id: "research-assistant",
        slug: "research-assistant",
        name: "科研专家",
        description: "待授权状态",
        installed: true,
        preset: true,
        capabilityReadiness: {
          installed: true,
          ready: false,
          requirements: [],
          needsAuthorization: ["zotero"],
        },
      },
    ]);

    renderView();
    fireEvent.click(screen.getByTestId("experts-tab-teams"));
    const gatedTeamCard = await screen.findByTestId("expert-team-card-team-research");
    await waitFor(() => {
      expect(
        screen.queryByTestId("expert-team-quick-chat-team-research"),
      ).not.toBeInTheDocument();
    });
    // 其他队长就绪的团队仍提供一键开聊
    expect(screen.getByTestId("expert-team-quick-chat-team-engineering")).toBeInTheDocument();

    fireEvent.click(gatedTeamCard);
    expect(await screen.findByTestId("expert-detail-view")).toBeInTheDocument();
  });

  test("未登录态展示精选专家预览且不触发接口调用，点击预览卡片触发 onRequireLogin（P1-7）", () => {
    const onRequireLogin = vi.fn();
    renderView({ auth: null, onRequireLogin });

    expect(screen.getByText("登录后即可浏览并召唤专家")).toBeInTheDocument();
    expect(screen.getByTestId("experts-guest-preview")).toBeInTheDocument();
    expect(api.listMyAgents).not.toHaveBeenCalled();
    expect(api.searchMarketplace).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("guest-expert-card-coding-assistant"));
    expect(onRequireLogin).toHaveBeenCalledTimes(1);
  });

  test("接口失败时不静默吞错，展示带「重试」按钮的轻提示并可点击恢复（P1-3）", async () => {
    const searchSpy = vi
      .spyOn(api, "searchMarketplace")
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValueOnce({ results: MARKET_CARDS, method: "all" });

    renderView();

    const errNotice = await screen.findByTestId("experts-load-error");
    expect(errNotice).toHaveTextContent("社区专家目录加载失败");
    expect(screen.queryByTestId("expert-card-job-advisor")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByTestId("expert-card-job-advisor")).toBeInTheDocument();
    expect(screen.queryByTestId("experts-load-error")).not.toBeInTheDocument();
    expect(searchSpy).toHaveBeenCalledTimes(2);
  });

  test("卡片清晰区分「默认」「官方」「已安装」「社区」身份标签，并支持 250ms 防抖后端检索与「加载更多」（P1-3）", async () => {
    vi.spyOn(api, "listMyAgents").mockResolvedValue([
      ...MY_AGENTS,
      {
        id: "installed-community",
        slug: "installed-community",
        name: "已装社区专家",
        description: "用户从社区安装的专家",
        installed: true,
        preset: false,
      },
    ]);
    const searchSpy = vi
      .spyOn(api, "searchMarketplace")
      .mockImplementation(async (_auth, q, _kind, _limit, offset = 0) => {
        if (q === "量化投研") {
          return {
            results: [
              {
                slug: "quant-analyst-51",
                kind: "agent",
                name: "量化投研专家",
                description: "第 51 条之后的社区专家，经后端检索命中",
                tags: ["金融", "量化"],
                category: "office-docs",
                installCount: 42,
              },
            ],
            method: "keyword",
            hasMore: true,
          } as Awaited<ReturnType<typeof api.searchMarketplace>>;
        }
        if (offset > 0) {
          return {
            results: [
              {
                slug: "page2-designer",
                kind: "agent",
                name: "品牌视觉专家",
                description: "第二页自动翻页加载出的社区专家",
                tags: ["视觉", "品牌"],
                category: "daily-tools",
                installCount: 88,
              },
            ],
            method: "all",
            hasMore: false,
          } as Awaited<ReturnType<typeof api.searchMarketplace>>;
        }
        return {
          results: MARKET_CARDS,
          method: "all",
          hasMore: true,
        } as Awaited<ReturnType<typeof api.searchMarketplace>>;
      });
    const pageSpy = vi
      .spyOn(expertLocalApi, "searchMarketplaceAgentsPage")
      .mockResolvedValue({
        results: [
          {
            slug: "quant-analyst-52",
            kind: "agent",
            name: "宏观量化专家",
            description: "搜索结果第 2 页加载出的社区专家",
            tags: ["金融", "宏观"],
            category: "office-docs",
            installCount: 30,
          },
        ],
        method: "keyword",
        hasMore: false,
      });

    renderView();

    await screen.findByTestId("expert-card-job-advisor");
    // 首屏自动翻页拉全量，第 2 页社区专家直接可见
    expect(await screen.findByTestId("expert-card-page2-designer")).toBeInTheDocument();
    expect(screen.getByTestId("expert-identity-badge-main")).toHaveTextContent("默认");
    expect(screen.getByTestId("expert-identity-badge-coding-assistant")).toHaveTextContent("官方");
    expect(screen.getByTestId("expert-identity-badge-installed-community")).toHaveTextContent("已安装");
    expect(screen.getByTestId("expert-identity-badge-job-advisor")).toHaveTextContent("社区");

    // 点击「社区发布」胶囊仅展示社区专家，不含官方/默认专家
    fireEvent.click(screen.getByTestId("expert-category-community"));
    expect(screen.getByTestId("expert-card-job-advisor")).toBeInTheDocument();
    expect(screen.getByTestId("expert-card-page2-designer")).toBeInTheDocument();
    expect(screen.queryByTestId("expert-card-coding-assistant")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("expert-category-all"));

    // 输入关键词后 250ms 防抖触发后端检索，若搜索结果 hasMore=true 仍支持点「加载更多社区专家」
    fireEvent.change(screen.getByLabelText("搜索专家或专家团"), {
      target: { value: "量化投研" },
    });
    await waitFor(
      () => {
        expect(searchSpy).toHaveBeenCalledWith(auth, "量化投研", "agent", 50);
        expect(screen.getByTestId("expert-card-quant-analyst-51")).toBeInTheDocument();
      },
      { timeout: 1500 },
    );
    const loadMoreBtn = await screen.findByTestId("experts-load-more");
    fireEvent.click(loadMoreBtn);
    await waitFor(() => {
      expect(pageSpy).toHaveBeenCalledWith(auth, { q: "量化投研", limit: 50, offset: 1 });
      expect(screen.getByTestId("expert-card-quant-analyst-52")).toBeInTheDocument();
    });
    expect(screen.queryByTestId("experts-load-more")).not.toBeInTheDocument();
  });

  test("已安装专家详情页挂载「高级 / 项目上下文」折叠区，未安装社区专家不展示（P1-2）", async () => {
    renderView();

    // 已安装官方专家展示「高级 / 项目上下文」折叠区，展开后正常显示
    fireEvent.click(await screen.findByTestId("expert-card-coding-assistant"));
    const toggle = await screen.findByTestId("expert-project-context-toggle");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText(/切换到具体工作项目后/)).toBeInTheDocument();

    // 返回并点开未安装的社区专家，不挂载「高级 / 项目上下文」
    fireEvent.click(screen.getByTestId("expert-detail-back"));
    fireEvent.click(await screen.findByTestId("expert-card-job-advisor"));
    await screen.findByTestId("expert-detail-view");
    expect(screen.queryByTestId("expert-advanced-context-section")).not.toBeInTheDocument();
  });

  test("私用专家弹窗支持实时 ExpertAvatar 预览、分类图标切换、手动输入自定义 Emoji 与改用首字，并在列表/详情一致呈现（Exp-P2-1）", async () => {
    const privateStore: Array<{
      id: string;
      displayName: string;
      description: string;
      avatarEmoji: string;
      model: string;
      source: "private";
      personaText: string;
    }> = [];

    vi.spyOn(expertLocalApi, "listLocalAgents").mockImplementation(async () =>
      privateStore.map((item) => ({
        id: item.id,
        displayName: item.displayName,
        description: item.description,
        avatarEmoji: item.avatarEmoji,
        model: item.model,
        source: item.source,
      })),
    );
    const createSpy = vi
      .spyOn(expertLocalApi, "createPrivateAgent")
      .mockImplementation(async (_auth, input) => {
        const rec = {
          id: input.id,
          displayName: input.displayName,
          description: input.description ?? "",
          avatarEmoji: input.avatarEmoji ?? "",
          model: input.model ?? "auto",
          source: "private" as const,
          personaText: input.personaText ?? "",
        };
        privateStore.push(rec);
        return rec;
      });

    renderView();
    await screen.findByTestId("experts-grid");

    openDropdown(screen.getByTestId("experts-add-menu-trigger"));
    fireEvent.click(await screen.findByTestId("experts-menu-manual-create"));
    const preview = await screen.findByTestId("expert-private-avatar-preview");
    expect(preview).toHaveTextContent("✨");

    fireEvent.change(screen.getByTestId("expert-private-name-input"), {
      target: { value: "Legal Owl" },
    });
    expect(preview).toHaveTextContent("Legal Owl");

    // 切换分类并点选精选图标
    fireEvent.click(screen.getByTestId("expert-emoji-group-creative"));
    fireEvent.click(screen.getByRole("button", { name: "选择图标 ⚖️" }));
    expect(preview.querySelector('[data-avatar-mode="emoji"]')).toHaveTextContent("⚖️");

    // 清空改用首字预览
    fireEvent.click(screen.getByTestId("expert-private-emoji-clear"));
    expect(preview.querySelector('[data-avatar-mode="initial"]')).toHaveTextContent("L");

    // 手动输入自定义 Emoji 并提交
    fireEvent.change(screen.getByTestId("expert-private-emoji-input"), {
      target: { value: "🦉" },
    });
    expect(preview.querySelector('[data-avatar-mode="emoji"]')).toHaveTextContent("🦉");

    fireEvent.click(screen.getByTestId("expert-private-submit"));
    await waitFor(() => {
      expect(createSpy).toHaveBeenCalledWith(
        auth,
        expect.objectContaining({
          id: "legal-owl",
          displayName: "Legal Owl",
          avatarEmoji: "🦉",
        }),
      );
    });

    // 列表卡片与详情页一致渲染自定义 Emoji 头像
    const card = await screen.findByTestId("expert-card-legal-owl");
    expect(card.querySelector('[data-avatar-mode="emoji"]')).toHaveTextContent("🦉");
    fireEvent.click(card);
    const detail = await screen.findByTestId("expert-detail-view");
    expect(detail.querySelector('[data-avatar-mode="emoji"]')).toHaveTextContent("🦉");
  });

  test("顶部场景合集移动端采用露边响应式宽度与右侧渐隐提示，专家/专家团列表在 <640px 改单列水平卡片（Exp-P2-2 / Exp-P2-3）", async () => {
    renderView();

    const strip = await screen.findByTestId("expert-scenarios-strip");
    expect(strip.className).toContain("expert-scenarios-shell");
    const fade = screen.getByTestId("expert-scenarios-fade");
    expect(fade.className).toContain("expert-scenarios-fade");
    expect(fade.className).toContain("pointer-events-none");
    expect(fade.className).toContain("lg:hidden");

    const firstSceneCard = screen.getByTestId("expert-scenario-scene-research");
    expect(firstSceneCard.className).toContain("w-[82vw]");
    expect(firstSceneCard.className).toContain("min-w-[240px]");
    expect(firstSceneCard.className).toContain("max-w-[300px]");

    // 专家列表：<640px 单列 grid-cols-1，>=640px sm:grid-cols-2
    const expertsGrid = screen.getByTestId("experts-grid");
    expect(expertsGrid.className).toContain("grid-cols-1");
    expect(expertsGrid.className).toContain("sm:grid-cols-2");
    expect(expertsGrid.className).not.toMatch(/(?:^|\s)grid-cols-2(?:\s|$)/);
    expect(
      screen.getByTestId("expert-card-coding-assistant").querySelector(".expert-card-top"),
    ).toBeInTheDocument();

    // 专家团列表：<640px 同样采用单列水平卡片
    fireEvent.click(screen.getByTestId("experts-tab-teams"));
    const teamsGrid = await screen.findByTestId("expert-teams-grid");
    expect(teamsGrid.className).toContain("grid-cols-1");
    expect(teamsGrid.className).toContain("sm:grid-cols-2");
    expect(teamsGrid.className).not.toMatch(/(?:^|\s)grid-cols-2(?:\s|$)/);
    expect(
      screen.getByTestId("expert-team-card-team-research").querySelector(".expert-card-top"),
    ).toBeInTheDocument();
  });

  test("详情页插件授权提示将英文 slug 映射为中文插件名，并保留原始 slug 跳转授权（Exp-P2-4）", async () => {
    expect(formatPluginAuthDisplayName("feishu")).toBe("飞书");
    expect(formatPluginAuthDisplayName("feishu-docs")).toBe("飞书文档");
    expect(formatPluginAuthDisplayName("amap-maps")).toBe("高德地图");
    expect(formatPluginAuthDisplayName("knowledge-planet")).toBe("知识星球");
    expect(formatPluginAuthDisplayName("dingtalk-docs")).toBe("钉钉文档");
    expect(formatPluginAuthDisplayName("my-crm-sync-mcp")).toBe("My CRM Sync");

    const onOpenPluginAuth = vi.fn();
    vi.spyOn(api, "listMyAgents").mockResolvedValue([
      ...MY_AGENTS,
      {
        id: "feishu-helper",
        slug: "feishu-helper",
        name: "飞书文档专员",
        description: "整理飞书云文档与出行路线",
        installed: true,
        capabilityReadiness: {
          installed: true,
          ready: false,
          requirements: [],
          needsAuthorization: ["feishu-docs", "amap-maps"],
        },
      },
    ]);

    renderView({ onOpenPluginAuth });
    fireEvent.click(await screen.findByTestId("expert-card-feishu-helper"));

    const notice = await screen.findByTestId("expert-auth-notice");
    expect(notice).toHaveTextContent("需要授权必需插件「飞书文档、高德地图」");
    expect(notice.textContent).not.toContain("feishu-docs");
    expect(notice.textContent).not.toContain("amap-maps");

    fireEvent.click(screen.getByRole("button", { name: "去授权插件" }));
    expect(onOpenPluginAuth).toHaveBeenCalledWith("feishu-docs");
  });

  test("「+ 添加专家」支持无对话回调直达内嵌发布面板，及有对话回调经 AI 弹窗切入手动发布", async () => {
    renderView();
    await screen.findByTestId("experts-grid");

    openDropdown(screen.getByTestId("experts-add-menu-trigger"));
    fireEvent.click(await screen.findByTestId("experts-menu-publish-community"));

    const modal = await screen.findByTestId("community-publish-modal-agent");
    expect(modal).toBeInTheDocument();
    expect(modal).toHaveTextContent("发布专家到社区");

    // 有 onAskInChat 时点「AI 帮我发布到社区」可在弹窗左下角一键切到手动发布表单
    cleanup();
    renderView({ onAskInChat: vi.fn() });
    await screen.findByTestId("experts-grid");
    openDropdown(screen.getByTestId("experts-add-menu-trigger"));
    fireEvent.click(await screen.findByTestId("experts-menu-ai-publish"));
    fireEvent.click(await screen.findByTestId("ai-agent-assist-switch-manual"));
    expect(await screen.findByTestId("community-publish-modal-agent")).toBeInTheDocument();
  });

  test("私用专家详情点击「发布到社区」打开内嵌发布面板并预填该专家信息", async () => {
    vi.spyOn(expertLocalApi, "listLocalAgents").mockResolvedValue([
      {
        id: "weekly-writer",
        displayName: "周报整理专家",
        description: "把零散记录整理成结构化周报",
        avatarEmoji: "📝",
        model: "glm-5.3-zai",
        source: "private",
      },
    ]);
    const personaSpy = vi.spyOn(expertLocalApi, "getAgentPersona").mockResolvedValue({
      text: "你是我的专属周报整理专家，输出清晰要点。",
      path: "",
    });

    renderView();
    fireEvent.click(await screen.findByTestId("expert-card-weekly-writer"));
    expect(await screen.findByTestId("expert-detail-view")).toBeInTheDocument();

    const publishBtn = screen.getByTestId("expert-publish-community-button");
    expect(publishBtn).toHaveTextContent("发布到社区");
    fireEvent.click(publishBtn);

    const modal = await screen.findByTestId("community-publish-modal-agent");
    expect(modal).toBeInTheDocument();

    await waitFor(() => {
      expect(personaSpy).toHaveBeenCalledWith(auth, "weekly-writer");
      expect(screen.getByDisplayValue("weekly-writer")).toBeInTheDocument();
      expect(screen.getAllByDisplayValue("周报整理专家").length).toBeGreaterThanOrEqual(1);
      expect(screen.getByDisplayValue("把零散记录整理成结构化周报")).toBeInTheDocument();
      expect(
        screen.getByDisplayValue("你是我的专属周报整理专家，输出清晰要点。"),
      ).toBeInTheDocument();
    });
  });

  test("「我的专家」二级页在「全部」下归位为纯净专家卡片流（不再置顶社区发布面板），切入「我发布的」展开完整记录（含驳回理由、撤回与修改重发闭环）", async () => {
    const publishes: MarketplaceMyPublish[] = [
      {
        versionId: "ver-pending-1",
        slug: "weekly-writer",
        kind: "agent",
        version: "1.0.0",
        name: "周报整理专家",
        status: "pending",
        reviewNote: null,
        createdAt: "2026-12-05T10:00:00Z",
        isCurrent: false,
        listingState: "active",
      },
      {
        versionId: "ver-rejected-2",
        slug: "sql-coach",
        kind: "agent",
        version: "1.1.0",
        name: "SQL 优化教练",
        status: "rejected",
        reviewNote: "请补充至少 2 条典型使用场景说明",
        createdAt: "2026-12-04T10:00:00Z",
        isCurrent: false,
        listingState: "active",
      },
      {
        versionId: "ver-skill-ignore",
        slug: "other-skill",
        kind: "skill",
        version: "1.0.0",
        name: "非专家记录",
        status: "pending",
        reviewNote: null,
        createdAt: "2026-12-06T10:00:00Z",
        isCurrent: false,
        listingState: "active",
      },
    ];

    vi.spyOn(api, "listMarketplaceMyPublishes").mockResolvedValue(publishes);
    vi.spyOn(expertLocalApi, "listLocalAgents").mockResolvedValue([
      {
        id: "weekly-writer",
        displayName: "周报整理专家",
        description: "把零散记录整理成结构化周报",
        avatarEmoji: "📝",
        model: "auto",
        source: "private",
      },
    ]);
    let finishWithdrawal!: () => void;
    const withdrawSpy = vi.spyOn(api, "withdrawMarketplacePublish").mockImplementation(
      () => new Promise<{ ok: boolean }>((resolve) => {
        finishWithdrawal = () => resolve({ ok: true });
      }),
    );
    const draftSpy = vi.spyOn(expertLocalApi, "getMyPublishDraft").mockResolvedValue({
      versionId: "ver-rejected-2",
      slug: "sql-coach",
      kind: "agent",
      version: "1.1.0",
      name: "SQL 优化教练",
      description: "分析慢查询并给出索引建议",
      tags: ["SQL", "数据库"],
      status: "rejected",
      reviewNote: "请补充至少 2 条典型使用场景说明",
      createdAt: "2026-12-04T10:00:00Z",
      isCurrent: false,
      listingState: "active",
      rawArtifact: "{}",
      rawSkillMd: null,
      manifest: {
        model: "glm-5.3-zai",
        toolsets: ["core"],
        persona: "你是资深数据库性能调优专家。",
      },
      rawBundle: null,
      benchmark: null,
      category: "coding-dev",
      useCases: ["分析慢查询执行计划"],
      outcomeExamples: [],
      humanMd: null,
    });

    renderView();

    // 首页「我的专家」入口卡展示待审核计数提示（仅统计 agent 类）
    const badge = await screen.findByTestId("my-experts-publish-badge");
    expect(badge).toHaveAttribute("title", "1 个待审核");
    expect(screen.getByTestId("my-experts-entry-card")).toHaveTextContent("1 个待审发布");

    // 进入「我的专家」二级页：「全部」下不再置顶社区发布面板，私用专家卡直接展示轻量发布状态徽章
    fireEvent.click(screen.getByTestId("my-experts-entry-card"));
    expect(await screen.findByTestId("my-experts-grid")).toBeInTheDocument();
    expect(screen.queryByTestId("my-experts-publishes-summary")).not.toBeInTheDocument();
    expect(screen.queryByTestId("my-publish-row-ver-pending-1")).not.toBeInTheDocument();
    expect(screen.getByTestId("my-publish-status-badge-weekly-writer")).toHaveTextContent("审核中");
    expect(screen.getByTestId("my-experts-published-count")).toHaveTextContent("2");

    // 点击「我发布的」筛选胶囊切换到发布管理视图并展开完整记录
    fireEvent.click(screen.getByTestId("my-experts-published-filter-pill"));
    const section = await screen.findByTestId("my-publishes-section-agent");
    expect(section).toBeInTheDocument();
    expect(screen.queryByText("非专家记录")).not.toBeInTheDocument();

    const pendingRow = screen.getByTestId("my-publish-row-ver-pending-1");
    expect(pendingRow).toHaveTextContent("周报整理专家");
    expect(pendingRow).toHaveTextContent("审核中");

    const rejectedRow = screen.getByTestId("my-publish-row-ver-rejected-2");
    expect(rejectedRow).toHaveTextContent("SQL 优化教练");
    expect(rejectedRow).toHaveTextContent("已驳回");
    expect(rejectedRow).toHaveTextContent("请补充至少 2 条典型使用场景说明");

    // 点击「撤回」触发 withdrawMarketplacePublish
    fireEvent.click(pendingRow.querySelector("button")!);
    await waitFor(() => {
      expect(withdrawSpy).toHaveBeenCalledWith(auth, "ver-pending-1");
    });

    // 请求发出并不代表撤回和列表刷新完成：所有行操作仍由 anyBusy 禁用。
    const resubmit = () =>
      within(screen.getByTestId("my-publish-row-ver-rejected-2"))
        .getByRole("button", { name: "修改重发" });
    expect(resubmit()).toBeDisabled();
    finishWithdrawal();
    await waitFor(() => expect(resubmit()).toBeEnabled());

    // 刷新可能替换行节点；从当前行点击后检查草稿回填和版本递增。
    const resubmitBtn = resubmit();
    expect(resubmitBtn).toHaveTextContent("修改重发");
    fireEvent.click(resubmitBtn);
    expect(await screen.findByTestId("community-publish-modal-agent")).toBeInTheDocument();
    await waitFor(() => {
      expect(draftSpy).toHaveBeenCalledWith(auth, "ver-rejected-2");
      expect(screen.getByDisplayValue("1.1.1")).toBeInTheDocument();
      expect(screen.getAllByDisplayValue("SQL 优化教练").length).toBeGreaterThanOrEqual(1);
    });
  });

  test("「我的专家」二级页支持 5 栏管理筛选胶囊（全部 / 我创建的 / 社区安装 / 官方内置 / 我发布的）与页内检索", async () => {
    vi.spyOn(api, "listMyAgents").mockResolvedValue([
      ...MY_AGENTS,
      {
        id: "installed-community",
        slug: "installed-community",
        name: "已装社区专家",
        description: "从社区安装的专家",
        installed: true,
        preset: false,
      },
    ]);
    vi.spyOn(expertLocalApi, "listLocalAgents").mockResolvedValue([
      {
        id: "weekly-writer",
        displayName: "周报整理专家",
        description: "把零散记录整理成结构化周报",
        avatarEmoji: "📝",
        model: "auto",
        source: "private",
      },
    ]);

    renderView();
    fireEvent.click(await screen.findByTestId("my-experts-entry-card"));
    await screen.findByTestId("my-experts-grid");

    // 默认「全部」包含默认、私用、社区安装与官方专家
    expect(screen.getByTestId("expert-card-main")).toBeInTheDocument();
    expect(screen.getByTestId("expert-card-weekly-writer")).toBeInTheDocument();
    expect(screen.getByTestId("expert-card-installed-community")).toBeInTheDocument();
    expect(screen.getByTestId("expert-card-coding-assistant")).toBeInTheDocument();

    // 切「我创建的」仅显示私用专家
    fireEvent.click(screen.getByTestId("my-experts-filter-private"));
    expect(screen.getByTestId("expert-card-weekly-writer")).toBeInTheDocument();
    expect(screen.queryByTestId("expert-card-coding-assistant")).not.toBeInTheDocument();
    expect(screen.queryByTestId("expert-card-installed-community")).not.toBeInTheDocument();

    // 切「社区安装」仅显示社区已装专家
    fireEvent.click(screen.getByTestId("my-experts-filter-community"));
    expect(screen.getByTestId("expert-card-installed-community")).toBeInTheDocument();
    expect(screen.queryByTestId("expert-card-weekly-writer")).not.toBeInTheDocument();
    expect(screen.queryByTestId("expert-card-coding-assistant")).not.toBeInTheDocument();

    // 切「官方内置」显示默认与官方预设专家
    fireEvent.click(screen.getByTestId("my-experts-filter-official"));
    expect(screen.getByTestId("expert-card-main")).toBeInTheDocument();
    expect(screen.getByTestId("expert-card-coding-assistant")).toBeInTheDocument();
    expect(screen.queryByTestId("expert-card-weekly-writer")).not.toBeInTheDocument();

    // 回到「全部」并用二级页搜索框精准筛选
    fireEvent.click(screen.getByTestId("my-experts-filter-all"));
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索我的专家" }), {
      target: { value: "周报" },
    });
    expect(screen.getByTestId("expert-card-weekly-writer")).toBeInTheDocument();
    expect(screen.queryByTestId("expert-card-coding-assistant")).not.toBeInTheDocument();
  });

  test("顶栏精简后在窄屏（<sm）保持与插件/技能一致的零溢出结构，入口卡徽标精简且菜单直达二级页（OCV5-1095 / OCV5-1096）", async () => {
    const onOpenHelp = vi.fn();
    vi.spyOn(api, "listMarketplaceMyPublishes").mockResolvedValue([
      {
        versionId: "ver-pending-mobile",
        slug: "weekly-writer",
        kind: "agent",
        version: "1.0.0",
        name: "周报整理专家",
        status: "pending",
        reviewNote: null,
        createdAt: "2026-12-06T08:00:00Z",
        isCurrent: false,
        listingState: "active",
      },
    ]);

    renderView({ onOpenHelp });
    await screen.findByTestId("experts-grid");

    // 顶栏已无独立的「+ 新建私用专家」与「管理」双按钮，仅保留统一「+ 添加专家」与全端可见「?」
    expect(screen.queryByTestId("experts-create-private-btn")).not.toBeInTheDocument();
    expect(screen.queryByTestId("experts-manage-trigger")).not.toBeInTheDocument();
    expect(screen.getByTestId("experts-add-menu-trigger")).toHaveTextContent("添加专家");

    const topHelpBtn = screen.getByRole("button", { name: "怎么用" });
    expect(topHelpBtn.className).not.toContain("hidden");
    fireEvent.click(topHelpBtn);
    expect(onOpenHelp).toHaveBeenCalledWith(PRODUCT_CAPABILITIES.agents.id);

    // 入口卡徽标文字后缀用 hidden sm:inline 隐藏，保留数字与完整悬浮文案
    const badge = await screen.findByTestId("my-experts-publish-badge");
    expect(badge).toHaveAttribute("title", "1 个待审核");
    const suffix = badge.querySelector("span.hidden.sm\\:inline");
    expect(suffix).not.toBeNull();
    expect(suffix).toHaveTextContent("待审");

    // 「+ 添加专家」下拉菜单保留「我的专家与发布记录」，有待审时直达「我发布的」并支持在二级页「管理」继续创建
    openDropdown(screen.getByTestId("experts-add-menu-trigger"));
    fireEvent.click(await screen.findByTestId("experts-menu-my-experts"));
    expect(await screen.findByTestId("my-experts-header")).toBeInTheDocument();
    expect(await screen.findByTestId("my-publish-row-ver-pending-mobile")).toBeInTheDocument();

    openDropdown(screen.getByTestId("experts-add-menu-trigger"));
    fireEvent.click(await screen.findByTestId("experts-menu-manual-create"));
    expect(await screen.findByTestId("expert-private-form")).toBeInTheDocument();
  });

  test("私用专家详情页窄屏（<sm）用更多菜单收拢发布与删除，二次确认态折叠编辑按钮防止溢出（OCV5-1095）", async () => {
    vi.spyOn(expertLocalApi, "listLocalAgents").mockResolvedValue([
      {
        id: "weekly-writer",
        displayName: "周报整理专家",
        description: "把零散记录整理成结构化周报",
        avatarEmoji: "📝",
        model: "glm-5.3-zai",
        source: "private",
      },
    ]);
    vi.spyOn(expertLocalApi, "getAgentPersona").mockResolvedValue({
      text: "你是我的专属周报整理专家。",
      path: "",
    });
    const deleteSpy = vi
      .spyOn(expertLocalApi, "deletePrivateAgent")
      .mockResolvedValue(undefined);

    renderView();
    fireEvent.click(await screen.findByTestId("expert-card-weekly-writer"));
    expect(await screen.findByTestId("expert-detail-view")).toBeInTheDocument();

    // 桌面端按钮在 <sm 隐藏，主按钮「编辑」与「⋯」菜单在 <sm 可见
    expect(screen.getByTestId("expert-publish-community-button").className).toContain("hidden");
    expect(screen.getByTestId("expert-publish-community-button").className).toContain("sm:inline-flex");
    expect(screen.getByTestId("expert-delete-private-trigger").className).toContain("hidden");
    expect(screen.getByTestId("expert-delete-private-trigger").className).toContain("sm:inline-flex");
    expect(screen.getByTestId("expert-edit-private-button").className).not.toContain("hidden");

    const moreTrigger = screen.getByTestId("expert-detail-mobile-more-trigger");
    expect(moreTrigger).toHaveAttribute("aria-label", "更多专家操作");
    expect(moreTrigger.className).toContain("sm:hidden");

    // 菜单触发「发布到社区」
    openDropdown(moreTrigger);
    fireEvent.click(await screen.findByTestId("expert-detail-mobile-publish-item"));
    expect(await screen.findByTestId("community-publish-modal-agent")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "关闭发布面板" }));
    await waitFor(() =>
      expect(screen.queryByTestId("community-publish-modal-agent")).not.toBeInTheDocument(),
    );

    // 菜单触发「删除」进入紧凑二次确认态：编辑按钮在 <sm 隐藏、⋯ 隐藏，仅留确认/取消
    openDropdown(screen.getByTestId("expert-detail-mobile-more-trigger"));
    fireEvent.click(await screen.findByTestId("expert-detail-mobile-delete-item"));
    expect(screen.getByTestId("expert-delete-private-confirm")).toBeInTheDocument();
    expect(screen.getByTestId("expert-edit-private-button").className).toContain("hidden");
    expect(screen.getByTestId("expert-edit-private-button").className).toContain("sm:inline-flex");
    expect(screen.queryByTestId("expert-detail-mobile-more-trigger")).not.toBeInTheDocument();

    // 取消可恢复正常态
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.getByTestId("expert-detail-mobile-more-trigger")).toBeInTheDocument();
    expect(screen.getByTestId("expert-edit-private-button").className).not.toContain("hidden");

    // 再次进入确认并删除
    openDropdown(screen.getByTestId("expert-detail-mobile-more-trigger"));
    fireEvent.click(await screen.findByTestId("expert-detail-mobile-delete-item"));
    fireEvent.click(screen.getByTestId("expert-delete-private-confirm"));
    await waitFor(() => expect(deleteSpy).toHaveBeenCalledWith(auth, "weekly-writer"));
  });
});
