import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import type { ChatProject, Session, User } from "../../lib/types";
import { Sidebar } from "../Sidebar";
import { ToastProvider } from "../ui";
import { LiveActivityStrip, SidebarLiveActivityStrip } from "./LiveActivityStrip";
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
  it("无待确认项时静默折叠（仅有运行中或刚完成未读会话时不再重复铺卡片）", () => {
    const runningAndUnread = collectLiveActivity({
      sessions: [
        makeSession({ id: "s-run", title: "跑回归测试", runState: "running" }),
        makeSession({ id: "s-done", title: "PPT 导出完成", lastOutcome: "completed" }),
      ],
      unreadIds: new Set(["s-done"]),
    });
    const { container } = render(
      <LiveActivityStrip summary={runningAndUnread} onSelect={vi.fn()} />,
    );
    expect(container.firstChild).toBeNull();
    expect(screen.queryByTestId("live-strip-filter-all")).toBeNull();
  });

  it("存在 1 条待你确认会话时渲染 1 行紧凑置顶提醒条，点击直达该会话", () => {
    const onSelect = vi.fn();
    const summary = collectLiveActivity({
      sessions: [
        makeSession({ id: "s-run", title: "跑回归测试", runState: "running" }),
        makeSession({ id: "s-app", title: "审批生产迁移", projectId: "p1" }),
      ],
      projects: PROJECTS,
      sessionNeedsYou: (id) => (id === "s-app" ? "approval" : null),
    });

    render(<LiveActivityStrip summary={summary} activeId="s-run" onSelect={onSelect} />);

    const strip = screen.getByTestId("sidebar-live-strip");
    expect(strip).toHaveAttribute("data-has-attention", "true");
    const banner = screen.getByTestId("live-strip-attention-banner");
    expect(banner).toHaveTextContent("待确认 · 审批生产迁移");
    expect(banner).toHaveAttribute("data-live-session-id", "s-app");
    expect(banner).toHaveAttribute("data-live-bucket", "needs_you");

    fireEvent.click(banner);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("s-app");
  });

  it("存在多条待你确认会话时合并为 1 行紧凑提示并优先跳转非当前会话", () => {
    const onSelect = vi.fn();
    const summary = collectLiveActivity({
      sessions: [
        makeSession({ id: "s-app-1", title: "审批发布单", updatedAt: "2026-11-20T04:02:00.000Z" }),
        makeSession({ id: "s-app-2", title: "确认方案选型", updatedAt: "2026-11-20T04:01:00.000Z" }),
      ],
      sessionNeedsYou: (id) => (id === "s-app-1" ? "approval" : "answer"),
    });

    render(<LiveActivityStrip summary={summary} activeId="s-app-1" onSelect={onSelect} />);

    const banner = screen.getByTestId("live-strip-attention-banner");
    expect(banner).toHaveTextContent("2 条会话待你确认 · 确认方案选型");
    fireEvent.click(banner);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("s-app-2");
  });

  it("SidebarLiveActivityStrip 仅承接待确认会话，不渲染待拍板横栏或运行中卡片列表", () => {
    const onSelect = vi.fn();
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
        />
      </ToastProvider>,
    );

    expect(screen.queryByTestId("pending-decisions-dock")).toBeNull();
    expect(screen.queryByTestId("live-strip-filter-running")).toBeNull();
    expect(screen.queryByTestId("live-strip-filter-unread_done")).toBeNull();
    expect(screen.getByTestId("sidebar-live-strip")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("live-strip-attention-banner"));
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("s-app");
  });

  it("接入 Sidebar 后：仅有运行中/未读时不挂载提醒条；存在待确认且开启 showLiveActivityStrip 时展示，搜索态让位", async () => {
    const onSelect = vi.fn();
    const sessions = [
      makeSession({ id: "s-live", title: "正在编译内核", runState: "running" }),
      makeSession({ id: "s-need", title: "待确认方案" }),
    ];
    const { rerender } = render(
      <Sidebar
        sessionData={{ sessions }}
        sessionActions={{ onSelect, onNew: vi.fn(), onRename: vi.fn(), onDelete: vi.fn() }}
        liveStatus={{ showLiveActivityStrip: true }}
        account={{ user: USER }}
      />,
    );
    expect(screen.queryByTestId("sidebar-live-strip")).toBeNull();

    rerender(
      <Sidebar
        sessionData={{ sessions }}
        sessionActions={{ onSelect, onNew: vi.fn(), onRename: vi.fn(), onDelete: vi.fn() }}
        liveStatus={{
          showLiveActivityStrip: true,
          sessionNeedsYou: (id) => (id === "s-need" ? "approval" : null),
        }}
        account={{ user: USER }}
      />,
    );
    const banner = await screen.findByTestId("live-strip-attention-banner");
    expect(banner).toHaveTextContent("待确认 · 待确认方案");
    fireEvent.click(banner);
    expect(onSelect).toHaveBeenCalledWith("s-need");

    // 搜索态下提醒条让位，避免挤占搜索结果
    fireEvent.click(screen.getByTestId("sidebar-search-toggle"));
    fireEvent.change(screen.getByPlaceholderText("搜索标题或消息"), { target: { value: "内核" } });
    expect(screen.queryByTestId("sidebar-live-strip")).toBeNull();
  });
});
