// @vitest-environment jsdom
import {
  CLUSTER_DEFAULT_TEMPLATES,
  CLUSTER_HUB_NODE_ID,
  type AssistantClusterSnapshot,
  type ClusterEdge,
  type ClusterNode,
  type ClusterNodeRunDetail,
  type ClusterNodeRunSummary,
  type ClusterNodeWebhookInfo,
} from "@openclaude/protocol/browser";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UseChatSocket } from "../../hooks/useChatSocket";
import * as clusterApi from "../../lib/assistantClusterApi";
import * as assistantMode from "../../lib/assistantMode";
import { emitAssistantInflightPush } from "../../lib/assistantPush";
import { createMemoryAuthSession } from "../../lib/authSession";
import type { ChatMessage } from "../../lib/chat/model";
import type { PublicModel } from "../../lib/types";
import { ClusterDirectNotice } from "../chat/ClusterDirectNotice";
import { AssistantClusterWorkspace } from "./AssistantClusterWorkspace";
import {
  NODE_CARD_HEIGHT,
  NODE_CARD_WIDTH,
  chooseEdgeLabelCenter,
  computeEdgeCurve,
  computeEdgeLabelLayouts,
  computeFitTransform,
  computeParticleCapsuleAlpha,
  evalCubic,
  evalCubicTangent,
  hitTestEdge,
  rectEdgePoint,
  rectsOverlap,
} from "./clusterGeometry";
import { readableSummary, recentCoverageGap } from "./clusterCoverage";
import { findHitEdgeAtWorld } from "./useClusterCanvas";

function makeNode(overrides: Partial<ClusterNode> & { id: string; name: string }): ClusterNode {
  const now = 1_750_000_000_000;
  return {
    role: "常驻岗位",
    icon: "radar",
    isHub: false,
    targetAgentId: "research-assistant",
    modelTier: "fast",
    duty: "巡检并汇报高价值变化，无变化仅回复 HEARTBEAT_OK。",
    memory: "",
    x: 120,
    y: 120,
    status: "sleep",
    scheduleMode: "manual",
    intervalHours: 24,
    nextRunAt: null,
    wakesToday: 2,
    maxWakesPerDay: 20,
    activeJobId: null,
    liveBubble: null,
    lastSummary: null,
    lastRunAt: null,
    approval: null,
    logs: [],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeEdge(
  overrides: Partial<ClusterEdge> & { id: string; fromNodeId: string; toNodeId: string },
): ClusterEdge {
  const now = 1_750_000_000_000;
  return {
    label: "高价值信号",
    trigger: "non_silent",
    cooldownMinutes: 10,
    maxHops: 4,
    lastFiredAt: null,
    history: [],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeHubOnlySnapshot(): AssistantClusterSnapshot {
  const hub = makeNode({
    id: CLUSTER_HUB_NODE_ID,
    name: "个人助理",
    role: "总控 · 编排与汇总",
    icon: "hub",
    isHub: true,
    modelTier: "balanced",
    x: 282,
    y: 170,
    wakesToday: 1,
  });
  return {
    ok: true,
    revision: 1,
    nodes: [hub],
    edges: [],
    recentEvents: [],
    templates: CLUSTER_DEFAULT_TEMPLATES,
    stats: {
      activeCount: 0,
      sleepingCount: 1,
      pausedCount: 0,
      approvalCount: 0,
      wakesToday: 1,
      dailyBudgetCap: 20,
    },
    updatedAt: 1_750_000_000_000,
  };
}

function makePopulatedSnapshot(): AssistantClusterSnapshot {
  const hub = makeNode({
    id: CLUSTER_HUB_NODE_ID,
    name: "个人助理",
    role: "总控 · 编排与汇总",
    icon: "hub",
    isHub: true,
    modelTier: "balanced",
    x: 420,
    y: 180,
    status: "sleep",
    wakesToday: 3,
  });
  const radar = makeNode({
    id: "n-radar",
    name: "论文雷达",
    role: "科研 · 新论文扫描",
    icon: "radar",
    modelTier: "fast",
    x: 60,
    y: 120,
    status: "running",
    liveBubble: "正在扫描 arXiv 最新多模态论文…",
    wakesToday: 4,
    maxWakesPerDay: 20,
  });
  const steward = makeNode({
    id: "n-steward",
    name: "日程与账单管家",
    role: "事务 · 高危审批守门",
    icon: "shield",
    modelTier: "fast",
    x: 60,
    y: 300,
    status: "approval",
    wakesToday: 2,
    maxWakesPerDay: 20,
    approval: {
      confirmationId: "conf-99",
      title: "外发周报邮件给外部客户",
      reason: "涉及外部收件人，需要你确认后放行",
      kind: "risk",
      expiresAt: 1_750_003_600_000,
    },
  });
  const e1 = makeEdge({
    id: "e-1",
    fromNodeId: "n-radar",
    toNodeId: CLUSTER_HUB_NODE_ID,
    label: "高价值论文线索",
  });
  return {
    ok: true,
    revision: 5,
    nodes: [hub, radar, steward],
    edges: [e1],
    recentEvents: [],
    templates: CLUSTER_DEFAULT_TEMPLATES,
    stats: {
      activeCount: 1,
      sleepingCount: 1,
      pausedCount: 0,
      approvalCount: 1,
      wakesToday: 9,
      dailyBudgetCap: 60,
    },
    updatedAt: 1_750_000_001_000,
  };
}

describe("clusterGeometry 纯几何数学", () => {
  it("rectEdgePoint 精确计算四向与对角矩形边界交点", () => {
    const rect = { x: 100, y: 100, width: 200, height: 100 }; // center=(200,150), hw=100, hh=50
    const right = rectEdgePoint(rect, { x: 500, y: 150 }, 0);
    expect(right.x).toBeCloseTo(300, 4);
    expect(right.y).toBeCloseTo(150, 4);

    const top = rectEdgePoint(rect, { x: 200, y: -100 }, 4);
    expect(top.x).toBeCloseTo(200, 4);
    expect(top.y).toBeCloseTo(96, 4);

    // Target equals center -> falls back to right edge cleanly without NaN
    const degenerate = rectEdgePoint(rect, { x: 200, y: 150 }, 0);
    expect(degenerate.x).toBeCloseTo(300, 4);
    expect(degenerate.y).toBeCloseTo(150, 4);
  });

  it("computeEdgeCurve 为双向边生成互不重叠的对称贝塞尔曲线", () => {
    const a = { x: 0, y: 0, width: NODE_CARD_WIDTH, height: NODE_CARD_HEIGHT };
    const b = { x: 420, y: 0, width: NODE_CARD_WIDTH, height: NODE_CARD_HEIGHT };
    const forward = computeEdgeCurve(a, b, { bidirectionalOffset: 24 });
    const backward = computeEdgeCurve(b, a, { bidirectionalOffset: 24 });

    // Opposing directions with same +24 perpendicular offset bow to opposite sides of the chord.
    expect(Math.abs(forward.mid.y - backward.mid.y)).toBeGreaterThan(20);
    expect(evalCubic(forward, 0)).toEqual(forward.p0);
    expect(evalCubic(forward, 1)).toEqual(forward.p3);
    const tangent = evalCubicTangent(forward, 0.5);
    expect(tangent.x).toBeGreaterThan(0);
  });

  it("hitTestEdge 精准区分曲线附近与远离曲线的点击", () => {
    const a = { x: 0, y: 0, width: NODE_CARD_WIDTH, height: NODE_CARD_HEIGHT };
    const b = { x: 440, y: 120, width: NODE_CARD_WIDTH, height: NODE_CARD_HEIGHT };
    const curve = computeEdgeCurve(a, b);
    expect(hitTestEdge(curve, curve.mid, 10)).toBe(true);
    expect(hitTestEdge(curve, { x: curve.mid.x, y: curve.mid.y + 80 }, 10)).toBe(false);
  });

  it("computeFitTransform 合理居中并缩放节点群，空列表不崩溃", () => {
    const empty = computeFitTransform([], { width: 1000, height: 600 });
    expect(empty.scale).toBe(1);
    expect(empty.x).toBe(500);
    expect(empty.y).toBe(300);

    const rects = [
      { x: 0, y: 0, width: 224, height: 114 },
      { x: 800, y: 500, width: 224, height: 114 },
    ];
    const fit = computeFitTransform(rects, { width: 1000, height: 700 });
    expect(fit.scale).toBeGreaterThanOrEqual(0.45);
    expect(fit.scale).toBeLessThanOrEqual(1.1);
    // Content center (512, 307) maps to viewport center (500, 350).
    expect(512 * fit.scale + fit.x).toBeCloseTo(500, 3);
    expect(307 * fit.scale + fit.y).toBeCloseTo(350, 3);
  });

  it("chooseEdgeLabelCenter 自动错开交叉边标签且避让节点卡片", () => {
    const left = { x: 0, y: 200, width: NODE_CARD_WIDTH, height: NODE_CARD_HEIGHT };
    const right = { x: 520, y: 200, width: NODE_CARD_WIDTH, height: NODE_CARD_HEIGHT };
    const top = { x: 260, y: 0, width: NODE_CARD_WIDTH, height: NODE_CARD_HEIGHT };
    const bottom = { x: 260, y: 400, width: NODE_CARD_WIDTH, height: NODE_CARD_HEIGHT };
    const horiz = computeEdgeCurve(left, right);
    const vert = computeEdgeCurve(bottom, top);
    const obstacles = [left, right, top, bottom];

    const first = chooseEdgeLabelCenter(horiz, 88, 20, [], obstacles);
    const second = chooseEdgeLabelCenter(vert, 88, 20, [first.rect], obstacles);
    expect(rectsOverlap(first.rect, second.rect, 2)).toBe(false);
    for (const obs of obstacles) {
      expect(rectsOverlap(second.rect, obs, 2)).toBe(false);
    }
  });

  it("computeParticleCapsuleAlpha 在起终点自动渐隐防止被节点卡片裁切", () => {
    expect(computeParticleCapsuleAlpha(0.1)).toBe(0);
    expect(computeParticleCapsuleAlpha(0.5)).toBe(1);
    expect(computeParticleCapsuleAlpha(0.85)).toBe(0);
    expect(computeParticleCapsuleAlpha(0.22)).toBeGreaterThan(0);
    expect(computeParticleCapsuleAlpha(0.22)).toBeLessThan(1);
    expect(computeParticleCapsuleAlpha(0.73)).toBeGreaterThan(0);
    expect(computeParticleCapsuleAlpha(0.73)).toBeLessThan(1);
  });

  it("computeEdgeLabelLayouts 与 findHitEdgeAtWorld 精准命中偏移后的边标签胶囊且避让卡片", () => {
    const hub = makeNode({ id: CLUSTER_HUB_NODE_ID, name: "个人助理", isHub: true, x: 320, y: 200 });
    const brief = makeNode({ id: "n-brief", name: "简报主笔", x: 600, y: 60 });
    const watch = makeNode({ id: "n-watch", name: "代码守夜人", x: 600, y: 340 });
    const eBrief = makeEdge({
      id: "e-brief",
      fromNodeId: CLUSTER_HUB_NODE_ID,
      toNodeId: "n-brief",
      label: "极简早报推送",
    });
    const eWatch = makeEdge({
      id: "e-watch",
      fromNodeId: "n-watch",
      toNodeId: CLUSTER_HUB_NODE_ID,
      label: "构建异常告警",
    });
    const snap: AssistantClusterSnapshot = {
      ...makeHubOnlySnapshot(),
      nodes: [hub, brief, watch],
      edges: [eBrief, eWatch],
    };
    const obstacles = snap.nodes.map((n) => ({
      x: n.x,
      y: n.y,
      width: NODE_CARD_WIDTH,
      height: NODE_CARD_HEIGHT,
    }));
    const curves = new Map([
      ["e-brief", computeEdgeCurve(obstacles[0], obstacles[1])],
      ["e-watch", computeEdgeCurve(obstacles[2], obstacles[0])],
    ]);
    const layouts = computeEdgeLabelLayouts(snap.edges, curves, obstacles);
    expect(layouts).toHaveLength(2);
    for (const layout of layouts) {
      for (const obs of obstacles) {
        expect(rectsOverlap(layout.rect, obs, 2)).toBe(false);
      }
      // Clicking the label pill center (even if offset from curve) hits its edge.
      expect(findHitEdgeAtWorld(snap, {}, layout.center, 1)).toBe(layout.edgeId);
      // Clicking near the left edge of the label pill still hits the edge.
      expect(
        findHitEdgeAtWorld(snap, {}, { x: layout.rect.x + 3, y: layout.center.y }, 1),
      ).toBe(layout.edgeId);
    }
  });
});

function createMockClusterChat() {
  const messagesBySess = new Map<string, ChatMessage[]>();
  const sendingBySess = new Map<string, boolean>();
  const listeners = new Set<() => void>();
  let liveVer = 0;

  const notify = () => {
    liveVer += 1;
    chat.version = liveVer;
    for (const fn of listeners) fn();
  };

  const ensureSession = vi.fn((id: string) => {
    if (!messagesBySess.has(id)) messagesBySess.set(id, []);
  });
  const send = vi.fn((p: { sessId: string; text: string; displayText?: string }) => {
    const list = messagesBySess.get(p.sessId) ?? [];
    messagesBySess.set(p.sessId, [
      ...list,
      { id: `u-${liveVer + 1}`, role: "user", text: p.displayText ?? p.text, ts: Date.now() },
    ]);
    sendingBySess.set(p.sessId, true);
    notify();
    return Promise.resolve(true);
  });
  const stop = vi.fn((sessId: string) => {
    sendingBySess.set(sessId, false);
    notify();
  });

  const chat = {
    status: "connected",
    provisioning: false,
    browserOnline: true,
    version: 0,
    subscribeLive: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getLiveVersion: () => liveVer,
    getMessages: (id?: string) => (id ? (messagesBySess.get(id) ?? []) : []),
    getSession: () => undefined,
    isSending: (id?: string) => Boolean(id && sendingBySess.get(id)),
    getTransientNotice: () => null,
    ensureSession,
    send,
    stop,
    respondPermission: vi.fn(),
    retryMessage: vi.fn(),
  } as unknown as UseChatSocket;

  return {
    chat,
    ensureSession,
    send,
    stop,
    pushMessage(sessId: string, msg: ChatMessage, sending?: boolean) {
      messagesBySess.set(sessId, [...(messagesBySess.get(sessId) ?? []), msg]);
      if (sending !== undefined) sendingBySess.set(sessId, sending);
      notify();
    },
    setSending(sessId: string, sending: boolean) {
      sendingBySess.set(sessId, sending);
      notify();
    },
  };
}

describe("AssistantClusterWorkspace 常驻集群画布工作台", () => {
  beforeEach(() => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    vi.spyOn(clusterApi, "fetchClusterNodeRuns").mockResolvedValue({
      ok: true,
      nodeId: "",
      runs: [],
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("招募值守时只在请求协调时接力，普通模板直报，无额外唤醒", async () => {
    const auth = createMemoryAuthSession(() => {}, "tok-recruit");
    const snapshot = makeHubOnlySnapshot();
    vi.spyOn(clusterApi,"fetchClusterSnapshot").mockResolvedValue(snapshot);
    const create = vi.spyOn(clusterApi,"createClusterNode").mockResolvedValue({ok:true,snapshot});
    const wake = vi.spyOn(clusterApi,"wakeClusterNode");
    render(<AssistantClusterWorkspace auth={auth} />);
    fireEvent.click(await screen.findByRole("button",{name:"添加首个岗位"}));
    fireEvent.click(await screen.findByRole("button",{name:/平台告警值守/}));
    await waitFor(()=>expect(create).toHaveBeenCalledWith(auth,expect.objectContaining({
      reportMode:"escalate",scheduleMode:"manual",connectToNodeId:"hub",templateKey:"alert-watch",
    })));
    await waitFor(()=>expect(screen.queryByTestId("cluster-create-modal")).toBeNull());
    fireEvent.click(screen.getByTestId("cluster-create-node-btn"));
    fireEvent.click(await screen.findByRole("button",{name:/论文雷达/}));
    await waitFor(()=>expect(create).toHaveBeenCalledTimes(2));
    expect(create.mock.calls[1]?.[1].reportMode).toBe("direct");
    expect(create.mock.calls[1]?.[1].connectToNodeId).toBeUndefined();
    expect(wake).not.toHaveBeenCalled();
  });

  it("岗位直聊只唤醒目标；模式切换不删除连线，台账可查直报和读状态", async () => {
    const auth=createMemoryAuthSession(()=>{},"tok-worker");
    const sample=makePopulatedSnapshot();
    const s:AssistantClusterSnapshot={...sample,
      nodes:sample.nodes.map(n=>n.id==="n-radar"?{...n,status:"sleep",reportMode:"escalate",liveBubble:null}:n),
      reports:[{id:10,nodeId:"n-radar",runId:"r1",kind:"alert",topic:"api-1",text:"演示异常",route:"inbox",at:123456}],
      receipts:[{id:11,nodeId:"n-radar",createdAt:123456,state:"pending",readAt:null,deliveredAt:null,
        directJobId:"cluster-notify-n-radar-direct_01",quiet:true}]};
    vi.spyOn(clusterApi,"fetchClusterSnapshot").mockResolvedValue(s);
    const mark=vi.spyOn(assistantMode,"markAssistantInboxRead").mockResolvedValue({ok:true,markedCount:1});
    const wake=vi.spyOn(clusterApi,"wakeClusterNode").mockResolvedValue({ok:true,snapshot:s});
    const patch=vi.spyOn(clusterApi,"patchClusterNode").mockResolvedValue({ok:true,snapshot:s});
    const unlink=vi.spyOn(clusterApi,"deleteClusterEdge");
    render(<AssistantClusterWorkspace auth={auth}/>);
    fireEvent.click(await screen.findByTestId("cluster-view-journal"));
    expect(screen.getByText("演示异常")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button",{name:"标为已读"}));
    await waitFor(()=>expect(mark).toHaveBeenCalledWith(auth,{jobId:"cluster-notify-n-radar-direct_01"}));
    fireEvent.click(screen.getByText("演示异常"));
    const side=within(await screen.findByTestId("cluster-inspector"));
    expect(side.getByRole("button",{name:"异常升级"})).toHaveAttribute("aria-pressed","true");
    fireEvent.click(side.getByRole("button",{name:"抄送知会"}));
    await waitFor(()=>expect(patch).toHaveBeenCalledWith(auth,"n-radar",{reportMode:"copy"}));
    expect(unlink).not.toHaveBeenCalled();
    fireEvent.click(side.getByText(/直接对话与台账/));
    fireEvent.change(side.getByLabelText("直接向岗位提问"),{target:{value:"上次结果？"}});
    fireEvent.click(side.getByRole("button",{name:"发送给岗位"}));
    await waitFor(()=>expect(wake).toHaveBeenCalledWith(auth,"n-radar",{prompt:"上次结果？",reason:"岗位直接对话",conversation:true}));
    expect(wake).toHaveBeenCalledTimes(1);
  });

  it("只有站内直报推送才触发提醒，收起或查看不会自动批准或标读", () => {
    const onOpen=vi.fn();
    const mark=vi.spyOn(assistantMode,"markAssistantInboxRead");
    render(<ClusterDirectNotice onOpen={onOpen}/>);
    const push=(jobId:string)=>act(()=>emitAssistantInflightPush({type:"sys.assistant_inflight",updatedAt:123,reason:"cluster",jobId}));
    push("job-123");
    expect(screen.queryByRole("status")).toBeNull();
    push("cluster-notify-node-a-direct_0102");
    expect(screen.getByRole("status")).not.toHaveTextContent("node-a");
    fireEvent.click(screen.getByText("查看集群"));
    expect(onOpen).toHaveBeenCalledOnce();
    expect(mark).not.toHaveBeenCalled();
  });

  it("概览默认展示限额与受阻交接，重试失败保留旧数据并明确提示", async () => {
    const s = makePopulatedSnapshot();
    const auth = createMemoryAuthSession(() => {}, "tok-home");
    vi.spyOn(clusterApi, "fetchClusterSnapshot").mockResolvedValueOnce({
      ...s, nodes:s.nodes.map(n=>n.id === "n-radar" ? {...n,status:"sleep",scheduleMode:"interval",intervalHours:1, wakesToday:20} : n),
      edges:s.edges.map(e=>({...e,history:[{id:"blocked",at:1,text:"交接",blockedReason:"个人助理正忙"}]})),
    }).mockRejectedValueOnce(new Error("offline")).mockResolvedValue(s);
    render(<AssistantClusterWorkspace auth={auth} />);
    const row = await screen.findByTestId("cluster-duty-n-radar");
    expect(row).toHaveTextContent("今日已达限");
    expect(screen.getAllByText(/个人助理正忙/).length).toBeGreaterThan(0);
    expect(screen.queryByTestId("cluster-canvas-viewport")).toBeNull();
    fireEvent.click(screen.getByRole("button",{name:"刷新状态"}));
    expect(await screen.findByRole("alert")).toHaveTextContent("同步失败");
    expect(row).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button",{name:"重试"}));
    await waitFor(()=>expect(screen.queryByRole("alert")).toBeNull());
    fireEvent.click(screen.getByTestId("cluster-view-approval"));
    expect(screen.getByTestId("cluster-duty-n-steward")).toBeInTheDocument();
    expect(screen.queryByTestId("cluster-duty-n-radar")).toBeNull();
  });

  it("上次静默不代表此后有覆盖：概览与岗位都标注跳过时间，日志可筛出第 8 条以后的漏检", async () => {
    const auth = createMemoryAuthSession(() => {}, "tok-gap");
    const snapshot = makePopulatedSnapshot();
    const last = new Date(2026, 11, 31, 19, 5).getTime();
    const skipped = [23, 22, 21, 20].map(hour => ({
      kind: "system" as const, id: String(hour), at: new Date(2026, 11, 31, hour).getTime(),
      text: "论文雷达：今日唤醒已达上限 (20/20)，跳过定时巡检",
    }));
    const node = makeNode({
      id: "n-radar", name: "论文雷达", lastRunAt: last, lastSummary: "HEARTBEAT_OK（无实质变化）",
      scheduleMode: "interval", intervalHours: 1, wakesToday: 20,
      logs: [
        ...Array.from({ length: 8 }, (_, i) => ({
          id: "log-" + i, at: last + 15_000_000 - i, kind: "system" as const, text: "其他记录",
        })),
        ...skipped, { id: "last", kind: "silent", at: last, text: "HEARTBEAT_OK" },
      ],
    });
    vi.spyOn(clusterApi, "fetchClusterSnapshot").mockResolvedValue({
      ...snapshot, nodes: snapshot.nodes.map(n => n.id === node.id ? node : n),
    });
    render(<AssistantClusterWorkspace auth={auth} />);
    const row = await screen.findByTestId("cluster-duty-n-radar");
    expect(row).toHaveTextContent("次数用尽，记录到 4 轮漏检，结果未知");
    expect(row).toHaveTextContent(/20:00 至 .*23:00/);
    expect(row).toHaveTextContent("上次执行无新变化");
    expect(row).not.toHaveTextContent("本次检查无新变化");
    fireEvent.click(row);
    const inspector = within(await screen.findByTestId("cluster-inspector"));
    expect(inspector.getByTestId("cluster-node-last-summary")).toHaveTextContent("4 轮漏检");
    fireEvent.click(inspector.getByRole("button", { name: "只看失败与漏检" }));
    expect(inspector.getAllByText(/跳过定时巡检/)).toHaveLength(4);
    expect(inspector.queryByText("其他记录")).toBeNull();
  });

  it("只计算本轮之后的调度记录，不靠次数推断；聚合漏检不重复计数，不吞混合告警", () => {
    const grouped = "值守：此前 3 轮错过计划时间，跳过定时巡检";
    const node = makeNode({ id: "n", name: "值守", lastRunAt: 1000, logs: [
      { id: "new", kind: "system", at: 2000, text: grouped },
      { id: "old", kind: "system", at: 500, text: grouped },
      { id: "quoted", kind: "done", at: 1500, text: grouped },
    ] });
    expect(recentCoverageGap(node)?.message).toContain("3 轮漏检");
    expect(recentCoverageGap({ ...node, lastRunAt: 3000, wakesToday: 20 })).toBeNull();
    const mixed = "上次 HEARTBEAT_OK，本次接口超时";
    expect(readableSummary(mixed)).toBe(mixed);
  });

  it("失败后留在收件箱不等于主动静默；后来成功不能覆盖未读失败", async () => {
    const auth = createMemoryAuthSession(() => {}, "tok-failed");
    const receipt = { nodeId: "n-radar", createdAt: 10, readAt: null, deliveredAt: null, quiet: true };
    vi.spyOn(clusterApi, "fetchClusterSnapshot").mockResolvedValue({
      ...makePopulatedSnapshot(), receipts: [
        { ...receipt, id: 4, state: "delivered", quiet: false, deliveredAt: 20 },
        { ...receipt, id: 3, state: "pending", deliveryFailed: true },
        { ...receipt, id: 2, state: "read", readAt: 18, deliveryFailed: true },
        { ...receipt, id: 1, state: "pending" },
      ],
    });
    render(<AssistantClusterWorkspace auth={auth} />);
    const row = await screen.findByTestId("cluster-duty-n-radar");
    expect(row).toHaveTextContent("最近通知 · 已投递主会话");
    expect(row).toHaveTextContent("1 条投递失败，待查看收件箱");
    fireEvent.click(screen.getByTestId("cluster-view-activity"));
    fireEvent.click(screen.getByRole("button", { name: "只看异常与待处理" }));
    fireEvent.click(screen.getByText(/主会话通知/));
    expect(screen.getByText(/投递失败 · 请查看收件箱/)).toBeVisible();
    expect(screen.getByText(/投递失败 · 收件箱已读/)).toBeVisible();
    expect(screen.getAllByText(/静默待查看/)).toHaveLength(1);
    expect(screen.queryByText(/已投递主会话/)).toBeNull();
  });

  it("从概览设置固定时刻，先提示次数缺口，不自动增加上限；通知只显示收件箱回执", async () => {
    const auth = createMemoryAuthSession(() => {}, "tok-schedule");
    const sample = makePopulatedSnapshot();
    const s: AssistantClusterSnapshot = {
      ...sample, receipts:[{id:1, nodeId:"n-radar", state:"delivered", createdAt:100, deliveredAt:200, readAt:null, quiet:false}],
      nodes: sample.nodes.map(n => n.id === "n-radar" ? {...n,status:"sleep",liveBubble:null} : n),
    };
    vi.spyOn(clusterApi,"fetchClusterSnapshot").mockResolvedValue(s);
    const patch = vi.spyOn(clusterApi,"patchClusterNode").mockResolvedValue({ok:true,snapshot:s});
    render(<AssistantClusterWorkspace auth={auth} />);
    fireEvent.click(await screen.findByTestId("cluster-duty-n-radar"));
    const inspector = await screen.findByTestId("cluster-inspector");
    fireEvent.click(within(inspector).getByRole("button",{name:"每 1h"}));
    expect(inspector).toHaveTextContent("至少差 4 次");
    expect(patch).not.toHaveBeenCalled();
    fireEvent.change(within(inspector).getByLabelText(/开始时间/),{target:{value:"08:00"}});
    fireEvent.click(within(inspector).getByRole("button",{name:"启用定时巡检"}));
    await waitFor(() => expect(patch).toHaveBeenCalledWith(auth, "n-radar", {
      scheduleMode:"interval",intervalHours:1,scheduleAnchor:expect.any(Number),
    }));
    fireEvent.click(screen.getByTestId("cluster-view-activity"));
    expect(screen.getByText(/主会话通知/)).toBeInTheDocument();
    expect(screen.getByText(/论文雷达 · 已投递/)).toBeInTheDocument();
  });

  it("空画布彻底移除原型冗余，展示 3 条示例芯片且点击仅填入输入框", async () => {
    const auth = createMemoryAuthSession(() => {}, "tok-1");
    const fetchMock = vi
      .spyOn(clusterApi, "fetchClusterSnapshot")
      .mockResolvedValue(makeHubOnlySnapshot());
    const cmdMock = vi.spyOn(clusterApi, "sendClusterCommand");

    render(<AssistantClusterWorkspace auth={auth} />);
    fireEvent.click(await screen.findByTestId("cluster-view-canvas"));

    expect(await screen.findByTestId("cluster-node-hub")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Prototype clutter completely removed.
    expect(screen.queryByTestId("cluster-demo-flow-btn")).toBeNull();
    expect(screen.queryByTestId("cluster-seed-starter-btn")).toBeNull();
    expect(screen.queryByTestId("cluster-empty-guide")).toBeNull();
    expect(screen.queryByText("演示流光")).toBeNull();
    expect(screen.queryByText("招「论文雷达」连给研判员")).toBeNull();

    // 3 empty-canvas example chips click to fill input without auto-submitting.
    const promptsBar = screen.getByTestId("cluster-empty-prompts");
    const exampleBtn = within(promptsBar).getByRole("button", {
      name: "帮我搭一个线上告警值守小组",
    });
    expect(
      within(promptsBar).getByRole("button", { name: "每天早上汇总我关注领域的重点动态" }),
    ).toBeInTheDocument();
    expect(
      within(promptsBar).getByRole("button", { name: "结合我的日常工作，规划一套常驻团队" }),
    ).toBeInTheDocument();

    fireEvent.click(exampleBtn);
    expect(screen.getByTestId("cluster-command-input")).toHaveValue(
      "帮我搭一个线上告警值守小组",
    );
    expect(cmdMock).not.toHaveBeenCalled();
  });

  it("新建节点弹窗与顶栏全员暂停/恢复一键切换正常工作", async () => {
    const auth = createMemoryAuthSession(() => {}, "tok-2");
    const populated = makePopulatedSnapshot();
    const pausedSnapshot: AssistantClusterSnapshot = {
      ...populated,
      revision: populated.revision + 1,
      nodes: populated.nodes.map((n) => (n.isHub ? n : { ...n, status: "paused", pauseSource: "group" })),
    };
    const resumedSnapshot: AssistantClusterSnapshot = {
      ...populated,
      revision: populated.revision + 2,
      nodes: populated.nodes.map((n) => (n.isHub ? n : { ...n, status: "sleep" })),
    };
    vi.spyOn(clusterApi, "fetchClusterSnapshot").mockResolvedValue(populated);
    const cmdMock = vi
      .spyOn(clusterApi, "sendClusterCommand")
      .mockResolvedValueOnce({ ok: true, reply: "已暂停 2 个常驻岗位", snapshot: pausedSnapshot })
      .mockResolvedValueOnce({ ok: true, reply: "已恢复 2 个常驻岗位", snapshot: resumedSnapshot });
    const createdNode = makeNode({ id: "n-custom", name: "竞品哨兵", modelTier: "balanced" });
    const createMock = vi.spyOn(clusterApi, "createClusterNode").mockResolvedValue({
      ok: true,
      createdNodeId: "n-custom",
      snapshot: { ...resumedSnapshot, revision: resumedSnapshot.revision + 1, nodes: [...resumedSnapshot.nodes, createdNode] },
    });

    render(<AssistantClusterWorkspace auth={auth} />);
    fireEvent.click(await screen.findByTestId("cluster-view-canvas"));
    await screen.findByTestId("cluster-node-n-radar");

    // Top bar toggle pause-all -> resume-all.
    const toggleBtn = screen.getByTestId("cluster-toggle-pause-all-btn");
    expect(toggleBtn).toHaveTextContent("暂停后续唤醒");
    fireEvent.click(toggleBtn);
    await waitFor(() => {
      expect(cmdMock).toHaveBeenCalledWith(auth, { text: "全员暂停" });
    });
    await waitFor(() => {
      expect(screen.getByTestId("cluster-toggle-pause-all-btn")).toHaveTextContent("恢复批量暂停");
    });

    fireEvent.click(screen.getByTestId("cluster-toggle-pause-all-btn"));
    await waitFor(() => {
      expect(cmdMock).toHaveBeenCalledWith(auth, { text: "全员恢复" });
    });
    await waitFor(() => {
      expect(screen.getByTestId("cluster-toggle-pause-all-btn")).toHaveTextContent("暂停后续唤醒");
    });

    // Open create modal and submit custom node.
    fireEvent.click(screen.getByTestId("cluster-create-node-btn"));
    const modal = await screen.findByTestId("cluster-create-modal");
    expect(within(modal).getByText("代码守夜人")).toBeInTheDocument();
    fireEvent.change(within(modal).getByLabelText("节点名称 *"), { target: { value: "竞品哨兵" } });
    fireEvent.click(within(modal).getByRole("button", { name: "创建节点" }));
    await waitFor(() => {
      expect(createMock).toHaveBeenCalledWith(auth, expect.objectContaining({ name: "竞品哨兵" }));
    });
    expect(await screen.findByTestId("cluster-node-n-custom")).toBeInTheDocument();
  });

  it("接入主聊天室 chat 后支持选中节点上下文 chip、流式发送/停止与折叠展开个人助理面板", async () => {
    const auth = createMemoryAuthSession(() => {}, "tok-copilot");
    const populated = makePopulatedSnapshot();
    vi.spyOn(clusterApi, "fetchClusterSnapshot").mockResolvedValue(populated);
    const primaryMock = vi
      .spyOn(assistantMode, "ensureAssistantPrimarySession")
      .mockResolvedValue({
        ok: true,
        sessionId: "web-assistant-42",
        agentId: "main",
        title: "个人助理",
        mode: "assistant_orchestrator",
        created: false,
      });
    const mockChat = createMockClusterChat();

    render(
      <AssistantClusterWorkspace
        auth={auth}
        chat={mockChat.chat}
        modelId="claude-sonnet"
      />,
    );
    fireEvent.click(await screen.findByTestId("cluster-view-canvas"));
    const radarCard = await screen.findByTestId("cluster-node-n-radar");

    // Assistant panel collapsed by default.
    expect(screen.queryByTestId("cluster-assistant-panel")).toBeNull();

    // Selecting a node shows selection context chip above input; clear button works.
    fireEvent.click(within(radarCard).getByRole("button", { name: "论文雷达" }));
    expect(await screen.findByTestId("cluster-selection-chip")).toHaveTextContent("已选中：论文雷达");
    fireEvent.click(screen.getByTestId("cluster-selection-chip-clear"));
    expect(screen.queryByTestId("cluster-selection-chip")).toBeNull();

    // Re-select radar node and send a real message to personal assistant.
    fireEvent.click(within(radarCard).getByRole("button", { name: "论文雷达" }));
    expect(await screen.findByTestId("cluster-selection-chip")).toHaveTextContent("已选中：论文雷达");

    fireEvent.change(screen.getByTestId("cluster-command-input"), {
      target: { value: "把巡检周期改成每 6 小时" },
    });
    fireEvent.submit(screen.getByTestId("cluster-command-form"));

    await waitFor(() => {
      expect(primaryMock).toHaveBeenCalledWith(auth);
      expect(mockChat.ensureSession).toHaveBeenCalledWith("web-assistant-42", "main", "个人助理");
      expect(mockChat.send).toHaveBeenCalledWith(
        expect.objectContaining({
          sessId: "web-assistant-42",
          agentId: "main",
          text: "[常驻集群画布 · 当前选中节点「论文雷达」(id=n-radar)]\n把巡检周期改成每 6 小时",
          displayText: "把巡检周期改成每 6 小时",
          model: "claude-sonnet",
        }),
      );
    });

    // Panel auto-expanded and send button switched to stop button while streaming.
    expect(await screen.findByTestId("cluster-assistant-panel")).toBeInTheDocument();
    expect(screen.getByTestId("cluster-command-stop-btn")).toBeInTheDocument();

    // Emit active cluster tool message, collapse panel -> 1-line status pill appears with tool label.
    act(() => {
      mockChat.pushMessage(
        "web-assistant-42",
        {
          id: "t-1",
          role: "tool",
          text: "",
          toolName: "mcp__openclaude-memory__assistant_cluster_mutate",
          inputJson: {},
          _completed: false,
          ts: Date.now(),
        },
        true,
      );
    });
    fireEvent.click(screen.getByTestId("cluster-assistant-collapse-btn"));
    expect(screen.queryByTestId("cluster-assistant-panel")).toBeNull();
    expect(await screen.findByTestId("cluster-assistant-status-pill")).toHaveTextContent("调整集群编排");

    // Click stop button -> calls chat.stop(sessionId).
    fireEvent.click(screen.getByTestId("cluster-command-stop-btn"));
    expect(mockChat.stop).toHaveBeenCalledWith("web-assistant-42");

    // Assistant reply completes -> expand via status pill & toggle via top bar button.
    act(() => {
      mockChat.pushMessage(
        "web-assistant-42",
        { id: "a-1", role: "assistant", text: "已将论文雷达调整为每 6 小时巡检一次。", ts: Date.now() },
        false,
      );
    });
    fireEvent.click(screen.getByTestId("cluster-assistant-expand-btn"));
    const panel = await screen.findByTestId("cluster-assistant-panel");
    expect(panel).toHaveTextContent("已将论文雷达调整为每 6 小时巡检一次。");

    fireEvent.click(screen.getByTestId("cluster-assistant-toggle-btn"));
    expect(screen.queryByTestId("cluster-assistant-panel")).toBeNull();
  });

  it("点击节点打开检查器，支持改模型档位、Steer 纠偏、移入回收站与原位恢复，且总控不可删", async () => {
    const auth = createMemoryAuthSession(() => {}, "tok-3");
    const base = makePopulatedSnapshot();
    const populated: AssistantClusterSnapshot = { ...base, nodes: base.nodes.map(n => n.id === "n-radar" ? {...n, status:"sleep"} : n) };
    vi.spyOn(clusterApi, "fetchClusterSnapshot").mockResolvedValue(populated);

    const patchMock = vi.spyOn(clusterApi, "patchClusterNode").mockResolvedValue({
      ok: true,
      snapshot: {
        ...populated,
        nodes: populated.nodes.map((n) =>
          n.id === "n-radar" ? { ...n, modelTier: "heavy" } : n,
        ),
      },
    });
    // 请求已发出不等于检查器已经解除忙态。显式控制回执，覆盖两种按钮状态。
    let finishSteer!: () => void;
    const steerPending = new Promise<void>((resolve) => {
      finishSteer = resolve;
    });
    const steerMock = vi.spyOn(clusterApi, "steerClusterNode").mockImplementation(async () => {
      await steerPending;
      return { ok: true as const, snapshot: populated };
    });
    const deleteMock = vi.spyOn(clusterApi, "deleteClusterNode").mockResolvedValue({
      ok: true,
      snapshot: {
        ...populated,
        nodes: populated.nodes.filter((n) => n.id !== "n-radar"),
      },
    });
    const recreateMock = vi.spyOn(clusterApi, "createClusterNode").mockResolvedValue({
      ok: true,
      createdNodeId: "n-radar-restored",
      snapshot: populated,
    });

    render(<AssistantClusterWorkspace auth={auth} />);
    fireEvent.click(await screen.findByTestId("cluster-view-canvas"));
    const radarCard = await screen.findByTestId("cluster-node-n-radar");

    // Select hub first -> must not show delete button.
    const hubCard = screen.getByTestId("cluster-node-hub");
    fireEvent.click(within(hubCard).getByRole("button", { name: "个人助理" }));
    const hubInspector = await screen.findByTestId("cluster-inspector");
    expect(within(hubInspector).queryByRole("button", { name: "移入回收站" })).toBeNull();

    // Select radar node -> change tier, steer, delete, then undo.
    fireEvent.click(within(radarCard).getByRole("button", { name: "论文雷达" }));
    const inspector = await screen.findByTestId("cluster-inspector");

    fireEvent.click(within(inspector).getByRole("button", { name: /强推理/ }));
    await waitFor(() => {
      expect(patchMock).toHaveBeenCalledWith(auth, "n-radar", { modelTier: "heavy" });
      expect(within(inspector).getByRole("button", { name: /强推理/ })).toHaveAttribute("aria-pressed", "true");
    });

    fireEvent.change(within(inspector).getByLabelText("原地插话纠偏（Steer）"), {
      target: { value: "只看评测类论文" },
    });
    fireEvent.click(within(inspector).getByRole("button", { name: "发送纠偏" }));
    await waitFor(() => {
      expect(steerMock).toHaveBeenCalledWith(auth, "n-radar", { message: "只看评测类论文" });
    });

    const deleteButton = () => within(inspector).getByRole("button", { name: "移入回收站" });
    expect(deleteButton()).toBeDisabled();
    fireEvent.click(deleteButton());
    expect(deleteMock).not.toHaveBeenCalled();
    await act(async () => {
      finishSteer();
    });
    expect(within(inspector).getByLabelText("原地插话纠偏（Steer）")).toHaveValue("");
    expect(deleteButton()).toBeEnabled();
    patchMock.mockResolvedValueOnce({ok:true,snapshot:{
      ...populated, nodes:populated.nodes.filter(n=>n.id !== "n-radar"),
      archivedNodes:[{id:"n-radar", name:"论文雷达"}],
    }});
    fireEvent.click(deleteButton());
    expect(deleteMock).not.toHaveBeenCalled();
    const confirm = await screen.findByRole("dialog");
    fireEvent.click(within(confirm).getByRole("button",{name:"移入回收站"}));
    const undo = await screen.findByRole("button", {name:"撤销移除"});
    expect(patchMock).toHaveBeenCalledWith(auth,"n-radar",{archived:true});
    fireEvent.click(undo);
    await waitFor(() => expect(patchMock).toHaveBeenCalledWith(auth,"n-radar",{archived:false}));
    expect(recreateMock).not.toHaveBeenCalled();
    expect(deleteMock).not.toHaveBeenCalled();
  });

  it("内联待拍板审批放行、自然语言指挥栏与 WS cluster 推送联动", async () => {
    const auth = createMemoryAuthSession(() => {}, "tok-4");
    const populated = makePopulatedSnapshot();
    const fetchMock = vi
      .spyOn(clusterApi, "fetchClusterSnapshot")
      .mockResolvedValue(populated);
    const resolveMock = vi.spyOn(clusterApi, "resolveClusterConfirmation").mockResolvedValue({
      ok: true,
      confirmationId: "conf-99",
      status: "confirmed",
    } as never);
    const cmdMock = vi.spyOn(clusterApi, "sendClusterCommand").mockResolvedValue({
      ok: true,
      reply: "已招入「论文雷达」并连接到深度研判员",
      snapshot: populated,
    });

    render(<AssistantClusterWorkspace auth={auth} />);
    fireEvent.click(await screen.findByTestId("cluster-view-canvas"));
    const approvalBar = await screen.findByTestId("cluster-node-approval-n-steward");

    expect(within(approvalBar).queryByRole("button", { name: "批准放行" })).toBeNull();
    fireEvent.click(approvalBar);
    expect(resolveMock).not.toHaveBeenCalled();
    const details = await screen.findByTestId("cluster-inspector");
    expect(details).toHaveTextContent("外发周报邮件给外部客户");
    fireEvent.click(within(details).getByRole("button", { name: "批准放行" }));
    await waitFor(() => {
      expect(resolveMock).toHaveBeenCalledWith(auth, "conf-99", "confirm");
    });
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    // Natural language command bar sends command & shows hub reply bubble.
    fireEvent.change(screen.getByTestId("cluster-command-input"), {
      target: { value: "招一个「论文雷达」连给「深度研判员」" },
    });
    fireEvent.submit(screen.getByTestId("cluster-command-form"));
    await waitFor(() => {
      expect(cmdMock).toHaveBeenCalledWith(auth, {
        text: "招一个「论文雷达」连给「深度研判员」",
      });
    });
    expect(await screen.findByTestId("cluster-node-bubble-hub")).toHaveTextContent(
      "已招入「论文雷达」并连接到深度研判员",
    );

    // WS cluster push refreshes snapshot automatically (debounced 180ms).
    emitAssistantInflightPush({
      type: "sys.assistant_inflight",
      reason: "cluster",
      updatedAt: Date.now(),
    });
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });
  });

  it("点击边标签/连线打开 Edge Inspector，支持编辑文案、触发条件与护栏参数", async () => {
    const auth = createMemoryAuthSession(() => {}, "tok-5");
    const populated = makePopulatedSnapshot();
    vi.spyOn(clusterApi, "fetchClusterSnapshot").mockResolvedValue(populated);
    const patchEdgeMock = vi.spyOn(clusterApi, "patchClusterEdge").mockImplementation(
      async (_auth, edgeId, patch) => ({
        ok: true,
        snapshot: {
          ...populated,
          revision: populated.revision + 1,
          edges: populated.edges.map((e) => (e.id === edgeId ? { ...e, ...patch } : e)),
        },
      }),
    );

    render(<AssistantClusterWorkspace auth={auth} />);
    fireEvent.click(await screen.findByTestId("cluster-view-canvas"));
    await screen.findByTestId("cluster-node-n-radar");

    const viewport = screen.getByTestId("cluster-canvas-viewport");
    vi.spyOn(viewport, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 1200,
      bottom: 760,
      width: 1200,
      height: 760,
      toJSON: () => ({}),
    });

    // Trigger fit view with known rect so world->screen mapping is deterministic,
    // then compute the screen point of edge e-1's label center and click it.
    fireEvent.click(screen.getByTestId("cluster-fit-view-btn"));
    const rects = populated.nodes.map((n) => ({
      x: n.x,
      y: n.y,
      width: NODE_CARD_WIDTH,
      height: n.approval ? NODE_CARD_HEIGHT + 62 : NODE_CARD_HEIGHT,
    }));
    const fit = computeFitTransform(rects, { width: 1200, height: 760 }, {
      padding: 112,
      minScale: 0.45,
      maxScale: 1.05,
    });
    const curve = computeEdgeCurve(rects[1], rects[0]);
    const [layout] = computeEdgeLabelLayouts(
      populated.edges,
      new Map([["e-1", curve]]),
      rects,
    );
    const clickX = layout.center.x * fit.scale + fit.x;
    const clickY = layout.center.y * fit.scale + fit.y;

    fireEvent.pointerDown(viewport, { button: 0, clientX: clickX, clientY: clickY });
    fireEvent.pointerUp(window, { button: 0, clientX: clickX, clientY: clickY });

    const edgeInspector = await screen.findByTestId("cluster-inspector");
    expect(edgeInspector).toHaveAttribute("aria-label", "连线检查器");

    // Toggle trigger condition.
    fireEvent.click(within(edgeInspector).getByRole("button", { name: /每次均触发/ }));
    await waitFor(() => {
      expect(patchEdgeMock).toHaveBeenCalledWith(auth, "e-1", { trigger: "always" });
    });

    // Edit label, cooldown, maxHops and save.
    fireEvent.change(within(edgeInspector).getByLabelText("连线文案"), {
      target: { value: "精筛论文摘要" },
    });
    fireEvent.click(within(edgeInspector).getByRole("button", { name: "增加最小冷却期" }));
    fireEvent.click(within(edgeInspector).getByTestId("cluster-edge-save-btn"));
    await waitFor(() => {
      expect(patchEdgeMock).toHaveBeenCalledWith(auth, "e-1", {
        label: "精筛论文摘要",
        cooldownMinutes: 15,
        maxHops: 4,
      });
    });
    expect(await screen.findByTestId("cluster-toast")).toHaveTextContent("连线设置已保存");
  });

  it("Node Inspector 展示最近摘要、下次巡检、多项待拍板计数，并支持编辑名称/角色/记忆与唤醒待拍板反馈", async () => {
    const auth = createMemoryAuthSession(() => {}, "tok-6");
    const base = makePopulatedSnapshot();
    const enriched: AssistantClusterSnapshot = {
      ...base,
      nodes: base.nodes.map((n) =>
        n.id === "n-steward"
          ? {
              ...n,
              scheduleMode: "interval",
              intervalHours: 6,
              nextRunAt: 1_750_005_000_000,
              lastRunAt: 1_750_000_500_000,
              lastSummary: "已完成本周账单核对，发现 2 笔高额调用待确认。",
              memory: "每周五下午汇总一次外部账单",
              pendingApprovalCount: 3,
            }
          : n,
      ),
    };
    // 发出请求不代表保存完成。逐次放行回执，验证忙态和下一步操作之间的边界。
    let saved = enriched;
    let finishPatch!: () => void;
    const fetchMock = vi.spyOn(clusterApi, "fetchClusterSnapshot").mockImplementation(async () => saved);
    const patchMock = vi.spyOn(clusterApi, "patchClusterNode").mockImplementation(
      async (_auth, nodeId, patch) => {
        await new Promise<void>((resolve) => {
          finishPatch = resolve;
        });
        saved = {
          ...saved,
          revision: saved.revision + 1,
          nodes: saved.nodes.map((n) => (n.id === nodeId ? { ...n, ...patch } : n)),
        };
        return { ok: true as const, snapshot: saved };
      },
    );
    const wakeMock = vi.spyOn(clusterApi, "wakeClusterNode").mockImplementation(async () => ({
      ok: true,
      approvalPending: true,
      confirmationId: "conf-wake-1",
      snapshot: saved,
    }));

    render(<AssistantClusterWorkspace auth={auth} />);
    fireEvent.click(await screen.findByTestId("cluster-view-canvas"));
    const stewardCard = await screen.findByTestId("cluster-node-n-steward");
    fireEvent.click(within(stewardCard).getByRole("button", { name: "日程与账单管家" }));

    const inspector = await screen.findByTestId("cluster-inspector");
    expect(within(inspector).getByTestId("cluster-node-last-summary")).toHaveTextContent(
      "已完成本周账单核对",
    );
    expect(within(inspector).getByTestId("cluster-node-next-run")).toHaveTextContent("下次巡检");
    expect(within(inspector).getByTestId("cluster-pending-approval-count")).toHaveTextContent(
      "还有 2 项待拍板",
    );

    // Inline edit name & role.
    fireEvent.click(within(inspector).getByRole("button", { name: "编辑名称与角色" }));
    fireEvent.change(within(inspector).getByLabelText("节点名称"), {
      target: { value: "财务与合规管家" },
    });
    fireEvent.change(within(inspector).getByLabelText("角色副标题"), {
      target: { value: "财务 · 预算与审批守门" },
    });
    fireEvent.click(within(inspector).getByRole("button", { name: "保存名称与角色" }));
    await waitFor(() => {
      expect(patchMock).toHaveBeenCalledWith(auth, "n-steward", {
        name: "财务与合规管家",
        role: "财务 · 预算与审批守门",
      });
    });

    const editMemory = () => within(inspector).getByRole("button", { name: "编辑记忆" });
    expect(editMemory()).toBeDisabled();
    await act(async () => {
      finishPatch();
    });
    expect(within(inspector).getByRole("heading", { name: "财务与合规管家" })).toBeInTheDocument();
    expect(inspector).toHaveTextContent("财务 · 预算与审批守门");
    expect(editMemory()).toBeEnabled();

    // Edit memory.
    fireEvent.click(editMemory());
    fireEvent.change(within(inspector).getByLabelText("岗位记忆"), {
      target: { value: "仅提醒超过 50 元的异常支出" },
    });
    fireEvent.click(within(inspector).getByRole("button", { name: "保存记忆" }));
    await waitFor(() => {
      expect(patchMock).toHaveBeenCalledWith(auth, "n-steward", {
        memory: "仅提醒超过 50 元的异常支出",
      });
    });

    const wake = () => within(inspector).getByRole("button", { name: "立即唤醒" });
    expect(wake()).toBeDisabled();
    await act(async () => {
      finishPatch();
    });
    expect(within(inspector).getByText("仅提醒超过 50 元的异常支出")).toBeInTheDocument();
    expect(wake()).toBeDisabled();
    expect(wakeMock).not.toHaveBeenCalled();
    saved = { ...saved, revision: saved.revision+1, nodes: saved.nodes.map(n => n.id === "n-steward" ?
      {...n, status:"sleep", approval:null, pendingApprovalCount:0} : n) };
    fireEvent.click(screen.getByRole("button", {name:"刷新状态"}));
    await waitFor(() => expect(wake()).toBeEnabled());
    fireEvent.click(wake());
    await waitFor(() => {
      expect(wakeMock).toHaveBeenCalledWith(auth, "n-steward", { reason: "manual_wake" });
      expect(screen.getByTestId("cluster-toast")).toHaveTextContent("拍板");
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });
  });

  it("快捷键 Esc / Delete、一键整理排版与 revision 单调守卫正常工作", async () => {
    const auth = createMemoryAuthSession(() => {}, "tok-7");
    const rev10: AssistantClusterSnapshot = { ...makePopulatedSnapshot(), revision: 10 };
    const staleRev6: AssistantClusterSnapshot = {
      ...makeHubOnlySnapshot(),
      revision: 6,
    };
    const fetchMock = vi
      .spyOn(clusterApi, "fetchClusterSnapshot")
      .mockResolvedValueOnce(rev10)
      .mockResolvedValueOnce(staleRev6);
    const relayoutMock = vi.spyOn(clusterApi, "relayoutCluster").mockResolvedValue({
      ok: true,
      snapshot: { ...rev10, revision: 11 },
    });
    const deleteMock = vi.spyOn(clusterApi, "deleteClusterNode").mockResolvedValue({
      ok: true,
      snapshot: {
        ...rev10,
        revision: 12,
        nodes: rev10.nodes.filter((n) => n.id !== "n-radar"),
      },
    });

    render(<AssistantClusterWorkspace auth={auth} />);
    fireEvent.click(await screen.findByTestId("cluster-view-canvas"));
    const radarCard = await screen.findByTestId("cluster-node-n-radar");

    // Open modal -> Esc closes modal.
    fireEvent.click(screen.getByTestId("cluster-create-node-btn"));
    expect(await screen.findByTestId("cluster-create-modal")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByTestId("cluster-create-modal")).toBeNull();
    });

    // Open inspector -> Esc closes inspector.
    fireEvent.click(within(radarCard).getByRole("button", { name: "论文雷达" }));
    expect(await screen.findByTestId("cluster-inspector")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByTestId("cluster-inspector")).toBeNull();
    });

    // Relayout button calls relayoutCluster.
    fireEvent.click(screen.getByTestId("cluster-relayout-btn"));
    await waitFor(() => {
      expect(relayoutMock).toHaveBeenCalledWith(auth);
    });
    expect(await screen.findByTestId("cluster-toast")).toHaveTextContent("整理推荐排版");

    // Monotonic revision guard: stale revision=6 from refresh must NOT overwrite rev=11.
    fireEvent.click(screen.getByRole("button", { name: "刷新状态" }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
    expect(screen.getByTestId("cluster-node-n-radar")).toBeInTheDocument();

    // Selection alone never grants a global destructive shortcut.
    fireEvent.click(within(radarCard).getByRole("button", { name: "论文雷达" }));
    await screen.findByTestId("cluster-inspector");
    fireEvent.keyDown(window, { key: "Delete" });
    fireEvent.keyDown(window, { key: "Backspace" });
    expect(deleteMock).not.toHaveBeenCalled();
    expect(screen.getByTestId("cluster-inspector")).toBeInTheDocument();
  });

  it("节点检查器与新建弹窗支持指定具体模型、恢复自动映射，且卡片徽标展示紧凑短名", async () => {
    const auth = createMemoryAuthSession(() => {}, "tok-model");
    const models: PublicModel[] = [
      { id: "claude-opus-4-6", display_name: "Claude Opus 4.6", cost_x: 3.5 },
      { id: "antigravity-gemini-4-neon", display_name: "Gemini 4 Neon", cost_x: 1.0 },
      { id: "broken-pro", display_name: "Broken Pro", degraded: true },
    ];
    let current = makePopulatedSnapshot();
    current = {
      ...current,
      nodes: current.nodes.map((n) =>
        n.id === "n-steward" ? { ...n, model: "custom-unlisted-model" } : n,
      ),
    };
    vi.spyOn(clusterApi, "fetchClusterSnapshot").mockImplementation(async () => current);
    const patchMock = vi.spyOn(clusterApi, "patchClusterNode").mockImplementation(
      async (_auth, nodeId, patch) => {
        current = {
          ...current,
          revision: current.revision + 1,
          nodes: current.nodes.map((n) => (n.id === nodeId ? { ...n, ...patch } : n)),
        };
        return { ok: true as const, snapshot: current };
      },
    );
    const createMock = vi.spyOn(clusterApi, "createClusterNode").mockImplementation(
      async (_auth, req) => {
        const added = makeNode({
          id: "n-pinned",
          name: req.name,
          modelTier: req.modelTier ?? "fast",
          model: req.model ?? null,
        });
        current = {
          ...current,
          revision: current.revision + 1,
          nodes: [...current.nodes, added],
        };
        return { ok: true as const, createdNodeId: added.id, snapshot: current };
      },
    );

    render(<AssistantClusterWorkspace auth={auth} models={models} />);
    fireEvent.click(await screen.findByTestId("cluster-view-canvas"));
    const radarCard = await screen.findByTestId("cluster-node-n-radar");
    expect(screen.getByTestId("cluster-node-model-badge-n-radar")).toHaveTextContent("快模");

    // Unlisted node.model is still preserved as selected option in inspector.
    const stewardCard = screen.getByTestId("cluster-node-n-steward");
    fireEvent.click(within(stewardCard).getByRole("button", { name: "日程与账单管家" }));
    const stewardInspector = await screen.findByTestId("cluster-inspector");
    const stewardSelect = within(stewardInspector).getByLabelText("指定具体模型") as HTMLSelectElement;
    expect(stewardSelect.value).toBe("custom-unlisted-model");

    // Open inspector -> degraded model option disabled; select concrete model -> updates badge.
    fireEvent.click(within(radarCard).getByRole("button", { name: "论文雷达" }));
    const inspector = await screen.findByTestId("cluster-inspector");
    const select = within(inspector).getByLabelText("指定具体模型") as HTMLSelectElement;
    const degradedOpt = Array.from(select.options).find((o) => o.value === "broken-pro");
    expect(degradedOpt).toBeDisabled();
    expect(degradedOpt?.textContent).toContain("(暂不可用)");

    fireEvent.change(select, { target: { value: "antigravity-gemini-4-neon" } });
    await waitFor(() => {
      expect(patchMock).toHaveBeenCalledWith(auth, "n-radar", {
        model: "antigravity-gemini-4-neon",
      });
    });

    // Card badge strips antigravity- prefix and keeps full id in title; pinned banner + reset button shown.
    await waitFor(() => {
      const badge = screen.getByTestId("cluster-node-model-badge-n-radar");
      expect(badge).toHaveTextContent("gemini-4-neon");
      expect(badge).toHaveAttribute("title", "antigravity-gemini-4-neon");
    });
    expect(within(inspector).getByTestId("cluster-node-model-pinned")).toHaveTextContent(
      "Gemini 4 Neon",
    );

    // Click reset to auto -> patches { model: null } and restores tier badge.
    fireEvent.click(within(inspector).getByTestId("cluster-node-model-reset-btn"));
    await waitFor(() => {
      expect(patchMock).toHaveBeenCalledWith(auth, "n-radar", { model: null });
      expect(screen.getByTestId("cluster-node-model-badge-n-radar")).toHaveTextContent("快模");
    });

    // Create modal -> pick concrete model and submit.
    fireEvent.click(screen.getByTestId("cluster-create-node-btn"));
    const modal = await screen.findByTestId("cluster-create-modal");
    fireEvent.change(within(modal).getByLabelText("节点名称 *"), { target: { value: "架构审查官" } });
    fireEvent.change(within(modal).getByLabelText("指定具体模型"), {
      target: { value: "claude-opus-4-6" },
    });
    fireEvent.click(within(modal).getByRole("button", { name: "创建节点" }));
    await waitFor(() => {
      expect(createMock).toHaveBeenCalledWith(
        auth,
        expect.objectContaining({ name: "架构审查官", model: "claude-opus-4-6" }),
      );
    });
    expect(await screen.findByTestId("cluster-node-model-badge-n-pinned")).toHaveTextContent(
      "claude-opus-4-6",
    );
  });

  it("Webhook 面板支持开启展示 URL 与一次性密钥、复制、测试触发、轮换密钥、直连模式提示与关闭删除", async () => {
    const auth = createMemoryAuthSession(() => {}, "tok-webhook");
    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: writeTextMock },
      configurable: true,
    });

    let current = makePopulatedSnapshot();
    const enabledWebhook: ClusterNodeWebhookInfo = {
      enabled: true,
      hookId: "cwh_demo01",
      endpoint: "/api/assistant/cluster/webhooks/cwh_demo01",
      ingressPath: "/webhooks/cluster/cwh_demo01",
      requireSignature: true,
      promptTemplate: "收到 {{event}}：{{summary}}",
      cooldownSeconds: 30,
      hasSecret: true,
      secretPreview: "whsec_...9f2a",
      fireCount: 0,
      lastFiredAt: null,
    };

    vi.spyOn(clusterApi, "fetchClusterSnapshot").mockImplementation(async () => current);
    const configMock = vi.spyOn(clusterApi, "configureClusterNodeWebhook").mockImplementation(
      async (_auth, nodeId, req) => {
        const existing = current.nodes.find((n) => n.id === nodeId)?.webhook ?? enabledWebhook;
        const nextHook: ClusterNodeWebhookInfo = {
          ...existing,
          enabled: req.enabled ?? true,
          requireSignature: req.requireSignature ?? existing.requireSignature,
          promptTemplate: req.promptTemplate ?? existing.promptTemplate,
          cooldownSeconds: req.cooldownSeconds ?? existing.cooldownSeconds,
        };
        current = {
          ...current,
          revision: current.revision + 1,
          nodes: current.nodes.map((n) =>
            n.id === nodeId ? { ...n, scheduleMode: "interval", intervalHours: 6, webhook: nextHook } : n,
          ),
        };
        return {
          ok: true as const,
          webhook: nextHook,
          secret: req.rotateSecret ? "whsec_rotated_secret_99" : req.enabled ? "whsec_initial_secret_01" : undefined,
          snapshot: current,
        };
      },
    );
    const testMock = vi.spyOn(clusterApi, "testClusterNodeWebhook").mockImplementation(
      async (_auth, nodeId) => {
        current = {
          ...current,
          revision: current.revision + 1,
          nodes: current.nodes.map((n) =>
            n.id === nodeId && n.webhook
              ? { ...n, webhook: { ...n.webhook, fireCount: n.webhook.fireCount + 1, lastStatus: "ok" } }
              : n,
          ),
        };
        return { ok: true as const, snapshot: current };
      },
    );
    const deleteMock = vi.spyOn(clusterApi, "deleteClusterNodeWebhook").mockImplementation(
      async (_auth, nodeId) => {
        current = {
          ...current,
          revision: current.revision + 1,
          nodes: current.nodes.map((n) => (n.id === nodeId ? { ...n, webhook: null } : n)),
        };
        return { ok: true as const, snapshot: current };
      },
    );

    render(<AssistantClusterWorkspace auth={auth} />);
    fireEvent.click(await screen.findByTestId("cluster-view-canvas"));
    const radarCard = await screen.findByTestId("cluster-node-n-radar");
    fireEvent.click(within(radarCard).getByRole("button", { name: "论文雷达" }));
    const inspector = await screen.findByTestId("cluster-inspector");

    // Enable webhook -> shows full URL, one-time secret, and card trigger badge.
    fireEvent.click(within(inspector).getByTestId("cluster-webhook-enable-btn"));
    await waitFor(() => {
      expect(configMock).toHaveBeenCalledWith(auth, "n-radar", { enabled: true });
    });

    const expectedUrl = `${window.location.origin}/webhooks/cluster/cwh_demo01`;
    expect(await within(inspector).findByTestId("cluster-webhook-url")).toHaveTextContent(expectedUrl);
    expect(within(inspector).getByTestId("cluster-webhook-secret-banner")).toHaveTextContent(
      "仅此一次显示签名密钥",
    );
    expect(within(inspector).getByTestId("cluster-webhook-secret-value")).toHaveTextContent(
      "whsec_initial_secret_01",
    );
    expect(screen.getByTestId("cluster-node-trigger-n-radar")).toHaveTextContent("每 6h · Webhook");

    // Copy URL and secret.
    fireEvent.click(within(inspector).getByTestId("cluster-webhook-copy-url-btn"));
    expect(writeTextMock).toHaveBeenCalledWith(expectedUrl);
    expect(within(inspector).getByTestId("cluster-webhook-copy-url-btn")).toHaveTextContent("已复制");

    fireEvent.click(within(inspector).getByTestId("cluster-webhook-copy-secret-btn"));
    expect(writeTextMock).toHaveBeenCalledWith("whsec_initial_secret_01");
    expect(within(inspector).getByTestId("cluster-webhook-copy-secret-btn")).toHaveTextContent("已复制");

    // Test webhook trigger.
    fireEvent.click(within(inspector).getByTestId("cluster-webhook-test-btn"));
    expect(testMock).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button",{name:"确认试跑"}));
    await waitFor(() => {
      expect(testMock).toHaveBeenCalledWith(auth, "n-radar", {});
      expect(within(inspector).getByTestId("cluster-node-webhook-section")).toHaveTextContent("已触发 1 次");
    });
    expect(screen.getByTestId("cluster-toast")).toHaveTextContent("Webhook 测试事件");

    // Rotate secret -> shows new secret.
    fireEvent.click(within(inspector).getByTestId("cluster-webhook-rotate-btn"));
    await waitFor(() => {
      expect(configMock).toHaveBeenCalledWith(auth, "n-radar", { rotateSecret: true });
      expect(within(inspector).getByTestId("cluster-webhook-secret-value")).toHaveTextContent(
        "whsec_rotated_secret_99",
      );
    });

    // cURL example contains X-Webhook-Secret header.
    expect(within(inspector).getByTestId("cluster-webhook-curl-example")).toHaveTextContent(
      "X-Webhook-Secret",
    );

    // Delete webhook -> reverts to disabled card.
    fireEvent.click(within(inspector).getByTestId("cluster-webhook-delete-btn"));
    await waitFor(() => {
      expect(deleteMock).toHaveBeenCalledWith(auth, "n-radar");
      expect(within(inspector).getByTestId("cluster-webhook-enable-btn")).toBeInTheDocument();
    });

    // Selfhost direct mode (no ingressPath): signature checkbox is checked + disabled with hint.
    current = {
      ...current,
      revision: current.revision + 1,
      nodes: current.nodes.map((n) =>
        n.id === "n-steward"
          ? {
              ...n,
              webhook: {
                ...enabledWebhook,
                ingressPath: undefined,
                requireSignature: true,
              },
            }
          : n,
      ),
    };
    fireEvent.click(screen.getByRole("button", { name: "刷新状态" }));
    const stewardCard = await screen.findByTestId("cluster-node-n-steward");
    fireEvent.click(within(stewardCard).getByRole("button", { name: "日程与账单管家" }));
    const stewardInspector = await screen.findByTestId("cluster-inspector");
    await waitFor(() => {
      const sigCheckbox = within(stewardInspector).getByLabelText("签名校验") as HTMLInputElement;
      expect(sigCheckbox).toBeChecked();
      expect(sigCheckbox).toBeDisabled();
      expect(stewardInspector).toHaveTextContent("直连模式始终校验密钥");
    });
  });

  it("点击节点展示执行过程步骤，支持展开工具详情、打开完整执行弹窗并切换历史记录", async () => {
    const auth = createMemoryAuthSession(() => {}, "tok-trace");
    const base = makePopulatedSnapshot();
    const populated: AssistantClusterSnapshot = {
      ...base,
      nodes: base.nodes.map((n) =>
        n.id === "n-radar"
          ? {
              ...n,
              status: "sleep",
              lastRunId: "run-2",
              lastRunAt: 1_750_002_000_000,
              lastModel: "claude-opus-4-6",
              lastSummary: "筛选出 2 篇高价值多模态评测论文并已交接给总控。",
            }
          : n,
      ),
    };

    const run2Summary: ClusterNodeRunSummary = {
      runId: "run-2",
      nodeId: "n-radar",
      jobId: "job-2",
      sessionKey: "sess-2",
      triggerKind: "webhook",
      triggerReason: "Webhook 事件触发：arXiv daily digest",
      model: "claude-opus-4-6",
      status: "completed",
      startedAt: 1_750_002_000_000,
      finishedAt: 1_750_002_004_200,
      durationMs: 4200,
      stepCount: 3,
      toolCount: 1,
      summary: "筛选出 2 篇高价值多模态评测论文并已交接给总控。",
      error: null,
      inputTokens: 1200,
      outputTokens: 340,
    };
    const run1Summary: ClusterNodeRunSummary = {
      runId: "run-1",
      nodeId: "n-radar",
      jobId: "job-1",
      sessionKey: "sess-1",
      triggerKind: "manual",
      triggerReason: "手动唤醒测试",
      model: "glm-5.3",
      status: "error",
      startedAt: 1_750_001_000_000,
      finishedAt: 1_750_001_001_500,
      durationMs: 1500,
      stepCount: 1,
      toolCount: 0,
      summary: null,
      error: "上游数据源暂时超时",
    };

    const run2Detail: ClusterNodeRunDetail = {
      ...run2Summary,
      promptPreview: "扫描今日 arXiv cs.CV 最新多模态评测论文，输出高价值线索。",
      outputText: "1. MMBench-Next：提出动态防污染评测框架。\n2. VisionEval-Pro：覆盖长视频推理。",
      steps: [
        {
          id: "st-1",
          kind: "thinking",
          at: 1_750_002_000_200,
          label: "确定检索关键词与筛选标准",
          status: "done",
          text: "重点关注 benchmark、multimodal evaluation，过滤纯营销通稿。",
        },
        {
          id: "st-2",
          kind: "tool",
          at: 1_750_002_001_000,
          finishedAt: 1_750_002_002_800,
          label: "检索 arXiv 最新论文",
          toolName: "WebSearch",
          status: "done",
          inputSummary: '{"query":"arXiv multimodal benchmark 2026"}',
          outputPreview: "命中 12 篇候选，筛选出 2 篇高相关论文。",
        },
        {
          id: "st-3",
          kind: "edge_out",
          at: 1_750_002_004_000,
          label: "已交接给「个人助理」",
          status: "done",
        },
      ],
    };
    const run1Detail: ClusterNodeRunDetail = {
      ...run1Summary,
      promptPreview: "执行一次手动巡检。",
      outputText: null,
      steps: [
        {
          id: "st-old-1",
          kind: "error",
          at: 1_750_001_001_200,
          label: "请求 arXiv API 失败",
          status: "error",
        },
      ],
    };

    vi.spyOn(clusterApi, "fetchClusterSnapshot").mockResolvedValue(populated);
    const runsMock = vi.spyOn(clusterApi, "fetchClusterNodeRuns").mockResolvedValue({
      ok: true,
      nodeId: "n-radar",
      runs: [run2Summary, run1Summary],
    });
    const detailMock = vi
      .spyOn(clusterApi, "fetchClusterNodeRunDetail")
      .mockImplementation(async (_auth, _nodeId, runId) => ({
        ok: true as const,
        nodeId: "n-radar",
        run: runId === "run-1" ? run1Detail : run2Detail,
      }));

    render(<AssistantClusterWorkspace auth={auth} />);
    fireEvent.click(await screen.findByTestId("cluster-view-canvas"));
    const radarCard = await screen.findByTestId("cluster-node-n-radar");
    fireEvent.click(within(radarCard).getByRole("button", { name: "论文雷达" }));

    const inspector = await screen.findByTestId("cluster-inspector");
    const execSection = within(inspector).getByTestId("cluster-node-last-summary");

    await waitFor(() => {
      expect(runsMock).toHaveBeenCalledWith(auth, "n-radar", 30);
      expect(detailMock).toHaveBeenCalledWith(auth, "n-radar", "run-2");
      expect(execSection).toHaveTextContent("网页搜索");
    });

    // Inline meta + steps + summary displayed.
    expect(execSection).toHaveTextContent("Webhook");
    expect(execSection).toHaveTextContent("claude-opus-4-6");
    expect(execSection).toHaveTextContent("4.2s");
    expect(execSection).toHaveTextContent("筛选出 2 篇高价值多模态评测论文");

    // Expand inline tool step to inspect input & output preview.
    const inlineToolStep = within(execSection).getByTestId("cluster-run-step-st-2");
    fireEvent.click(within(inlineToolStep).getByRole("button"));
    expect(inlineToolStep).toHaveTextContent('{"query":"arXiv multimodal benchmark 2026"}');
    expect(inlineToolStep).toHaveTextContent("命中 12 篇候选");

    // Open full execution detail modal.
    const openTrace = within(execSection).getByTestId("cluster-node-open-execution-btn");
    openTrace.focus();
    fireEvent.click(openTrace);
    const modal = await screen.findByTestId("cluster-execution-detail-modal");
    expect(modal).toHaveTextContent("论文雷达 · 执行过程");
    expect(modal).toHaveTextContent("Webhook 事件触发：arXiv daily digest");
    expect(within(modal).getByTestId("cluster-execution-output-text")).toHaveTextContent(
      "MMBench-Next",
    );

    const deleteSpy = vi.spyOn(clusterApi, "deleteClusterNode");
    fireEvent.keyDown(modal, { key: "Backspace" });
    fireEvent.keyDown(window, { key:"Delete" });
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(screen.queryByText(/将.*移入回收站/)).toBeNull();
    // Expand tool step inside modal.
    const modalToolStep = within(modal).getByTestId("cluster-run-step-st-2");
    fireEvent.click(within(modalToolStep).getByRole("button"));
    expect(modalToolStep).toHaveTextContent("输入参数");
    expect(modalToolStep).toHaveTextContent("返回结果");

    // Switch to historical run-1 via run switcher.
    fireEvent.click(within(modal).getByTestId("cluster-run-tab-run-1"));
    await waitFor(() => {
      expect(detailMock).toHaveBeenCalledWith(auth, "n-radar", "run-1");
      expect(modal).toHaveTextContent("上游数据源暂时超时");
      expect(modal).toHaveTextContent("请求 arXiv API 失败");
    });

    // Escape closes execution modal while keeping Node Inspector open.
    within(modal).getByRole("button", { name: "关闭执行详情" }).focus();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByTestId("cluster-execution-detail-modal")).toBeNull();
    });
    expect(openTrace).toHaveFocus();
    expect(screen.getByTestId("cluster-inspector")).toBeInTheDocument();
  });
});
