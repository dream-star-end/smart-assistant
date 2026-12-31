// @vitest-environment jsdom
import {
  CLUSTER_DEFAULT_TEMPLATES,
  CLUSTER_HUB_NODE_ID,
  type AssistantClusterSnapshot,
  type ClusterEdge,
  type ClusterNode,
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
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("空画布彻底移除原型冗余，展示 3 条示例芯片且点击仅填入输入框", async () => {
    const auth = createMemoryAuthSession(() => {}, "tok-1");
    const fetchMock = vi
      .spyOn(clusterApi, "fetchClusterSnapshot")
      .mockResolvedValue(makeHubOnlySnapshot());
    const cmdMock = vi.spyOn(clusterApi, "sendClusterCommand");

    render(<AssistantClusterWorkspace auth={auth} />);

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
      nodes: populated.nodes.map((n) => (n.isHub ? n : { ...n, status: "paused" })),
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
    await screen.findByTestId("cluster-node-n-radar");

    // Top bar toggle pause-all -> resume-all.
    const toggleBtn = screen.getByTestId("cluster-toggle-pause-all-btn");
    expect(toggleBtn).toHaveTextContent("全员暂停");
    fireEvent.click(toggleBtn);
    await waitFor(() => {
      expect(cmdMock).toHaveBeenCalledWith(auth, { text: "全员暂停" });
    });
    await waitFor(() => {
      expect(screen.getByTestId("cluster-toggle-pause-all-btn")).toHaveTextContent("全员恢复");
    });

    fireEvent.click(screen.getByTestId("cluster-toggle-pause-all-btn"));
    await waitFor(() => {
      expect(cmdMock).toHaveBeenCalledWith(auth, { text: "全员恢复" });
    });
    await waitFor(() => {
      expect(screen.getByTestId("cluster-toggle-pause-all-btn")).toHaveTextContent("全员暂停");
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

  it("点击节点打开检查器，支持改模型档位、Steer 纠偏、删节点与撤销重建，且总控不可删", async () => {
    const auth = createMemoryAuthSession(() => {}, "tok-3");
    const populated = makePopulatedSnapshot();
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
    const radarCard = await screen.findByTestId("cluster-node-n-radar");

    // Select hub first -> must not show delete button.
    const hubCard = screen.getByTestId("cluster-node-hub");
    fireEvent.click(within(hubCard).getByRole("button", { name: "个人助理" }));
    const hubInspector = await screen.findByTestId("cluster-inspector");
    expect(within(hubInspector).queryByRole("button", { name: "删除节点" })).toBeNull();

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

    const deleteButton = () => within(inspector).getByRole("button", { name: "删除节点" });
    expect(deleteButton()).toBeDisabled();
    fireEvent.click(deleteButton());
    expect(deleteMock).not.toHaveBeenCalled();
    await act(async () => {
      finishSteer();
    });
    expect(within(inspector).getByLabelText("原地插话纠偏（Steer）")).toHaveValue("");
    expect(deleteButton()).toBeEnabled();
    fireEvent.click(deleteButton());
    await waitFor(() => {
      expect(deleteMock).toHaveBeenCalledWith(auth, "n-radar");
    });

    const undo = await screen.findByRole("button", { name: "撤销重建" });
    expect(screen.getByTestId("cluster-toast")).toContainElement(undo);
    fireEvent.click(undo);
    await waitFor(() => {
      expect(recreateMock).toHaveBeenCalledWith(
        auth,
        expect.objectContaining({ name: "论文雷达" }),
      );
    });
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
    const approvalBar = await screen.findByTestId("cluster-node-approval-n-steward");

    // Inline approve button calls resolveClusterConfirmation with 'confirm'.
    fireEvent.click(within(approvalBar).getByRole("button", { name: "批准放行" }));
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
    expect(wake()).toBeEnabled();

    // Wait for the approval feedback, not the preceding save toast.
    fireEvent.click(wake());
    await waitFor(() => {
      expect(wakeMock).toHaveBeenCalledWith(auth, "n-steward", { reason: "manual_wake" });
      expect(screen.getByTestId("cluster-toast")).toHaveTextContent("拍板");
      expect(fetchMock).toHaveBeenCalledTimes(2);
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

    // Select non-hub node and press Delete -> deletes node.
    fireEvent.click(within(radarCard).getByRole("button", { name: "论文雷达" }));
    await screen.findByTestId("cluster-inspector");
    fireEvent.keyDown(window, { key: "Delete" });
    await waitFor(() => {
      expect(deleteMock).toHaveBeenCalledWith(auth, "n-radar");
    });
  });
});
