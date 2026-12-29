import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectTab } from "../../hooks/useAppRoute";
import { api } from "../../lib/api";
import { resetDesktopExecutionEnvStoreForTest } from "../../hooks/useDesktopExecutionEnv";
import { clearProjectCloudStart, peekProjectCloudStart } from "../../lib/sessionExecution";
import { createMemoryAuthSession } from "../../lib/authSession";
import type { ChatProject, ProjectAsset, Session } from "../../lib/types";
import { loadBeforeAll } from "../../test/moduleLoad";
import { prefetchMarkdownImpl } from "../Markdown";
import { ToastProvider, TooltipProvider } from "../ui";
import { ProjectHome, type ProjectHomeProps } from "./ProjectHome";
import { ModelSelector } from "../ModelSelector";
import {
  PROJECT_RECIPES,
  filterSessionsByTitle,
  outputKind,
  projectSessionsOf,
  projectSummary,
} from "./projectHomeModel";

// 点开图片后断言查看器内容:懒加载的 ImageViewer 先在用例窗口外取好(src/test/moduleLoad.ts)。
loadBeforeAll(() => import("../ImageViewer"));

// 断言渲染后的 Markdown 正文要等懒加载的 MarkdownImpl;先在用例窗口外取好(src/test/moduleLoad.ts)。
loadBeforeAll(prefetchMarkdownImpl);

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  resetDesktopExecutionEnvStoreForTest();
  clearProjectCloudStart();
});

const project: ChatProject = {
  id: "p1",
  name: "V5 自用版改版",
  instructions: "中文回答；先给结论再给依据。",
  color: "accent",
  sortOrder: 0,
  createdAt: 1,
  updatedAt: 1,
  sessionCount: 2,
};

function session(over: Partial<Session> & { id: string }): Session {
  return {
    title: `会话 ${over.id}`,
    ownerUserId: "u1",
    updatedAt: new Date(1_700_000_000_000).toISOString(),
    messageCount: 2,
    ...over,
  };
}

function asset(over: Partial<ProjectAsset> & Pick<ProjectAsset, "id" | "name">): ProjectAsset {
  return {
    projectId: "p1",
    source: "upload",
    sessionId: null,
    url: "/api/media/x",
    containerPath: null,
    mime: null,
    sizeBytes: 10,
    excerpt: null,
    pinned: false,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...over,
  };
}

const SESSIONS: Session[] = [
  session({ id: "s-old", title: "项目功能重构调研", projectId: "p1", lastAt: 1_000 }),
  session({ id: "s-new", title: "侧栏搜索交互", projectId: "p1", lastAt: 5_000 }),
  session({ id: "s-other", title: "别的项目的会话", projectId: "p2", lastAt: 9_000 }),
  session({ id: "s-arch", title: "已归档的旧会话", projectId: "p1", lastAt: 500, archived: true }),
];

const ASSETS: ProjectAsset[] = [
  asset({ id: "a-pin", name: "设计规范.pdf", pinned: true }),
  asset({ id: "a-up", name: "竞品截图.zip" }),
  asset({
    id: "o-doc",
    name: "PROPOSAL.md",
    source: "output",
    sessionId: "s-old",
    createdAt: 3_000,
  }),
  asset({ id: "o-img", name: "sidebar-mock.png", source: "output", sessionId: "s-new", createdAt: 2_000 }),
  asset({ id: "o-xls", name: "usage-sept.xlsx", source: "output", createdAt: 1_500 }),
];

type Overrides = Partial<ProjectHomeProps> & { assets?: ProjectAsset[] };

function renderHome(over: Overrides = {}) {
  const { assets = ASSETS, ...rest } = over;
  vi.spyOn(api, "listProjectAssets").mockResolvedValue(assets);
  const auth = createMemoryAuthSession(() => {}, "tok");
  const handlers = {
    onStart: vi.fn(),
    onNewSession: vi.fn(),
    onOpenSession: vi.fn(),
    onOpenSettings: vi.fn(),
    onRename: vi.fn(),
    onDelete: vi.fn(),
    onOpenMobileNav: vi.fn(),
    onTabChange: vi.fn(),
    onLoadArchived: vi.fn(),
  };
  function Harness() {
    const [tab, setTab] = useState<ProjectTab>(rest.tab ?? "overview");
    return (
      <ProjectHome
        ModelSelector={ModelSelector}
        project={project}
        sessions={SESSIONS}
        demo={false}
        auth={auth}
        authSession={auth}
        {...handlers}
        {...rest}
        tab={tab}
        onTabChange={(t) => {
          handlers.onTabChange(t);
          setTab(t);
        }}
      />
    );
  }
  render(
    <ToastProvider>
      <TooltipProvider>
        <Harness />
      </TooltipProvider>
    </ToastProvider>,
  );
  return handlers;
}

describe("projectHomeModel", () => {
  it("项目会话按最近活动排序，默认不含归档与其他项目", () => {
    expect(projectSessionsOf(SESSIONS, "p1").map((s) => s.id)).toEqual(["s-new", "s-old"]);
    expect(projectSessionsOf(SESSIONS, "p1", true).map((s) => s.id)).toEqual([
      "s-new",
      "s-old",
      "s-arch",
    ]);
    expect(filterSessionsByTitle(SESSIONS, "  侧栏 ").map((s) => s.id)).toEqual(["s-new"]);
  });

  it("产出类型按扩展名优先、mime 兜底", () => {
    expect(outputKind({ name: "PROPOSAL.md", mime: null })).toBe("doc");
    expect(outputKind({ name: "a.PNG", mime: null })).toBe("image");
    expect(outputKind({ name: "usage.xlsx", mime: "application/octet-stream" })).toBe("table");
    expect(outputKind({ name: "landing/index.html", mime: null })).toBe("code");
    expect(outputKind({ name: "noext", mime: "image/webp" })).toBe("image");
    expect(outputKind({ name: "noext", mime: "application/pdf" })).toBe("doc");
    expect(outputKind({ name: "bundle.zip", mime: "application/zip" })).toBe("other");
  });

  it("摘要只拼确实有的数据", () => {
    expect(projectSummary({ hasInstructions: true, pinnedCount: 8, sessionCount: 14 })).toBe(
      "已设项目指令 · 8 份常用文件 · 14 个会话",
    );
    expect(projectSummary({ hasInstructions: false, pinnedCount: null, sessionCount: 0 })).toBe(
      "还没有会话",
    );
  });
});

describe("ProjectHome（Manus 2.0 轻项目空间）", () => {
  it("概览：顶栏标题与新建会话、双要素配置（项目指令 + 参考文件）、最近会话与近期产出", async () => {
    const h = renderHome();
    expect(screen.getByRole("heading", { level: 1, name: "V5 自用版改版" })).toBeInTheDocument();

    // 极简底线 Tab：默认 4 项（概览 / 会话 / 文件 / 产出）
    const tablist = screen.getByRole("tablist", { name: "项目页签" });
    expect(tablist).toHaveAttribute("data-tabs-variant", "underline");
    const tabs = within(tablist).getAllByRole("tab");
    expect(tabs.map((t) => t.id)).toEqual([
      "project-home-tab-overview",
      "project-home-tab-chats",
      "project-home-tab-files",
      "project-home-tab-outputs",
    ]);

    // 双要素 1：项目指令卡片
    const instr = screen.getByTestId("project-home-instructions");
    expect(within(instr).getByText("中文回答；先给结论再给依据。")).toBeInTheDocument();
    fireEvent.click(within(instr).getByRole("button", { name: "编辑" }));
    expect(h.onOpenSettings).toHaveBeenCalledTimes(1);

    // 双要素 2：参考文件卡片（显示参考文件计数与预览，排除 output 产出）
    const filesCard = screen.getByTestId("project-home-files-card");
    await waitFor(() => expect(within(filesCard).getByText("设计规范.pdf")).toBeInTheDocument());
    expect(within(filesCard).getByText("竞品截图.zip")).toBeInTheDocument();
    expect(within(filesCard).getByTestId("project-home-files-count")).toHaveTextContent("2");
    expect(within(filesCard).queryByText("PROPOSAL.md")).toBeNull();

    // 本项目会话列表（按最近活跃时间倒序，不含其他项目与归档）
    const recent = screen.getByTestId("project-home-recent");
    const titles = within(recent)
      .getAllByRole("button")
      .map((b) => b.textContent ?? "");
    expect(titles[0]).toContain("侧栏搜索交互");
    expect(titles[1]).toContain("项目功能重构调研");
    expect(within(recent).queryByText("别的项目的会话")).toBeNull();
    expect(within(recent).queryByText("已归档的旧会话")).toBeNull();
    fireEvent.click(within(recent).getByText("项目功能重构调研"));
    expect(h.onOpenSession).toHaveBeenCalledWith("s-old");

    // 近期产出速览：点产出就地打开查看器；「在会话中打开」是查看器里的次要操作
    const outputs = screen.getByTestId("project-home-outputs");
    expect(within(outputs).getByText("PROPOSAL.md")).toBeInTheDocument();
    expect(within(outputs).getByText("usage-sept.xlsx")).toBeInTheDocument();
    fireEvent.click(within(outputs).getByRole("button", { name: "查看 sidebar-mock.png" }));
    const viewer = await screen.findByRole("dialog");
    expect(within(viewer).getByTestId("output-viewer")).toHaveAttribute("data-preview-kind", "image");
    expect(h.onOpenSession).toHaveBeenCalledTimes(1);
    fireEvent.click(within(viewer).getByRole("button", { name: /在会话中打开/ }));
    expect(h.onOpenSession).toHaveBeenLastCalledWith("s-new");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    expect(screen.getByTestId("project-home-summary")).toHaveTextContent(
      "已设项目指令 · 1 份常用文件 · 2 个会话",
    );
  });

  it("不再渲染旧版 4 座跨工作区跳转卡（看板/记忆/技能/定时任务）与定时快捷胶囊（OCV5-1001）", async () => {
    const onPrepareBoard = vi.fn(async () => true);
    const onShowSurface = vi.fn();
    renderHome({
      project: { ...project, boardProjectId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" },
      onPrepareBoard,
      onShowSurface,
      recipeSchedule: true,
    });
    await waitFor(() => expect(screen.getByText("设计规范.pdf")).toBeInTheDocument());
    expect(screen.queryByTestId("project-surface-links")).toBeNull();
    expect(screen.queryByRole("button", { name: "每周五生成项目周报" })).toBeNull();
    expect(onPrepareBoard).not.toHaveBeenCalled();
    expect(onShowSurface).not.toHaveBeenCalled();
  });

  it("开始框：提交文本回调 onStart 并清空；空白与 Shift+Enter 不提交", () => {
    const h = renderHome();
    const box = screen.getByRole("textbox", { name: "在「V5 自用版改版」里开始" });
    expect(box).toHaveAttribute("placeholder", "在「V5 自用版改版」里开始…");
    const sendBtn = screen.getByRole("button", { name: "开始新会话" });
    expect(sendBtn).toBeDisabled();
    fireEvent.change(box, { target: { value: "   " } });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(h.onStart).not.toHaveBeenCalled();

    fireEvent.change(box, { target: { value: "  整理一下需求  " } });
    fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
    expect(h.onStart).not.toHaveBeenCalled();
    fireEvent.keyDown(box, { key: "Enter" });
    expect(h.onStart).toHaveBeenCalledWith("整理一下需求");
    expect(box).toHaveValue("");

    fireEvent.change(box, { target: { value: "第二条" } });
    fireEvent.click(sendBtn);
    expect(h.onStart).toHaveBeenLastCalledWith("第二条");
  });

  it("快捷开始：两个固定提示词 + 继续上次打开最近会话", () => {
    const h = renderHome();
    fireEvent.click(screen.getByRole("button", { name: /汇总最近进展/ }));
    expect(h.onStart).toHaveBeenLastCalledWith(PROJECT_RECIPES[0].prompt);
    fireEvent.click(screen.getByRole("button", { name: /生成本周周报/ }));
    expect(h.onStart).toHaveBeenLastCalledWith(PROJECT_RECIPES[1].prompt);
    fireEvent.click(screen.getByRole("button", { name: "继续上次：侧栏搜索交互" }));
    expect(h.onOpenSession).toHaveBeenLastCalledWith("s-new");
  });

  it("空态：未设指令给出温柔提示与编辑入口，无参考文件给出上传入口直达文件页签", async () => {
    const h = renderHome({
      sessions: [],
      project: { ...project, instructions: null },
      assets: [],
    });
    expect(screen.queryByRole("button", { name: /继续上次/ })).toBeNull();
    expect(screen.getByText(/还没有会话。在上面的输入框说点什么/)).toBeInTheDocument();

    const instr = screen.getByTestId("project-home-instructions");
    expect(
      within(instr).getByText("设定本项目的长期规则、角色或输出格式，项目内新对话自动遵守"),
    ).toBeInTheDocument();
    fireEvent.click(within(instr).getByRole("button", { name: "编辑" }));
    expect(h.onOpenSettings).toHaveBeenCalledTimes(1);

    const filesCard = screen.getByTestId("project-home-files-card");
    await waitFor(() => expect(within(filesCard).getByRole("button", { name: "上传" })).toBeInTheDocument());
    expect(screen.getByText(/还没有产出。/)).toBeInTheDocument();
    expect(screen.getByTestId("project-home-summary")).toHaveTextContent("还没有会话");

    fireEvent.click(within(filesCard).getByRole("button", { name: "上传" }));
    expect(h.onTabChange).toHaveBeenLastCalledWith("files");
  });

  it("参考文件卡片点击「管理文件」切换到文件页签", async () => {
    const h = renderHome();
    const filesCard = screen.getByTestId("project-home-files-card");
    await waitFor(() => expect(within(filesCard).getByText("设计规范.pdf")).toBeInTheDocument());
    fireEvent.click(within(filesCard).getByRole("button", { name: "管理文件" }));
    expect(h.onTabChange).toHaveBeenLastCalledWith("files");
  });

  it("页签切换：会话页签列出全部会话（含归档）并可按标题筛选", () => {
    const h = renderHome();
    fireEvent.click(screen.getByRole("tab", { name: /会话/ }));
    expect(h.onTabChange).toHaveBeenLastCalledWith("chats");
    expect(screen.getByRole("tab", { name: /会话/ })).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByTestId("project-home-recent")).toBeNull();
    expect(screen.getByText("已归档的旧会话")).toBeInTheDocument();
    expect(screen.queryByText("别的项目的会话")).toBeNull();

    fireEvent.change(screen.getByRole("searchbox", { name: "按标题筛选会话" }), {
      target: { value: "重构" },
    });
    expect(screen.getByText("项目功能重构调研")).toBeInTheDocument();
    expect(screen.queryByText("侧栏搜索交互")).toBeNull();
    fireEvent.change(screen.getByRole("searchbox", { name: "按标题筛选会话" }), {
      target: { value: "不存在" },
    });
    expect(screen.getByText("没有标题匹配「不存在」的会话")).toBeInTheDocument();

    const newBtns = screen.getAllByRole("button", { name: "新建会话" });
    fireEvent.click(newBtns[newBtns.length - 1]!);
    expect(h.onNewSession).toHaveBeenCalledTimes(1);
  });

  it("会话页签空态给出新建入口", () => {
    const h = renderHome({ sessions: [], tab: "chats" });
    expect(screen.getByText("这个项目还没有会话")).toBeInTheDocument();
    const newBtns = screen.getAllByRole("button", { name: "新建会话" });
    fireEvent.click(newBtns[newBtns.length - 1]!);
    expect(h.onNewSession).toHaveBeenCalledTimes(1);
  });

  it("文件页签渲染项目文件面板", async () => {
    renderHome({ tab: "files" });
    await waitFor(() => expect(screen.getByText("竞品截图.zip")).toBeInTheDocument());
    expect(screen.getByText(/设为常用的文件/)).toBeInTheDocument();
  });

  it("产出页签：类型筛选，点一行就地打开查看器，「在会话中打开」留作次要操作", async () => {
    const h = renderHome({ tab: "outputs" });
    await waitFor(() => expect(screen.getByText("PROPOSAL.md")).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "全部 3" })).toHaveAttribute("aria-pressed", "true");
    expect(within(screen.getByTestId("project-outputs-list")).getAllByTestId("output-row")).toHaveLength(3);
    expect(screen.queryByRole("button", { name: /在会话中打开/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "图片 1" }));
    expect(screen.getByText("sidebar-mock.png")).toBeInTheDocument();
    expect(screen.queryByText("PROPOSAL.md")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "查看 sidebar-mock.png" }));
    let viewer = await screen.findByRole("dialog");
    fireEvent.click(within(viewer).getByRole("button", { name: /在会话中打开/ }));
    expect(h.onOpenSession).toHaveBeenCalledWith("s-new");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: "表格 1" }));
    fireEvent.click(screen.getByRole("button", { name: "查看 usage-sept.xlsx" }));
    viewer = await screen.findByRole("dialog");
    expect(within(viewer).getByTestId("output-details")).toHaveTextContent("usage-sept.xlsx");
    expect(within(viewer).getByRole("button", { name: "下载 usage-sept.xlsx" })).toBeInTheDocument();
    expect(within(viewer).queryByRole("button", { name: /在会话中打开/ })).toBeNull();
    fireEvent.keyDown(viewer, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("产出页签：多版本的产出显示 v<N>，版本历史列出时间/大小/下载，恢复旧版本", async () => {
    const path = "/home/agent/.openclaude/generated/report.md";
    const v = (id: string, n: number, createdAt: number, sizeBytes: number, url: string | null) =>
      asset({ id, name: "report.md", source: "output", containerPath: path, url, sizeBytes, createdAt });
    const latest = { ...v("o-v3", 3, 9_000, 3_072, "/api/media/" + "c".repeat(64) + ".md"), versionCount: 3 };
    const versions = [
      latest,
      v("o-v2", 2, 8_000, 2_048, "/api/media/" + "b".repeat(64) + ".md"),
      v("o-v1", 1, 7_000, 1_024, null),
    ];
    const list = vi.spyOn(api, "listProjectAssetVersions").mockResolvedValue(versions);
    const restore = vi
      .spyOn(api, "restoreProjectAssetVersion")
      .mockResolvedValue({ asset: { ...versions[1]!, id: "o-v4" }, created: true });
    renderHome({ tab: "outputs", assets: [...ASSETS, latest] });
    await waitFor(() => expect(screen.getByText("report.md")).toBeInTheDocument());
    expect(screen.getAllByTestId("output-version-badge")).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "查看 report.md" }));
    const viewer = await screen.findByRole("dialog");
    fireEvent.click(within(viewer).getByRole("button", { name: "report.md 共 3 个版本，查看版本历史" }));
    const dialog = await screen.findByTestId("output-versions");
    await waitFor(() => expect(within(dialog).getAllByTestId("output-version")).toHaveLength(3));
    expect(list).toHaveBeenCalledWith(expect.anything(), "o-v3");
    const rows = within(dialog).getAllByTestId("output-version");
    expect(rows.map((r) => r.textContent?.slice(0, 2))).toEqual(["v3", "v2", "v1"]);
    expect(within(rows[0]!).getByText("最新")).toBeInTheDocument();
    expect(within(rows[0]!).getByText("3 KB")).toBeInTheDocument();
    expect(within(rows[1]!).getByText("2 KB")).toBeInTheDocument();
    for (const label of ["下载 v3", "下载 v2", "下载 v1"]) {
      expect(within(dialog).getByRole("button", { name: label })).toBeEnabled();
    }
    expect(within(rows[0]!).queryByRole("button", { name: /恢复/ })).toBeNull();
    expect(within(rows[2]!).queryByRole("button", { name: /恢复/ })).toBeNull();
    expect(within(rows[2]!).getByText("未单独保存")).toBeInTheDocument();

    const reloadsBefore = vi.mocked(api.listProjectAssets).mock.calls.length;
    fireEvent.click(within(rows[1]!).getByRole("button", { name: /恢复/ }));
    await waitFor(() => expect(restore).toHaveBeenCalledWith(expect.anything(), "o-v2"));
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(vi.mocked(api.listProjectAssets).mock.calls.length).toBeGreaterThan(reloadsBefore));
  });

  it("概览：多版本产出也显示 v<N>（只读，不嵌套按钮）", async () => {
    const latest = {
      ...asset({ id: "o-many", name: "weekly.md", source: "output", createdAt: 9_999, containerPath: "/home/agent/.openclaude/generated/weekly.md" }),
      versionCount: 2,
    };
    renderHome({ assets: [...ASSETS, latest] });
    const card = await screen.findByTestId("project-home-outputs");
    await waitFor(() => expect(within(card).getByText("weekly.md")).toBeInTheDocument());
    expect(within(card).getByTestId("output-version-badge")).toHaveTextContent("v2");
    expect(within(card).queryByRole("button", { name: /版本历史/ })).toBeNull();
  });

  it("产出页签空态", async () => {
    renderHome({ tab: "outputs", assets: [] });
    await waitFor(() => expect(screen.getByText("还没有产出")).toBeInTheDocument());
  });

  it("顶栏新建会话按钮与 ⋯ 菜单接到 App 回调", () => {
    const h = renderHome();
    fireEvent.click(screen.getByRole("button", { name: "新建会话" }));
    expect(h.onNewSession).toHaveBeenCalledTimes(1);

    fireEvent.pointerDown(screen.getByRole("button", { name: "项目 V5 自用版改版 更多" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(screen.getByRole("menuitem", { name: "项目设置" }));
    expect(h.onOpenSettings).toHaveBeenCalledTimes(1);

    fireEvent.pointerDown(screen.getByRole("button", { name: "项目 V5 自用版改版 更多" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名" }));
    expect(h.onRename).toHaveBeenCalledTimes(1);

    fireEvent.pointerDown(screen.getByRole("button", { name: "项目 V5 自用版改版 更多" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(screen.getByRole("menuitem", { name: "删除" }));
    expect(h.onDelete).toHaveBeenCalledTimes(1);
  });

  it("会话页签触发已归档会话加载；加载中且暂无会话时显示加载态而不是空态", () => {
    const h = renderHome({ sessions: [], tab: "chats", loadingArchived: true, assets: [] });
    expect(h.onLoadArchived).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("project-chats-loading")).toHaveTextContent("正在加载会话…");
    expect(screen.queryByText("这个项目还没有会话")).toBeNull();
  });

  it("加载中但已有会话：列表照常显示并提示正在加载已归档会话", () => {
    renderHome({ tab: "chats", loadingArchived: true });
    expect(screen.getByText("侧栏搜索交互")).toBeInTheDocument();
    expect(screen.getByText("正在加载已归档会话…")).toBeInTheDocument();
  });

  it("概览：产出的来源会话不在已加载列表里时才触发已归档加载", async () => {
    const h = renderHome({
      assets: [asset({ id: "o-x", name: "old.md", source: "output", sessionId: "s-gone" })],
    });
    await waitFor(() => expect(h.onLoadArchived).toHaveBeenCalledTimes(1));
    cleanup();
    vi.restoreAllMocks();
    const h2 = renderHome();
    await waitFor(() => expect(screen.getByText("PROPOSAL.md")).toBeInTheDocument());
    expect(h2.onLoadArchived).not.toHaveBeenCalled();
  });

  it("桌面端未关联本机文件夹时，摘要行展示一键「关联本机文件夹」胶囊并直达原生选择器", async () => {
    const origUa = navigator.userAgent;
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 Electron/43.0.0 ClarvyDesktop/0.5.3 (darwin; arm64)",
      configurable: true,
    });
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    vi.spyOn(api, "getDesktopDevices").mockResolvedValue({
      local_mode_available: true,
      kill_switch: false,
      active_routing_mode: "desktop",
      devices: [],
    });
    try {
      renderHome();
      const btn = await screen.findByTestId("project-home-bind-local-folder");
      expect(btn).toHaveTextContent("关联本机文件夹");
      fireEvent.click(btn);
      expect(openSpy).toHaveBeenCalledWith("/__desktop/open-project?projectId=p1", "_blank");
    } finally {
      Object.defineProperty(navigator, "userAgent", { value: origUa, configurable: true });
    }
  });

  it("绑定本机文件夹的电脑离线时：StartBox 阻断发送且保留输入内容，支持连接重试或改为云端新建对话", async () => {
    vi.spyOn(api, "getDesktopDevices").mockResolvedValue({
      local_mode_available: true,
      kill_switch: false,
      active_routing_mode: "desktop",
      devices: [
        {
          id: "dev-mac-1",
          public_name: "MacBook-Pro",
          platform: "macos",
          online: false,
          routing_mode: "desktop",
          cert_expires_at: null,
          last_enrolled_at: null,
          last_seen_at: null,
          project_roots: [{ project_id: "p1", folder_name: "repo", path: "/Users/me/repo" }],
        },
      ],
    });
    const h = renderHome();
    const guard = await screen.findByTestId("project-start-offline-guard");
    expect(guard).toHaveTextContent("「MacBook-Pro」当前离线，消息不会自动转到云端。");

    const input = screen.getByLabelText("在「V5 自用版改版」里开始") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "帮我检查本地代码仓库" } });
    fireEvent.keyDown(input, { key: "Enter" });

    // 严禁清空输入框，也严禁静默落回云端发送！
    expect(h.onStart).not.toHaveBeenCalled();
    expect(input.value).toBe("帮我检查本地代码仓库");
    expect(screen.getByTestId("project-start-connect-send")).toHaveTextContent("连接电脑后发送");
    expect(screen.getByTestId("project-start-cloud-fallback")).toHaveTextContent("改为云端新建对话");

    // 点击「改为云端新建对话」→ 写入一次性云端标记并带原草稿提交
    fireEvent.click(screen.getByTestId("project-start-cloud-fallback"));
    expect(peekProjectCloudStart("p1")).toBe(true);
    expect(h.onStart).toHaveBeenCalledWith("帮我检查本地代码仓库");
    expect(input.value).toBe("");
  });

  it("onStart 返回 false 时保留 StartBox 输入内容不清空", () => {
    const onStart = vi.fn(() => false);
    renderHome({ onStart });
    const input = screen.getByLabelText("在「V5 自用版改版」里开始") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "重要草稿内容" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onStart).toHaveBeenCalledWith("重要草稿内容");
    expect(input.value).toBe("重要草稿内容");
  });

  it("文件页签清晰区分「参考资料」「电脑本地文件夹」「云端临时工作目录」，不出现同屏两个项目文件夹", async () => {
    vi.spyOn(api, "getDesktopDevices").mockResolvedValue({
      local_mode_available: true,
      kill_switch: false,
      active_routing_mode: "desktop",
      devices: [
        {
          id: "dev-mac-1",
          public_name: "MacBook-Pro",
          platform: "macos",
          online: true,
          routing_mode: "desktop",
          cert_expires_at: null,
          last_enrolled_at: null,
          last_seen_at: null,
          project_roots: [{ project_id: "p1", folder_name: "repo", path: "/Users/me/repo" }],
        },
      ],
    });
    renderHome({
      tab: "files",
      project: { ...project, boardProjectId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" },
    });
    const filesPanel = within(screen.getByRole("tabpanel"));
    expect(await filesPanel.findByRole("heading", { name: "参考资料" })).toBeInTheDocument();
    expect(await filesPanel.findByRole("heading", { name: "电脑本地文件夹" })).toBeInTheDocument();
    expect(filesPanel.getByText(/查看云端临时工作目录/)).toBeInTheDocument();
    expect(filesPanel.queryByRole("heading", { name: "项目文件夹" })).toBeNull();
  });

  it("StartBox 支持粘贴图片、label-htmlFor 附件上传与模型选择", async () => {
    const onStart = vi.fn();
    const onSelectModel = vi.fn();
    const onUploadMedia = vi.fn(async (file: File) => ({
      kind: (file.type.startsWith("image/") ? "image" : "file") as "image" | "file",
      url: `/api/media/${file.name}`,
      filename: file.name,
      mimeType: file.type,
    }));

    renderHome({
      onStart,
      onUploadMedia,
      models: [
        { id: "gpt-6.2-sol", display_name: "GPT-6.2 Sol" },
        { id: "deepseek-v4", display_name: "DeepSeek V4" },
      ],
      selectedModelId: "gpt-6.2-sol",
      onSelectModel,
    });

    // 模型选择入口可见
    expect(screen.getByRole("button", { name: "选择对话模型" })).toBeInTheDocument();

    // <label htmlFor> 关联文件选择
    const attachLabel = screen.getByTestId("project-start-attach-label");
    const htmlFor = attachLabel.getAttribute("for");
    expect(htmlFor).toBeTruthy();
    const fileInput = document.getElementById(htmlFor!) as HTMLInputElement;
    expect(fileInput.type).toBe("file");

    const docFile = new File(["hello"], "spec.txt", { type: "text/plain" });
    fireEvent.change(fileInput, { target: { files: [docFile] } });
    await waitFor(() => expect(onUploadMedia).toHaveBeenCalledWith(docFile));
    expect(await screen.findByText("spec.txt")).toBeInTheDocument();

    // 粘贴图片
    const input = screen.getByRole("textbox", { name: "在「V5 自用版改版」里开始" });
    const imgFile = new File(["png"], "paste.png", { type: "image/png" });
    fireEvent.paste(input, {
      clipboardData: {
        items: [{ kind: "file", type: "image/png", getAsFile: () => imgFile }],
        files: [imgFile],
      },
    });
    await waitFor(() => expect(onUploadMedia).toHaveBeenCalledWith(imgFile));
    expect(await screen.findByText("paste.png")).toBeInTheDocument();

    // 提交带附件
    fireEvent.change(input, { target: { value: "请看这两份资料" } });
    fireEvent.click(screen.getByRole("button", { name: "开始新会话" }));
    expect(onStart).toHaveBeenCalledWith(
      "请看这两份资料",
      expect.arrayContaining([
        expect.objectContaining({ filename: "spec.txt" }),
        expect.objectContaining({ filename: "paste.png", kind: "image" }),
      ]),
    );
  });

  it("P1-9: 附件上传失败后提供重试按钮且附件入口支持键盘聚焦", async () => {
    const onUploadMedia = vi
      .fn()
      .mockRejectedValueOnce(new Error("upload boom"))
      .mockResolvedValueOnce({ kind: "file", url: "/uploads/retry.txt", filename: "retry.txt" });
    renderHome({ onUploadMedia });

    const attachLabel = screen.getByTestId("project-start-attach-label");
    expect(attachLabel).toHaveAttribute("tabindex", "0");
    expect(attachLabel).toHaveAttribute("role", "button");

    const htmlFor = attachLabel.getAttribute("for")!;
    const fileInput = document.getElementById(htmlFor) as HTMLInputElement;
    const f = new File(["hello"], "retry.txt", { type: "text/plain" });
    fireEvent.change(fileInput, { target: { files: [f] } });

    expect(await screen.findByText("上传失败")).toBeInTheDocument();
    expect(screen.getByText(/有附件上传失败，请重试或移除后再发送/)).toBeInTheDocument();

    const retryBtn = screen.getByRole("button", { name: "重试上传 retry.txt" });
    fireEvent.click(retryBtn);
    await waitFor(() => expect(onUploadMedia).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByText("上传失败")).toBeNull());
  });
});
