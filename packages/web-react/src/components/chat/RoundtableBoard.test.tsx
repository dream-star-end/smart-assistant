import { SWARM_BOARD_TOOL_NAME, type RoundtableHandoffPayload, type SwarmSnapshot } from "@openclaude/protocol/browser";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "../../lib/agents";
import { createSession, type ChatMessage } from "../../lib/chat/model";
import { applyOutboundMessage } from "../../lib/chat/reducer";
import type { AuthSession, PublicModel } from "../../lib/types";
import { Composer } from "../Composer";
import { ToastProvider } from "../ui";
import { PinnedSwarmDock } from "./PinnedSwarmDock";
import { SwarmBoardDrawer } from "./SwarmBoardDrawer";
import { SwarmInlineCard } from "./SwarmInlineCard";
import {
  buildRoundtableHandoffDraftText,
  buildRoundtableHandoffPayload,
  pickPreferredAntigravityModel,
} from "./roundtableUtils";
import { latestSwarmSnapshot } from "../../lib/chat/swarmDetect";

const wave4Mocks = vi.hoisted(() => ({
  sendSwarmSteer: vi.fn(),
  requestSwarmTerminate: vi.fn(),
  addRoundtableMember: vi.fn(),
  triggerRoundtableNextRound: vi.fn(),
  concludeRoundtable: vi.fn(),
}));

vi.mock("../../lib/api/wave4Api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/api/wave4Api")>();
  return {
    ...actual,
    sendSwarmSteer: wave4Mocks.sendSwarmSteer,
    requestSwarmTerminate: wave4Mocks.requestSwarmTerminate,
    addRoundtableMember: wave4Mocks.addRoundtableMember,
    triggerRoundtableNextRound: wave4Mocks.triggerRoundtableNextRound,
    concludeRoundtable: wave4Mocks.concludeRoundtable,
  };
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const MOCK_AUTH = {
  snapshot: () => ({ token: "tok-rt-1", epoch: 1 }),
  refresh: async () => ({ token: "tok-rt-1", epoch: 1 }),
} as unknown as AuthSession;

const MOCK_AGENTS: Agent[] = [
  { id: "main", name: "全能助手", description: "默认全能助手" },
  { id: "security-auditor", name: "安全审计专家", description: "专注安全与合规审查" },
  { id: "perf-engineer", name: "性能调优专家", description: "专注系统性能与容量优化" },
];

const MOCK_MODELS: PublicModel[] = [
  { id: "gpt-6.2-astra", display_name: "GPT-6.2-Astra", engine: "codex" },
  { id: "antigravity-gemini-4-carbon", display_name: "Gemini 4 Carbon", engine: "antigravity" },
  { id: "antigravity-gemini-4-neon", display_name: "Gemini 4 Neon", engine: "antigravity" },
  { id: "deepseek-v4-flash", display_name: "DeepSeek V4 Flash", engine: "ccb" },
];

function makeRoundtableSnapshot(overrides: Partial<SwarmSnapshot> = {}): SwarmSnapshot {
  const base: SwarmSnapshot = {
    swarmId: "rt-1113-demo",
    title: "新支付网关高可用架构评审",
    phase: "running",
    boardMode: "roundtable",
    revision: 4,
    updatedAt: 1_760_000_060_000,
    startedAt: 1_760_000_000_000,
    members: [
      {
        name: "architect",
        displayName: "架构视角",
        family: "Gemini 4 Neon",
        stance: "方案架构与扩展性",
        role: "worker",
        status: "waiting",
        model: "antigravity-gemini-4-neon",
        stepCount: 2,
        unreadCount: 0,
        costUsd: 0.042,
      },
      {
        name: "critic",
        displayName: "风险审查",
        family: "GPT-6.2",
        stance: "批判与故障边界",
        role: "worker",
        status: "working",
        model: "gpt-6.2-astra",
        stepCount: 2,
        unreadCount: 0,
        costUsd: 0.038,
      },
      {
        name: "pragmatist",
        displayName: "工程落地",
        family: "DeepSeek",
        stance: "工程成本与上线节奏",
        role: "worker",
        status: "waiting",
        model: "deepseek-v4-flash",
        stepCount: 2,
        unreadCount: 0,
        costUsd: 0.011,
      },
    ],
    channels: [{ name: "main", memberCount: 3, postCount: 4 }],
    posts: [
      {
        seq: 1,
        agent: "architect",
        channel: "main",
        text: "建议采用双活分片 + 幂等账本，保障 RPO=0。",
        mentions: [],
        round: 1,
        cycle: 1,
        tag: "position",
        blindHidden: false,
      },
      {
        seq: 2,
        agent: "critic",
        channel: "main",
        text: "双活跨机房写放大风险高，建议先主备 + 异步对账。",
        mentions: ["architect"],
        round: 2,
        cycle: 1,
        tag: "challenge",
      },
      {
        seq: 3,
        agent: "pragmatist",
        channel: "main",
        text: "补充：先落地幂等账本与熔断降级，二期再做多活。",
        mentions: ["architect", "critic"],
        round: 2,
        cycle: 1,
        tag: "support",
      },
      {
        seq: 4,
        agent: "carbon-judge",
        channel: "main",
        text: "双方对幂等账本已达成一致，核心分歧在首期是否上跨区双活。",
        mentions: [],
        round: 3,
        cycle: 1,
        tag: "judge",
      },
    ],
    totalPosts: 4,
    roundtable: {
      roundtableId: "rt-1113-demo",
      stage: "cross_exam",
      round: 2,
      cycle: 1,
      roundsPerCycle: 3,
      maxCycles: 3,
      blindOpeningRevealed: true,
      judgeModel: "antigravity-gemini-4-carbon",
      lastVerdict: "CONTINUE_FOCUSED",
      lastJudgeReason: "聚焦评估跨区双活的延迟预算与首期交付周期",
      totalCostUsd: 0.091,
      whiteboard: {
        topic: "新支付网关高可用架构评审",
        updatedAt: 1_760_000_050_000,
        updatedByRound: 2,
        consensus: ["必须落地全局幂等键与对账补偿任务", "网关层前置熔断与限流保护"],
        conflicts: [
          {
            id: "c-active-active",
            topic: "首期是否启用跨区双活写入",
            status: "open",
            positions: [
              { member: "架构视角", stance: "一步到位双活分片，避免二次迁移" },
              { member: "风险审查", stance: "首期主备同步复制，严控脑裂风险" },
            ],
          },
        ],
        decisionsNeeded: ["请拍板首期 SLA 目标是 99.95% 还是 99.99%"],
        nextFocus: ["对比主备切换演练 RTO 与双活改造成本"],
        summary: "已锁定幂等账本共识，待收敛跨区部署形态。",
      },
    },
  };
  return {
    ...base,
    ...overrides,
    roundtable: overrides.roundtable
      ? { ...base.roundtable!, ...overrides.roundtable }
      : base.roundtable,
  };
}

function makeClassicSwarmSnapshot(): SwarmSnapshot {
  return {
    swarmId: "swarm-classic-1",
    title: "经典蜂群并行编译",
    phase: "running",
    revision: 2,
    updatedAt: 1_760_000_020_000,
    startedAt: 1_760_000_000_000,
    members: [
      {
        name: "coordinator",
        role: "coordinator",
        status: "waiting",
        model: "antigravity-gemini-4-neon",
        stepCount: 2,
        unreadCount: 0,
      },
      {
        name: "worker-a",
        role: "worker",
        status: "working",
        model: "antigravity-gemini-4-neon",
        stepCount: 5,
        unreadCount: 0,
      },
    ],
    channels: [{ name: "main", memberCount: 2, postCount: 1 }],
    posts: [
      {
        seq: 1,
        agent: "coordinator",
        channel: "main",
        text: "@worker-a 开始执行构建任务",
        mentions: ["worker-a"],
      },
    ],
    totalPosts: 1,
  };
}

describe("Roundtable Phase 1 UI & Handoff (OCV5-1113)", () => {
  it("renders Roundtable drawer with header stepper, seat strip, grouped feed, tags, and living whiteboard", () => {
    const snap = makeRoundtableSnapshot();
    render(
      <ToastProvider>
        <SwarmBoardDrawer
          open
          onOpenChange={() => {}}
          snapshot={snap}
          sessionId="sess-rt-1"
          auth={MOCK_AUTH}
          myAgents={MOCK_AGENTS}
          models={MOCK_MODELS}
        />
      </ToastProvider>,
    );

    const drawer = screen.getByTestId("swarm-board-drawer");
    expect(drawer).toHaveAttribute("data-board-mode", "roundtable");
    expect(screen.getByTestId("roundtable-header-bar")).toBeInTheDocument();
    expect(screen.getByTestId("roundtable-stage-badge")).toHaveTextContent("交锋辩论");
    expect(screen.getByTestId("roundtable-cycle-round-badge")).toHaveTextContent("周期 1 · 第 2/9 轮");
    expect(screen.getByTestId("roundtable-cost-badge")).toHaveTextContent("$0.091");
    expect(screen.getByTestId("roundtable-judge-hint")).toHaveTextContent("聚焦评估跨区双活的延迟预算与首期交付周期");

    // Seat strip
    expect(screen.getByTestId("roundtable-seat-architect")).toHaveTextContent("架构视角");
    expect(screen.getByTestId("roundtable-seat-critic")).toHaveTextContent("风险审查");

    // Post tag badges
    expect(screen.getByTestId("roundtable-post-tag-1")).toHaveTextContent("立论");
    expect(screen.getByTestId("roundtable-post-tag-2")).toHaveTextContent("质疑");
    expect(screen.getByTestId("roundtable-post-tag-3")).toHaveTextContent("补充");
    expect(screen.getByTestId("roundtable-post-tag-4")).toHaveTextContent("裁判");

    // Living whiteboard
    const wb = screen.getByTestId("roundtable-whiteboard");
    expect(within(wb).getByTestId("roundtable-wb-consensus")).toHaveTextContent("必须落地全局幂等键");
    expect(within(wb).getByTestId("roundtable-wb-conflicts")).toHaveTextContent("首期是否启用跨区双活写入");
    expect(within(wb).getByTestId("roundtable-wb-decisions")).toHaveTextContent("请拍板首期 SLA 目标");
    expect(within(wb).getByTestId("roundtable-wb-next-focus")).toHaveTextContent("对比主备切换演练 RTO");
    expect(within(wb).getByTestId("roundtable-wb-summary")).toHaveTextContent("已锁定幂等账本共识");
  });

  it("masks blind opening posts until blindOpeningRevealed becomes true", () => {
    const secretDraft = "这是绝密的第1轮独立盲投草稿，未亮牌前不可见";
    const blindSnap = makeRoundtableSnapshot({
      posts: [
        {
          seq: 1,
          agent: "architect",
          channel: "main",
          text: secretDraft,
          mentions: [],
          round: 1,
          cycle: 1,
          tag: "position",
          blindHidden: true,
        },
      ],
      totalPosts: 1,
      roundtable: {
        ...makeRoundtableSnapshot().roundtable!,
        stage: "opening",
        round: 1,
        blindOpeningRevealed: false,
      },
    });

    const { rerender } = render(
      <ToastProvider>
        <SwarmBoardDrawer
          open
          onOpenChange={() => {}}
          snapshot={blindSnap}
          sessionId="sess-rt-blind"
          auth={MOCK_AUTH}
        />
      </ToastProvider>,
    );

    expect(screen.getByTestId("roundtable-blind-status-badge")).toHaveTextContent("盲投进行中");
    expect(screen.getByTestId("roundtable-blind-placeholder-1")).toHaveTextContent("已提交独立盲投观点");
    expect(screen.queryByText(secretDraft)).toBeNull();

    // Reveal opening round
    const revealedSnap = makeRoundtableSnapshot({
      posts: [
        {
          seq: 1,
          agent: "architect",
          channel: "main",
          text: secretDraft,
          mentions: [],
          round: 1,
          cycle: 1,
          tag: "position",
          blindHidden: false,
        },
      ],
      totalPosts: 1,
      roundtable: {
        ...makeRoundtableSnapshot().roundtable!,
        stage: "cross_exam",
        round: 2,
        blindOpeningRevealed: true,
      },
    });

    rerender(
      <ToastProvider>
        <SwarmBoardDrawer
          open
          onOpenChange={() => {}}
          snapshot={revealedSnap}
          sessionId="sess-rt-blind"
          auth={MOCK_AUTH}
        />
      </ToastProvider>,
    );

    expect(screen.getByTestId("roundtable-blind-status-badge")).toHaveTextContent("已统一亮牌");
    expect(screen.queryByTestId("roundtable-blind-placeholder-1")).toBeNull();
    expect(screen.getByText(secretDraft)).toBeInTheDocument();
  });

  it("supports '+ 邀人' popover submit and '× 离席' two-step confirmation", async () => {
    wave4Mocks.addRoundtableMember.mockResolvedValue({
      ok: true,
      action: "add_member",
      roundtableId: "rt-1113-demo",
      member: {
        name: "security-auditor",
        displayName: "安全审计专家",
        role: "worker",
        status: "working",
        model: "gpt-6.2-astra",
        stepCount: 0,
        unreadCount: 0,
      },
      triggeredTurn: true,
    });
    wave4Mocks.requestSwarmTerminate.mockResolvedValue({
      ok: true,
      status: "confirmed",
      memberName: "critic",
      alreadyKilled: false,
      time: new Date().toISOString(),
    });

    render(
      <ToastProvider>
        <SwarmBoardDrawer
          open
          onOpenChange={() => {}}
          snapshot={makeRoundtableSnapshot()}
          sessionId="sess-rt-2"
          auth={MOCK_AUTH}
          myAgents={MOCK_AGENTS}
          models={MOCK_MODELS}
        />
      </ToastProvider>,
    );

    // 1. Invite installed expert with custom stance
    fireEvent.click(screen.getByTestId("roundtable-invite-trigger"));
    expect(await screen.findByTestId("roundtable-invite-popover")).toBeInTheDocument();
    fireEvent.change(screen.getByTestId("roundtable-invite-stance-input"), {
      target: { value: "从安全合规视角挑刺" },
    });
    fireEvent.click(screen.getByTestId("roundtable-invite-submit"));

    await waitFor(() => {
      expect(wave4Mocks.addRoundtableMember).toHaveBeenCalledWith(
        MOCK_AUTH,
        "sess-rt-2",
        expect.objectContaining({
          model: "gpt-6.2-astra",
          agentId: "security-auditor",
          displayName: "安全审计专家",
          stance: "从安全合规视角挑刺",
          triggerTurn: true,
        }),
      );
    });

    // 2. Remove seat with two-step confirm
    fireEvent.click(screen.getByTestId("roundtable-seat-remove-critic"));
    expect(screen.getByTestId("roundtable-remove-confirm")).toHaveTextContent("确认请 @critic 离席");
    fireEvent.click(screen.getByTestId("roundtable-remove-confirm-btn"));

    await waitFor(() => {
      expect(wave4Mocks.requestSwarmTerminate).toHaveBeenCalledWith(MOCK_AUTH, "sess-rt-2", {
        memberName: "critic",
        reason: "主席请离席",
      });
    });
  });

  it("supports paused_for_user steer, '再辩一轮', and '拍板结案' actions", async () => {
    wave4Mocks.sendSwarmSteer.mockResolvedValue({
      ok: true,
      seq: 5,
      target: "all",
      channel: "main",
      agent: "user",
      text: "请优先保证首期上线速度",
      mentions: ["all"],
      time: new Date().toISOString(),
      wakeDelivery: "woken",
    });
    wave4Mocks.triggerRoundtableNextRound.mockResolvedValue({
      ok: true,
      action: "next_round",
      roundtableId: "rt-1113-demo",
      cycle: 2,
      round: 4,
    });
    wave4Mocks.concludeRoundtable.mockResolvedValue({
      ok: true,
      action: "conclude",
      roundtableId: "rt-1113-demo",
      resolutionPath: "roundtable/resolution-rt-1113-demo.md",
    });

    const pausedSnap = makeRoundtableSnapshot({
      phase: "completed",
      roundtable: {
        ...makeRoundtableSnapshot().roundtable!,
        stage: "paused_for_user",
        lastVerdict: "NEED_USER_DECISION",
      },
    });

    render(
      <ToastProvider>
        <SwarmBoardDrawer
          open
          onOpenChange={() => {}}
          snapshot={pausedSnap}
          sessionId="sess-rt-paused"
          auth={MOCK_AUTH}
        />
      </ToastProvider>,
    );

    const cmdBar = screen.getByTestId("roundtable-command-bar");
    expect(cmdBar).toHaveAttribute("data-paused", "true");

    // Steer
    fireEvent.change(screen.getByTestId("roundtable-command-input"), {
      target: { value: "请优先保证首期上线速度" },
    });
    fireEvent.click(screen.getByTestId("roundtable-command-send"));
    await waitFor(() => {
      expect(wave4Mocks.sendSwarmSteer).toHaveBeenCalledWith(MOCK_AUTH, "sess-rt-paused", {
        target: "all",
        message: "请优先保证首期上线速度",
        channel: "main",
      });
    });

    // Next round
    fireEvent.click(screen.getByTestId("roundtable-next-round-btn"));
    await waitFor(() => {
      expect(wave4Mocks.triggerRoundtableNextRound).toHaveBeenCalledWith(MOCK_AUTH, "sess-rt-paused", {});
    });

    // Conclude
    fireEvent.click(screen.getByTestId("roundtable-conclude-btn"));
    await waitFor(() => {
      expect(wave4Mocks.concludeRoundtable).toHaveBeenCalledWith(MOCK_AUTH, "sess-rt-paused", {});
    });
  });

  it("renders concluded handoff actions in drawer & inline card and executes Plan A prefill/dismiss/send in Composer", () => {
    const onHandoff = vi.fn();
    const onSaveTicket = vi.fn();
    const concludedSnap = makeRoundtableSnapshot({
      phase: "completed",
      roundtable: {
        ...makeRoundtableSnapshot().roundtable!,
        stage: "concluded",
        lastVerdict: "CONVERGED",
        resolutionPath: "roundtable/resolution-rt-1113-demo.md",
        transcriptPath: "roundtable/transcript-rt-1113-demo.md",
        resolutionTitle: "新支付网关首期主备+幂等账本方案",
        resolutionSummary: "首期采用同城主备 + 全局幂等账本，二期评估跨区双活。",
      },
    });

    render(
      <ToastProvider>
        <SwarmBoardDrawer
          open
          onOpenChange={() => {}}
          snapshot={concludedSnap}
          sessionId="sess-rt-done"
          auth={MOCK_AUTH}
          onRoundtableHandoff={onHandoff}
          onSaveRoundtableTicket={onSaveTicket}
        />
      </ToastProvider>,
    );

    expect(screen.getByTestId("roundtable-handoff-bar")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("roundtable-handoff-swarm-btn"));
    expect(onHandoff).toHaveBeenCalledWith(
      expect.objectContaining({
        roundtableId: "rt-1113-demo",
        title: "新支付网关首期主备+幂等账本方案",
        resolutionPath: "roundtable/resolution-rt-1113-demo.md",
        targetMode: "swarm",
      }),
      "swarm",
    );

    fireEvent.click(screen.getByTestId("roundtable-handoff-solo-btn"));
    expect(onHandoff).toHaveBeenCalledWith(
      expect.objectContaining({ targetMode: "solo" }),
      "solo",
    );

    fireEvent.click(screen.getByTestId("roundtable-save-ticket-btn"));
    expect(onSaveTicket).toHaveBeenCalledWith(concludedSnap);

    cleanup();

    // Test Composer Plan A prefill chip + dismiss + send passthrough
    const payload: RoundtableHandoffPayload = buildRoundtableHandoffPayload(concludedSnap, "swarm")!;
    const onSend = vi.fn();
    const { rerender } = render(
      <ToastProvider>
        <Composer
          onSend={onSend}
          draftKey="test-rt-handoff"
          prefill={{
            text: buildRoundtableHandoffDraftText(payload),
            nonce: 101,
            mode: "replace",
            roundtableHandoff: payload,
          }}
        />
      </ToastProvider>,
    );

    const chip = screen.getByTestId("composer-roundtable-handoff-chip");
    expect(chip).toHaveTextContent("引用决议：新支付网关首期主备+幂等账本方案");
    const textarea = screen.getByLabelText("消息输入框") as HTMLTextAreaElement;
    expect(textarea.value).toContain("启动蜂群并行执行");

    // Dismiss chip keeps draft text
    fireEvent.click(screen.getByTestId("composer-roundtable-handoff-dismiss"));
    expect(screen.queryByTestId("composer-roundtable-handoff-chip")).toBeNull();
    expect(textarea.value).toContain("启动蜂群并行执行");

    // Re-inject prefill and send -> forwards roundtableHandoff & clears chip
    rerender(
      <ToastProvider>
        <Composer
          onSend={onSend}
          draftKey="test-rt-handoff"
          prefill={{
            text: buildRoundtableHandoffDraftText(payload),
            nonce: 102,
            mode: "replace",
            roundtableHandoff: payload,
          }}
        />
      </ToastProvider>,
    );
    expect(screen.getByTestId("composer-roundtable-handoff-chip")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    expect(onSend).toHaveBeenCalledWith(
      expect.stringContaining("启动蜂群并行执行"),
      undefined,
      undefined,
      undefined,
      payload,
    );
    expect(screen.queryByTestId("composer-roundtable-handoff-chip")).toBeNull();
  });

  it("renders SwarmInlineCard & PinnedSwarmDock roundtable branches while preserving classic Swarm regression", () => {
    const onOpenBoard = vi.fn();
    const onHandoff = vi.fn();
    const concludedRt = makeRoundtableSnapshot({
      phase: "completed",
      roundtable: {
        ...makeRoundtableSnapshot().roundtable!,
        stage: "concluded",
      },
    });

    const { rerender } = render(
      <ToastProvider>
        <SwarmInlineCard
          snapshot={concludedRt}
          onOpenBoard={onOpenBoard}
          onRoundtableHandoff={onHandoff}
        />
      </ToastProvider>,
    );

    const rtCard = screen.getByTestId("swarm-inline-card");
    expect(rtCard).toHaveAttribute("data-board-mode", "roundtable");
    expect(screen.getByTestId("roundtable-inline-stage-badge")).toHaveTextContent("已决议");
    expect(screen.getByTestId("roundtable-inline-consensus-count")).toHaveTextContent("共识 2");
    expect(screen.getByTestId("roundtable-inline-conflict-count")).toHaveTextContent("分歧 1");
    expect(screen.getByTestId("roundtable-handoff-bar")).toBeInTheDocument();
    expect(screen.getByTestId("swarm-open-board-btn")).toHaveTextContent("打开圆桌");

    // Classic Swarm regression: must NOT render roundtable elements
    rerender(
      <ToastProvider>
        <SwarmInlineCard snapshot={makeClassicSwarmSnapshot()} onOpenBoard={onOpenBoard} />
      </ToastProvider>,
    );
    const classicCard = screen.getByTestId("swarm-inline-card");
    expect(classicCard).not.toHaveAttribute("data-board-mode", "roundtable");
    expect(screen.queryByTestId("roundtable-handoff-bar")).toBeNull();
    expect(screen.getByTestId("swarm-open-board-btn")).toHaveTextContent("沉浸看板");

    // PinnedSwarmDock roundtable branch
    cleanup();
    render(
      <ToastProvider>
        <PinnedSwarmDock snapshot={makeRoundtableSnapshot()} onOpenBoard={onOpenBoard} />
      </ToastProvider>,
    );
    const dock = screen.getByTestId("pinned-swarm-dock");
    expect(dock).toHaveAttribute("data-board-mode", "roundtable");
    expect(dock).toHaveTextContent("交锋辩论 · 第 2 轮");
  });

  it("picks preferred Antigravity model in order neon -> carbon -> first available", () => {
    expect(pickPreferredAntigravityModel(MOCK_MODELS)?.id).toBe("antigravity-gemini-4-neon");
    expect(
      pickPreferredAntigravityModel(MOCK_MODELS.filter((m) => m.id !== "antigravity-gemini-4-neon"))?.id,
    ).toBe("antigravity-gemini-4-carbon");
    expect(
      pickPreferredAntigravityModel([
        { id: "gpt-6.2-astra", display_name: "Astra", engine: "codex" },
        { id: "antigravity-gemini-4-hydrogen", display_name: "Hydrogen", engine: "antigravity" },
      ])?.id,
    ).toBe("antigravity-gemini-4-hydrogen");
  });

  it("preserves paused_for_user revision & phase across turn end and accepts sideband snapshot + conclude text pushes", () => {
    const sess = createSession({ id: "sess-rt-live", agentId: "main" });
    sess._sendingInFlight = true;
    sess._activeClientMessageId = "cmid-1";

    const pausedRev4 = makeRoundtableSnapshot({
      phase: "running",
      revision: 4,
      roundtable: {
        ...makeRoundtableSnapshot().roundtable!,
        stage: "paused_for_user",
        lastVerdict: "NEED_USER_DECISION",
      },
    });

    // Turn 1 streams paused_for_user snapshot then finishes with isFinal: true.
    applyOutboundMessage(sess, {
      type: "outbound.message",
      sessionKey: "k-rt",
      channel: "webchat",
      peer: { id: "sess-rt-live", kind: "dm" },
      clientMessageId: "cmid-1",
      frameSeq: 1,
      isFinal: false,
      blocks: [{ kind: "swarm_snapshot", blockId: "rt-rt-1113-demo", snapshot: pausedRev4 }],
    });
    applyOutboundMessage(sess, {
      type: "outbound.message",
      sessionKey: "k-rt",
      channel: "webchat",
      peer: { id: "sess-rt-live", kind: "dm" },
      clientMessageId: "cmid-1",
      frameSeq: 2,
      isFinal: true,
      blocks: [{ kind: "text", text: "圆桌已暂停，请主席拍板。" }],
    });

    const afterTurn1 = latestSwarmSnapshot(sess.messages);
    expect(afterTurn1?.revision).toBe(4);
    expect(afterTurn1?.phase).toBe("running");
    expect(afterTurn1?.roundtable?.stage).toBe("paused_for_user");
    expect(sess._sendingInFlight).toBe(false);

    // Even if local teardown / stop settlement was recorded, sideband paused roundtable pushes must pass through.
    sess._localTeardownAt = Date.now();
    sess._stopSettlement = { clientMessageId: "cmid-1", phase: "terminal" };

    // Sideband push #1: non-final pure swarm_snapshot (revision = 5, no clientMessageId)
    const rev5 = makeRoundtableSnapshot({
      phase: "running",
      revision: 5,
      totalPosts: 5,
      posts: [
        ...pausedRev4.posts,
        {
          seq: 5,
          agent: "user",
          channel: "main",
          text: "先上主备",
          mentions: ["all"],
          round: 3,
          cycle: 1,
          tag: "user",
        },
      ],
      roundtable: {
        ...pausedRev4.roundtable!,
        stage: "paused_for_user",
      },
    });
    applyOutboundMessage(sess, {
      type: "outbound.message",
      sessionKey: "k-rt",
      channel: "webchat",
      peer: { id: "sess-rt-live", kind: "dm" },
      frameSeq: 3,
      isFinal: false,
      blocks: [{ kind: "swarm_snapshot", blockId: "rt-rt-1113-demo", snapshot: rev5 }],
    });

    expect(latestSwarmSnapshot(sess.messages)?.revision).toBe(5);
    expect(latestSwarmSnapshot(sess.messages)?.totalPosts).toBe(5);
    expect(sess._sendingInFlight).toBe(false);

    // Sideband push #2: conclude (isFinal: true, no clientMessageId, concluded snapshot + summary text)
    const concludedRev6 = makeRoundtableSnapshot({
      phase: "completed",
      revision: 6,
      roundtable: {
        ...pausedRev4.roundtable!,
        stage: "concluded",
        lastVerdict: "CONVERGED",
        resolutionPath: "roundtable/resolution-rt-1113-demo.md",
        resolutionSummary: "已决议：首期主备 + 全局幂等账本。",
      },
    });
    applyOutboundMessage(sess, {
      type: "outbound.message",
      sessionKey: "k-rt",
      channel: "webchat",
      peer: { id: "sess-rt-live", kind: "dm" },
      frameSeq: 4,
      isFinal: true,
      blocks: [
        { kind: "swarm_snapshot", blockId: "rt-rt-1113-demo", snapshot: concludedRev6 },
        { kind: "text", text: "圆桌已结案：首期主备 + 全局幂等账本。" },
      ],
    });

    const afterConclude = latestSwarmSnapshot(sess.messages);
    expect(afterConclude?.revision).toBe(6);
    expect(afterConclude?.phase).toBe("completed");
    expect(afterConclude?.roundtable?.stage).toBe("concluded");
    expect(
      sess.messages.some(
        (m) => m.role === "assistant" && m.text.includes("圆桌已结案：首期主备 + 全局幂等账本。"),
      ),
    ).toBe(true);
  });

  it("updates frozen tape-restored paused roundtable row in-place on higher revision, and stops once concluded", () => {
    const sess = createSession({ id: "sess-rt-reload", agentId: "main" });
    const restoredPaused = makeRoundtableSnapshot({
      phase: "running",
      revision: 7,
      roundtable: {
        ...makeRoundtableSnapshot().roundtable!,
        stage: "paused_for_user",
      },
    });
    const frozenRow: ChatMessage = {
      id: "tape-rt-row-1",
      role: "tool",
      text: SWARM_BOARD_TOOL_NAME,
      ts: Date.now() - 5_000,
      blockId: "rt-rt-1113-demo",
      toolName: SWARM_BOARD_TOOL_NAME,
      _source: "server",
      _timelineRecord: true,
      _turnTapeComplete: true,
      _completed: true,
      inputJson: {
        swarmId: restoredPaused.swarmId,
        title: restoredPaused.title,
        phase: restoredPaused.phase,
        snapshot: restoredPaused,
      },
      output: "",
    };
    sess.messages.push(frozenRow);

    // Stale revision <= 7 is ignored
    applyOutboundMessage(sess, {
      type: "outbound.message",
      sessionKey: "k-rt-reload",
      channel: "webchat",
      peer: { id: "sess-rt-reload", kind: "dm" },
      frameSeq: 1,
      isFinal: false,
      blocks: [
        {
          kind: "swarm_snapshot",
          blockId: "rt-rt-1113-demo",
          snapshot: makeRoundtableSnapshot({ revision: 7, title: "旧标题" }),
        },
      ],
    });
    expect(latestSwarmSnapshot(sess.messages)?.title).toBe("新支付网关高可用架构评审");

    // Newer revision 8 updates the frozen paused roundtable row in-place (no duplicate card)
    const rev8Concluded = makeRoundtableSnapshot({
      phase: "completed",
      revision: 8,
      title: "已更新结案标题",
      roundtable: {
        ...restoredPaused.roundtable!,
        stage: "concluded",
      },
    });
    applyOutboundMessage(sess, {
      type: "outbound.message",
      sessionKey: "k-rt-reload",
      channel: "webchat",
      peer: { id: "sess-rt-reload", kind: "dm" },
      frameSeq: 2,
      isFinal: false,
      blocks: [{ kind: "swarm_snapshot", blockId: "rt-rt-1113-demo", snapshot: rev8Concluded }],
    });
    expect(sess.messages.filter((m) => m.toolName === SWARM_BOARD_TOOL_NAME)).toHaveLength(1);
    expect(latestSwarmSnapshot(sess.messages)?.revision).toBe(8);
    expect(latestSwarmSnapshot(sess.messages)?.roundtable?.stage).toBe("concluded");

    // Once concluded, further updates to the frozen row are ignored
    applyOutboundMessage(sess, {
      type: "outbound.message",
      sessionKey: "k-rt-reload",
      channel: "webchat",
      peer: { id: "sess-rt-reload", kind: "dm" },
      frameSeq: 3,
      isFinal: false,
      blocks: [
        {
          kind: "swarm_snapshot",
          blockId: "rt-rt-1113-demo",
          snapshot: makeRoundtableSnapshot({ revision: 9, title: "不应覆盖已结案" }),
        },
      ],
    });
    expect(latestSwarmSnapshot(sess.messages)?.revision).toBe(8);
    expect(latestSwarmSnapshot(sess.messages)?.title).toBe("已更新结案标题");
  });

  it("renders failed seat count, error card styling/badge/lastError, working indicator, and human-readable speaker names in RoundtableInlineCard", () => {
    const failedError = "上游模型网关返回 429 Too Many Requests，请稍后重试";
    const snap = makeRoundtableSnapshot({
      phase: "running",
      members: [
        {
          name: "architect",
          displayName: "架构视角",
          family: "Gemini 4 Neon",
          stance: "方案架构与扩展性",
          role: "worker",
          status: "waiting",
          model: "antigravity-gemini-4-neon",
          stepCount: 1,
          unreadCount: 0,
        },
        {
          name: "critic",
          displayName: "风险审查",
          family: "GPT-6.2",
          stance: "批判与故障边界",
          role: "worker",
          status: "working",
          model: "gpt-6.2-astra",
          stepCount: 1,
          unreadCount: 0,
        },
        {
          name: "pragmatist",
          displayName: "工程落地",
          family: "DeepSeek",
          stance: "工程成本与上线节奏",
          role: "worker",
          status: "stopped",
          model: "deepseek-v4-flash",
          stepCount: 0,
          unreadCount: 0,
          failed: true,
          lastError: failedError,
        },
      ],
      posts: [
        {
          seq: 1,
          agent: "architect",
          channel: "main",
          text: "建议采用双活分片与幂等账本。",
          mentions: [],
          round: 1,
          cycle: 1,
          tag: "position",
          blindHidden: false,
        },
        {
          seq: 2,
          agent: "user",
          channel: "main",
          text: "请重点评估首期成本。",
          mentions: ["all"],
          round: 2,
          cycle: 1,
          tag: "user",
        },
        {
          seq: 3,
          agent: "carbon-judge",
          channel: "main",
          text: "正在汇总各方观点。",
          mentions: [],
          round: 2,
          cycle: 1,
          tag: "judge",
        },
      ],
      totalPosts: 3,
    });

    render(
      <ToastProvider>
        <SwarmInlineCard snapshot={snap} onOpenBoard={() => {}} />
      </ToastProvider>,
    );

    // Top meta strip failed count
    expect(screen.getByTestId("roundtable-inline-failed-count")).toHaveTextContent("1 席异常");

    // Expand card if collapsed by default
    if (!screen.queryByTestId("roundtable-inline-seat-grid")) {
      fireEvent.click(screen.getByTestId("swarm-collapse-toggle"));
    }

    const failedCard = screen.getByTestId("roundtable-inline-seat-pragmatist");
    expect(failedCard).toHaveAttribute("data-failed", "true");
    expect(failedCard.className).toContain("border-danger/45");
    expect(screen.getByTestId("roundtable-inline-seat-failed-pragmatist")).toHaveTextContent("异常");
    const errEl = screen.getByTestId("roundtable-inline-seat-error-pragmatist");
    expect(errEl).toHaveTextContent(failedError);
    expect(errEl).toHaveAttribute("title", failedError);

    // Working indicator on active working non-failed seat
    expect(screen.getByTestId("roundtable-inline-seat-working-critic")).toHaveTextContent("思考中");

    // Recent posts render human-readable speaker names rather than raw slugs
    const card = screen.getByTestId("swarm-inline-card");
    expect(card).toHaveTextContent("架构视角");
    expect(card).toHaveTextContent("主席");
    expect(card).toHaveTextContent("Carbon 裁判");
    expect(within(card).queryByText("carbon-judge")).toBeNull();
  });

  it("shows failed badge in header, failed banner in seat strip, member error empty card on select, and all-failed empty state", () => {
    const failedError = "API key quota exceeded (HTTP 402)";
    const snapWithOneFailed = makeRoundtableSnapshot({
      phase: "running",
      members: [
        {
          name: "architect",
          displayName: "架构视角",
          family: "Gemini 4 Neon",
          stance: "方案架构与扩展性",
          role: "worker",
          status: "waiting",
          model: "antigravity-gemini-4-neon",
          stepCount: 2,
          unreadCount: 0,
        },
        {
          name: "critic",
          displayName: "风险审查",
          family: "GPT-6.2",
          stance: "批判与故障边界",
          role: "worker",
          status: "working",
          model: "gpt-6.2-astra",
          stepCount: 1,
          unreadCount: 0,
        },
        {
          name: "pragmatist",
          displayName: "工程落地",
          family: "DeepSeek",
          stance: "工程成本与上线节奏",
          role: "worker",
          status: "stopped",
          model: "deepseek-v4-flash",
          stepCount: 0,
          unreadCount: 0,
          failed: true,
          lastError: failedError,
        },
      ],
      posts: [
        {
          seq: 1,
          agent: "architect",
          channel: "main",
          text: "建议采用双活分片 + 幂等账本。",
          mentions: [],
          round: 1,
          cycle: 1,
          tag: "position",
          blindHidden: false,
        },
      ],
      totalPosts: 1,
    });

    const { rerender } = render(
      <ToastProvider>
        <SwarmBoardDrawer
          open
          onOpenChange={() => {}}
          snapshot={snapWithOneFailed}
          sessionId="sess-rt-err"
          auth={MOCK_AUTH}
        />
      </ToastProvider>,
    );

    // Header failed badge & live progress badge
    expect(screen.getByTestId("roundtable-header-failed-badge")).toHaveTextContent("1 席异常");
    expect(screen.getByTestId("roundtable-header-progress-badge")).toHaveTextContent("思考中 1/3");

    // Failed seat pill styling, tag, title & banner
    const failedPill = screen.getByTestId("roundtable-seat-pragmatist");
    expect(failedPill).toHaveAttribute("data-failed", "true");
    expect(failedPill.className).toContain("border-danger/45");
    expect(failedPill.getAttribute("title")).toContain(`异常：${failedError}`);
    expect(screen.getByTestId("roundtable-seat-failed-tag-pragmatist")).toHaveTextContent("异常");

    const banner = screen.getByTestId("roundtable-failed-seats-banner");
    expect(banner).toHaveTextContent("工程落地");
    expect(banner).toHaveTextContent(failedError);

    // Clicking failed seat in banner focuses that seat and shows dedicated error card in feed
    fireEvent.click(screen.getByTestId("roundtable-failed-banner-item-pragmatist"));
    const feedErr = screen.getByTestId("roundtable-feed-member-error");
    expect(feedErr).toHaveTextContent("工程落地");
    expect(feedErr).toHaveTextContent("席位执行异常");
    expect(feedErr).toHaveTextContent(failedError);
    expect(screen.queryByText("当前筛选条件下暂无匹配发言")).toBeNull();

    // All live seats failed with zero posts shows all-failed empty state when unfiltered
    const allFailedSnap = makeRoundtableSnapshot({
      phase: "running",
      members: [
        {
          name: "architect",
          displayName: "架构视角",
          role: "worker",
          status: "stopped",
          model: "antigravity-gemini-4-neon",
          stepCount: 0,
          unreadCount: 0,
          failed: true,
          lastError: "Connection timeout",
        },
        {
          name: "critic",
          displayName: "风险审查",
          role: "worker",
          status: "stopped",
          model: "gpt-6.2-astra",
          stepCount: 0,
          unreadCount: 0,
          failed: true,
          lastError: "Model unavailable",
        },
      ],
      posts: [],
      totalPosts: 0,
    });

    rerender(
      <ToastProvider>
        <SwarmBoardDrawer
          open
          onOpenChange={() => {}}
          snapshot={allFailedSnap}
          sessionId="sess-rt-all-err"
          auth={MOCK_AUTH}
        />
      </ToastProvider>,
    );

    // Clear seat filter from previous click
    fireEvent.click(screen.getByText("查看全员"));
    expect(screen.getByTestId("roundtable-feed-all-failed")).toHaveTextContent("本轮圆桌席位均执行异常");
    expect(screen.queryByText("圆桌席位正在独立思考")).toBeNull();
  });
});
