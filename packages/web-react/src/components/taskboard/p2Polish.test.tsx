import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../../lib/api";
import { createMemoryAuthSession } from "../../lib/authSession";
import {
  type Project,
  type Ticket,
  type TimelineItem,
  type WeeklyReport,
  taskboardApi,
} from "../../lib/taskboard";
import type { AuthSession, WebhookItem } from "../../lib/types";
import { ToastProvider, TooltipProvider } from "../ui";
import { BoardColumns } from "./BoardColumns";
import { CostStatsView, addDaysYmd, monthStartYmd, ymdInZone } from "./CostStatsView";
import { EventTasksTab } from "./EventTasksTab";
import { TaskboardView } from "./TaskboardView";
import { TicketDrawer } from "./TicketDrawer";
import { TicketTimeline, authorChipText } from "./TicketTimeline";
import { WebhookFormModal } from "./WebhookFormModal";
import { WeeklyReportView } from "./WeeklyReportView";

const auth: AuthSession = createMemoryAuthSession(() => {}, "tok-p2-polish");

function sampleProject(over: Partial<Project> = {}): Project {
  return {
    id: "p1",
    key: "OCV5",
    name: "核心项目",
    description: null,
    workspace: null,
    workspaceSpec: { kind: "default" },
    labels: [],
    archivedAt: null,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

function sampleTicket(over: Partial<Ticket> = {}): Ticket {
  return {
    id: "t1",
    identifier: "OCV5-1",
    projectId: "p1",
    type: "feature",
    title: "默认任务",
    body: "任务详情说明",
    status: "backlog",
    stageId: "s1",
    pipelineId: "pipe1",
    priority: "P2",
    severity: null,
    labels: [],
    assignee: null,
    reporter: "user:owner",
    source: "manual",
    originSessionKey: null,
    dueDate: null,
    startDate: null,
    version: 1,
    blockedReason: null,
    stageLoopCount: 0,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    closedAt: null,
    ...over,
  };
}

function wrap(ui: React.ReactElement) {
  return render(
    <ToastProvider>
      <TooltipProvider>{ui}</TooltipProvider>
    </ToastProvider>,
  );
}

beforeEach(() => {
  localStorage.clear();
  vi.spyOn(api, "listCron").mockResolvedValue([]);
  vi.spyOn(api, "listWebhooks").mockResolvedValue([]);
  vi.spyOn(api, "getPluginManagement").mockResolvedValue({ catalog: [], accounts: [] });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Task-P2-1: 移动端看板横滑同步顶部胶囊", () => {
  test("在无 IntersectionObserver 的 jsdom 环境中，横向滚动自动同步顶部胶囊，点击胶囊跳转期间不抖动", () => {
    vi.useFakeTimers();
    const origIO = globalThis.IntersectionObserver;
    vi.stubGlobal("IntersectionObserver", undefined);
    try {
      wrap(
        <BoardColumns
          tickets={[
            sampleTicket({ id: "t1", status: "backlog", title: "待办任务" }),
            sampleTicket({ id: "t2", status: "running", title: "运行中任务" }),
          ]}
        />,
      );

      const scroller = screen.getByTestId("board-columns-scroller");
      const nav = screen.getByTestId("board-mobile-stage-nav");
      const cols = Array.from(scroller.children) as HTMLElement[];
      cols.forEach((col, index) => {
        Object.defineProperty(col, "offsetLeft", { configurable: true, value: index * 320 + 16 });
      });
      const scrollToSpy = vi.fn();
      scroller.scrollTo = scrollToSpy;

      // 初始高亮「待开始」
      expect(within(nav).getByRole("button", { name: /查看待开始/ })).toHaveAttribute("aria-current", "page");

      // 模拟用户手动左滑到第 3 列「运行中」（scrollLeft = 640）
      Object.defineProperty(scroller, "scrollLeft", { configurable: true, writable: true, value: 640 });
      act(() => {
        fireEvent.scroll(scroller);
        vi.advanceTimersByTime(150);
      });
      expect(within(nav).getByRole("button", { name: /查看运行中/ })).toHaveAttribute("aria-current", "page");

      // 点击顶部「已完成」胶囊触发平滑滚动，期间途经「排队中」不应发生抖动
      fireEvent.click(within(nav).getByRole("button", { name: /查看已完成/ }));
      expect(scrollToSpy).toHaveBeenCalledWith({ left: 960, behavior: "smooth" });
      expect(within(nav).getByRole("button", { name: /查看已完成/ })).toHaveAttribute("aria-current", "page");

      scroller.scrollLeft = 320;
      act(() => {
        fireEvent.scroll(scroller);
        vi.advanceTimersByTime(150);
      });
      // 平滑滚动锁定期间仍保持高亮「已完成」
      expect(within(nav).getByRole("button", { name: /查看已完成/ })).toHaveAttribute("aria-current", "page");

      // 锁定到期后，手动滑回「排队中」立即恢复同步
      act(() => {
        vi.advanceTimersByTime(700);
      });
      scroller.scrollLeft = 320;
      act(() => {
        fireEvent.scroll(scroller);
        vi.advanceTimersByTime(150);
      });
      expect(within(nav).getByRole("button", { name: /查看排队中/ })).toHaveAttribute("aria-current", "page");
    } finally {
      vi.stubGlobal("IntersectionObserver", origIO);
    }
  });

  test("存在 IntersectionObserver 时按可见比例同步高亮并在卸载时断开观察", () => {
    let observerCallback: IntersectionObserverCallback | null = null;
    const observeSpy = vi.fn();
    const disconnectSpy = vi.fn();

    class FakeIO implements IntersectionObserver {
      readonly root = null;
      readonly rootMargin = "";
      readonly thresholds = [0.25, 0.5, 0.75];
      constructor(cb: IntersectionObserverCallback) {
        observerCallback = cb;
      }
      observe = observeSpy;
      unobserve = vi.fn();
      disconnect = disconnectSpy;
      takeRecords = () => [];
    }

    vi.stubGlobal("IntersectionObserver", FakeIO);
    const { unmount } = wrap(<BoardColumns tickets={[sampleTicket()]} />);
    expect(observeSpy).toHaveBeenCalledTimes(4);

    const nav = screen.getByTestId("board-mobile-stage-nav");
    const runningCol = screen.getByTestId("taskboard-col-running");
    const todoCol = screen.getByTestId("taskboard-col-todo");

    act(() => {
      observerCallback?.(
        [
          {
            target: todoCol,
            isIntersecting: false,
            intersectionRatio: 0,
          } as unknown as IntersectionObserverEntry,
          {
            target: runningCol,
            isIntersecting: true,
            intersectionRatio: 0.85,
          } as unknown as IntersectionObserverEntry,
        ],
        {} as IntersectionObserver,
      );
    });

    expect(within(nav).getByRole("button", { name: /查看运行中/ })).toHaveAttribute("aria-current", "page");

    unmount();
    expect(disconnectSpy).toHaveBeenCalledTimes(1);
  });
});

describe("Task-P2-2: 评论框快捷键与按状态区分占位文案", () => {
  function mockDrawerApis(ticket: Ticket) {
    vi.spyOn(taskboardApi, "getTicketDetail").mockResolvedValue({
      ticket,
      pipeline: null,
      stage: null,
      execution: null,
    });
    vi.spyOn(taskboardApi, "listTimelinePage").mockResolvedValue({
      window: "latest-v1",
      items: [],
      hasMore: false,
      nextBefore: null,
      head: "h1",
      unchanged: false,
    });
  }

  test("waiting_human 态展示拍板意见占位文案；其余状态展示通用自然中文占位文案", async () => {
    const waitingTicket = sampleTicket({ id: "t-wait", identifier: "OCV5-10", status: "waiting_human" });
    mockDrawerApis(waitingTicket);
    wrap(
      <TicketDrawer
        auth={auth}
        ticket={waitingTicket}
        ticketRef={waitingTicket.identifier}
        open
        desktop
        stages={[]}
        sessionIds={[]}
        agents={[]}
        onClose={() => {}}
        onTicketUpdated={() => {}}
        onReconcile={() => {}}
      />,
    );

    const waitingInput = await screen.findByTestId("ticket-drawer-comment");
    expect(waitingInput).toHaveAttribute("placeholder", expect.stringContaining("写一条拍板意见"));

    cleanup();
    const backlogTicket = sampleTicket({ id: "t-todo", identifier: "OCV5-11", status: "backlog" });
    mockDrawerApis(backlogTicket);
    wrap(
      <TicketDrawer
        auth={auth}
        ticket={backlogTicket}
        ticketRef={backlogTicket.identifier}
        open
        desktop
        stages={[]}
        sessionIds={[]}
        agents={[]}
        onClose={() => {}}
        onTicketUpdated={() => {}}
        onReconcile={() => {}}
      />,
    );

    const backlogInput = await screen.findByTestId("ticket-drawer-comment");
    expect(backlogInput).toHaveAttribute("placeholder", expect.stringContaining("补充说明"));
    expect(backlogInput.getAttribute("placeholder")).not.toContain("拍板意见");
  });

  test("支持 Cmd/Ctrl + Enter 快捷发送，且避开中文 IME 组合态", async () => {
    const t = sampleTicket({ id: "t-cmd", identifier: "OCV5-12", status: "running" });
    mockDrawerApis(t);
    const commentSpy = vi.spyOn(taskboardApi, "comment").mockResolvedValue({
      ok: true,
      comment: {
        id: "c-new",
        ticketId: t.id,
        authorKind: "human",
        author: "user:default",
        body: "测试快捷发送",
        runId: null,
        createdAt: Date.now(),
      },
    });

    wrap(
      <TicketDrawer
        auth={auth}
        ticket={t}
        ticketRef={t.identifier}
        open
        desktop
        stages={[]}
        sessionIds={[]}
        agents={[]}
        onClose={() => {}}
        onTicketUpdated={() => {}}
        onReconcile={() => {}}
      />,
    );

    const textarea = await screen.findByTestId("ticket-drawer-comment");
    fireEvent.change(textarea, { target: { value: "测试快捷发送" } });

    // 普通 Enter 不发送
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(commentSpy).not.toHaveBeenCalled();

    // IME 组合态下按 Ctrl+Enter 不发送
    const composingEvt = new KeyboardEvent("keydown", {
      key: "Enter",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(composingEvt, "isComposing", { value: true });
    act(() => {
      textarea.dispatchEvent(composingEvt);
    });
    expect(commentSpy).not.toHaveBeenCalled();

    // 非组合态 Ctrl+Enter 触发发送
    await act(async () => {
      fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true });
    });
    await waitFor(() => {
      expect(commentSpy).toHaveBeenCalledWith(auth, t.id, { body: "测试快捷发送" });
    });

    // 非组合态 Cmd+Enter 也可触发发送
    fireEvent.change(textarea, { target: { value: "第二条快捷评论" } });
    await act(async () => {
      fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });
    });
    await waitFor(() => {
      expect(commentSpy).toHaveBeenCalledWith(auth, t.id, { body: "第二条快捷评论" });
    });
  });
});

describe("Task-P2-3: 无项目不置灰新建任务 + 切项目清搜索", () => {
  test("无项目时顶栏「新建任务」可点击，点击后进入创建工作项目弹窗", async () => {
    vi.spyOn(taskboardApi, "listProjects").mockResolvedValue([]);
    vi.spyOn(taskboardApi, "listAgents").mockResolvedValue([{ id: "main", name: "全能助手" }]);
    vi.spyOn(taskboardApi, "listTickets").mockResolvedValue({ items: [], total: 0 });

    wrap(
      <TaskboardView
        auth={auth}
        view="board"
        ticketId={null}
        onViewChange={() => {}}
        onOpenTicket={() => {}}
        onOpenMobileNav={() => {}}
      />,
    );

    expect(await screen.findByText("还没有工作项目")).toBeInTheDocument();
    const createBtn = screen.getByTestId("ticket-create-toggle");
    expect(createBtn).toBeEnabled();

    fireEvent.click(createBtn);
    expect(await screen.findByTestId("project-create")).toBeInTheDocument();
  });

  test("切换项目时自动清空旧搜索关键词，避免新项目任务被残留搜索词过滤", async () => {
    const p1 = sampleProject({ id: "p1", key: "ALPHA", name: "项目一" });
    const p2 = sampleProject({ id: "p2", key: "BETA", name: "项目二" });
    const t1 = sampleTicket({ id: "t1", projectId: "p1", identifier: "ALPHA-1", title: "周报整理", status: "backlog" });
    const t2 = sampleTicket({ id: "t2", projectId: "p2", identifier: "BETA-1", title: "发布检查", status: "backlog" });

    vi.spyOn(taskboardApi, "listProjects").mockResolvedValue([p1, p2]);
    vi.spyOn(taskboardApi, "listAgents").mockResolvedValue([]);
    vi.spyOn(taskboardApi, "listTickets").mockImplementation(async (_a, query) => {
      if (query?.status === "backlog") {
        return { items: query.projectId === "p2" ? [t2] : [t1], total: 1 };
      }
      return { items: [], total: 0 };
    });
    vi.spyOn(taskboardApi, "getProjectBoard").mockImplementation(async (_a, pid) => ({
      project: pid === "p2" ? p2 : p1,
      pipeline: {
        id: `pipe-${pid}`,
        projectId: pid,
        name: "默认流水线",
        ticketType: "feature",
        isDefault: true,
        createdAt: 1,
        updatedAt: 1,
      },
      ticketType: "feature",
      columns: [],
      inbox: [],
      backlog: { tickets: pid === "p2" ? [t2] : [t1] },
    }));

    wrap(
      <TaskboardView
        auth={auth}
        view="board"
        ticketId={null}
        onViewChange={() => {}}
        onOpenTicket={() => {}}
        onOpenMobileNav={() => {}}
      />,
    );

    expect(await screen.findByText("周报整理")).toBeInTheDocument();
    const searchInput = screen.getByTestId("taskboard-search-input") as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: "周报" } });
    expect(searchInput.value).toBe("周报");

    const projectSelect = await screen.findByTestId("taskboard-project-select");
    fireEvent.change(projectSelect, { target: { value: "p2" } });

    await waitFor(() => {
      expect(searchInput.value).toBe("");
    });
    expect(await screen.findByText("发布检查")).toBeInTheDocument();
  });
});

describe("Task-P2-4: 时间线作者徽章中文化", () => {
  test("authorChipText 统一映射 agent/user/system 来源为 专家/我/系统", () => {
    expect(authorChipText("agent", "agent:coding")).toBe("专家");
    expect(authorChipText("agent:planner")).toBe("专家");
    expect(authorChipText("human", "user:alice")).toBe("我");
    expect(authorChipText("user:alice")).toBe("我");
    expect(authorChipText("system", "system")).toBe("系统");
    expect(authorChipText("system", "agent:coding")).toBe("专家");
    expect(authorChipText("system", "user:me")).toBe("我");
    expect(authorChipText(undefined, "unknown")).toBe("系统");
  });

  test("TicketTimeline 渲染作者徽章不再出现 agent 或单字「人」", () => {
    const items: TimelineItem[] = [
      {
        kind: "comment",
        createdAt: 1_700_000_000_000,
        comment: {
          id: "c1",
          ticketId: "t1",
          authorKind: "agent",
          author: "agent:coding-assistant",
          body: "已完成调研",
          runId: null,
          createdAt: 1_700_000_000_000,
        },
      },
      {
        kind: "comment",
        createdAt: 1_700_000_600_000,
        comment: {
          id: "c2",
          ticketId: "t1",
          authorKind: "human",
          author: "user:owner",
          body: "收到，可以推进",
          runId: null,
          createdAt: 1_700_000_600_000,
        },
      },
      {
        kind: "activity",
        createdAt: 1_700_001_200_000,
        activity: {
          id: "a1",
          ticketId: "t1",
          actor: "system",
          actorId: "system",
          action: "status_changed",
          field: "status",
          fromValue: "backlog",
          toValue: "ready",
          createdAt: 1_700_001_200_000,
        },
      },
    ];

    wrap(<TicketTimeline items={items} loading={false} stageName={null} stageById={new Map()} />);
    const chips = screen.getAllByTestId("ticket-timeline-author-chip").map((el) => el.textContent);
    expect(chips).toEqual(["专家", "我", "系统"]);
    expect(chips).not.toContain("agent");
    expect(chips).not.toContain("人");
  });
});

describe("Task-P2-5: 费用统计与每周汇总快捷时间范围、页内项目切换与本地时区", () => {
  const sampleTotals = {
    runCount: 2,
    tokensIn: 1000,
    tokensOut: 500,
    costUsd: 0.05,
    priced: { runCount: 2, tokensIn: 1000, tokensOut: 500, costUsd: 0.05 },
    unpriced: { runCount: 0, tokensIn: 0, tokensOut: 0, costUsd: 0 },
    unknownRunCount: 0,
    coverage: "full" as const,
  };

  test("CostStatsView 使用浏览器本地时区、支持近 7 天/近 30 天/本月胶囊与页内项目切换", async () => {
    const origDTF = Intl.DateTimeFormat;
    const dtfSpy = vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (
      this: unknown,
      ...args: ConstructorParameters<typeof Intl.DateTimeFormat>
    ) {
      const inst = new origDTF(...args);
      if (args.length === 0) {
        const origResolved = inst.resolvedOptions.bind(inst);
        inst.resolvedOptions = () => ({ ...origResolved(), timeZone: "America/New_York" });
      }
      return inst;
    } as unknown as typeof Intl.DateTimeFormat);

    const getCost = vi.spyOn(taskboardApi, "getCostStats").mockResolvedValue({
      from: "2026-08-01",
      to: "2026-08-07",
      timeZone: "America/New_York",
      groupBy: "day",
      totals: sampleTotals,
      buckets: [],
    });

    const p1 = sampleProject({ id: "p1", name: "项目甲" });
    const p2 = sampleProject({ id: "p2", key: "BETA", name: "项目乙" });
    const onProjectChange = vi.fn();

    wrap(
      <CostStatsView
        auth={auth}
        projectId="p1"
        projects={[p1, p2]}
        onProjectChange={onProjectChange}
      />,
    );

    const todayNy = ymdInZone(new Date(), "America/New_York");
    await waitFor(() => {
      expect(getCost).toHaveBeenCalledWith(
        auth,
        expect.objectContaining({
          projectId: "p1",
          timeZone: "America/New_York",
          from: addDaysYmd(todayNy, -6),
          to: todayNy,
        }),
      );
    });
    expect(screen.getByTestId("cost-range-preset-7d")).toHaveAttribute("aria-pressed", "true");

    // 切到「近 30 天」
    fireEvent.click(screen.getByTestId("cost-range-preset-30d"));
    await waitFor(() => {
      expect(getCost).toHaveBeenCalledWith(
        auth,
        expect.objectContaining({
          from: addDaysYmd(todayNy, -29),
          to: todayNy,
          timeZone: "America/New_York",
        }),
      );
    });
    expect(screen.getByTestId("cost-range-preset-30d")).toHaveAttribute("aria-pressed", "true");

    // 切到「本月」
    fireEvent.click(screen.getByTestId("cost-range-preset-month"));
    await waitFor(() => {
      expect(getCost).toHaveBeenCalledWith(
        auth,
        expect.objectContaining({
          from: monthStartYmd(todayNy),
          to: todayNy,
          timeZone: "America/New_York",
        }),
      );
    });

    // 页内切换项目
    const projectSelect = screen.getByTestId("cost-project-select");
    fireEvent.change(projectSelect, { target: { value: "p2" } });
    expect(onProjectChange).toHaveBeenCalledWith("p2");

    dtfSpy.mockRestore();
  });

  test("WeeklyReportView 移除硬编码上海时区、支持快捷范围与页内项目切换", async () => {
    const origDTF = Intl.DateTimeFormat;
    const dtfSpy = vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (
      this: unknown,
      ...args: ConstructorParameters<typeof Intl.DateTimeFormat>
    ) {
      const inst = new origDTF(...args);
      if (args.length === 0) {
        const origResolved = inst.resolvedOptions.bind(inst);
        inst.resolvedOptions = () => ({ ...origResolved(), timeZone: "Europe/London" });
      }
      return inst;
    } as unknown as typeof Intl.DateTimeFormat);

    const report: WeeklyReport = {
      period: {
        week: "2026-W34",
        fromYmd: "2026-08-17",
        toYmd: "2026-08-23",
        fromMs: 1,
        toMs: 2,
        timeZone: "Europe/London",
      },
      projectId: "p1",
      flow: {
        created: 1,
        completed: 1,
        canceled: 0,
        waitingHuman: 0,
        blockedNow: 0,
        statusTransitions: [],
      },
      stages: [],
      cost: sampleTotals,
      blocked: [],
      failedRuns: [],
    };
    const getWeekly = vi.spyOn(taskboardApi, "getWeeklyReport").mockResolvedValue(report);
    const p1 = sampleProject({ id: "p1", name: "项目甲" });
    const p2 = sampleProject({ id: "p2", key: "BETA", name: "项目乙" });
    const onProjectChange = vi.fn();

    wrap(
      <WeeklyReportView
        auth={auth}
        projectId="p1"
        projects={[p1, p2]}
        onProjectChange={onProjectChange}
      />,
    );

    await waitFor(() => {
      expect(getWeekly).toHaveBeenCalledWith(
        auth,
        expect.objectContaining({ projectId: "p1", timeZone: "Europe/London" }),
      );
    });

    const root = screen.getByTestId("weekly-report");
    expect(root.textContent).toContain("Europe/London");
    expect(root.textContent).not.toContain("上海时间");

    const todayLondon = ymdInZone(new Date(), "Europe/London");
    fireEvent.click(screen.getByTestId("weekly-range-preset-30d"));
    await waitFor(() => {
      expect(getWeekly).toHaveBeenCalledWith(
        auth,
        expect.objectContaining({
          from: addDaysYmd(todayLondon, -29),
          to: todayLondon,
          timeZone: "Europe/London",
        }),
      );
    });

    fireEvent.change(screen.getByTestId("weekly-project-select"), { target: { value: "p2" } });
    expect(onProjectChange).toHaveBeenCalledWith("p2");

    dtfSpy.mockRestore();
  });
});

describe("Task-P2-6: Webhook 弹窗与接入示例区移动端 44px 热区", () => {
  const sampleWebhook: WebhookItem = {
    id: "wh-mobile",
    label: "移动热区检查",
    agent: "main",
    prompt: "收到 {{event}} 后摘要汇报",
    deliver: "webchat",
    enabled: true,
    requireSignature: true,
    secret: "whsec_touch_target_123456",
    endpoint: "/api/webhooks/wh-mobile",
    ingressPath: "/api/wh/tok_123/wh-mobile",
    fireCount: 1,
    lastFiredAt: Date.now() - 10_000,
    lastStatus: "ok",
  };

  test("WebhookFormModal 密钥区小按钮保留桌面 h-7 且补齐 ≥44px 触屏与窄屏热区", () => {
    wrap(
      <WebhookFormModal
        open
        onOpenChange={() => {}}
        auth={auth}
        webhook={sampleWebhook}
        agents={[{ id: "main", name: "全能助手" }]}
        onSaved={() => {}}
      />,
    );

    for (const testId of ["webhook-secret-toggle", "webhook-secret-copy", "webhook-secret-rotate"]) {
      const btn = screen.getByTestId(testId);
      expect(btn.className).toContain("h-7");
      expect(btn.className).toContain("[@media(hover:none)]:min-h-11");
      expect(btn.className).toContain("[@media(hover:none)]:min-w-11");
      expect(btn.className).toContain("max-sm:min-h-11");
    }
  });

  test("EventTasksTab 接入示例区按钮保留桌面 h-7 且补齐 ≥44px 触屏与窄屏热区", async () => {
    vi.spyOn(api, "listWebhooks").mockResolvedValue([sampleWebhook]);
    vi.spyOn(api, "listMyAgents").mockResolvedValue([
      { id: "main", slug: "main", name: "全能助手", description: "", installed: true, isDefault: true },
    ]);
    vi.spyOn(api, "getPluginManagement").mockResolvedValue({ catalog: [], accounts: [] });

    wrap(<EventTasksTab auth={auth} />);

    const copyUrlBtn = await screen.findByTestId("webhook-copy-url-wh-mobile");
    expect(copyUrlBtn.className).toContain("h-7");
    expect(copyUrlBtn.className).toContain("[@media(hover:none)]:min-h-11");
    expect(copyUrlBtn.className).toContain("max-sm:min-h-11");

    const moreBtn = screen.getByTestId("webhook-more-wh-mobile");
    moreBtn.focus();
    fireEvent.keyDown(moreBtn, { key: "Enter" });
    fireEvent.click(await screen.findByTestId("webhook-example-wh-mobile"));
    const copyCurlBtn = await screen.findByTestId("webhook-copy-curl-wh-mobile");
    const sendJsonBtn = screen.getByTestId("webhook-custom-test-send-wh-mobile");

    for (const btn of [copyCurlBtn, sendJsonBtn]) {
      expect(btn.className).toContain("h-7");
      expect(btn.className).toContain("[@media(hover:none)]:min-h-11");
      expect(btn.className).toContain("[@media(hover:none)]:min-w-11");
      expect(btn.className).toContain("max-sm:min-h-11");
    }
  });
});
