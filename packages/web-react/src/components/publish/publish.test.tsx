import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ApiError } from "../../lib/api/http";
import { createMemoryAuthSession } from "../../lib/authSession";
import type { AuthSession, MarketplaceMyPublish, MarketplacePublishResult } from "../../lib/types";
import { ToastProvider } from "../ui";

const {
  listMarketplaceMyPublishes,
  withdrawMarketplacePublish,
  unlistMarketplaceListing,
  publishMarketplace,
  publishMarketplaceAgent,
  publishMarketplaceConnector,
  getPublicModels,
  getSkill,
  getAgentPersona,
  getMyPublishDraft,
  mockApiObject,
} = vi.hoisted(() => {
  const fns = {
    listMarketplaceMyPublishes: vi.fn(),
    withdrawMarketplacePublish: vi.fn(),
    unlistMarketplaceListing: vi.fn(),
    publishMarketplace: vi.fn(),
    publishMarketplaceAgent: vi.fn(),
    publishMarketplaceConnector: vi.fn(),
    getPublicModels: vi.fn(),
    getSkill: vi.fn(),
    getAgentPersona: vi.fn(),
    getMyPublishDraft: vi.fn(),
  };
  const mockApiObject: Record<string, unknown> = {
    listMarketplaceMyPublishes: (...a: unknown[]) => fns.listMarketplaceMyPublishes(...a),
    withdrawMarketplacePublish: (...a: unknown[]) => fns.withdrawMarketplacePublish(...a),
    unlistMarketplaceListing: (...a: unknown[]) => fns.unlistMarketplaceListing(...a),
    publishMarketplace: (...a: unknown[]) => fns.publishMarketplace(...a),
    publishMarketplaceAgent: (...a: unknown[]) => fns.publishMarketplaceAgent(...a),
    publishMarketplaceConnector: (...a: unknown[]) => fns.publishMarketplaceConnector(...a),
    getPublicModels: (...a: unknown[]) => fns.getPublicModels(...a),
    getSkill: (...a: unknown[]) => fns.getSkill(...a),
  };
  return { ...fns, mockApiObject };
});

vi.mock("../../lib/api", async () => {
  const actualHttp = await vi.importActual<typeof import("../../lib/api/http")>("../../lib/api/http");
  return {
    ApiError: actualHttp.ApiError,
    api: mockApiObject,
    apiErrorMessage: (err: unknown, fallback: string) =>
      err instanceof Error && err.message ? err.message : fallback,
  };
});

vi.mock("../../lib/expertLocalApi", () => ({
  expertLocalApi: {
    getAgentPersona: (...a: unknown[]) => getAgentPersona(...a),
    getMyPublishDraft: (...a: unknown[]) => getMyPublishDraft(...a),
  },
}));

import { setDeveloperModeEnabled } from "../../lib/developerMode";
import {
  CONNECTOR_SPEC_TEMPLATE,
  CommunityPublishModal,
  MyPublishesSection,
  bumpPatchVersion,
  extractPublishErrorDetail,
  groupPublishesBySlug,
  normalizePublishSlug,
  parseCommaTags,
  parseLineList,
  resolvePublishStatusMeta,
  useScopedPublishes,
} from "./index";
import { resolveAutoPublishSlug } from "./publishFormState";

const auth: AuthSession = createMemoryAuthSession(() => {}, "test-token");

function row(over: Partial<MarketplaceMyPublish> = {}): MarketplaceMyPublish {
  return {
    versionId: "101",
    slug: "weekly-helper",
    kind: "agent",
    version: "1.0.0",
    name: "周报整理专家",
    status: "pending",
    reviewNote: null,
    createdAt: "2026-12-01T10:00:00Z",
    isCurrent: false,
    listingState: "active",
    ...over,
  };
}

function wrapper({ children }: { children: ReactNode }) {
  return <ToastProvider>{children}</ToastProvider>;
}

beforeEach(() => {
  setDeveloperModeEnabled(false);
  mockApiObject.listMarketplaceMyPublishes = (...a: unknown[]) => listMarketplaceMyPublishes(...a);
  listMarketplaceMyPublishes.mockReset().mockResolvedValue([]);
  withdrawMarketplacePublish.mockReset().mockResolvedValue({ ok: true });
  unlistMarketplaceListing.mockReset().mockResolvedValue({ ok: true, affectedInstalls: 0, affectedUserIds: [] });
  publishMarketplace.mockReset();
  publishMarketplaceAgent.mockReset();
  publishMarketplaceConnector.mockReset();
  getPublicModels.mockReset().mockResolvedValue({
    models: [
      { id: "claude-sonnet-4-6" },
      { id: "deepseek-v4-pro" },
    ],
    lockedModels: [],
  });
  getSkill.mockReset();
  getAgentPersona.mockReset();
  getMyPublishDraft.mockReset();
});

afterEach(() => {
  setDeveloperModeEnabled(false);
  cleanup();
});

describe("publishHelpers 纯函数", () => {
  test("resolvePublishStatusMeta 准确覆盖六种发布状态与按钮权限", () => {
    const pending = resolvePublishStatusMeta(row({ status: "pending" }));
    expect(pending.label).toBe("审核中");
    expect(pending.tone).toBe("warning");
    expect(pending.canWithdraw).toBe(true);
    expect(pending.canUnlist).toBe(false);

    const active = resolvePublishStatusMeta(
      row({ status: "approved", isCurrent: true, listingState: "active" }),
    );
    expect(active.label).toBe("已上架");
    expect(active.tone).toBe("success");
    expect(active.canUnlist).toBe(true);
    expect(active.canPublishNewVersion).toBe(true);

    const rejected = resolvePublishStatusMeta(
      row({ status: "rejected", reviewNote: "适用场景描述过于宽泛" }),
    );
    expect(rejected.label).toBe("已驳回");
    expect(rejected.tone).toBe("danger");
    expect(rejected.canResubmit).toBe(true);
    expect(rejected.isRejected).toBe(true);

    const withdrawn = resolvePublishStatusMeta(
      row({ status: "rejected", reviewNote: "作者撤销发布" }),
    );
    expect(withdrawn.label).toBe("已撤销");
    expect(withdrawn.tone).toBe("neutral");
    expect(withdrawn.canResubmit).toBe(true);
    expect(withdrawn.isWithdrawn).toBe(true);

    const unlisted = resolvePublishStatusMeta(
      row({ status: "approved", isCurrent: false, listingState: "unlisted" }),
    );
    expect(unlisted.label).toBe("已下架");
    expect(unlisted.canResubmit).toBe(true);

    const revoked = resolvePublishStatusMeta(
      row({ status: "approved", isCurrent: false, listingState: "revoked" }),
    );
    expect(revoked.label).toBe("已撤销");
    expect(revoked.tone).toBe("danger");
    expect(revoked.canResubmit).toBe(false);

    const history = resolvePublishStatusMeta(
      row({ status: "approved", isCurrent: false, listingState: "active" }),
    );
    expect(history.label).toBe("历史版本");
    expect(history.canUnlist).toBe(false);
    expect(history.canResubmit).toBe(false);
  });

  test("bumpPatchVersion / normalizePublishSlug / parseCommaTags / parseLineList", () => {
    expect(bumpPatchVersion("1.2.3")).toBe("1.2.4");
    expect(bumpPatchVersion("0.0.9")).toBe("0.0.10");
    expect(bumpPatchVersion("invalid")).toBe("1.0.0");
    expect(bumpPatchVersion(null)).toBe("1.0.0");

    expect(normalizePublishSlug("  My Agent_01!!  ")).toBe("my-agent-01");
    expect(normalizePublishSlug("---A--B---")).toBe("a-b");

    expect(parseCommaTags("效率， 办公, 效率; 自动化；")).toEqual(["效率", "办公", "自动化"]);
    expect(parseLineList("  场景一 \n\n 场景二 \r\n  ")).toEqual(["场景一", "场景二"]);
    expect(parseLineList("a\nb\nc", 2)).toEqual(["a", "b"]);
  });

  test("extractPublishErrorDetail 提取 422 riskFlags 与 manifest errors", () => {
    const scanErr = new ApiError({
      status: 422,
      code: "SCAN_BLOCKED",
      message: "发布被静态安全扫描拦截,请修正后重试",
      body: {
        riskFlags: [
          {
            category: "secret",
            severity: "high",
            code: "api_key",
            message: "检测到疑似密钥",
            block: true,
          },
        ],
      },
    });
    const parsedScan = extractPublishErrorDetail(scanErr);
    expect(parsedScan.status).toBe(422);
    expect(parsedScan.code).toBe("SCAN_BLOCKED");
    expect(parsedScan.riskFlags).toHaveLength(1);
    expect(parsedScan.riskFlags[0].category).toBe("secret");

    const manifestErr = new ApiError({
      status: 422,
      code: "INVALID_MANIFEST",
      message: "智能体配置不合法",
      body: { errors: ["model 不在公开目录", "toolsets 不能为空"] },
    });
    const parsedManifest = extractPublishErrorDetail(manifestErr);
    expect(parsedManifest.fieldErrors).toEqual(["model 不在公开目录", "toolsets 不能为空"]);
  });

  test("CONNECTOR_SPEC_TEMPLATE 包含合法 id、identity 与 audience", () => {
    expect(CONNECTOR_SPEC_TEMPLATE.spec.id).toBe("my-api-connector");
    expect(CONNECTOR_SPEC_TEMPLATE.spec.identity).toBeTruthy();
    expect(CONNECTOR_SPEC_TEMPLATE.securityDecision.audience).toBeTruthy();
  });
});

describe("useScopedPublishes Hook", () => {
  test("按 kind 过滤、按 createdAt 降序排序并统计 pending/active/rejected 计数", async () => {
    listMarketplaceMyPublishes.mockResolvedValue([
      row({ versionId: "1", kind: "skill", createdAt: "2026-12-05T00:00:00Z" }),
      row({
        versionId: "2",
        kind: "agent",
        status: "approved",
        isCurrent: true,
        listingState: "active",
        createdAt: "2026-12-02T00:00:00Z",
      }),
      row({
        versionId: "3",
        kind: "agent",
        status: "pending",
        createdAt: "2026-12-04T00:00:00Z",
      }),
      row({
        versionId: "4",
        kind: "agent",
        status: "rejected",
        reviewNote: "内容不完整",
        createdAt: "2026-12-03T00:00:00Z",
      }),
    ]);

    const { result } = renderHook(() => useScopedPublishes(auth, "agent"), { wrapper });
    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.items.map((i) => i.versionId)).toEqual(["3", "4", "2"]);
    expect(result.current.pendingCount).toBe(1);
    expect(result.current.activeCount).toBe(1);
    expect(result.current.rejectedCount).toBe(1);
  });

  test("老测试 mock 缺少 listMarketplaceMyPublishes 时优雅返回空数组不抛错", async () => {
    mockApiObject.listMarketplaceMyPublishes = undefined;
    const { result } = renderHook(() => useScopedPublishes(auth, "skill"), { wrapper });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.items).toEqual([]);
    expect(result.current.error).toBeNull();
  });

  test("withdraw 与 unlist 调对应接口并自动刷新列表", async () => {
    const pendingRow = row({ versionId: "11", slug: "p-agent", status: "pending" });
    const activeRow = row({
      versionId: "12",
      slug: "a-agent",
      status: "approved",
      isCurrent: true,
      listingState: "active",
    });
    listMarketplaceMyPublishes.mockResolvedValue([pendingRow, activeRow]);

    const { result } = renderHook(() => useScopedPublishes(auth, "agent"), { wrapper });
    await waitFor(() => expect(result.current.items).toHaveLength(2));

    await act(async () => {
      const ok = await result.current.withdraw(pendingRow);
      expect(ok).toBe(true);
    });
    expect(withdrawMarketplacePublish).toHaveBeenCalledWith(auth, "11");
    expect(listMarketplaceMyPublishes).toHaveBeenCalledTimes(2);

    await act(async () => {
      const ok = await result.current.unlist(activeRow, "暂不维护");
      expect(ok).toBe(true);
    });
    expect(unlistMarketplaceListing).toHaveBeenCalledWith(auth, "a-agent", "暂不维护");
    expect(listMarketplaceMyPublishes).toHaveBeenCalledTimes(3);
  });
});

describe("MyPublishesSection 状态区块", () => {
  test("展示各状态徽章、审核理由并正确触发撤回/下架/发布新版本/修改重发回调", () => {
    const onWithdraw = vi.fn();
    const onUnlist = vi.fn();
    const onEditAndResubmit = vi.fn();
    const onPublishNew = vi.fn();

    const items: MarketplaceMyPublish[] = [
      row({ versionId: "201", name: "待审专家", slug: "pending-a", version: "1.0.0", status: "pending" }),
      row({
        versionId: "202",
        name: "线上专家",
        slug: "active-a",
        version: "1.2.0",
        status: "approved",
        isCurrent: true,
        listingState: "active",
      }),
      row({
        versionId: "203",
        name: "驳回专家",
        slug: "rejected-a",
        version: "0.9.0",
        status: "rejected",
        reviewNote: "请补充更具体的适用场景",
      }),
      row({
        versionId: "204",
        name: "下架专家",
        slug: "unlisted-a",
        version: "1.0.0",
        status: "approved",
        isCurrent: false,
        listingState: "unlisted",
      }),
    ];

    render(
      <MyPublishesSection
        kind="agent"
        items={items}
        onWithdraw={onWithdraw}
        onUnlist={onUnlist}
        onEditAndResubmit={onEditAndResubmit}
        onPublishNew={onPublishNew}
      />,
    );

    expect(screen.getByText("待审专家")).toBeInTheDocument();
    expect(screen.getByText("请补充更具体的适用场景")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "撤回" }));
    expect(onWithdraw).toHaveBeenCalledWith(items[0]);

    fireEvent.click(screen.getByRole("button", { name: "下架" }));
    expect(onUnlist).toHaveBeenCalledWith(items[1]);

    fireEvent.click(screen.getByRole("button", { name: "发布新版本" }));
    expect(onEditAndResubmit).toHaveBeenCalledWith(items[1]);

    const resubmitButtons = screen.getAllByRole("button", { name: "修改重发" });
    expect(resubmitButtons).toHaveLength(2);
    fireEvent.click(resubmitButtons[0]);
    expect(onEditAndResubmit).toHaveBeenCalledWith(items[2]);

    fireEvent.click(screen.getByRole("button", { name: "发布专家" }));
    expect(onPublishNew).toHaveBeenCalledTimes(1);
  });

  test("compact + onViewAll 模式折叠历史列表为单行概览条，点击「查看全部」触发回调", () => {
    const onViewAll = vi.fn();
    const items: MarketplaceMyPublish[] = [
      row({
        versionId: "301",
        name: "线上专家",
        slug: "active-a",
        version: "1.2.0",
        status: "approved",
        isCurrent: true,
        listingState: "active",
        reviewNote: "历史通过说明",
      }),
      row({
        versionId: "302",
        name: "线上专家",
        slug: "active-a",
        version: "1.0.0",
        status: "approved",
        isCurrent: false,
        listingState: "active",
      }),
    ];

    render(
      <MyPublishesSection kind="agent" variant="compact" items={items} onViewAll={onViewAll} />,
    );

    expect(screen.getByTestId("my-publishes-section-agent")).toHaveTextContent("已上架 1");
    expect(screen.queryByTestId("my-publish-row-301")).not.toBeInTheDocument();
    expect(screen.queryByText("历史通过说明")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("my-publishes-view-all-agent"));
    expect(onViewAll).toHaveBeenCalledTimes(1);
  });

  test("按作品 slug 聚合多版本卡片：默认折叠历史版本与常规通过备注，展开后可查看详情", () => {
    const items: MarketplaceMyPublish[] = [
      row({
        versionId: "v-102",
        slug: "explorer",
        name: "探索者 Explore",
        version: "1.0.2",
        status: "approved",
        isCurrent: true,
        listingState: "active",
        reviewNote: "Switch default model from disabled argon to antigravity-gemini-4-hydrogen",
        createdAt: "2026-11-14T10:00:00Z",
      }),
      row({
        versionId: "v-101",
        slug: "explorer",
        name: "探索者 Explore",
        version: "1.0.1",
        status: "approved",
        isCurrent: false,
        listingState: "active",
        reviewNote: "Migrate model from retired gpt-5.6-terra",
        createdAt: "2026-11-07T10:00:00Z",
      }),
      row({
        versionId: "v-100",
        slug: "explorer",
        name: "探索者 Explore",
        version: "1.0.0",
        status: "approved",
        isCurrent: false,
        listingState: "active",
        reviewNote: null,
        createdAt: "2026-08-14T10:00:00Z",
      }),
    ];

    const groups = groupPublishesBySlug(items);
    expect(groups).toHaveLength(1);
    expect(groups[0].primary.versionId).toBe("v-102");
    expect(groups[0].inFlight).toHaveLength(0);
    expect(groups[0].history.map((h) => h.versionId)).toEqual(["v-101", "v-100"]);

    render(<MyPublishesSection kind="agent" items={items} />);

    // 标题只渲染 1 张聚合作品卡，且不裸露已上架版本的内部审核备注
    expect(screen.getByTestId("my-publish-group-explorer")).toBeInTheDocument();
    expect(screen.getByTestId("my-publish-row-v-102")).toHaveTextContent("共 3 个版本");
    expect(screen.queryByTestId("my-publish-row-v-101")).not.toBeInTheDocument();
    expect(screen.queryByTestId("my-publish-quiet-note-v-102")).not.toBeInTheDocument();
    expect(
      screen.queryByText(/Switch default model from disabled argon/),
    ).not.toBeInTheDocument();

    // 点击「审核记录」按需展开常规通过备注
    fireEvent.click(screen.getByTestId("my-publish-note-toggle-v-102"));
    expect(screen.getByTestId("my-publish-quiet-note-v-102")).toHaveTextContent(
      "Switch default model from disabled argon",
    );

    // 点击「历史版本 (2)」按需展开旧版本时间线
    const historyToggle = screen.getByTestId("my-publish-history-toggle-explorer");
    expect(historyToggle).toHaveTextContent("历史版本 (2)");
    fireEvent.click(historyToggle);
    expect(screen.getByTestId("my-publish-row-v-101")).toHaveTextContent("v1.0.1");
    expect(screen.getByTestId("my-publish-row-v-100")).toHaveTextContent("v1.0.0");
  });

  test("同作品同时存在已上架版本与待审/驳回新版本时，在途版本首屏可见并可直接操作", () => {
    const onWithdraw = vi.fn();
    const onUnlist = vi.fn();
    const items: MarketplaceMyPublish[] = [
      row({
        versionId: "v-live",
        slug: "auditor",
        name: "审查员",
        version: "1.0.1",
        status: "approved",
        isCurrent: true,
        listingState: "active",
        createdAt: "2026-09-05T10:00:00Z",
      }),
      row({
        versionId: "v-next-pending",
        slug: "auditor",
        name: "审查员",
        version: "1.0.2",
        status: "pending",
        createdAt: "2026-12-06T10:00:00Z",
      }),
      row({
        versionId: "v-old",
        slug: "auditor",
        name: "审查员",
        version: "1.0.0",
        status: "approved",
        isCurrent: false,
        listingState: "active",
        createdAt: "2026-08-14T10:00:00Z",
      }),
    ];

    render(
      <MyPublishesSection
        kind="agent"
        items={items}
        onWithdraw={onWithdraw}
        onUnlist={onUnlist}
      />,
    );

    // 主行展示当前上架 v1.0.1，在途子条首屏展示待审 v1.0.2，旧版 v1.0.0 折叠
    expect(screen.getByTestId("my-publish-row-v-live")).toHaveTextContent("v1.0.1");
    expect(screen.getByTestId("my-publish-row-v-next-pending")).toHaveTextContent("v1.0.2");
    expect(screen.queryByTestId("my-publish-row-v-old")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "撤回" }));
    expect(onWithdraw).toHaveBeenCalledWith(items[1]);
  });

  test("名称与 slug 相同时不重复渲染 slug 副标题，技能复用 SkillAppIcon，不渲染冗余刷新按钮（方案 A）", () => {
    const items: MarketplaceMyPublish[] = [
      row({
        versionId: "v-skill-same-slug",
        kind: "skill",
        slug: "browser-automation",
        name: "browser-automation",
        version: "1.0.0",
        status: "approved",
        isCurrent: true,
        listingState: "active",
        createdAt: "2026-12-07T10:00:00Z",
      }),
    ];

    render(
      <MyPublishesSection
        kind="skill"
        items={items}
        onRefresh={() => {}}
        onPublishNew={() => {}}
      />,
    );

    const card = screen.getByTestId("my-publish-group-browser-automation");
    expect(card.className).toContain("oc-skill-store-card");
    // 技能卡片复用彩色 SkillAppIcon，而不是灰底线框图标
    expect(card.querySelector('[data-skill-icon-badge="md"]')).not.toBeNull();
    // 标题与 slug 相同，只出现 1 次 browser-automation，不再两行重复
    expect(screen.getAllByText("browser-automation")).toHaveLength(1);
    // 顶栏不再渲染冗余「刷新」按钮
    expect(screen.queryByRole("button", { name: "刷新发布记录" })).not.toBeInTheDocument();
  });
});

describe("CommunityPublishModal 统一发布面板", () => {
  test("Agent 模式：导入私用专家自动拉人设、递增版本号并提交 publishMarketplaceAgent", async () => {
    getAgentPersona.mockResolvedValue({ text: "你是严谨的架构评审专家，输出结构化结论。", path: "PERSONA.md" });
    const receipt: MarketplacePublishResult = {
      ok: true,
      versionId: "9001",
      status: "pending",
      riskFlags: [],
      note: "已提交审核",
    };
    publishMarketplaceAgent.mockResolvedValue(receipt);
    const onPublished = vi.fn();

    render(
      <ToastProvider>
        <CommunityPublishModal
          open
          onOpenChange={() => {}}
          auth={auth}
          kind="agent"
          privateAgents={[
            {
              id: "arch-reviewer",
              displayName: "架构评审官",
              description: "审阅技术方案并指出风险点",
              model: "deepseek-v4-pro",
            },
          ]}
          existingPublishes={[row({ slug: "arch-reviewer", version: "1.0.2", kind: "agent" })]}
          onPublished={onPublished}
        />
      </ToastProvider>,
    );

    await waitFor(() => expect(getPublicModels).toHaveBeenCalled());

    const importSelect = screen.getByLabelText("从本地私用专家一键导入");
    fireEvent.click(importSelect);
    fireEvent.click(document.querySelector('[role="option"][data-value="arch-reviewer"]')!);

    await waitFor(() => expect(getAgentPersona).toHaveBeenCalledWith(auth, "arch-reviewer"));
    expect(await screen.findByDisplayValue("1.0.3")).toBeInTheDocument();
    expect(
      await screen.findByDisplayValue("你是严谨的架构评审专家，输出结构化结论。"),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText("社区分类"));
    fireEvent.click(document.querySelector('[role="option"][data-value="coding-dev"]')!);
    fireEvent.change(screen.getByLabelText(/适用场景/), {
      target: { value: "评审微服务拆分方案与数据库变更风险\n为重构 PR 提供架构边界检查清单" },
    });
    fireEvent.change(screen.getByLabelText("标签"), { target: { value: "架构, 评审" } });
    fireEvent.click(screen.getByLabelText(/深度研究/));

    fireEvent.click(screen.getByRole("button", { name: "提交社区审核" }));

    await waitFor(() => expect(publishMarketplaceAgent).toHaveBeenCalledTimes(1));
    expect(publishMarketplaceAgent.mock.calls[0][1]).toMatchObject({
      slug: "arch-reviewer",
      version: "1.0.3",
      name: "架构评审官",
      model: "deepseek-v4-pro",
      category: "coding-dev",
      useCases: [
        "评审微服务拆分方案与数据库变更风险",
        "为重构 PR 提供架构边界检查清单",
      ],
      tags: ["架构", "评审"],
      toolsets: ["core", "research"],
    });
    expect(onPublished).toHaveBeenCalledWith(receipt);
    expect(await screen.findByText("已提交社区专家审核")).toBeInTheDocument();
  });

  test("Skill 模式：导入可写本地技能并提交 publishMarketplace，遇 422 渲染中文风险指引", async () => {
    getSkill.mockResolvedValue({
      name: "weekly-digest",
      description: "自动汇总周报",
      body: "# 周报汇总\n请不要包含任何 token",
      tags: ["办公"],
    });
    publishMarketplace.mockRejectedValueOnce(
      new ApiError({
        status: 422,
        code: "SCAN_BLOCKED",
        message: "发布被静态安全扫描拦截,请修正后重试",
        body: {
          riskFlags: [
            {
              category: "secret",
              severity: "high",
              code: "aws_key",
              message: "命中疑似 API Key 片段",
              block: true,
              sample: "AKIA***",
            },
          ],
        },
      }),
    );

    render(
      <ToastProvider>
        <CommunityPublishModal
          open
          onOpenChange={() => {}}
          auth={auth}
          kind="skill"
          localSkills={[
            { name: "readonly-hub-skill", description: "不可写", writable: false },
            { name: "weekly-digest", description: "自动汇总周报", writable: true },
          ]}
        />
      </ToastProvider>,
    );

    const skillSelect = screen.getByLabelText("从本地自建技能一键导入");
    fireEvent.click(skillSelect);
    expect(
      Array.from(document.querySelectorAll('[role="option"]')).map((o) =>
        o.getAttribute("data-value"),
      ),
    ).not.toContain("readonly-hub-skill");

    fireEvent.click(document.querySelector('[role="option"][data-value="weekly-digest"]')!);
    await waitFor(() => expect(getSkill).toHaveBeenCalledWith(auth, "weekly-digest"));

    fireEvent.click(screen.getByLabelText("社区分类"));
    fireEvent.click(document.querySelector('[role="option"][data-value="office-docs"]')!);
    fireEvent.change(screen.getByLabelText(/适用场景/), {
      target: { value: "将团队本周 Git 提交与会议要点整理为结构化周报" },
    });

    fireEvent.click(screen.getByRole("button", { name: "提交社区审核" }));

    const riskBox = await screen.findByTestId("publish-risk-flags");
    expect(riskBox).toHaveTextContent("疑似密钥/凭证");
    expect(riskBox).toHaveTextContent("请移除 API Key、token、私钥等敏感信息后重新发布。");

    // 修正后再次提交成功
    const okResult: MarketplacePublishResult = {
      ok: true,
      versionId: "9002",
      status: "pending",
      riskFlags: [],
      note: "已提交审核",
    };
    publishMarketplace.mockResolvedValueOnce(okResult);
    fireEvent.change(screen.getByLabelText(/技能正文/), {
      target: { value: "# 周报汇总\n按项目分模块输出本周完成、风险与下周计划。" },
    });
    fireEvent.click(screen.getByRole("button", { name: "提交社区审核" }));

    await waitFor(() => expect(publishMarketplace).toHaveBeenCalledTimes(2));
    expect(await screen.findByText("已提交社区技能审核")).toBeInTheDocument();
  });

  test("Connector 模式：首屏突出 AI 帮我生成并发布，手写 JSON 默认折叠，展开后支持填模板与提交", async () => {
    const onAskInChat = vi.fn();
    const onOpenApiImport = vi.fn();
    const onOpenChange = vi.fn();
    const okResult: MarketplacePublishResult = {
      ok: true,
      versionId: "9003",
      status: "pending",
      riskFlags: [],
      note: "已提交 AI 自动审核",
    };
    publishMarketplaceConnector.mockResolvedValue(okResult);

    render(
      <ToastProvider>
        <CommunityPublishModal
          open
          onOpenChange={onOpenChange}
          auth={auth}
          kind="connector"
          onAskInChat={onAskInChat}
          onOpenApiImport={onOpenApiImport}
        />
      </ToastProvider>,
    );

    // 首屏突出展示 Agent-first 发布卡片
    expect(screen.getByTestId("connector-publish-ai-card")).toHaveTextContent("不需要手写 JSON");
    fireEvent.click(screen.getByTestId("connector-publish-ai-assist"));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onAskInChat).toHaveBeenCalledWith(expect.stringContaining("oc-market plugin prepare"));

    onOpenChange.mockClear();
    fireEvent.click(screen.getByTestId("connector-publish-openapi-import"));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onOpenApiImport).toHaveBeenCalledTimes(1);

    // 手动填写底层规格 JSON 默认折叠
    const manualDetails = screen.getByTestId("connector-manual-publish-details");
    expect(manualDetails).not.toHaveAttribute("open");
    expect(screen.queryByRole("button", { name: "提交社区审核" })).not.toBeInTheDocument();

    // 展开手动规格区域后可填模板并提交
    fireEvent.click(screen.getByText("手动填写底层规格 JSON（高级）"));
    expect(manualDetails).toHaveAttribute("open");

    fireEvent.click(screen.getByRole("button", { name: "填入标准示例模板" }));
    fireEvent.click(screen.getByLabelText("社区分类"));
    fireEvent.click(document.querySelector('[role="option"][data-value="daily-tools"]')!);
    fireEvent.change(screen.getByLabelText(/适用场景/), {
      target: { value: "通过静态令牌对接公司内部 REST API 查询业务资源" },
    });

    fireEvent.click(screen.getByRole("button", { name: "提交社区审核" }));

    await waitFor(() => expect(publishMarketplaceConnector).toHaveBeenCalledTimes(1));
    expect(publishMarketplaceConnector.mock.calls[0][1]).toMatchObject({
      version: "1.0.0",
      category: "daily-tools",
      useCases: ["通过静态令牌对接公司内部 REST API 查询业务资源"],
      spec: CONNECTOR_SPEC_TEMPLATE.spec,
      securityDecision: CONNECTOR_SPEC_TEMPLATE.securityDecision,
    });
  });

  test("Connector 修订重发模式（revisionOf）：默认展开手动规格区以便直接修订", async () => {
    getMyPublishDraft.mockResolvedValue({
      versionId: "601",
      slug: "acme-connector",
      kind: "connector",
      version: "1.0.0",
      name: "Acme 插件",
      description: "查询 Acme 数据",
      tags: ["API"],
      status: "rejected",
      reviewNote: "请补充只读探针",
      createdAt: "2026-12-01T10:00:00Z",
      isCurrent: false,
      listingState: "rejected",
      rawArtifact: JSON.stringify(CONNECTOR_SPEC_TEMPLATE.spec),
      rawSkillMd: null,
      manifest: null,
      rawBundle: null,
      benchmark: null,
      category: "coding-dev",
      useCases: ["查询 Acme 业务资源"],
      outcomeExamples: [],
      humanMd: "",
    });

    render(
      <ToastProvider>
        <CommunityPublishModal
          open
          onOpenChange={() => {}}
          auth={auth}
          kind="connector"
          revisionOf={row({
            versionId: "601",
            slug: "acme-connector",
            kind: "connector",
            version: "1.0.0",
            name: "Acme 插件",
            status: "rejected",
            reviewNote: "请补充只读探针",
          })}
        />
      </ToastProvider>,
    );

    const manualDetails = screen.getByTestId("connector-manual-publish-details");
    expect(manualDetails).toHaveAttribute("open");
    expect(screen.getByRole("button", { name: "提交社区审核" })).toBeInTheDocument();
    await waitFor(() => expect(getMyPublishDraft).toHaveBeenCalledWith(auth, "601"));
  });

  test("修订重发模式（revisionOf）：自动拉取草稿回填并递增 patch 版本", async () => {
    getMyPublishDraft.mockResolvedValue({
      versionId: "501",
      slug: "doc-polisher",
      kind: "skill",
      version: "1.4.0",
      name: "公文润色技能",
      description: "润色正式报告与邮件",
      tags: ["写作", "办公"],
      status: "rejected",
      reviewNote: "请补充适用场景",
      createdAt: "2026-12-01T00:00:00Z",
      isCurrent: false,
      listingState: "active",
      rawArtifact: "---\nname: 公文润色技能\n---\n\n# 润色指南\n保持客观简洁。",
      rawSkillMd: "---\nname: 公文润色技能\n---\n\n# 润色指南\n保持客观简洁。",
      manifest: null,
      rawBundle: { "references/style.md": "风格说明" },
      benchmark: null,
      category: "office-docs",
      useCases: ["把口语化草稿改写为正式对外通知"],
      outcomeExamples: ["输入口语通知 → 输出规范公告"],
      humanMd: "适合行政与项目经理日常使用。",
    });

    render(
      <ToastProvider>
        <CommunityPublishModal
          open
          onOpenChange={() => {}}
          auth={auth}
          kind="skill"
          revisionOf={row({
            versionId: "501",
            slug: "doc-polisher",
            kind: "skill",
            version: "1.4.0",
            name: "公文润色技能",
            status: "rejected",
            reviewNote: "请补充适用场景",
          })}
        />
      </ToastProvider>,
    );

    await waitFor(() => expect(getMyPublishDraft).toHaveBeenCalledWith(auth, "501"));
    await waitFor(() =>
      expect((screen.getByLabelText(/技能正文/) as HTMLTextAreaElement).value).toBe(
        "# 润色指南\n保持客观简洁。",
      ),
    );
    expect(screen.getByDisplayValue("1.4.1")).toBeInTheDocument();
    expect(screen.getByText("请补充适用场景")).toBeInTheDocument();
    expect(screen.getByText(/references\/style\.md/)).toBeInTheDocument();
  });

  test("P0-7: 纯中文名称自动生成合法 Slug，非开发者默认折叠高级选项且一次提交成功，回执含预计审核耗时", async () => {
    expect(resolveAutoPublishSlug("agent", "周报整理专家")).toMatch(/^agent-[a-z0-9]{6}$/);
    expect(resolveAutoPublishSlug("skill", "周报提炼技能")).toMatch(/^skill-[a-z0-9]{6}$/);
    expect(resolveAutoPublishSlug("agent", "Weekly Helper")).toBe("weekly-helper");

    const okResult: MarketplacePublishResult = {
      ok: true,
      versionId: "9010",
      status: "pending",
      riskFlags: [],
      note: "已提交审核",
    };
    publishMarketplaceAgent.mockResolvedValue(okResult);

    render(
      <ToastProvider>
        <CommunityPublishModal open onOpenChange={() => {}} auth={auth} kind="agent" />
      </ToastProvider>,
    );

    await waitFor(() => expect(getPublicModels).toHaveBeenCalled());

    // 非开发者模式下高级选项（Slug 与版本号）默认折叠
    const advancedDetails = screen.getByTestId("publish-advanced-id-details");
    expect(advancedDetails).not.toHaveAttribute("open");

    fireEvent.change(screen.getByLabelText(/专家名称/), { target: { value: "周报整理专家" } });
    fireEvent.click(screen.getByLabelText("社区分类"));
    fireEvent.click(document.querySelector('[role="option"][data-value="office-docs"]')!);
    fireEvent.change(screen.getByLabelText(/一句话简介/), {
      target: { value: "帮助团队自动汇总本周进展与下周计划" },
    });
    fireEvent.change(screen.getByLabelText(/适用场景/), {
      target: { value: "每周五将零散项目进展整理为管理层周报" },
    });
    fireEvent.change(screen.getByLabelText(/专家角色说明/), {
      target: { value: "你是一名擅长提炼项目周报与风险清单的效率专家。" },
    });

    fireEvent.click(screen.getByRole("button", { name: "提交社区审核" }));

    await waitFor(() => expect(publishMarketplaceAgent).toHaveBeenCalledTimes(1));
    expect(publishMarketplaceAgent.mock.calls[0][1]).toMatchObject({
      slug: expect.stringMatching(/^agent-[a-z0-9]{6}$/),
      version: "1.0.0",
      name: "周报整理专家",
    });

    // 提交回执含预计审核耗时与通知渠道说明
    expect(await screen.findByText(/1–2 个工作日/)).toBeInTheDocument();
    expect(screen.getByText(/站内消息/)).toBeInTheDocument();
  });

  test("P0-6: 存在未保存表单输入时关闭面板弹出二次确认防丢草稿", async () => {
    const onOpenChange = vi.fn();

    render(
      <ToastProvider>
        <CommunityPublishModal open onOpenChange={onOpenChange} auth={auth} kind="skill" />
      </ToastProvider>,
    );

    // 填写内容使表单变脏
    fireEvent.change(screen.getByLabelText(/技能名称/), { target: { value: "会议纪要整理" } });
    fireEvent.click(screen.getByRole("button", { name: "取消" }));

    // 弹出防丢确认框，未立即关闭
    expect(await screen.findByText("放弃未保存的发布草稿？")).toBeInTheDocument();
    expect(onOpenChange).not.toHaveBeenCalled();

    // 选择「继续编辑」保留表单
    fireEvent.click(screen.getByRole("button", { name: "继续编辑" }));
    await waitFor(() =>
      expect(screen.queryByText("放弃未保存的发布草稿？")).not.toBeInTheDocument(),
    );
    expect(onOpenChange).not.toHaveBeenCalled();

    // 再次点击取消并确认「放弃草稿」才关闭
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    fireEvent.click(await screen.findByRole("button", { name: "放弃草稿" }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });
});
