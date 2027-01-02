// @vitest-environment jsdom
import type {
  AssistantClusterSnapshot,
  ClusterNode,
  ClusterOutcome,
} from "@openclaude/protocol/browser";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as clusterApi from "../../lib/assistantClusterApi";
import * as assistantMode from "../../lib/assistantMode";
import { createMemoryAuthSession } from "../../lib/authSession";
import * as feature from "../../lib/taskboardFeature";
import { AssistantClusterWorkspace } from "./AssistantClusterWorkspace";

const alert: ClusterOutcome = {
  id: "one",
  version: 1,
  title: "回调未送达",
  topic: "callback",
  summary: "有两条异常回调",
  nextStep: "核对下游回执",
  state: "open",
  kind: "alert",
  ownerNodeId: "qa",
  nodeIds: ["qa", "rd"],
  latestNodeId: "rd",
  latestRunId: "test-run",
  firstAt: 10,
  updatedAt: 20,
  count: 3,
  merged: 1,
  history: [{ at: 10, label: "值守发现异常", nodeId: "qa" }],
};

function node(id: string, name: string): ClusterNode {
  return {
    id,
    name,
    role: name,
    icon: "radar",
    isHub: false,
    targetAgentId: "main",
    modelTier: "fast",
    duty: "值守",
    memory: "",
    x: 0,
    y: 0,
    status: "sleep",
    scheduleMode: "manual",
    intervalHours: 24,
    nextRunAt: null,
    wakesToday: 0,
    maxWakesPerDay: 10,
    activeJobId: null,
    liveBubble: null,
    lastSummary: null,
    lastRunAt: null,
    approval: null,
    logs: [],
    createdAt: 1,
    updatedAt: 2,
  };
}

function snapshot(
  item: ClusterOutcome,
  extra: Partial<AssistantClusterSnapshot> = {},
): AssistantClusterSnapshot {
  return {
    ok: true,
    revision: item.version,
    updatedAt: item.updatedAt,
    nodes: [node("qa", "质量总监"), node("rd", "研发主管")],
    edges: [],
    recentEvents: [],
    templates: [],
    stats: {
      activeCount: 0,
      sleepingCount: 2,
      pausedCount: 0,
      approvalCount: 0,
      wakesToday: 0,
      dailyBudgetCap: 20,
    },
    outcomes: [item],
    outcomeBoardAvailable: true,
    ...extra,
  };
}

function setup(data: AssistantClusterSnapshot) {
  const auth = createMemoryAuthSession(() => {}, "outcome-owner");
  const load = vi.spyOn(clusterApi, "fetchClusterSnapshot").mockResolvedValue(data);
  const save = vi.spyOn(clusterApi, "updateClusterOutcome");
  const mark = vi
    .spyOn(assistantMode, "markAssistantInboxRead")
    .mockResolvedValue({ ok: true, markedCount: 1 });
  const wake = vi.spyOn(clusterApi, "wakeClusterNode");
  const view = render(<AssistantClusterWorkspace auth={auth} />);
  return { auth, load, save, mark, wake, view };
}

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  vi.spyOn(feature, "isTaskboardEnabled").mockReturnValue(true);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function open() {
  const board = within(await screen.findByRole("region", { name: "行动清单" }));
  fireEvent.click(board.getByRole("button", { name: /回调未送达/ }));
  return within(await screen.findByRole("dialog"));
}

it("概览按事件而非报告展示，支持展开更多和查看已销项；查看不是已读或批准", async () => {
  const { mark, save, wake } = setup(
    snapshot(alert, {
      outcomes: [
        alert,
        ...["二", "三", "四"].map((id) => ({ ...alert, id, title: `事项${id}` })),
        { ...alert, id: "old", state: "closed", title: "往期事项", evidence: "回执齐全" },
      ],
      outcomeStats: { open: 4, following: 0, verify: 0, closed: 1, reports: 15, merged: 5 },
      receipts: [
        {
          id: 1,
          nodeId: "rd",
          createdAt: 30,
          directRunId: "test-run",
          directJobId: "direct-1",
          quiet: true,
          state: "pending",
          readAt: null,
          deliveredAt: null,
        },
      ],
    }),
  );
  const board = within(await screen.findByRole("region", { name: "行动清单" }));
  expect(board.getByText(/15 条报告.*4 件未完成.*1 件已销项/)).toBeVisible();
  expect(board.queryByText("事项四")).toBeNull();
  fireEvent.click(board.getByRole("button", { name: "查看全部 4 件" }));
  expect(board.getByText("事项四")).toBeVisible();
  const detail = await open();
  expect(detail.getByText(/核对下游回执/)).toBeVisible();
  fireEvent.click(detail.getByText(/跟进记录/));
  expect(detail.getByText("值守发现异常")).toBeVisible();
  expect(mark).not.toHaveBeenCalled();
  fireEvent.click(detail.getByText("此条标为已读"));
  await waitFor(() => expect(mark).toHaveBeenCalledWith(expect.anything(), { jobId: "direct-1" }));
  fireEvent.click(detail.getByLabelText("关闭"));
  fireEvent.change(board.getByLabelText("按事件状态筛选"), { target: { value: "closed" } });
  expect(board.getByText("往期事项")).toBeVisible();
  expect(board.queryByText("回调未送达")).toBeNull();
  expect(save).not.toHaveBeenCalled();
  expect(wake).not.toHaveBeenCalled();
});

it("切换责任岗、标复验、凭证销项、重开均使用当前版本，绝不唤醒真实岗位", async () => {
  const { auth, save, wake } = setup(snapshot(alert));
  const evidence = "回调已逐条验收";
  const following: ClusterOutcome = { ...alert, ownerNodeId: "rd", version: 2, state: "following" };
  const verify: ClusterOutcome = { ...following, version: 3, state: "verify" };
  const closed: ClusterOutcome = { ...verify, version: 4, state: "closed", evidence };
  save
    .mockResolvedValueOnce({ ok: true, snapshot: snapshot(following) })
    .mockResolvedValueOnce({ ok: true, snapshot: snapshot(verify) })
    .mockResolvedValueOnce({ ok: true, snapshot: snapshot(closed) })
    .mockResolvedValueOnce({ ok: true, snapshot: snapshot({ ...alert, version: 5 }) });
  const detail = await open();
  fireEvent.change(detail.getByLabelText("责任岗位"), { target: { value: "rd" } });
  fireEvent.click(detail.getByRole("button", { name: "更新责任岗" }));
  await waitFor(() => expect(detail.queryByText("更新责任岗")).toBeNull());
  fireEvent.click(detail.getByRole("button", { name: "标记待复验" }));
  const proof = await detail.findByLabelText("复验依据");
  fireEvent.change(proof, { target: { value: "   " } });
  const close = detail.getByRole("button", { name: "确认复验通过并销项" });
  expect(close).toBeDisabled();
  fireEvent.change(proof, { target: { value: `  ${evidence}  ` } });
  fireEvent.click(close);
  const reopen = await detail.findByText("重新打开");
  expect(detail.getByText(evidence)).toBeVisible();
  fireEvent.click(reopen);
  expect(await detail.findByText("开始跟进")).toBeEnabled();
  expect(save.mock.calls).toEqual([
    [auth, { id: "one", expectedVersion: 1, action: "follow", ownerNodeId: "rd" }],
    [auth, { id: "one", expectedVersion: 2, action: "verify" }],
    [auth, { id: "one", expectedVersion: 3, action: "close", evidence }],
    [auth, { id: "one", expectedVersion: 4, action: "reopen" }],
  ]);
  expect(wake).not.toHaveBeenCalled();
});

it("版本冲突仅刷新一次，不自动重试，不把任务待确认当完成", async () => {
  const { load, save } = setup(snapshot(alert));
  const detail = await open();
  const ticket = { identifier: "QA-4", status: "waiting_human", title: "修复回调" };
  load.mockResolvedValue(snapshot({ ...alert, ticket, version: 2, state: "following" }));
  save.mockRejectedValueOnce(
    Object.assign(new Error("conflict"), { code: "CLUSTER_OUTCOME_CONFLICT" }),
  );
  fireEvent.click(detail.getByRole("button", { name: "开始跟进" }));
  expect(await detail.findByText(/事件已有更新/)).toBeVisible();
  expect(await detail.findByText("待确认")).toBeVisible();
  expect(detail.getByRole("link", { name: "QA-4" })).toHaveAttribute("href", "/board?ticket=QA-4");
  expect(detail.queryByLabelText("复验依据")).toBeNull();
  expect(detail.queryByText("标记待复验")).toBeNull();
  expect(load).toHaveBeenCalledTimes(2);
  expect(save).toHaveBeenCalledOnce();
});

it("关联真实任务后仍需凭证销项；解除只移除关联", async () => {
  const { auth, save } = setup(snapshot(alert));
  save
    .mockResolvedValueOnce({
      ok: true,
      snapshot: snapshot({
        ...alert,
        version: 2,
        state: "verify",
        ticket: { identifier: "QA-17", status: "done", title: "修复回调" },
      }),
    })
    .mockResolvedValueOnce({ ok: true, snapshot: snapshot({ ...alert, version: 3 }) });
  const detail = await open();
  fireEvent.click(detail.getByText("关联已有任务"));
  fireEvent.change(detail.getByLabelText("任务编号"), { target: { value: "QA-17" } });
  fireEvent.click(detail.getByText("确认关联"));
  expect(await detail.findByText("已完成")).toBeVisible();
  expect(detail.getByText("确认复验通过并销项")).toBeDisabled();
  fireEvent.click(detail.getByText("解除关联"));
  expect(save).toHaveBeenCalledOnce();
  fireEvent.click(detail.getByText("确认解除"));
  expect(await detail.findByText("关联已有任务")).toBeVisible();
  expect(save.mock.calls).toEqual([
    [auth, { id: "one", expectedVersion: 1, action: "link", identifier: "QA-17" }],
    [auth, { id: "one", expectedVersion: 2, action: "unlink" }],
  ]);
});

it("看板不可用不显示立项或绑定，保留本地跟进和来源入口", async () => {
  const { save } = setup(snapshot(alert, { outcomeBoardAvailable: false }));
  vi.spyOn(clusterApi, "fetchClusterNodeRuns").mockResolvedValue({
    ok: true,
    nodeId: "rd",
    runs: [],
  });
  const detail = await open();
  expect(detail.getByText("当前环境无法关联看板")).toBeVisible();
  expect(detail.queryByText("创建任务")).toBeNull();
  expect(detail.queryByText("关联已有任务")).toBeNull();
  expect(detail.getByText("开始跟进")).toBeEnabled();
  fireEvent.click(detail.getByText("查看来源岗位 · 研发主管"));
  expect(await screen.findByTestId("cluster-inspector")).toHaveTextContent("研发主管");
  expect(save).not.toHaveBeenCalled();
});

it("销项时收到并发更新保留复验草稿，须重新核对后才能提交", async () => {
  const item: ClusterOutcome = { ...alert, state: "verify" };
  const { auth, load, save } = setup(snapshot(item));
  const detail = await open();
  const evidence = "四个回调均收到";
  load.mockResolvedValue(snapshot({ ...item, version: 2, summary: "已补发两条" }));
  save
    .mockRejectedValueOnce(
      Object.assign(new Error("conflict"), { code: "CLUSTER_OUTCOME_CONFLICT" }),
    )
    .mockResolvedValueOnce({
      ok: true,
      snapshot: snapshot({ ...item, version: 3, state: "closed", evidence }),
    });
  fireEvent.change(detail.getByLabelText("复验依据"), { target: { value: evidence } });
  fireEvent.click(detail.getByText("确认复验通过并销项"));
  expect(await detail.findByText("已补发两条")).toBeVisible();
  expect(detail.getByLabelText("复验依据")).toHaveValue(evidence);
  expect(detail.getByText("确认复验通过并销项")).toBeDisabled();
  expect(save).toHaveBeenCalledOnce();
  fireEvent.click(detail.getByText("已核对最新记录"));
  fireEvent.click(detail.getByText("确认复验通过并销项"));
  expect(await detail.findByText("重新打开")).toBeVisible();
  expect(save).toHaveBeenLastCalledWith(auth, {
    id: "one",
    expectedVersion: 2,
    action: "close",
    evidence,
  });
});
