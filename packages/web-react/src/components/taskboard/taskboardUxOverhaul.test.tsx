import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { api } from "../../lib/api";
import { createMemoryAuthSession } from "../../lib/authSession";
import { setDeveloperModeEnabled } from "../../lib/developerMode";
import {
  type CostTotals,
  type Pipeline,
  type PipelineStage,
  type PipelineTemplate,
  type Project,
  type Ticket,
  type TicketRun,
  type WeeklyReport,
  emptyCostSlice,
  taskboardApi,
} from "../../lib/taskboard";
import { ToastProvider, TooltipProvider } from "../ui";
import { BoardColumns } from "./BoardColumns";
import { BoardSettingsPanel } from "./BoardSettingsPanel";
import { CostStatsView } from "./CostStatsView";
import { StageSettings } from "./StageSettings";
import { TaskboardView } from "./TaskboardView";
import { TemplateLibrary } from "./TemplateLibrary";
import { TicketDrawer } from "./TicketDrawer";
import { TicketTimeline } from "./TicketTimeline";
import { WeeklyReportView } from "./WeeklyReportView";

const auth = createMemoryAuthSession(() => {}, "tok-ux-overhaul");

function wrap(ui: ReactElement) {
  return render(
    <ToastProvider>
      <TooltipProvider>{ui}</TooltipProvider>
    </ToastProvider>,
  );
}

function sampleProject(over: Partial<Project> = {}): Project {
  return {
    id: "p1",
    key: "OCV5",
    name: "核心项目",
    description: null,
    workspace: null,
    labels: [],
    archivedAt: null,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

function samplePipeline(over: Partial<Pipeline> = {}): Pipeline {
  return {
    id: "pipe-feat",
    projectId: "p1",
    name: "默认任务流程",
    ticketType: "feature",
    isDefault: true,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

function sampleStage(over: Partial<PipelineStage> = {}): PipelineStage {
  return {
    id: "s1",
    pipelineId: "pipe-feat",
    ordinal: 0,
    name: "智能处理",
    kind: "ai",
    agentId: "coding-assistant",
    model: null,
    promptTemplate: "分析任务并输出要点",
    toolsets: null,
    effort: null,
    patrolCron: "*/30 9-19 * * 1-5",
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
    entryCondition: "no_open_blockers",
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
    identifier: "OCV5-1",
    projectId: "p1",
    type: "feature",
    title: "整理产品周报",
    body: "汇总本周进展",
    status: "ready",
    stageId: "s1",
    pipelineId: "pipe-feat",
    priority: "P2",
    severity: null,
    labels: [],
    assignee: "agent:coding-assistant",
    reporter: "user:owner",
    source: "manual",
    originSessionKey: null,
    dueDate: null,
    startDate: null,
    version: 1,
    blockedReason: null,
    stageLoopCount: 0,
    createdAt: 1000,
    updatedAt: 2000,
    closedAt: null,
    ...over,
  };
}

function sampleRun(over: Partial<TicketRun> = {}): TicketRun {
  return {
    id: "run-1",
    ticketId: "t1",
    stageId: "s1",
    agentId: "coding-assistant",
    trigger: "manual",
    sessionKey: null,
    status: "succeeded",
    skipReason: null,
    leaseOwner: null,
    leaseExpiresAt: null,
    startedAt: 1000,
    finishedAt: 2500,
    durationMs: 1500,
    tokensIn: 1200,
    tokensOut: 300,
    costUsd: 0.012,
    summary: "已完成总结",
    outputMd: "已完成总结",
    error: null,
    createdAt: 1000,
    contextVersion: 3,
    contextSha256: "abcdef1234567890",
    actualModels: ["claude-sonnet"],
    ...over,
  };
}

afterEach(() => {
  cleanup();
  setDeveloperModeEnabled(false);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("P0-4 & P0-5 & P1-9: StageSettings / TemplateLibrary 开发者模式分层与一步新增 AI 阶段", () => {
  test("非开发者模式聚焦默认流程并折叠其他研发类型；允许直接一步新增 AI 阶段并绑定专家；DSL/Cron 默认收起", async () => {
    const featPipe = samplePipeline({ id: "pipe-feat", name: "默认主流程", ticketType: "feature" });
    const bugPipe = samplePipeline({ id: "pipe-bug", name: "问题单流程", ticketType: "bug" });
    const s1 = sampleStage({ id: "s1", pipelineId: "pipe-feat", name: "方案分析" });
    const sBug = sampleStage({ id: "s-bug", pipelineId: "pipe-bug", name: "复现确认" });

    vi.spyOn(taskboardApi, "listPipelines").mockResolvedValue([featPipe, bugPipe]);
    vi.spyOn(taskboardApi, "getPipeline").mockImplementation(async (_a, id) =>
      id === "pipe-feat"
        ? { pipeline: featPipe, stages: [s1] }
        : { pipeline: bugPipe, stages: [sBug] },
    );
    vi.spyOn(taskboardApi, "listAgents").mockResolvedValue([
      { id: "coding-assistant", name: "编码助手" },
      { id: "writer", name: "写作专家" },
    ]);
    vi.spyOn(api, "getPublicModels").mockResolvedValue({ models: [], lockedModels: [] });
    const createStageSpy = vi.spyOn(taskboardApi, "createStage").mockResolvedValue({
      ok: true,
      stage: sampleStage({ id: "s-new", name: "自动撰写", kind: "ai", agentId: "writer", ordinal: 1 }),
    });

    wrap(<StageSettings auth={auth} projectId="p1" open onOpenChange={() => {}} hideTrigger />);

    const defaultFlowEl = await screen.findByTestId("stage-default-flow");
    expect(within(defaultFlowEl).getByDisplayValue("默认主流程")).toBeInTheDocument();
    const otherTypes = screen.getByTestId("stage-other-types-details") as HTMLDetailsElement;
    expect(otherTypes.open).toBe(false);
    expect(within(otherTypes).getByDisplayValue("问题单流程")).toBeInTheDocument();

    // 展开阶段编辑器：DSL 与 5 段 Cron 收在折叠区，提示词有中文变量胶囊
    fireEvent.click(screen.getByTestId("stage-edit-s1"));
    const dslDetails = (await screen.findByTestId("stage-entry-dsl-details")) as HTMLDetailsElement;
    expect(dslDetails.open).toBe(false);
    const cronDetails = screen.getByTestId("stage-patrol-cron-details") as HTMLDetailsElement;
    expect(cronDetails.open).toBe(false);
    expect(screen.getByTestId("stage-prompt-var-chips")).toHaveTextContent("+ 任务名称");

    // P1-9: 直接一步创建 AI 阶段并选择绑定专家
    const defaultFlow = screen.getByTestId("stage-default-flow");
    fireEvent.change(within(defaultFlow).getByLabelText("新阶段名称"), {
      target: { value: "自动撰写" },
    });
    const agentSelect = within(defaultFlow).getByTestId("stage-add-agent-pipe-feat");
    fireEvent.click(agentSelect);
    fireEvent.click(document.querySelector('[role="option"][data-value="writer"]')!);
    await act(async () => {
      fireEvent.click(within(defaultFlow).getByTestId("stage-add-pipe-feat"));
    });

    await waitFor(() =>
      expect(createStageSpy).toHaveBeenCalledWith(
        auth,
        "pipe-feat",
        expect.objectContaining({
          name: "自动撰写",
          kind: "ai",
          agentId: "writer",
        }),
      ),
    );
  });

  test("TemplateLibrary 非开发者模式隐藏研发单据类型徽章并折叠非默认研发模板", async () => {
    const templates: PipelineTemplate[] = [
      {
        id: "builtin:feature",
        slug: "builtin:feature",
        name: "默认流程模板",
        ticketType: "feature",
        source: "builtin",
        stages: [],
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "builtin:bug",
        slug: "builtin:bug",
        name: "问题单默认流水线",
        ticketType: "bug",
        source: "builtin",
        stages: [],
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    vi.spyOn(taskboardApi, "listTemplates").mockResolvedValue(templates);

    wrap(<TemplateLibrary auth={auth} projectId="p1" open onOpenChange={() => {}} hideTrigger agents={[]} />);
    expect(await screen.findByTestId("template-card-builtin:feature")).toBeInTheDocument();
    expect(screen.queryByText("需求单")).not.toBeInTheDocument();
    const otherDetails = screen.getByTestId("template-other-types-details") as HTMLDetailsElement;
    expect(otherDetails.open).toBe(false);
  });
});

describe("P0-6: TicketDrawer 与 BoardSettingsPanel 防丢稿守卫及评论草稿恢复", () => {
  function mockDrawerApis(t: Ticket) {
    vi.spyOn(taskboardApi, "getTicketDetail").mockResolvedValue({
      ticket: t,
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

  test("TicketDrawer 有未发送评论草稿时关闭不弹确认，重开自动恢复", async () => {
    const t = sampleTicket({ id: "t-draft", identifier: "OCV5-88" });
    mockDrawerApis(t);
    const onClose = vi.fn();

    const { rerender } = wrap(
      <TicketDrawer
        auth={auth}
        ticket={t}
        ticketRef={t.identifier}
        open
        desktop
        agents={[]}
        stages={[]}
        sessionIds={[]}
        onClose={onClose}
        onReconcile={() => {}}
        onTicketUpdated={() => {}}
      />,
    );

    const textarea = (await screen.findByTestId("ticket-drawer-comment")) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "这是尚未发出的拍板意见" } });

    const unload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);
    fireEvent.click(screen.getByTestId("ticket-drawer-close"));
    expect(screen.queryByRole("dialog", { name: "当前有未发送的评论草稿" })).toBeNull();
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));

    // 关闭后再重开同一个工单 → 草稿自动恢复
    rerender(
      <ToastProvider>
        <TooltipProvider>
          <TicketDrawer
            auth={auth}
            ticket={t}
            ticketRef={t.identifier}
            open={false}
            desktop
            agents={[]}
            stages={[]}
            sessionIds={[]}
            onClose={onClose}
            onReconcile={() => {}}
            onTicketUpdated={() => {}}
          />
        </TooltipProvider>
      </ToastProvider>,
    );
    rerender(
      <ToastProvider>
        <TooltipProvider>
          <TicketDrawer
            auth={auth}
            ticket={t}
            ticketRef={t.identifier}
            open
            desktop
            agents={[]}
            stages={[]}
            sessionIds={[]}
            onClose={onClose}
            onReconcile={() => {}}
            onTicketUpdated={() => {}}
          />
        </TooltipProvider>
      </ToastProvider>,
    );

    const restored = (await screen.findByTestId("ticket-drawer-comment")) as HTMLTextAreaElement;
    expect(restored.value).toBe("这是尚未发出的拍板意见");
  });

  test("TicketDrawer 有未保存的任务编辑时，关闭仍需确认", async () => {
    const t = sampleTicket({ id: "t-edit", identifier: "OCV5-89" });
    mockDrawerApis(t);
    const onClose = vi.fn();
    wrap(<TicketDrawer auth={auth} ticket={t} ticketRef={t.identifier} open desktop agents={[]}
      stages={[]} sessionIds={[]} onClose={onClose} onReconcile={() => {}} onTicketUpdated={() => {}} />);
    fireEvent.click(await screen.findByTestId("ticket-drawer-edit"));
    const title = screen.getByLabelText("任务名称");
    fireEvent.change(title, { target: { value: "编辑尚未保存" } });
    fireEvent.click(screen.getByTestId("ticket-drawer-close"));
    const dialog = await screen.findByRole("dialog", { name: "放弃未保存的编辑？" });
    fireEvent.click(within(dialog).getByRole("button", { name: "继续编辑" }));
    expect(onClose).not.toHaveBeenCalled();
    expect(title).toHaveValue("编辑尚未保存");
  });

  test("BoardSettingsPanel 修改护栏设置未保存时关闭弹确认，取消保留抽屉", async () => {
    vi.spyOn(taskboardApi, "getSettings").mockResolvedValue({
      maxConcurrentRuns: 2,
      maxRunsPerDay: 200,
      maxCostPerDayUsd: null,
      quietHoursStart: 23,
      quietHoursEnd: 8,
      circuitBreakerThreshold: 3,
      maxStageLoops: 5,
      maxRunsPerTick: 2,
      patrolPaused: false,
      usage: { runsToday: 1, costTodayUsd: 0, activeRuns: 0 },
    });
    const onOpenChange = vi.fn();

    wrap(<BoardSettingsPanel auth={auth} open onOpenChange={onOpenChange} hideTrigger />);
    const input = await screen.findByTestId("board-settings-maxConcurrentRuns");
    fireEvent.change(input, { target: { value: "5" } });

    fireEvent.click(screen.getByTestId("board-settings-close"));
    const dialog = await screen.findByRole("dialog", { name: "放弃未保存的护栏设置？" });
    expect(onOpenChange).not.toHaveBeenCalledWith(false);

    fireEvent.click(within(dialog).getByRole("button", { name: "放弃并关闭" }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });
});

describe("P0-7 & P1-8 & P1-11 & P1-13: 停止收尾自动流转、卡片异常透传与常驻立即开始", () => {
  test("停止运行中任务返回 stopping 时卡片显示「停止收尾中」并在后续轮询停止完成后自动标记完成", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const running = sampleTicket({
      id: "t-stop",
      identifier: "OCV5-50",
      title: "自动化巡检任务",
      status: "running",
      version: 5,
    });
    vi.spyOn(api, "listCron").mockResolvedValue([]);
    vi.spyOn(api, "listWebhooks").mockResolvedValue([]);
    vi.spyOn(api, "getPluginManagement").mockResolvedValue({ catalog: [], accounts: [] });
    vi.spyOn(taskboardApi, "listProjects").mockResolvedValue([sampleProject()]);
    vi.spyOn(taskboardApi, "listAgents").mockResolvedValue([{ id: "coding-assistant", name: "编码助手" }]);
    vi.spyOn(taskboardApi, "listTickets").mockResolvedValue({ items: [running], total: 1 });
    vi.spyOn(taskboardApi, "getProjectBoard").mockResolvedValue({
      project: sampleProject(),
      pipeline: samplePipeline(),
      ticketType: "feature",
      columns: [{ stage: sampleStage(), tickets: [running] }],
      inbox: [],
      backlog: { tickets: [] },
    });

    const liveRun = sampleRun({ id: "run-live", ticketId: "t-stop", status: "running", settling: true });
    const endedRun = sampleRun({ id: "run-live", ticketId: "t-stop", status: "failed", settling: false });
    vi.spyOn(taskboardApi, "getTicketDetail")
      .mockResolvedValueOnce({ ticket: running, stage: sampleStage(), execution: liveRun })
      .mockResolvedValueOnce({
        ticket: { ...running, status: "blocked", version: 6 },
        stage: sampleStage(),
        execution: endedRun,
      });
    vi.spyOn(taskboardApi, "stopRun").mockResolvedValue({
      ok: true,
      state: "stopping",
      ticket: { ...running, status: "running", version: 6 },
      run: { ...liveRun, stopRequested: true },
    });
    const doneSpy = vi.spyOn(taskboardApi, "done").mockResolvedValue({
      ok: true,
      ticket: { ...running, status: "done", version: 7 },
    });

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

    const card = await screen.findByTestId("ticket-card");
    // P1-8: 运行中卡片展示执行专家与阶段信息
    expect(within(card).getByTestId("ticket-running-meta")).toHaveTextContent("编码助手");
    expect(within(card).getByTestId("ticket-running-meta")).toHaveTextContent("智能处理");

    // 通过 ··· 菜单点标记完成 → 弹确认停止框
    const moreBtn = within(card).getByTestId("ticket-more-actions");
    moreBtn.focus();
    fireEvent.keyDown(moreBtn, { key: "Enter" });
    fireEvent.click(await screen.findByTestId("ticket-done"));
    const dialog = await screen.findByRole("dialog", { name: "任务正在运行中" });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "停止并标记完成" }));
    });

    // 进入 stopping 后卡片展示「停止收尾中 · 完成后自动标记完成」
    expect(await screen.findByTestId("ticket-stopping-hint")).toHaveTextContent("停止收尾中");
    expect(doneSpy).not.toHaveBeenCalled();

    // 2.5s 后轮询检测到已停止，自动调用 done 完成目标流转
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_600);
    });
    await waitFor(() => expect(doneSpy).toHaveBeenCalledWith(auth, "t-stop", 6));
    expect(await screen.findByText("停止完成，已自动标记完成")).toBeInTheDocument();
  });

  test("BoardColumns 透传 latestRunStatus 使「上次执行异常」标识生效，且排队卡片立即开始按钮不再 sm:opacity-0", () => {
    const failedTicket = sampleTicket({ id: "t-fail", status: "ready", title: "重试任务" });
    wrap(
      <BoardColumns
        tickets={[failedTicket]}
        latestRunStatusByTicketId={{ "t-fail": "failed" }}
        agents={[{ id: "coding-assistant", name: "编码助手" }]}
        stages={[sampleStage()]}
      />,
    );
    expect(screen.getByText("上次执行异常")).toBeInTheDocument();
  });
});

describe("P1-14 & P1-15: 费用统计与时间线技术明细分层 + 周报可点击直达任务", () => {
  test("CostStatsView 非开发者模式优先展示执行次数并将 token 折叠进技术明细；TicketTimeline 非开发者模式隐藏 contextSha256", async () => {
    const totals: CostTotals = {
      runCount: 3,
      tokensIn: 5000,
      tokensOut: 1000,
      costUsd: 0.05,
      priced: { runCount: 3, tokensIn: 5000, tokensOut: 1000, costUsd: 0.05 },
      unpriced: emptyCostSlice(),
      unknownRunCount: 0,
      coverage: "full",
    };
    vi.spyOn(taskboardApi, "getCostStats").mockResolvedValue({
      from: "2026-08-12",
      to: "2026-08-18",
      timeZone: "Asia/Shanghai",
      groupBy: "day",
      totals,
      buckets: [],
    });

    wrap(<CostStatsView auth={auth} projectId="p1" />);
    expect(await screen.findByText("共 3 次执行")).toBeInTheDocument();
    const techDetails = screen.getByTestId("cost-coverage-tech-details") as HTMLDetailsElement;
    expect(techDetails.open).toBe(false);

    cleanup();
    wrap(
      <TicketTimeline
        items={[{ kind: "run", createdAt: 1000, run: sampleRun() }]}
        loading={false}
        stageName="智能处理"
        stageById={new Map([["s1", "智能处理"]])}
      />,
    );
    expect(screen.queryByTestId("ticket-run-context")).not.toBeInTheDocument();

    cleanup();
    setDeveloperModeEnabled(true);
    wrap(
      <TicketTimeline
        items={[{ kind: "run", createdAt: 1000, run: sampleRun() }]}
        loading={false}
        stageName="智能处理"
        stageById={new Map([["s1", "智能处理"]])}
      />,
    );
    expect(screen.getByTestId("ticket-run-context")).toHaveTextContent("abcdef123456");
  });

  test("WeeklyReportView 暂缓任务与失败执行条目可点击直达对应任务详情，且状态流转使用白话术语", async () => {
    const report: WeeklyReport = {
      period: {
        week: "2026-W34",
        fromYmd: "2026-08-17",
        toYmd: "2026-08-23",
        fromMs: 1,
        toMs: 2,
        timeZone: "Asia/Shanghai",
      },
      projectId: "p1",
      flow: {
        created: 2,
        completed: 1,
        canceled: 0,
        waitingHuman: 1,
        blockedNow: 1,
        statusTransitions: [{ from: "ready", to: "running", count: 3 }],
      },
      stages: [],
      cost: {
        runCount: 1,
        tokensIn: 100,
        tokensOut: 20,
        costUsd: 0.01,
        priced: { runCount: 1, tokensIn: 100, tokensOut: 20, costUsd: 0.01 },
        unpriced: emptyCostSlice(),
        unknownRunCount: 0,
        coverage: "full",
      },
      blocked: [{ identifier: "OCV5-1", title: "卡住任务", blockedReason: "等待确认" }],
      failedRuns: [
        {
          runId: "r-fail-1",
          identifier: "OCV5-2",
          stageName: "方案分析",
          status: "failed",
          error: "boom",
          createdAt: Date.now(),
        },
      ],
    };
    vi.spyOn(taskboardApi, "getWeeklyReport").mockResolvedValue(report);
    const onOpenTicket = vi.fn();

    wrap(<WeeklyReportView auth={auth} projectId="p1" onOpenTicket={onOpenTicket} />);

    expect(await screen.findByText("排队中 → 运行中")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("weekly-blocked-item-OCV5-1"));
    expect(onOpenTicket).toHaveBeenCalledWith("OCV5-1");

    fireEvent.click(screen.getByTestId("weekly-failed-run-r-fail-1"));
    expect(onOpenTicket).toHaveBeenCalledWith("OCV5-2");
  });
});
