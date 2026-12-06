import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import type { ChatProject, Session, User } from "../../lib/types";
import { Sidebar } from "../Sidebar";
import { ToastProvider } from "../ui";
import { LiveActivityStrip, SidebarLiveActivityStrip } from "./LiveActivityStrip";
import { ProjectRow } from "./ProjectRow";
import { SessionRow } from "./SessionRow";
import { collectLiveActivity } from "./liveActivity";

afterEach(cleanup);

function makeSession(over: Partial<Session> & { id: string }): Session {
  return {
    title: `会话 ${over.id}`,
    ownerUserId: "u1",
    updatedAt: "2026-11-20T04:00:00.000Z",
    messageCount: 2,
    ...over,
  };
}

const USER: User = { id: "u1", displayName: "测试用户", roles: ["user"] };
const PROJECTS: ChatProject[] = [
  { id: "p1", name: "量化回测", sortOrder: 0, createdAt: 1, updatedAt: 1, sessionCount: 2 },
];

describe("LiveActivityStrip", () => {
  it("无活态项时静默折叠零占位（不渲染任何 DOM）", () => {
    const summary = collectLiveActivity({
      sessions: [makeSession({ id: "s1", lastOutcome: "completed" })],
    });
    const { container } = render(
      <LiveActivityStrip summary={summary} onSelect={vi.fn()} />,
    );
    expect(container.firstChild).toBeNull();
  });

  it("按 待回复 > 运行 > 刚完成 展示胶囊筛选、项目归属微胶囊与一键清已读", () => {
    const onSelect = vi.fn();
    const onMarkRead = vi.fn();
    const nowMs = Date.parse("2026-11-20T04:03:00.000Z");
    const summary = collectLiveActivity({
      sessions: [
        makeSession({
          id: "s-done",
          title: "PPT 导出完成",
          lastOutcome: "completed",
          projectId: "p1",
          updatedAt: "2026-11-20T04:00:00.000Z",
        }),
        makeSession({
          id: "s-run",
          title: "跑回归测试",
          runState: "running",
          createdAt: nowMs - 84_000,
          updatedAt: "2026-11-20T04:02:00.000Z",
        }),
        makeSession({
          id: "s-app",
          title: "审批生产迁移",
          projectId: "p1",
          updatedAt: "2026-11-20T04:01:00.000Z",
        }),
      ],
      projects: PROJECTS,
      sessionNeedsYou: (id) => (id === "s-app" ? "approval" : null),
      unreadIds: new Set(["s-done"]),
    });

    render(
      <LiveActivityStrip
        summary={summary}
        activeId="s-run"
        onSelect={onSelect}
        onMarkRead={onMarkRead}
        nowMs={nowMs}
      />,
    );

    // 头部常驻「全部」+ 各非空桶胶囊
    expect(screen.getByTestId("live-strip-filter-all")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("live-strip-filter-running")).toHaveTextContent("运行");
    expect(screen.getByTestId("live-strip-filter-unread_done")).toHaveTextContent("完成");
    expect(screen.getByTestId("live-strip-clear-read")).toHaveTextContent("清已读");

    const list = screen.getByTestId("live-strip-list");
    const items = Array.from(list.querySelectorAll<HTMLButtonElement>("[data-live-session-id]"));
    expect(items.map((el) => el.dataset.liveSessionId)).toEqual(["s-app", "s-run", "s-done"]);
    expect(items[1]).toHaveAttribute("data-active", "true");
    expect(items[2]).toHaveAttribute("data-live-bucket", "unread_done");
    expect(items[1]).toHaveTextContent("1m24s");
    expect(items[2]).toHaveTextContent("3m前");

    // 项目归属微胶囊：有项目显示项目名，无项目显示「未分类」
    const projectChips = screen.getAllByTestId("live-strip-item-project");
    expect(projectChips.map((el) => el.textContent)).toEqual(["量化回测", "未分类", "量化回测"]);

    // 筛选「刚完成」后，右侧清已读按钮切换为「全部已读」
    fireEvent.click(screen.getByTestId("live-strip-filter-unread_done"));
    expect(screen.getByTestId("live-strip-filter-unread_done")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("live-strip-clear-read")).toHaveTextContent("全部已读");
    expect(
      Array.from(list.querySelectorAll<HTMLButtonElement>("[data-live-session-id]")).map(
        (el) => el.dataset.liveSessionId,
      ),
    ).toEqual(["s-done"]);

    // 点击「全部」切回全量
    fireEvent.click(screen.getByTestId("live-strip-filter-all"));
    expect(screen.getByTestId("live-strip-filter-all")).toHaveAttribute("aria-pressed", "true");
    expect(list.querySelectorAll("[data-live-session-id]")).toHaveLength(3);

    // 点击待确认会话直达（不触发 markRead）
    fireEvent.click(screen.getByRole("button", { name: "待确认 · 审批生产迁移" }));
    expect(onSelect).toHaveBeenLastCalledWith("s-app");
    expect(onMarkRead).not.toHaveBeenCalled();

    // 点击刚完成未读会话：直达并标记已读
    fireEvent.click(screen.getByRole("button", { name: "刚完成 · PPT 导出完成" }));
    expect(onMarkRead).toHaveBeenCalledWith("s-done");
    expect(onSelect).toHaveBeenLastCalledWith("s-done");
  });

  it("一键「清已读」支持批量清空全部刚完成未读项（优先 onClearAllUnread，否则逐条 onMarkRead）", () => {
    const onMarkRead = vi.fn();
    const onClearAllUnread = vi.fn();
    const summary = collectLiveActivity({
      sessions: [
        makeSession({ id: "u-1", title: "完成任务一", lastOutcome: "completed", updatedAt: "2026-11-20T04:02:00.000Z" }),
        makeSession({ id: "u-2", title: "完成任务二", lastOutcome: "completed", updatedAt: "2026-11-20T04:01:00.000Z" }),
      ],
      unreadIds: new Set(["u-1", "u-2"]),
    });

    const { rerender } = render(
      <LiveActivityStrip summary={summary} onSelect={vi.fn()} onMarkRead={onMarkRead} />,
    );
    fireEvent.click(screen.getByTestId("live-strip-clear-read"));
    expect(onMarkRead).toHaveBeenCalledTimes(2);
    expect(onMarkRead).toHaveBeenNthCalledWith(1, "u-1");
    expect(onMarkRead).toHaveBeenNthCalledWith(2, "u-2");

    rerender(
      <LiveActivityStrip
        summary={summary}
        onSelect={vi.fn()}
        onMarkRead={onMarkRead}
        onClearAllUnread={onClearAllUnread}
      />,
    );
    fireEvent.click(screen.getByTestId("live-strip-clear-read"));
    expect(onClearAllUnread).toHaveBeenCalledWith(["u-1", "u-2"]);
  });

  it("支持收起/展开列表，且超出 4 条时提供展开全部开关", () => {
    const sessions = Array.from({ length: 6 }, (_, i) =>
      makeSession({
        id: `run-${i}`,
        title: `后台任务 ${i}`,
        runState: "running",
        updatedAt: new Date(Date.UTC(2026, 10, 20, 4, i)).toISOString(),
      }),
    );
    const summary = collectLiveActivity({ sessions });
    render(<LiveActivityStrip summary={summary} onSelect={vi.fn()} />);

    expect(screen.getByTestId("live-strip-list").querySelectorAll("[data-live-session-id]")).toHaveLength(4);
    expect(screen.getByTestId("live-strip-show-more")).toHaveTextContent("展开其余 2 条动态");
    fireEvent.click(screen.getByTestId("live-strip-show-more"));
    expect(screen.getByTestId("live-strip-list").querySelectorAll("[data-live-session-id]")).toHaveLength(6);

    fireEvent.click(screen.getByTestId("live-strip-show-less"));
    expect(screen.getByTestId("live-strip-list").querySelectorAll("[data-live-session-id]")).toHaveLength(4);

    // 收起后保留胶囊栏、隐藏明细列表
    fireEvent.click(screen.getByTestId("live-strip-collapse-toggle"));
    expect(screen.queryByTestId("live-strip-list")).toBeNull();
    expect(screen.getByTestId("live-strip-filter-running")).toBeInTheDocument();
  });

  it("仅有 1 条运行中且就是当前选中会话时隐藏；存在刚完成未读项时绝不隐藏", () => {
    const runningOnly = collectLiveActivity({
      sessions: [
        makeSession({ id: "s-run", title: "正在重构侧栏", runState: "running" }),
        makeSession({ id: "s-other", title: "普通历史会话", lastOutcome: "completed" }),
      ],
    });
    const onSelect = vi.fn();
    const { rerender } = render(
      <LiveActivityStrip summary={runningOnly} activeId="s-run" onSelect={onSelect} />,
    );

    expect(screen.queryByTestId("sidebar-live-strip")).toBeNull();

    // 切到其他会话后，后台运行项自动出现并展开
    rerender(<LiveActivityStrip summary={runningOnly} activeId="s-other" onSelect={onSelect} />);
    expect(screen.getByTestId("sidebar-live-strip")).toBeInTheDocument();
    expect(screen.getByTestId("live-strip-list")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "运行中 · 正在重构侧栏" }));
    expect(onSelect).toHaveBeenCalledWith("s-run");

    // 仅有 1 条刚完成未读项时，即使 activeId 相同也不隐藏
    const unreadOnly = collectLiveActivity({
      sessions: [makeSession({ id: "s-done", title: "刚跑完的并行任务", lastOutcome: "completed" })],
      unreadIds: new Set(["s-done"]),
    });
    rerender(<LiveActivityStrip summary={unreadOnly} activeId="s-done" onSelect={onSelect} />);
    expect(screen.getByTestId("sidebar-live-strip")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "刚完成 · 刚跑完的并行任务" })).toBeInTheDocument();
  });

  it("SidebarLiveActivityStrip 彻底移除待拍板横栏，开启刚完成停留舱并安全承接待回复会话", () => {
    const onSelect = vi.fn();
    const onMarkRead = vi.fn();
    const sessions = [
      makeSession({ id: "s-app", title: "审批生产迁移", projectId: "p1" }),
      makeSession({ id: "s-run", title: "后台编译任务", runState: "running" }),
      makeSession({ id: "s-done", title: "刚完成验收任务", lastOutcome: "completed", projectId: "p1" }),
    ];
    render(
      <ToastProvider>
        <SidebarLiveActivityStrip
          sessions={sessions}
          projects={PROJECTS}
          activeId="s-other"
          sessionNeedsYou={(id) => (id === "s-app" ? "approval" : null)}
          unreadIds={new Set(["s-done"])}
          onSelect={onSelect}
          onMarkRead={onMarkRead}
        />
      </ToastProvider>,
    );

    // 侧栏不再渲染独立「待拍板」横栏
    expect(screen.queryByTestId("pending-decisions-dock")).toBeNull();
    // 动态停留舱同时保留 待回复/待确认、运行、刚完成
    expect(screen.getByTestId("sidebar-live-strip")).toBeInTheDocument();
    expect(screen.getByTestId("live-strip-filter-needs_you")).toBeInTheDocument();
    expect(screen.getByTestId("live-strip-filter-running")).toBeInTheDocument();
    expect(screen.getByTestId("live-strip-filter-unread_done")).toBeInTheDocument();
    expect(screen.getByTestId("live-strip-clear-read")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "刚完成 · 刚完成验收任务" }));
    expect(onMarkRead).toHaveBeenCalledWith("s-done");
    expect(onSelect).toHaveBeenLastCalledWith("s-done");
  });

  it("接入 Sidebar 后：默认隐藏动态停留舱；显式开启 showLiveActivityStrip 时按需展示并在搜索时自动让位", async () => {
    const onSelect = vi.fn();
    const liveSessions = [
      makeSession({ id: "s-live", title: "正在编译内核", runState: "running" }),
      makeSession({ id: "s-done", title: "刚跑完的测试", lastOutcome: "completed", unread: true }),
    ];
    const { rerender } = render(
      <Sidebar
        sessionData={{ sessions: liveSessions }}
        sessionActions={{
          onSelect,
          onNew: vi.fn(),
          onRename: vi.fn(),
          onDelete: vi.fn(),
        }}
        liveStatus={{ unreadIds: new Set(["s-done"]) }}
        account={{ user: USER }}
      />,
    );
    expect(screen.queryByTestId("sidebar-live-strip")).toBeNull();
    expect(screen.queryByTestId("pending-decisions-dock")).toBeNull();

    rerender(
      <Sidebar
        sessionData={{ sessions: liveSessions }}
        sessionActions={{
          onSelect,
          onNew: vi.fn(),
          onRename: vi.fn(),
          onDelete: vi.fn(),
        }}
        liveStatus={{ unreadIds: new Set(["s-done"]), showLiveActivityStrip: true }}
        account={{ user: USER }}
      />,
    );
    expect(await screen.findByTestId("sidebar-live-strip")).toBeInTheDocument();
    expect(screen.queryByTestId("pending-decisions-dock")).toBeNull();
    expect(screen.getByRole("button", { name: "刚完成 · 刚跑完的测试" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "运行中 · 正在编译内核" }));
    expect(onSelect).toHaveBeenCalledWith("s-live");

    // 搜索态下动态停留舱让位，避免挤占搜索结果
    fireEvent.click(screen.getByTestId("sidebar-search-toggle"));
    fireEvent.change(screen.getByPlaceholderText("搜索标题或消息"), { target: { value: "内核" } });
    expect(screen.queryByTestId("sidebar-live-strip")).toBeNull();
  });

  it("活动条不再内嵌桌面通知开关（由设置中心统一承接）", () => {
    const summary = collectLiveActivity({
      sessions: [makeSession({ id: "s-run", title: "跑单测", runState: "running" })],
    });
    render(<LiveActivityStrip summary={summary} onSelect={vi.fn()} />);
    expect(screen.queryByTestId("live-strip-notify-toggle")).toBeNull();
  });

  it("runState=idle 且非发送中的会话即使命中 swarmSessionIds 也不展示假「协作中」活态条；权威运行中叠加 swarm 展示「协作中」", () => {
    const idleSession = makeSession({ id: "s-stale", title: "已结束的蜂群会话", runState: "idle", lastOutcome: "completed" });
    const { rerender } = render(
      <ToastProvider>
        <SidebarLiveActivityStrip
          sessions={[idleSession]}
          activeId="s-other"
          isSending={() => false}
          swarmSessionIds={new Set(["s-stale"])}
          onSelect={vi.fn()}
        />
      </ToastProvider>,
    );
    expect(screen.queryByTestId("sidebar-live-strip")).toBeNull();

    const runningSession = makeSession({ id: "s-active", title: "进行中的蜂群会话", runState: "running" });
    rerender(
      <ToastProvider>
        <SidebarLiveActivityStrip
          sessions={[idleSession, runningSession]}
          activeId="s-other"
          isSending={() => false}
          swarmSessionIds={new Set(["s-stale", "s-active"])}
          onSelect={vi.fn()}
        />
      </ToastProvider>,
    );
    expect(screen.getByTestId("sidebar-live-strip")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "协作中 · 进行中的蜂群会话" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /已结束的蜂群会话/ })).toBeNull();
  });
});

describe("ProjectRow 双角标与 SessionRow 项目微胶囊", () => {
  it("ProjectRow 折叠态并排显示蓝色运行角标、绿色刚完成未查看角标与总数", () => {
    const { container, rerender } = render(
      <ProjectRow
        project={PROJECTS[0]!}
        count={12}
        collapsed={true}
        runningCount={2}
        unreadDoneCount={3}
        dropActive={false}
        allowDrag={false}
        showMoveInMenu={false}
        canMoveUp={false}
        canMoveDown={false}
        onDragOverSession={vi.fn()}
        onDragLeave={vi.fn()}
        onDropSessionId={vi.fn()}
      />,
    );

    const runBadge = container.querySelector("[data-project-running='2']");
    const doneBadge = container.querySelector("[data-project-unread-done='3']");
    expect(runBadge).toBeInTheDocument();
    expect(doneBadge).toBeInTheDocument();
    expect(doneBadge).toHaveAttribute("aria-label", "3 个刚完成未查看");

    // 展开态隐藏折叠角标，避免与子会话状态点重复
    rerender(
      <ProjectRow
        project={PROJECTS[0]!}
        count={12}
        collapsed={false}
        runningCount={2}
        unreadDoneCount={3}
        dropActive={false}
        allowDrag={false}
        showMoveInMenu={false}
        canMoveUp={false}
        canMoveDown={false}
        onDragOverSession={vi.fn()}
        onDragLeave={vi.fn()}
        onDropSessionId={vi.fn()}
      />,
    );
    expect(container.querySelector("[data-project-unread-done]")).toBeNull();
  });

  it("SessionRow 传入 projectHint 时渲染紧凑微胶囊并保留 session-row-project testid", () => {
    render(
      <SessionRow
        session={makeSession({ id: "s1", title: "并行验收会话", projectId: "p1" })}
        active={false}
        projects={PROJECTS}
        running={false}
        now={0}
        onSelect={vi.fn()}
        onRename={vi.fn()}
        onDelete={vi.fn()}
        multiSelect={false}
        selected={false}
        onToggleSelected={vi.fn()}
        onEnterMultiSelect={vi.fn()}
        allowDrag={false}
        projectHint="量化回测"
      />,
    );
    const chip = screen.getByTestId("session-row-project");
    expect(chip).toHaveTextContent("量化回测");
    expect(chip.className).toContain("text-micro");
    expect(chip.className).toContain("rounded");
  });
});
