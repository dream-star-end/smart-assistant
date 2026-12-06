import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import type { AuthSession, MarketplaceMyPublish } from "../lib/types";
import { createMemoryAuthSession } from "../lib/authSession";
import { expectAriaControlsResolvable } from "../test/ariaControls";
import { ToastProvider } from "./ui";
import { prefetchMarkdownImpl } from "./Markdown";
import { loadBeforeAll } from "../test/moduleLoad";

// 断言渲染后的 Markdown 正文要等懒加载的 MarkdownImpl;先在用例窗口外取好(src/test/moduleLoad.ts)。
loadBeforeAll(prefetchMarkdownImpl);

const monitor = vi.hoisted(() => ({
  emit: null as null | ((transition: { previousStatus: "pending"; publish: MarketplaceMyPublish }) => void),
  refresh: vi.fn(),
  mute: vi.fn(),
  catalogChange: null as null | (() => void),
}));

vi.mock("./marketplace/useMarketplacePublishes", () => ({
  useMarketplacePublishes: ({
    onTransition,
  }: {
    onTransition: (transition: { previousStatus: "pending"; publish: MarketplaceMyPublish }) => void;
  }) => {
    monitor.emit = onTransition;
    return {
      rows: [],
      loading: false,
      error: null,
      refresh: monitor.refresh,
      muteTransition: monitor.mute,
    };
  },
}));

vi.mock("./marketplace/useMarketplaceRevision", () => ({
  useMarketplaceRevision: ({ onChange }: { onChange: () => void }) => {
    monitor.catalogChange = onChange;
  },
}));

// 类目切换(技能/智能体/插件)已从壳层下沉进 BrowsePanel 的 sticky 头带,壳层只持有
// 状态并透传 —— 故这里用假面板暴露 onKindChange,验证壳层的状态权威仍然成立。
vi.mock("./marketplace/BrowsePanel", () => ({
  BrowsePanel: ({
    kind,
    revision,
    focusRequest,
    onFocusRequestConsumed,
    onKindChange,
  }: {
    kind: string;
    revision: number;
    focusRequest?: { slug: string; nonce: number } | null;
    onFocusRequestConsumed?: (nonce: number) => void;
    onKindChange?: (kind: "skill" | "agent" | "connector") => void;
  }) => (
    <div data-testid="browse-props">
      {kind}|{revision}|{focusRequest?.slug ?? "none"}
      {focusRequest && (
        <button type="button" onClick={() => onFocusRequestConsumed?.(focusRequest.nonce)}>
          consume-focus
        </button>
      )}
      <button type="button" onClick={() => onKindChange?.("skill")}>
        switch-kind-skill
      </button>
    </div>
  ),
}));
vi.mock("./marketplace/InstalledPanel", () => ({ InstalledPanel: () => <div>installed</div> }));
// 假发布面板暴露 onDirtyChange:验证壳层在"草稿有内容时关弹窗"给出暂存提示(K-01)。
vi.mock("./marketplace/PublishPanel", () => ({
  PublishPanel: ({
    initialKind,
    onDirtyChange,
  }: {
    initialKind?: string;
    onDirtyChange?: (dirty: boolean) => void;
  }) => (
    <div data-testid="publish-props" data-initial-kind={initialKind ?? ""}>
      publish
      <button type="button" onClick={() => onDirtyChange?.(true)}>
        mark-dirty
      </button>
    </div>
  ),
}));
vi.mock("./marketplace/ReviewPanel", () => ({ ReviewPanel: () => <div>review</div> }));

import { MarketplaceCenter, MarketplaceWorkspaceView } from "./MarketplaceCenter";

const auth: AuthSession = createMemoryAuthSession(() => {}, "tok");

function publish(status: "approved" | "rejected", over: Partial<MarketplaceMyPublish> = {}) {
  return {
    versionId: "201",
    slug: "docs-plugin",
    kind: "connector" as const,
    artifactKind: "plugin" as const,
    pluginType: "declarative-http" as const,
    version: "1.0.0",
    name: "文档插件",
    status,
    reviewNote: status === "rejected" ? "固定域名声明不完整" : null,
    createdAt: "2026-07-15T00:00:00Z",
    isCurrent: status === "approved",
    listingState: "active",
    ...over,
  } satisfies MarketplaceMyPublish;
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  monitor.emit = null;
  monitor.catalogChange = null;
});

test("发布草稿有内容时按 Esc 关弹窗:仍关闭(草稿已落盘),并 toast 提示已暂存(K-01)", () => {
  const onClose = vi.fn();
  render(
    <ToastProvider>
      <MarketplaceCenter
        open
        tab="publish"
        auth={auth}
        isAdmin={false}
        onTabChange={() => {}}
        onClose={onClose}
      />
    </ToastProvider>,
  );
  // 干净表单按 Esc:直接关,不提示。
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(screen.queryByText(/发布草稿已暂存/)).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "mark-dirty" }));
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  expect(onClose).toHaveBeenCalledTimes(2);
  expect(screen.getByText(/发布草稿已暂存，下次打开「发布」可以接着填/)).toBeInTheDocument();
});

test("目录 revision 变化会刷新跨客户端市场和发布状态", () => {
  render(
    <MarketplaceCenter
      open
      tab="browse"
      auth={auth}
      isAdmin={false}
      onTabChange={() => {}}
      onClose={() => {}}
    />,
  );
  expect(screen.getByTestId("browse-props")).toHaveTextContent("skill|0|none");
  act(() => monitor.catalogChange?.());
  expect(screen.getByTestId("browse-props")).toHaveTextContent("skill|1|none");
  expect(monitor.refresh).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("button", { name: "关闭" })).toHaveClass("shrink-0", "[@media(hover:none)]:size-11");
  // 触控靶由原语兜底(Tabs/IconButton),壳层不再手写 [@media(hover:none)] 补丁。
  expect(screen.getByRole("tab", { name: "发现" })).toHaveClass("[@media(hover:none)]:min-h-11");
  // tab ↔ 面板的 aria 关联(读屏能从 tab 跳到对应面板)
  expect(screen.getByRole("tabpanel")).toHaveAttribute("aria-labelledby", "marketplace-tab-browse");
  expect(screen.getByRole("heading", { name: "AI 市场" }).parentElement).toHaveClass("min-w-0");
  expect(screen.getByRole("dialog")).toHaveClass("oc-center-dialog", "marketplace-window");
});

test("连接器旧 kind 在产品层显示为插件；通过通知 CTA 实时刷新并一次性打开条目", () => {
  const onTabChange = vi.fn();
  render(
    <MarketplaceCenter
      open
      tab="browse"
      auth={auth}
      isAdmin={false}
      initialBrowseKind="connector"
      onTabChange={onTabChange}
      onClose={() => {}}
    />,
  );

  // 旧 kind=connector 原样透传给发现面板(产品层「插件」文案由面板自己的类目 Tabs 承担)
  expect(screen.getByTestId("browse-props")).toHaveTextContent("connector|0|none");
  // 类目状态权威仍在壳层:面板回调切类目 → kind prop 立即跟随
  fireEvent.click(screen.getByRole("button", { name: "switch-kind-skill" }));
  expect(screen.getByTestId("browse-props")).toHaveTextContent("skill|0|none");

  act(() => monitor.emit?.({ previousStatus: "pending", publish: publish("approved") }));
  expect(screen.getByText("插件已实时上架")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "在市场查看" }));

  expect(onTabChange).toHaveBeenCalledWith("browse");
  expect(screen.getByTestId("browse-props")).toHaveTextContent("connector|1|docs-plugin");
  fireEvent.click(screen.getByRole("button", { name: "consume-focus" }));
  expect(screen.getByTestId("browse-props")).toHaveTextContent("connector|1|none");
});

test("拒绝通知如实展示理由，并可进入我的发布", () => {
  const onTabChange = vi.fn();
  render(
    <MarketplaceCenter
      open
      tab="browse"
      auth={auth}
      isAdmin={false}
      onTabChange={onTabChange}
      onClose={() => {}}
    />,
  );

  act(() => monitor.emit?.({ previousStatus: "pending", publish: publish("rejected") }));
  expect(screen.getByText("插件未通过审核")).toBeInTheDocument();
  expect(screen.getByText(/固定域名声明不完整/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "查看我的发布" }));
  expect(onTabChange).toHaveBeenCalledWith("publish");
});

test("未登录态给带出口的空态,而不是一行居中灰字", () => {
  const onClose = vi.fn();
  render(
    <MarketplaceCenter
      open
      tab="browse"
      auth={null}
      isAdmin={false}
      onTabChange={() => {}}
      onClose={onClose}
    />,
  );

  expect(screen.getByText("登录后即可浏览市场")).toBeInTheDocument();
  // 没接 onRequireLogin 时保持改造前行为:只关弹窗。
  fireEvent.click(screen.getByRole("button", { name: "去登录" }));
  expect(onClose).toHaveBeenCalledTimes(1);
});

test("未登录「去登录」接了 onRequireLogin 就走它,由壳外负责关市场并切登录(K-24)", () => {
  const onClose = vi.fn();
  const onRequireLogin = vi.fn();
  render(
    <MarketplaceCenter
      open
      tab="browse"
      auth={null}
      isAdmin={false}
      onRequireLogin={onRequireLogin}
      onTabChange={() => {}}
      onClose={onClose}
    />,
  );

  fireEvent.click(screen.getByRole("button", { name: "去登录" }));
  // 与 ManageCenter 同款契约:回调自己决定关不关(App 里 setXxxOpen(false) + setAuthMode),壳层不重复关。
  expect(onRequireLogin).toHaveBeenCalledTimes(1);
  expect(onClose).not.toHaveBeenCalled();
});

test("四个分区只挂一个面板,其余 tab 不得留悬空 aria-controls", () => {
  // 与管理中心同构:壳层只渲染当前面板。未选中的 tab 若也落 aria-controls,
  // IDREF 就指向不存在的节点 —— 视觉/快照全绿,读屏侧静默失败。
  render(
    <MarketplaceCenter
      open
      tab="browse"
      auth={auth}
      isAdmin
      onTabChange={() => {}}
      onClose={() => {}}
    />,
  );

  expect(screen.getAllByRole("tabpanel")).toHaveLength(1);
  expect(screen.getByRole("tab", { name: "发现" })).toHaveAttribute(
    "aria-controls",
    "marketplace-panel-browse",
  );
  for (const name of ["已安装", "发布", "审核"]) {
    expect(screen.getByRole("tab", { name })).not.toHaveAttribute("aria-controls");
  }
  expectAriaControlsResolvable();
});

test("发布通知:留在滚动区外、多条时给剩余计数、可逐条关闭", () => {
  render(
    <MarketplaceCenter
      open
      tab="browse"
      auth={auth}
      isAdmin={false}
      onTabChange={() => {}}
      onClose={() => {}}
    />,
  );

  act(() => monitor.emit?.({ previousStatus: "pending", publish: publish("approved") }));
  act(() =>
    monitor.emit?.({
      previousStatus: "pending",
      publish: publish("rejected", { slug: "other-skill", versionId: "202" }),
    }),
  );

  const remaining = screen.getByText("还有 1 条");
  expect(remaining).toBeInTheDocument();
  // 通知条不在滚动容器里 —— 改造前它随内容滚走就再也回不去
  expect(screen.getByRole("tabpanel")).not.toContainElement(remaining);

  fireEvent.click(screen.getByRole("button", { name: "关闭提示" }));
  expect(screen.getByText("插件未通过审核")).toBeInTheDocument();
  expect(screen.queryByText("还有 1 条")).not.toBeInTheDocument();
});

test("MarketplaceWorkspaceView：作为发布/已安装/审核工坊，隐藏旧「发现」Tab 并将 browse 引导至独立工作区（P1-4）", () => {
  const onTabChange = vi.fn();
  const onOpenExperts = vi.fn();
  const onOpenPluginsSkills = vi.fn();
  render(
    <MarketplaceWorkspaceView
      tab="browse"
      auth={auth}
      isAdmin={false}
      onTabChange={onTabChange}
      onOpenExperts={onOpenExperts}
      onOpenPluginsSkills={onOpenPluginsSkills}
    />,
  );

  expect(screen.getByTestId("marketplace-workspace")).toBeInTheDocument();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  const tablist = screen.getByRole("tablist", { name: "市场分区" });
  expect(tablist).toHaveAttribute("data-tabs-variant", "underline");
  // 旧「发现」Tab 已从独立工坊顶栏隐藏，杜绝双套浏览回流
  expect(screen.queryByRole("tab", { name: "发现" })).not.toBeInTheDocument();
  expect(screen.getByRole("tab", { name: "已安装" })).toHaveAttribute(
    "data-product-feature",
    "marketplace-discovery",
  );
  expect(screen.getByRole("tab", { name: "发布" })).toHaveAttribute(
    "data-product-feature",
    "marketplace-publishing",
  );
  expect(screen.queryByRole("tab", { name: "审核" })).not.toBeInTheDocument();
  expect(screen.getByTestId("marketplace-browse-redirect")).toBeInTheDocument();
  expect(screen.queryByTestId("browse-props")).not.toBeInTheDocument();
  expectAriaControlsResolvable();

  fireEvent.click(screen.getByTestId("marketplace-redirect-experts"));
  expect(onOpenExperts).toHaveBeenCalledTimes(1);

  fireEvent.click(screen.getByTestId("marketplace-redirect-skills"));
  expect(onOpenPluginsSkills).toHaveBeenCalledWith("skills");

  fireEvent.click(screen.getByTestId("marketplace-redirect-plugins"));
  expect(onOpenPluginsSkills).toHaveBeenCalledWith("plugins");

  fireEvent.click(screen.getByRole("button", { name: "发布" }));
  expect(onTabChange).toHaveBeenCalledWith("publish");
});

test("MarketplaceWorkspaceView：非管理员访问 review 时安全回落到已安装页；管理员可正常切换审核页", () => {
  const { rerender } = render(
    <MarketplaceWorkspaceView
      tab="review"
      auth={auth}
      isAdmin={false}
      onTabChange={() => {}}
    />,
  );
  expect(screen.queryByRole("tab", { name: "审核" })).not.toBeInTheDocument();
  expect(screen.getByRole("tab", { name: "已安装" })).toHaveAttribute("aria-selected", "true");
  expect(screen.getByText("installed")).toBeInTheDocument();

  rerender(
    <MarketplaceWorkspaceView
      tab="review"
      auth={auth}
      isAdmin
      onTabChange={() => {}}
    />,
  );
  expect(screen.getByRole("tab", { name: "审核" })).toHaveAttribute("aria-selected", "true");
  expect(screen.getByText("review")).toBeInTheDocument();
});

test("MarketplaceWorkspaceView：发布结果通知使用「专家」术语且点击查看跳转对应独立工作区", () => {
  const onOpenExperts = vi.fn();
  const onRequireLogin = vi.fn();
  const { rerender } = render(
    <MarketplaceWorkspaceView
      tab="publish"
      auth={auth}
      isAdmin={false}
      onTabChange={() => {}}
      onOpenExperts={onOpenExperts}
      onRequireLogin={onRequireLogin}
    />,
  );
  act(() =>
    monitor.emit?.({
      previousStatus: "pending",
      publish: publish("approved", {
        kind: "agent",
        artifactKind: "agent",
        slug: "legal-expert",
        name: "法律顾问",
      }),
    }),
  );
  const noticeTitle = screen.getByText("专家已实时上架");
  expect(noticeTitle).toBeInTheDocument();
  expect(screen.getByRole("tabpanel")).not.toContainElement(noticeTitle);

  fireEvent.click(screen.getByRole("button", { name: "在市场查看" }));
  expect(onOpenExperts).toHaveBeenCalledTimes(1);

  rerender(
    <MarketplaceWorkspaceView
      tab="installed"
      auth={null}
      isAdmin={false}
      onTabChange={() => {}}
      onRequireLogin={onRequireLogin}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "去登录" }));
  expect(onRequireLogin).toHaveBeenCalledTimes(1);
});

test("MarketplaceWorkspaceView：发布页将 initialBrowseKind 透传给 PublishPanel.initialKind（专家 P0-4）", () => {
  const { rerender } = render(
    <MarketplaceWorkspaceView
      tab="publish"
      initialBrowseKind="agent"
      auth={auth}
      isAdmin={false}
      onTabChange={() => {}}
    />,
  );
  expect(screen.getByTestId("publish-props")).toHaveAttribute("data-initial-kind", "agent");

  rerender(
    <MarketplaceWorkspaceView
      tab="publish"
      initialBrowseKind="connector"
      auth={auth}
      isAdmin={false}
      onTabChange={() => {}}
    />,
  );
  expect(screen.getByTestId("publish-props")).toHaveAttribute("data-initial-kind", "connector");
});
