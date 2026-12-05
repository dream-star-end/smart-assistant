import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ApiError, api } from "../../lib/api";
import { createMemoryAuthSession } from "../../lib/authSession";
import {
  LAST_PROJECT_STORAGE_KEY,
  type PipelineStage,
  type Project,
  type Ticket,
  taskboardApi,
} from "../../lib/taskboard";
import { loadBeforeAll } from "../../test/moduleLoad";
import { prefetchMarkdownImpl } from "../Markdown";
import { ToastProvider, TooltipProvider } from "../ui";
import { TaskboardView } from "./TaskboardView";
import {
  formatBlockersMessage,
  formatConfirmSkipMessage,
  formatMoveSuccess,
  formatNoIntentMessage,
} from "./ticketMove";

loadBeforeAll(prefetchMarkdownImpl);

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.removeItem(LAST_PROJECT_STORAGE_KEY);
  history.replaceState({}, "", "/");
});

const auth = createMemoryAuthSession(() => {}, "tok-move");

function sampleProject(over: Partial<Project> = {}): Project {
  return {
    id: "p1",
    key: "OCV5",
    name: "V5 自用",
    description: null,
    workspace: null,
    labels: [],
    archivedAt: null,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

function sampleStage(over: Partial<PipelineStage> = {}): PipelineStage {
  return {
    id: "s1",
    pipelineId: "pipe1",
    ordinal: 0,
    name: "执行阶段",
    kind: "ai",
    agentId: "coding-assistant",
    model: null,
    promptTemplate: null,
    toolsets: null,
    effort: null,
    patrolCron: null,
    patrolEnabled: true,
    patrolTimezone: "Asia/Shanghai",
    quietHoursStart: null,
    quietHoursEnd: null,
    maxRunsPerDay: 20,
    timeoutSec: 2400,
    maxRetries: 1,
    circuitBreakerThreshold: 3,
    onSuccess: "wait_human",
    onFailure: "block",
    autoClose: false,
    entryCondition: null,
    exitChecklist: null,
    requireHumanAck: false,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

function sampleTicket(over: Partial<Ticket> = {}): Ticket {
  return {
    id: "t1",
    identifier: "OCV5-42",
    projectId: "p1",
    type: "feature",
    title: "整理季度汇报",
    body: "汇总关键指标与行动项",
    status: "backlog",
    stageId: null,
    pipelineId: "pipe1",
    priority: "P2",
    severity: null,
    labels: [],
    assignee: null,
    reporter: "user:default",
    source: "manual",
    originSessionKey: null,
    dueDate: null,
    startDate: null,
    version: 3,
    blockedReason: null,
    stageLoopCount: 0,
    createdAt: 1,
    updatedAt: 1,
    closedAt: null,
    approvedBy: null,
    approvedAt: null,
    ...over,
  };
}

function fakeDt() {
  return {
    data: {} as Record<string, string>,
    effectAllowed: "move",
    dropEffect: "none",
    setData(type: string, val: string) {
      this.data[type] = val;
    },
    getData(type: string) {
      return this.data[type];
    },
  };
}

function columnEl(colId: "todo" | "queued" | "running" | "done"): HTMLElement {
  const el = screen.getByTestId(`taskboard-col-${colId}`);
  expect(el).toBeTruthy();
  return el;
}

function renderBoard(over: Partial<ComponentProps<typeof TaskboardView>> = {}) {
  return render(
    <ToastProvider>
      <TooltipProvider>
        <TaskboardView
          auth={auth}
          view="board"
          ticketId={null}
          onViewChange={() => {}}
          onOpenTicket={() => {}}
          onOpenMobileNav={() => {}}
          {...over}
        />
      </TooltipProvider>
    </ToastProvider>,
  );
}

function stubFourColumnBoard(tickets: Ticket[]) {
  vi.spyOn(api, "listCron").mockResolvedValue([]);
  vi.spyOn(api, "listWebhooks").mockResolvedValue([]);
  vi.spyOn(api, "getPluginManagement").mockResolvedValue({ catalog: [], accounts: [] });
  vi.spyOn(taskboardApi, "listProjects").mockResolvedValue([sampleProject()]);
  vi.spyOn(taskboardApi, "listAgents").mockResolvedValue([]);
  vi.spyOn(taskboardApi, "listTickets").mockImplementation(async (_a, q) => {
    if (q?.status === "backlog") {
      const items = tickets.filter((t) => t.status === "backlog");
      return { items, total: items.length };
    }
    if (q?.status === "done,canceled") {
      const items = tickets.filter((t) => t.status === "done" || t.status === "canceled");
      return { items, total: items.length };
    }
    const items = tickets.filter((t) => t.status !== "done" && t.status !== "canceled");
    return { items, total: items.length };
  });
  vi.spyOn(taskboardApi, "getProjectBoard").mockResolvedValue({
    project: sampleProject(),
    pipeline: {
      id: "pipe1",
      projectId: "p1",
      name: "默认",
      ticketType: "feature",
      isDefault: true,
      createdAt: 1,
      updatedAt: 1,
    },
    ticketType: "feature",
    columns: [{ stage: sampleStage(), tickets: [] }],
    inbox: [],
    backlog: { tickets: [] },
  });
}

describe("4 列看板与移动端导航", () => {
  test("全项目多类型任务统一聚合并严格映射到 4 列 + 可折叠已取消区", async () => {
    stubFourColumnBoard([
      sampleTicket({ id: "t-todo", type: "bug", title: "待开始任务", status: "backlog" }),
      sampleTicket({ id: "t-ready", type: "feature", title: "排队任务", status: "ready" }),
      sampleTicket({
        id: "t-blk",
        type: "chore",
        title: "暂缓任务",
        status: "blocked",
        blockedReason: "等待数据确认",
      }),
      sampleTicket({ id: "t-run", type: "spike", title: "运行中任务", status: "running" }),
      sampleTicket({ id: "t-wait", type: "feature", title: "待拍板任务", status: "waiting_human" }),
      sampleTicket({ id: "t-done", type: "bug", title: "已完成任务", status: "done" }),
      sampleTicket({ id: "t-cancel", type: "chore", title: "已取消任务", status: "canceled" }),
    ]);

    renderBoard();

    const nav = await screen.findByTestId("board-mobile-stage-nav");
    expect(within(nav).getByRole("button", { name: "查看待开始，1个任务" })).toBeInTheDocument();
    expect(within(nav).getByRole("button", { name: "查看排队中，2个任务" })).toBeInTheDocument();
    expect(within(nav).getByRole("button", { name: "查看运行中，2个任务" })).toBeInTheDocument();
    expect(within(nav).getByRole("button", { name: "查看已完成，1个任务" })).toBeInTheDocument();

    // waiting_human 出现在运行中列并带「等你确认」暖色条
    const runningCol = columnEl("running");
    expect(within(runningCol).getByText("待拍板任务")).toBeInTheDocument();
    expect(within(runningCol).getByTestId("ticket-waiting-banner")).toHaveTextContent("等你确认");

    // blocked 出现在排队中列并带「暂缓中」提示与一键恢复
    const queuedCol = columnEl("queued");
    expect(within(queuedCol).getByText("暂缓任务")).toBeInTheDocument();
    expect(within(queuedCol).getByTestId("ticket-paused-hint")).toHaveTextContent("暂缓中 · 等待数据确认");
    expect(within(queuedCol).getByTestId("ticket-resume")).toHaveTextContent("恢复执行");

    // canceled 默认收起在已完成列底部，点击展开可见
    const doneCol = columnEl("done");
    expect(within(doneCol).getByText("已完成任务")).toBeInTheDocument();
    expect(within(doneCol).queryByText("已取消任务")).not.toBeInTheDocument();
    fireEvent.click(within(doneCol).getByTestId("board-canceled-toggle"));
    expect(within(doneCol).getByText("已取消任务")).toBeInTheDocument();

    // 移动端点击胶囊平滑滚到目标列
    const scroller = screen.getByTestId("board-columns-scroller");
    const scrollTo = vi.fn();
    Object.defineProperty(scroller, "scrollTo", { configurable: true, value: scrollTo });
    fireEvent.click(within(nav).getByRole("button", { name: "查看运行中，2个任务" }));
    expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ behavior: "smooth" }));
  });
});

describe("4 列拖拽与内部消化状态流转", () => {
  test("待开始拖到排队中 → 内部调用 approve；拖到运行中 → 内部依次 approve + patrol", async () => {
    const todo = sampleTicket({ id: "t1", title: "待开始卡", status: "backlog", version: 1 });
    stubFourColumnBoard([todo]);
    const approveSpy = vi.spyOn(taskboardApi, "approve").mockResolvedValue({
      ok: true,
      ticket: { ...todo, status: "ready", version: 2 },
    });
    const patrolSpy = vi.spyOn(taskboardApi, "patrol").mockResolvedValue({
      ok: true,
      run: {} as never,
      ticket: { ...todo, status: "running", version: 3 },
    });

    renderBoard();
    const card = await screen.findByTestId("ticket-card");
    const dt = fakeDt();

    // 拖到排队中
    fireEvent.dragStart(card, { dataTransfer: dt });
    expect(columnEl("todo")).toHaveAttribute("data-drop-source", "true");
    expect(columnEl("queued")).toHaveAttribute("data-drop-allowed", "true");
    fireEvent.dragOver(columnEl("queued"), { dataTransfer: dt });
    expect(within(columnEl("queued")).getByTestId("drop-placeholder")).toBeInTheDocument();
    await act(async () => {
      fireEvent.drop(columnEl("queued"), { dataTransfer: dt });
    });
    expect(approveSpy).toHaveBeenCalledWith(auth, "t1", 1, undefined);
    expect(patrolSpy).not.toHaveBeenCalled();

    // 拖到运行中（再次验证待开始 → 运行中两步内部消化）
    approveSpy.mockClear();
    patrolSpy.mockClear();
    cleanup();
    stubFourColumnBoard([todo]);
    renderBoard();
    const card2 = await screen.findByTestId("ticket-card");
    const dt2 = fakeDt();
    fireEvent.dragStart(card2, { dataTransfer: dt2 });
    await act(async () => {
      fireEvent.drop(columnEl("running"), { dataTransfer: dt2 });
    });
    await waitFor(() => expect(approveSpy).toHaveBeenCalledWith(auth, "t1", 1));
    await waitFor(() => expect(patrolSpy).toHaveBeenCalledWith(auth, "t1", 2));
  });

  test("排队中拖回待开始 → 调用 moveTicket({ toStageId: null })；409 冲突给出友好提示", async () => {
    const queued = sampleTicket({ id: "t-q", title: "排队卡", status: "ready", stageId: "s1", version: 4 });
    stubFourColumnBoard([queued]);
    const moveSpy = vi.spyOn(taskboardApi, "moveTicket").mockRejectedValueOnce(
      new ApiError({ status: 409, message: "version conflict", code: "version_conflict" }),
    );

    renderBoard();
    const card = await screen.findByTestId("ticket-card");
    const dt = fakeDt();
    fireEvent.dragStart(card, { dataTransfer: dt });
    await act(async () => {
      fireEvent.drop(columnEl("todo"), { dataTransfer: dt });
    });

    expect(moveSpy).toHaveBeenCalledWith(auth, "t-q", { toStageId: null, expectedVersion: 4 });
    expect(await screen.findByText(/已被其他人更新|已被更新/)).toBeInTheDocument();
  });

  test("P1-7: 运行中拖到排队中允许落点，并统一弹出停止执行确认闭环", async () => {
    const running = sampleTicket({ id: "t-r", title: "运行中卡", status: "running", stageId: "s1", version: 5 });
    stubFourColumnBoard([running]);
    const detailSpy = vi.spyOn(taskboardApi, "getTicketDetail").mockResolvedValue({
      ticket: running,
      stage: sampleStage(),
      execution: {
        id: "run-q-1",
        ticketId: "t-r",
        stageId: "s1",
        agentId: "main",
        trigger: "manual",
        status: "running",
        summary: null,
        outputMd: null,
        error: null,
        skipReason: null,
        sessionKey: null,
        tokensIn: 0,
        tokensOut: 0,
        costUsd: null,
        startedAt: 1,
        finishedAt: null,
        durationMs: null,
        leaseOwner: "agent:main",
        leaseExpiresAt: Date.now() + 60_000,
        createdAt: 1,
      },
    });
    const stopSpy = vi.spyOn(taskboardApi, "stopRun").mockResolvedValue({
      ok: true,
      state: "terminal",
      ticket: { ...running, status: "running", version: 6 },
      run: {} as never,
    });
    const readySpy = vi.spyOn(taskboardApi, "ready").mockResolvedValue({
      ok: true,
      ticket: { ...running, status: "ready", version: 7 },
    });

    renderBoard();
    const card = await screen.findByTestId("ticket-card");
    const dt = fakeDt();
    fireEvent.dragStart(card, { dataTransfer: dt });
    expect(columnEl("queued")).toHaveAttribute("data-drop-allowed", "true");
    expect(columnEl("done")).toHaveAttribute("data-drop-allowed", "true");
    await act(async () => {
      fireEvent.drop(columnEl("queued"), { dataTransfer: dt });
    });

    const dialog = await screen.findByRole("dialog", { name: "任务正在运行中" });
    expect(readySpy).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "停止并移回排队中" }));
    });
    await waitFor(() => expect(detailSpy).toHaveBeenCalledWith(auth, "t-r"));
    await waitFor(() => expect(stopSpy).toHaveBeenCalledWith(auth, "t-r", 5, "run-q-1"));
    await waitFor(() => expect(readySpy).toHaveBeenCalledWith(auth, "t-r", 6));
  });

  test("P1-3: 抽屉在 ready 态去重只保留一个「立即开始」，顶部 4 步进度条禁用不可达终态节点", async () => {
    const ready = sampleTicket({ id: "t-ready", identifier: "OCV5-10", title: "排队中任务", status: "ready", stageId: "s1", version: 2 });
    const canceled = sampleTicket({ id: "t-canceled", identifier: "OCV5-11", title: "已取消任务", status: "canceled", stageId: "s1", version: 3 });
    stubFourColumnBoard([ready, canceled]);
    vi.spyOn(taskboardApi, "getTicketDetail").mockImplementation(async (_a, id) => ({
      ticket: id === "OCV5-10" || id === "t-ready" ? ready : canceled,
      stage: sampleStage(),
      execution: null,
    }));
    vi.spyOn(taskboardApi, "listRuns").mockResolvedValue({ items: [], total: 0 });
    vi.spyOn(taskboardApi, "listTimeline").mockResolvedValue([]);

    const { rerender } = renderBoard({ ticketId: "OCV5-10" });
    const drawer = await screen.findByRole("dialog");
    await waitFor(() => expect(within(drawer).getByText("排队中任务")).toBeInTheDocument());
    expect(within(drawer).getByTestId("ticket-start-now")).toHaveTextContent("立即开始");
    expect(within(drawer).queryByTestId("ticket-drawer-patrol")).not.toBeInTheDocument();
    expect(within(drawer).queryByTestId("ticket-drawer-retry")).not.toBeInTheDocument();

    // 切换到已取消任务：顶部 4 步进度条仅开放待开始 / 排队中，运行中与已完成禁用并给出提示原因
    rerender(
      <ToastProvider>
        <TooltipProvider>
          <TaskboardView
            auth={auth}
            view="board"
            ticketId="OCV5-11"
            onViewChange={() => {}}
            onOpenTicket={() => {}}
            onOpenMobileNav={() => {}}
          />
        </TooltipProvider>
      </ToastProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("ticket-step-done")).toBeDisabled());
    expect(screen.getByTestId("ticket-step-running")).toBeDisabled();
    expect(screen.getByTestId("ticket-step-done")).toHaveAttribute("title", expect.stringContaining("已取消"));
    expect(screen.getByTestId("ticket-step-running")).toHaveAttribute("title", expect.stringContaining("重新打开"));
    expect(screen.getByTestId("ticket-step-todo")).not.toBeDisabled();
    expect(screen.getByTestId("ticket-step-queued")).not.toBeDisabled();
  });

  test("P1-8: confirm_required 命中中间人工审核阶段时不静默跳过，取消不重发且不误降级，确认后才带 confirmSkippedStages", async () => {
    const done = sampleTicket({
      id: "t-done",
      title: "重开审查单",
      status: "done",
      stageId: "s3",
      version: 4,
      allowedMoves: [
        {
          toStageId: "s3",
          action: "reopen",
          label: "重开",
          requiresReason: false,
          requiresConfirm: true,
        },
      ],
    });
    stubFourColumnBoard([done]);
    const readySpy = vi.spyOn(taskboardApi, "ready");
    const moveSpy = vi
      .spyOn(taskboardApi, "moveTicket")
      .mockRejectedValueOnce(
        new ApiError({
          status: 422,
          message: "confirm required",
          code: "confirm_required",
          body: {
            detail: {
              action: "reopen",
              skippedStages: [{ id: "s2", name: "人工复核", kind: "human", requireHumanAck: true }],
              humanReviewSkippedStages: [
                { id: "s2", name: "人工复核", kind: "human", requireHumanAck: true },
              ],
              abandonedStage: null,
            },
          },
        }),
      )
      .mockRejectedValueOnce(
        new ApiError({
          status: 422,
          message: "confirm required",
          code: "confirm_required",
          body: {
            detail: {
              action: "reopen",
              skippedStages: [{ id: "s2", name: "人工复核", kind: "human", requireHumanAck: true }],
              humanReviewSkippedStages: [
                { id: "s2", name: "人工复核", kind: "human", requireHumanAck: true },
              ],
              abandonedStage: null,
            },
          },
        }),
      )
      .mockResolvedValueOnce({
        ticket: { ...done, status: "ready", stageId: "s3", version: 5 },
        move: { action: "reopen", label: "重开", fromStageId: "s3", toStageId: "s3" },
      });

    renderBoard();
    const card = await screen.findByTestId("ticket-card");
    const dt = fakeDt();

    // 第一次拖到排队中：弹出人工审核跳过确认框；点取消后不会静默重发也不回退调用 ready
    fireEvent.dragStart(card, { dataTransfer: dt });
    await act(async () => {
      fireEvent.drop(columnEl("queued"), { dataTransfer: dt });
    });
    const dialog1 = await screen.findByRole("dialog", { name: "确认跳过人工审核阶段？" });
    expect(within(dialog1).getByText(/人工复核/)).toBeInTheDocument();
    expect(moveSpy).toHaveBeenCalledTimes(1);
    await act(async () => {
      fireEvent.click(within(dialog1).getByRole("button", { name: "先不跳过" }));
    });
    expect(moveSpy).toHaveBeenCalledTimes(1);
    expect(readySpy).not.toHaveBeenCalled();

    // 第二次拖到排队中：点确认后才带 confirmSkippedStages=true 重发
    fireEvent.dragStart(card, { dataTransfer: dt });
    await act(async () => {
      fireEvent.drop(columnEl("queued"), { dataTransfer: dt });
    });
    const dialog2 = await screen.findByRole("dialog", { name: "确认跳过人工审核阶段？" });
    await act(async () => {
      fireEvent.click(within(dialog2).getByRole("button", { name: "确认跳过并继续" }));
    });
    await waitFor(() =>
      expect(moveSpy).toHaveBeenLastCalledWith(
        auth,
        "t-done",
        expect.objectContaining({ toStageId: "s3", confirmSkippedStages: true }),
      ),
    );
  });

  test("running_run_active 触发停止确认弹窗，确认后携带 cancelRunningRun=true 重试", async () => {
    const running = sampleTicket({ id: "t-r", title: "执行中任务", status: "running", stageId: "s1", version: 5 });
    stubFourColumnBoard([running]);
    const moveSpy = vi
      .spyOn(taskboardApi, "moveTicket")
      .mockRejectedValueOnce(
        new ApiError({ status: 409, message: "running", code: "running_run_active" }),
      )
      .mockResolvedValueOnce({
        ticket: { ...running, status: "backlog", stageId: null, version: 6 },
        move: { action: "return_to_backlog", label: "退回", fromStageId: "s1", toStageId: null },
      });

    renderBoard();
    const card = await screen.findByTestId("ticket-card");
    const dt = fakeDt();
    fireEvent.dragStart(card, { dataTransfer: dt });
    await act(async () => {
      fireEvent.drop(columnEl("todo"), { dataTransfer: dt });
    });

    const dialog = await screen.findByRole("dialog", { name: "任务正在运行中" });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "停止并移动" }));
    });
    await waitFor(() =>
      expect(moveSpy).toHaveBeenLastCalledWith(
        auth,
        "t-r",
        expect.objectContaining({ toStageId: null, cancelRunningRun: true }),
      ),
    );
  });

  test("P0-1: 运行中任务主按钮为「停止执行」，拖入已完成先确认停止再流转而非乐观发 409", async () => {
    const running = sampleTicket({ id: "t-r", title: "执行中任务", status: "running", stageId: "s1", version: 5 });
    stubFourColumnBoard([running]);
    const detailSpy = vi.spyOn(taskboardApi, "getTicketDetail").mockResolvedValue({
      ticket: running,
      stage: sampleStage(),
      execution: {
        id: "run-1",
        ticketId: "t-r",
        stageId: "s1",
        agentId: "main",
        trigger: "manual",
        status: "running",
        summary: null,
        outputMd: null,
        error: null,
        skipReason: null,
        sessionKey: null,
        tokensIn: 0,
        tokensOut: 0,
        costUsd: null,
        startedAt: 1,
        finishedAt: null,
        durationMs: null,
        leaseOwner: "agent:main",
        leaseExpiresAt: Date.now() + 60_000,
        createdAt: 1,
      },
    });
    const stopSpy = vi.spyOn(taskboardApi, "stopRun").mockResolvedValue({
      ok: true,
      state: "stopping",
      ticket: { ...running, status: "blocked", version: 6 },
      run: {} as never,
    });
    const doneSpy = vi.spyOn(taskboardApi, "done");

    renderBoard();
    const card = await screen.findByTestId("ticket-card");
    expect(within(card).getByTestId("ticket-stop-run")).toHaveTextContent("停止执行");

    const dt = fakeDt();
    fireEvent.dragStart(card, { dataTransfer: dt });
    await act(async () => {
      fireEvent.drop(columnEl("done"), { dataTransfer: dt });
    });

    // 未直接乐观调用 done，而是弹出停止确认框
    expect(doneSpy).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("dialog", { name: "任务正在运行中" });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "停止并标记完成" }));
    });
    await waitFor(() => expect(detailSpy).toHaveBeenCalledWith(auth, "t-r"));
    await waitFor(() => expect(stopSpy).toHaveBeenCalledWith(auth, "t-r", 5, "run-1"));
    expect(doneSpy).not.toHaveBeenCalled();
  });

  test("P0-3: 最终阶段等你确认展示「确认并完成」并传 close=true，中间阶段传 close=false", async () => {
    const waitingLast = sampleTicket({
      id: "t-w-last",
      title: "最终确认单",
      status: "waiting_human",
      stageId: "s1",
      version: 2,
    });
    stubFourColumnBoard([waitingLast]);
    const approveSpy = vi.spyOn(taskboardApi, "approve").mockResolvedValue({
      ok: true,
      ticket: { ...waitingLast, status: "done", version: 3 },
    });

    renderBoard();
    const btn = await screen.findByTestId("inbox-approve");
    expect(btn).toHaveTextContent("确认并完成");
    await act(async () => {
      fireEvent.click(btn);
    });
    expect(approveSpy).toHaveBeenCalledWith(auth, "t-w-last", 2, true);
  });

  test("P0-4: 桌面端列表视图表格行携带 group 类且主操作按钮不再 sm:opacity-0 永久隐身", async () => {
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: true,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    const ready = sampleTicket({ id: "t-ready", title: "列表排队单", status: "ready", stageId: "s1" });
    const running = sampleTicket({ id: "t-run", title: "列表运行单", status: "running", stageId: "s1" });
    stubFourColumnBoard([ready, running]);

    renderBoard({ view: "list" });
    const rows = await screen.findAllByTestId("ticket-card");
    expect(rows.length).toBe(2);
    for (const row of rows) {
      expect(row.tagName).toBe("TR");
      expect(row.className).toContain("group");
    }
    const startBtn = screen.getByTestId("ticket-start-now");
    expect(startBtn.className).not.toContain("sm:opacity-0");
    const stopBtn = screen.getByTestId("ticket-stop-run");
    expect(stopBtn.className).not.toContain("sm:opacity-0");
  });
});

describe("极简新建任务与 3 分区切换", () => {
  test("新建任务弹窗无需选工单类型，支持优先级与「创建后立即加入排队执行」开关", async () => {
    stubFourColumnBoard([]);
    const createSpy = vi.spyOn(taskboardApi, "createTicket").mockResolvedValue({
      ok: true,
      ticket: sampleTicket({ id: "new-1", title: "输出竞品调研", priority: "P1", status: "ready" }),
    });

    renderBoard();
    await waitFor(() => expect(screen.getByTestId("ticket-create-toggle")).toBeEnabled());
    fireEvent.click(screen.getByTestId("ticket-create-toggle"));

    const form = await screen.findByTestId("ticket-create-form");
    expect(within(form).queryByText("问题单")).not.toBeInTheDocument();
    expect(within(form).queryByText("杂务单")).not.toBeInTheDocument();

    fireEvent.change(within(form).getByLabelText("任务名称"), {
      target: { value: "输出竞品调研" },
    });
    fireEvent.click(within(form).getByTestId("ticket-create-priority-P1"));
    fireEvent.click(within(form).getByRole("switch", { name: "创建后立即加入排队执行" }));
    await act(async () => {
      fireEvent.click(within(form).getByTestId("ticket-create-submit"));
    });

    expect(createSpy).toHaveBeenCalledWith(
      auth,
      expect.objectContaining({
        projectId: "p1",
        title: "输出竞品调研",
        priority: "P1",
        status: "ready",
      }),
    );
  });

  test("顶层 3 分区可切换至「定时任务」与「事件触发任务」并分别渲染真实内容", async () => {
    stubFourColumnBoard([]);
    const onViewChange = vi.fn();
    const { rerender } = renderBoard({ view: "board", onViewChange });

    fireEvent.click(await screen.findByRole("tab", { name: /定时任务/ }));
    expect(onViewChange).toHaveBeenCalledWith("scheduled");

    fireEvent.click(screen.getByRole("tab", { name: /事件触发任务/ }));
    expect(onViewChange).toHaveBeenCalledWith("events");

    rerender(
      <ToastProvider>
        <TooltipProvider>
          <TaskboardView
            auth={auth}
            view="scheduled"
            ticketId={null}
            onViewChange={onViewChange}
            onOpenTicket={() => {}}
            onOpenMobileNav={() => {}}
          />
        </TooltipProvider>
      </ToastProvider>,
    );
    expect(await screen.findByTestId("scheduled-tasks-tab")).toBeInTheDocument();
    expect(screen.getByTestId("scheduled-create-toggle")).toBeInTheDocument();

    rerender(
      <ToastProvider>
        <TooltipProvider>
          <TaskboardView
            auth={auth}
            view="events"
            ticketId={null}
            onViewChange={onViewChange}
            onOpenTicket={() => {}}
            onOpenMobileNav={() => {}}
          />
        </TooltipProvider>
      </ToastProvider>,
    );
    expect(await screen.findByTestId("event-tasks-tab")).toBeInTheDocument();
    expect(screen.getByTestId("events-create-toggle")).toBeInTheDocument();
  });

  test("定时任务与事件触发任务计数严格分离，监测类 Cron 不再出现在事件触发页签", async () => {
    stubFourColumnBoard([]);
    vi.spyOn(api, "listCron").mockResolvedValue([
      {
        id: "cron-monitor",
        label: "竞品动态变更监测",
        prompt: "监测竞品发布变化并告警通知我",
        schedule: "*/30 * * * *",
        deliver: "webchat",
        enabled: true,
      },
      {
        id: "cron-daily",
        label: "每日早报",
        prompt: "汇总昨日待办",
        schedule: "0 9 * * *",
        deliver: "webchat",
        enabled: true,
      },
    ]);
    vi.spyOn(api, "listWebhooks").mockResolvedValue([
      {
        id: "wh-live",
        label: "GitHub 推送监听",
        agent: "main",
        prompt: "总结 {{repository.full_name}} 推送",
        deliver: "webchat",
        enabled: true,
        requireSignature: false,
        endpoint: "/api/webhooks/wh-live",
        ingressPath: "/api/wh/tok_live/wh-live",
      },
      {
        id: "wh-paused",
        label: "已暂停告警",
        agent: "main",
        prompt: "告警 {{message}}",
        deliver: "local",
        enabled: false,
        requireSignature: false,
        endpoint: "/api/webhooks/wh-paused",
      },
    ]);
    vi.spyOn(api, "listMyAgents").mockResolvedValue([]);

    renderBoard({ view: "events" });

    // 定时任务 Tab 计数 = 2（两个活跃 Cron），事件触发任务 Tab 计数 = 1（仅 1 个启用中 Webhook，不含 Cron）
    const scheduledTab = await screen.findByRole("tab", { name: /定时任务/ });
    const eventsTab = screen.getByRole("tab", { name: /事件触发任务/ });
    await waitFor(() => {
      expect(scheduledTab).toHaveTextContent("2");
      expect(eventsTab).toHaveTextContent("1");
    });

    const eventsPanel = await screen.findByTestId("event-tasks-tab");
    expect(await within(eventsPanel).findByText("GitHub 推送监听")).toBeInTheDocument();
    expect(within(eventsPanel).queryByText("竞品动态变更监测")).not.toBeInTheDocument();
    expect(within(eventsPanel).queryByText("每日早报")).not.toBeInTheDocument();
  });
});

describe("移动文案辅助函数", () => {
  test("成功反馈带动作名；确认框说清被放弃的当前站", () => {
    expect(formatMoveSuccess({ label: "退回积压", toStageId: null })).toBe("已退回积压");
    expect(formatMoveSuccess({ label: "跳到", toStageId: "s2" }, "自验")).toBe("已跳到到「自验」站");
    const skip = formatConfirmSkipMessage({
      abandonedStage: { name: "复现确认" },
      skippedStages: [{ name: "定位根因" }],
    });
    expect(skip.body).toContain("「复现确认」");
    expect(skip.body).toContain("「定位根因」");
    expect(formatBlockersMessage([{ identifier: "OCV5-1" }])).toContain("OCV5-1");
    expect(formatNoIntentMessage("原因")).toContain("原因");
  });
});
