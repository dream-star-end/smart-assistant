import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { MAIN_AGENT } from "../../lib/agents";
import { api } from "../../lib/api";
import { createMemoryAuthSession } from "../../lib/authSession";
import { CHAT_CREATE_TEMPLATES } from "../../lib/chatCreateTemplates";
import { PRODUCT_CAPABILITIES } from "../../lib/productCapabilities";
import type {
  AuthSession,
  MarketplaceCard,
  MarketplaceDetail,
  MarketplaceInstallResult,
  MarketplaceMyAgent,
} from "../../lib/types";
import { ToastProvider, TooltipProvider } from "../ui";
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
    name: "编程助手",
    description: "一站式编程助手",
    installed: true,
    preset: true,
  },
];

const MARKET_CARDS: MarketplaceCard[] = [
  {
    slug: "coding-assistant",
    kind: "agent",
    name: "编程助手",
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
  vi.spyOn(api, "searchMarketplace").mockResolvedValue({
    results: MARKET_CARDS,
    method: "all",
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("ExpertsWorkspaceView", () => {
  test("未登录态渲染登录引导并触发 onRequireLogin", () => {
    const onRequireLogin = vi.fn();
    renderView({ auth: null, onRequireLogin });

    expect(screen.getByText("登录后即可浏览并召唤专家")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "去登录" }));
    expect(onRequireLogin).toHaveBeenCalledTimes(1);
  });

  test("渲染 4 张场景合集卡、合并去重专家目录，且头像加载失败时不回落为 🤖", async () => {
    renderView();

    expect(await screen.findByTestId("expert-scenarios-strip")).toBeInTheDocument();
    expect(screen.getByTestId("expert-scenario-scene-research")).toBeInTheDocument();
    expect(screen.getByTestId("expert-scenario-scene-coding")).toBeInTheDocument();
    expect(screen.getByTestId("expert-scenario-scene-office")).toBeInTheDocument();
    expect(screen.getByTestId("expert-scenario-scene-daily")).toBeInTheDocument();

    // 去重验证：coding-assistant 同时出现在 myAgents、marketCards、builtin 中，但只渲染 1 张卡片
    const grid = await screen.findByTestId("experts-grid");
    expect(grid.querySelectorAll('[data-testid="expert-card-coding-assistant"]')).toHaveLength(1);
    // 社区专家也一并展示
    expect(await screen.findByTestId("expert-card-job-advisor")).toBeInTheDocument();
    expect(screen.getByText("求职顾问")).toBeInTheDocument();

    // 模拟图片加载失败，验证优雅降级为渐变+首字且不含 🤖
    const codingCard = screen.getByTestId("expert-card-coding-assistant");
    const img = codingCard.querySelector("img");
    expect(img).toHaveAttribute("src", "/assets/experts/coding-assistant.webp");
    fireEvent.error(img!);
    expect(codingCard.querySelector("img")).toBeNull();
    expect(codingCard.textContent).not.toContain("🤖");
    expect(codingCard.querySelector('[data-avatar-fallback="true"]')).toBeInTheDocument();
  });

  test("支持专家 / 专家团切换、自动隐藏空类目，以及场景卡直达详情并召唤专家团", async () => {
    const { onSummonExpert } = renderView();

    // 切到专家团，daily-tools 类目下无团队应自动隐藏
    fireEvent.click(screen.getByTestId("experts-tab-teams"));
    expect(await screen.findByTestId("expert-teams-grid")).toBeInTheDocument();
    expect(screen.getByTestId("expert-team-card-team-research")).toBeInTheDocument();
    expect(screen.getByTestId("expert-team-card-team-engineering")).toBeInTheDocument();
    expect(screen.queryByTestId("expert-category-daily-tools")).not.toBeInTheDocument();
    expect(screen.getByTestId("expert-category-research-academic")).toBeInTheDocument();

    // 从场景卡点击团队条目直达专家团详情
    fireEvent.click(screen.getByTestId("scenario-item-team-research"));
    expect(await screen.findByTestId("expert-detail-view")).toBeInTheDocument();
    expect(screen.getByText("专家团详情")).toBeInTheDocument();
    expect(screen.getByText("科研论文精读团")).toBeInTheDocument();
    expect(screen.getAllByText("蜂群协作").length).toBeGreaterThan(0);

    // 点击「召唤专家团」回调包含 teamPreset 与领衔 agent
    fireEvent.click(screen.getByTestId("expert-summon-button"));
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

    // 必需插件未授权时严禁出现「继续召唤专家」，且底部召唤按钮禁用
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

  test("顶栏支持「我的专家」筛选、管理/发布菜单与帮助回调", async () => {
    const onAskInChat = vi.fn();
    const onOpenPublish = vi.fn();
    const onOpenHelp = vi.fn();
    renderView({ onAskInChat, onOpenPublish, onOpenHelp });

    expect(await screen.findByTestId("expert-card-job-advisor")).toBeInTheDocument();

    // 点击「我的专家」过滤掉未安装的社区专家
    fireEvent.click(screen.getByRole("button", { name: "我的专家" }));
    await waitFor(() => {
      expect(screen.queryByTestId("expert-card-job-advisor")).not.toBeInTheDocument();
    });
    expect(screen.getByTestId("expert-card-coding-assistant")).toBeInTheDocument();

    // 帮助回调
    fireEvent.click(screen.getByRole("button", { name: "怎么用" }));
    expect(onOpenHelp).toHaveBeenCalledWith(PRODUCT_CAPABILITIES.agents.id);

    // 管理 / 发布下拉菜单
    openDropdown(screen.getByTestId("experts-manage-trigger"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "对话引导创建" }));
    expect(onAskInChat).toHaveBeenCalledWith(CHAT_CREATE_TEMPLATES.agent);

    openDropdown(screen.getByTestId("experts-manage-trigger"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "发布专家到社区" }));
    expect(onOpenPublish).toHaveBeenCalledWith("agent");
  });
});
