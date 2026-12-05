import { describe, expect, test } from "vitest";
import type { Ticket } from "../../lib/taskboard";
import {
  FOUR_COLUMNS,
  aggregateProjectTickets,
  canDropTicketToColumn,
  filterFourColumnTickets,
  fourColumnStepIndex,
  getColumnTransitionDisabledReason,
  groupTicketsIntoFourColumns,
  humanizeActivityText,
  humanizePriority,
  humanizeTicketStatus,
  isHighPriority,
  isPausedInQueue,
  isWaitingConfirmation,
  mapTicketStatusToColumn,
  planFourColumnTransition,
  resolveWaitingApprovePosition,
  stripMarkdownPreview,
} from "./fourColumnModel";

function makeTicket(over: Partial<Ticket> = {}): Ticket {
  return {
    id: "t1",
    identifier: "TASK-1",
    projectId: "p1",
    type: "feature",
    title: "整理周报",
    body: "## 目标\n- 汇总本周进展",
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
    version: 1,
    blockedReason: null,
    stageLoopCount: 0,
    createdAt: 1000,
    updatedAt: 2000,
    closedAt: null,
    ...over,
  };
}

describe("fourColumnModel", () => {
  test("严格定义 4 列：待开始 / 排队中 / 运行中 / 已完成", () => {
    expect(FOUR_COLUMNS.map((c) => c.id)).toEqual(["todo", "queued", "running", "done"]);
    expect(FOUR_COLUMNS.map((c) => c.title)).toEqual(["待开始", "排队中", "运行中", "已完成"]);
  });

  test("后端 7 种状态无损映射到 4 列 + canceled 折叠收纳", () => {
    expect(mapTicketStatusToColumn("backlog")).toBe("todo");
    expect(mapTicketStatusToColumn("ready")).toBe("queued");
    expect(mapTicketStatusToColumn("blocked")).toBe("queued");
    expect(mapTicketStatusToColumn("running")).toBe("running");
    expect(mapTicketStatusToColumn("waiting_human")).toBe("running");
    expect(mapTicketStatusToColumn("done")).toBe("done");
    expect(mapTicketStatusToColumn("canceled")).toBe("canceled");

    expect(isWaitingConfirmation({ status: "waiting_human" })).toBe(true);
    expect(isWaitingConfirmation({ status: "running" })).toBe(false);
    expect(isPausedInQueue({ status: "blocked" })).toBe(true);
    expect(isPausedInQueue({ status: "ready" })).toBe(false);
  });

  test("aggregateProjectTickets 跨类型聚合去重，保留更高版本并合并 allowedMoves", () => {
    const oldListCopy = makeTicket({ id: "t1", version: 1, status: "ready", type: "bug" });
    const newerBoardCopy = makeTicket({
      id: "t1",
      version: 2,
      status: "running",
      type: "bug",
      allowedMoves: [
        { toStageId: null, action: "return_to_backlog", label: "退回", requiresReason: false, requiresConfirm: false },
      ],
    });
    const spikeTicket = makeTicket({ id: "t2", type: "spike", status: "done", closedAt: 5000 });
    const otherProjectTicket = makeTicket({ id: "t3", projectId: "p2", status: "ready" });

    const aggregated = aggregateProjectTickets({
      tickets: [oldListCopy, otherProjectTicket],
      terminalTickets: [spikeTicket],
      board: {
        project: {
          id: "p1",
          key: "P1",
          name: "主项目",
          description: null,
          workspace: null,
          labels: [],
          archivedAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
        pipeline: {
          id: "pipe1",
          projectId: "p1",
          name: "默认",
          ticketType: "bug",
          isDefault: true,
          createdAt: 1,
          updatedAt: 1,
        },
        ticketType: "bug",
        columns: [{ stage: {} as never, tickets: [newerBoardCopy] }],
        inbox: [],
        backlog: { tickets: [] },
      },
      projectId: "p1",
    });

    expect(aggregated).toHaveLength(2);
    const t1 = aggregated.find((t) => t.id === "t1")!;
    expect(t1.version).toBe(2);
    expect(t1.status).toBe("running");
    expect(t1.allowedMoves).toHaveLength(1);
    expect(aggregated.find((t) => t.id === "t3")).toBeUndefined();
  });

  test("groupTicketsIntoFourColumns 将 waiting_human 置顶于运行中，canceled 独立收纳", () => {
    const tickets = [
      makeTicket({ id: "r1", status: "running", priority: "P0", updatedAt: 3000 }),
      makeTicket({ id: "w1", status: "waiting_human", priority: "P2", updatedAt: 1000 }),
      makeTicket({ id: "b1", status: "blocked", priority: "P0", updatedAt: 4000 }),
      makeTicket({ id: "q1", status: "ready", priority: "P2", updatedAt: 2000 }),
      makeTicket({ id: "t0", status: "backlog", priority: "P1", updatedAt: 1000 }),
      makeTicket({ id: "d1", status: "done", closedAt: 5000 }),
      makeTicket({ id: "c1", status: "canceled", closedAt: 6000 }),
    ];

    const grouped = groupTicketsIntoFourColumns(tickets);
    expect(grouped.columns.todo.map((t) => t.id)).toEqual(["t0"]);
    expect(grouped.columns.queued.map((t) => t.id)).toEqual(["q1", "b1"]);
    expect(grouped.columns.running.map((t) => t.id)).toEqual(["w1", "r1"]);
    expect(grouped.columns.done.map((t) => t.id)).toEqual(["d1"]);
    expect(grouped.canceled.map((t) => t.id)).toEqual(["c1"]);
    expect(grouped.activeCount).toBe(5);
    expect(grouped.waitingCount).toBe(1);
  });

  test("planFourColumnTransition 内部消化 4 列流转计划", () => {
    expect(planFourColumnTransition(makeTicket({ status: "backlog" }), "todo").kind).toBe("noop");
    expect(planFourColumnTransition(makeTicket({ status: "backlog" }), "queued").kind).toBe("approve_to_queue");
    expect(planFourColumnTransition(makeTicket({ status: "backlog" }), "running").kind).toBe("approve_and_start");
    expect(planFourColumnTransition(makeTicket({ status: "backlog" }), "done").kind).toBe("mark_done");

    expect(planFourColumnTransition(makeTicket({ status: "blocked" }), "queued").kind).toBe("noop");
    expect(planFourColumnTransition(makeTicket({ status: "blocked" }), "running").kind).toBe("resume_and_start");
    expect(planFourColumnTransition(makeTicket({ status: "ready" }), "running").kind).toBe("start_now");
    expect(planFourColumnTransition(makeTicket({ status: "ready" }), "todo").kind).toBe("move_to_backlog");

    expect(planFourColumnTransition(makeTicket({ status: "running" }), "queued").kind).toBe("stop_to_queue");
    expect(planFourColumnTransition(makeTicket({ status: "running" }), "done").kind).toBe("mark_done");

    expect(planFourColumnTransition(makeTicket({ status: "done", stageId: "s1" }), "queued")).toEqual({
      kind: "reopen_to_queue",
      toStageId: "s1",
    });
    expect(planFourColumnTransition(makeTicket({ status: "canceled" }), "done").kind).toBe("unsupported");

    expect(canDropTicketToColumn(makeTicket({ status: "backlog" }), "queued")).toBe(true);
    expect(canDropTicketToColumn(makeTicket({ status: "running" }), "queued")).toBe(true);
    expect(canDropTicketToColumn(makeTicket({ status: "done" }), "todo")).toBe(true);
    expect(canDropTicketToColumn(makeTicket({ status: "done" }), "running")).toBe(false);
    expect(canDropTicketToColumn(makeTicket({ status: "canceled" }), "todo")).toBe(true);
    expect(canDropTicketToColumn(makeTicket({ status: "canceled" }), "done")).toBe(false);
    expect(getColumnTransitionDisabledReason(makeTicket({ status: "done" }), "running")).toContain(
      "重新打开",
    );
    expect(getColumnTransitionDisabledReason(makeTicket({ status: "canceled" }), "done")).toContain(
      "已取消",
    );
    expect(getColumnTransitionDisabledReason(makeTicket({ status: "running" }), "queued")).toBeNull();
  });

  test("resolveWaitingApprovePosition 准确区分最终阶段、中间阶段与跨流水线未知位置", () => {
    const stages = [
      { id: "s1", ordinal: 0 },
      { id: "s2", ordinal: 1 },
    ];
    expect(
      resolveWaitingApprovePosition(
        makeTicket({ status: "waiting_human", stageId: "s2", allowedMoves: undefined }),
        stages,
      ),
    ).toBe("last");
    expect(
      resolveWaitingApprovePosition(
        makeTicket({ status: "waiting_human", stageId: "s1", allowedMoves: undefined }),
        stages,
      ),
    ).toBe("middle");
    expect(
      resolveWaitingApprovePosition(
        makeTicket({
          status: "waiting_human",
          stageId: "other-stage",
          allowedMoves: [
            {
              toStageId: "next-stage",
              action: "ack_advance",
              label: "确认过站",
              requiresReason: false,
              requiresConfirm: false,
            },
          ],
        }),
        stages,
      ),
    ).toBe("middle");
    expect(
      resolveWaitingApprovePosition(
        makeTicket({ status: "waiting_human", stageId: "other-stage", allowedMoves: [] }),
        stages,
      ),
    ).toBe("last");
    expect(
      resolveWaitingApprovePosition(
        makeTicket({ status: "waiting_human", stageId: "other-stage", allowedMoves: undefined }),
        stages,
      ),
    ).toBe("unknown");
    expect(
      resolveWaitingApprovePosition(
        makeTicket({ status: "waiting_human", pipelineId: null, stageId: null }),
        stages,
      ),
    ).toBe("last");
  });

  test("白话文案与 Markdown 摘要清理", () => {
    expect(humanizeTicketStatus("backlog")).toBe("待开始");
    expect(humanizeTicketStatus("ready")).toBe("排队中");
    expect(humanizeTicketStatus("blocked")).toBe("暂缓中");
    expect(humanizeTicketStatus("running")).toBe("运行中");
    expect(humanizeTicketStatus("waiting_human")).toBe("等你确认");
    expect(humanizeTicketStatus("done")).toBe("已完成");
    expect(humanizeTicketStatus("canceled")).toBe("已取消");

    expect(humanizePriority("P0")).toBe("紧急");
    expect(humanizePriority("P1")).toBe("高优");
    expect(humanizePriority("P2")).toBe("普通");
    expect(humanizePriority("P3")).toBe("较低");
    expect(isHighPriority("P0")).toBe(true);
    expect(isHighPriority("P1")).toBe(true);
    expect(isHighPriority("P2")).toBe(false);

    expect(fourColumnStepIndex("backlog")).toBe(0);
    expect(fourColumnStepIndex("ready")).toBe(1);
    expect(fourColumnStepIndex("waiting_human")).toBe(2);
    expect(fourColumnStepIndex("done")).toBe(3);
    expect(fourColumnStepIndex("canceled")).toBe(-1);

    expect(stripMarkdownPreview("## 标题\n- **重点** [链接](https://a.b) `code`")).toBe(
      "标题 重点 链接 code",
    );
    expect(humanizeActivityText("user 创建了单据，定时巡检状态：积压 → 待执行")).toBe(
      "user 创建了任务，自动调度状态：待开始 → 排队中",
    );
    expect(filterFourColumnTickets([makeTicket({ title: "季度报告" }), makeTicket({ id: "t2", title: "修复样式" })], "季度")).toHaveLength(1);
  });
});
