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
  ROUNDTABLE_STAGE_STEPS,
  buildRoundtableHandoffDraftText,
  buildRoundtableHandoffPayload,
  formatRoundtableEffortLabel,
  groupRoundtablePostsByRound,
  pickPreferredAntigravityModel,
  roundtablePostSpeakerName,
  roundtablePostTagMeta,
  roundtableStageMeta,
} from "./roundtableUtils";
import { latestSwarmSnapshot } from "../../lib/chat/swarmDetect";
import { filterTimelineInputMessages } from "./messageRenderer/processCoalesce";
import { swarmGapStatus } from "./processWaitStatus";
import { timelineMessagesFingerprint } from "./timelineProjection";

const wave4Mocks = vi.hoisted(() => ({
  sendSwarmSteer: vi.fn(),
  requestSwarmTerminate: vi.fn(),
  addRoundtableMember: vi.fn(),
  triggerRoundtableNextRound: vi.fn(),
  concludeRoundtable: vi.fn(),
  pauseRoundtable: vi.fn(),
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
    pauseRoundtable: wave4Mocks.pauseRoundtable,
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
    expect(screen.getByTestId("roundtable-cost-badge")).toHaveTextContent("约 62 积分");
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
    let finishRound!: () => void;
    wave4Mocks.triggerRoundtableNextRound.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishRound = () => resolve({
            ok: true,
            action: "next_round",
            roundtableId: "rt-1113-demo",
            cycle: 2,
            round: 4,
          });
        }),
    );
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
      expect(wave4Mocks.sendSwarmSteer).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("roundtable-command-input")).toHaveValue("");
    });

    // Next round
    fireEvent.click(screen.getByTestId("roundtable-next-round-btn"));
    expect(wave4Mocks.triggerRoundtableNextRound).toHaveBeenCalledWith(MOCK_AUTH, "sess-rt-paused", {});
    expect(wave4Mocks.triggerRoundtableNextRound).toHaveBeenCalledTimes(1);

    // Dispatch does not mean the next round has settled. Conclude is locked in flight.
    expect(screen.getByTestId("roundtable-conclude-btn")).toBeDisabled();
    fireEvent.click(screen.getByTestId("roundtable-conclude-btn"));
    expect(wave4Mocks.concludeRoundtable).not.toHaveBeenCalled();
    finishRound();
    await waitFor(() => {
      expect(screen.getByTestId("roundtable-conclude-btn")).toBeEnabled();
    });
    expect(wave4Mocks.concludeRoundtable).not.toHaveBeenCalled();

    // Conclude
    fireEvent.click(screen.getByTestId("roundtable-conclude-btn"));
    await waitFor(() => {
      expect(wave4Mocks.concludeRoundtable).toHaveBeenCalledWith(MOCK_AUTH, "sess-rt-paused", {});
      expect(wave4Mocks.concludeRoundtable).toHaveBeenCalledTimes(1);
      expect(screen.getByText("已拍板结案，决议纪要已生成")).toBeInTheDocument();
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
    expect(failedCard.className).toContain("oc-callout-danger");
    expect(screen.getByTestId("roundtable-inline-seat-failed-pragmatist")).toHaveTextContent("异常");
    const errEl = screen.getByTestId("roundtable-inline-seat-error-pragmatist");
    expect(errEl).toHaveTextContent("模型请求较多，请稍后再试。");
    expect(errEl).toHaveAttribute("title", "模型请求较多，请稍后再试。");

    // Working indicator on active working non-failed seat
    expect(screen.getByTestId("roundtable-inline-seat-working-critic")).toHaveTextContent("思考中");

    // Recent posts render human-readable speaker names rather than raw slugs
    const card = screen.getByTestId("swarm-inline-card");
    expect(card).toHaveTextContent("架构视角");
    expect(card).toHaveTextContent("主席");
    expect(card).toHaveTextContent("圆桌主持人");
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

    const reason = "模型服务的可用额度不足。";
    const failedPill = screen.getByTestId("roundtable-seat-pragmatist");
    expect(failedPill).toHaveAttribute("data-failed", "true");
    expect(failedPill.className).toContain("oc-callout-danger");
    expect(failedPill.getAttribute("title")).toContain(`异常：${reason}`);
    expect(screen.getByTestId("roundtable-seat-failed-tag-pragmatist")).toHaveTextContent("异常");

    const banner = screen.getByTestId("roundtable-failed-seats-banner");
    expect(banner).toHaveTextContent("工程落地");
    expect(banner).toHaveTextContent(reason);

    // Clicking failed seat in banner focuses that seat and shows dedicated error card in feed
    fireEvent.click(screen.getByTestId("roundtable-failed-banner-item-pragmatist"));
    const feedErr = screen.getByTestId("roundtable-feed-member-error");
    expect(feedErr).toHaveTextContent("工程落地");
    expect(feedErr).toHaveTextContent("席位执行异常");
    expect(feedErr).toHaveTextContent(reason);
    expect(screen.queryByText("当前筛选条件下暂无匹配发言")).toBeNull();

    expect(document.body.innerHTML).not.toContain(failedError);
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

  it("supports 6-stage roundtable utils, effort labels, briefing speaker/tag, and round 0 grouping (OCV5-1128)", () => {
    expect(ROUNDTABLE_STAGE_STEPS.map((s) => s.stage)).toEqual([
      "planning",
      "opening",
      "cross_exam",
      "judging",
      "paused_for_user",
      "concluded",
    ]);
    expect(roundtableStageMeta("planning")).toEqual({
      stage: "planning",
      label: "摸排组局",
      tone: "accent",
      index: 0,
      isLive: true,
      isPaused: false,
      isConcluded: false,
    });
    expect(roundtableStageMeta("concluded").index).toBe(5);
    expect(roundtablePostTagMeta("briefing")?.label).toBe("摸排简报");
    expect(roundtablePostSpeakerName("chair-planner", undefined, "briefing")).toBe("主模型组局");
    expect(roundtablePostSpeakerName("chair-planner")).toBe("主模型组局");

    expect(formatRoundtableEffortLabel("low")).toBe("轻量");
    expect(formatRoundtableEffortLabel("medium")).toBe("中等");
    expect(formatRoundtableEffortLabel("HIGH")).toBe("深度");
    expect(formatRoundtableEffortLabel("xhigh")).toBe("极深");
    expect(formatRoundtableEffortLabel("")).toBeNull();
    expect(formatRoundtableEffortLabel(undefined)).toBeNull();

    const groups = groupRoundtablePostsByRound([
      { seq: 2, agent: "architect", text: "立论", mentions: [], round: 1, cycle: 1, tag: "position" },
      { seq: 1, agent: "chair-planner", text: "简报", mentions: [], round: 0, cycle: 1, tag: "briefing" },
    ]);
    expect(groups.map((g) => g.round)).toEqual([0, 1]);
    expect(groups[0]?.posts.map((p) => p.seq)).toEqual([1]);
    expect(groups[1]?.posts.map((p) => p.seq)).toEqual([2]);
  });

  it("makes manual handoff secondary when the main model owns execution", () => {
    const snapshot = makeRoundtableSnapshot({ phase: "completed" });
    Object.assign(snapshot.roundtable!, {
      stage: "concluded", leaderExecutionRequested: true, resolutionPath: "roundtable/resolution-demo.md",
    });
    render(<ToastProvider><SwarmInlineCard snapshot={snapshot} onRoundtableHandoff={vi.fn()} onOpenBoard={() => {}} /></ToastProvider>);
    expect(screen.getByText("主模型负责执行，进度和结果见对话")).toBeInTheDocument();
    expect(screen.queryByTestId("roundtable-handoff-solo-btn")).toBeNull();
    fireEvent.click(screen.getByText("手动转交"));
    expect(screen.getByTestId("roundtable-handoff-solo-btn")).toBeInTheDocument();
  });

  it("keeps legacy planning details in the drawer but shows no board during the leader's work", () => {
    const planningSnap = makeRoundtableSnapshot({
      phase: "running",
      members: [],
      posts: [],
      totalPosts: 0,
      roundtable: {
        roundtableId: "rt-phase0-plan",
        stage: "planning",
        round: 0,
        cycle: 1,
        roundsPerCycle: 3,
        maxCycles: 3,
        blindOpeningRevealed: false,
        plannerModel: "antigravity-gemini-4-neon",
        whiteboard: undefined,
        lastVerdict: undefined,
        lastJudgeReason: undefined,
        totalCostUsd: undefined,
      },
    });

    render(
      <ToastProvider>
        <SwarmBoardDrawer
          open
          onOpenChange={() => {}}
          snapshot={planningSnap}
          sessionId="sess-rt-plan"
          auth={MOCK_AUTH}
        />
      </ToastProvider>,
    );

    const stepper = screen.getByTestId("roundtable-stage-stepper");
    expect(stepper.querySelectorAll("[data-stage]")).toHaveLength(6);
    expect(stepper.querySelector('[data-stage="planning"]')).toHaveAttribute("data-active", "true");

    expect(screen.getByTestId("roundtable-stage-badge")).toHaveTextContent("摸排组局");
    expect(screen.getByTestId("roundtable-cycle-round-badge")).toHaveTextContent("会前摸排");
    expect(screen.getByTestId("roundtable-header-progress-badge")).toHaveTextContent(
      "主模型摸排中 · Gemini 4 Neon",
    );

    expect(screen.getByTestId("roundtable-seat-strip-planning")).toHaveTextContent(
      "主模型正在动态组建席位…",
    );
    expect(screen.getByTestId("roundtable-seat-strip")).not.toHaveTextContent("席位 0");

    const feedPlanning = screen.getByTestId("roundtable-feed-planning");
    expect(feedPlanning).toHaveTextContent("主模型正在摸排与动态组局");
    expect(screen.getByTestId("roundtable-feed-planning-model")).toHaveTextContent("Gemini 4 Neon");

    expect(screen.getByTestId("roundtable-whiteboard-empty")).toHaveTextContent(
      "主模型正在摸排议题背景并规划席位，完成后将在此呈现共享简报与组局说明。",
    );

    cleanup();

    render(
      <ToastProvider>
        <SwarmInlineCard snapshot={planningSnap} onOpenBoard={() => {}} />
        <PinnedSwarmDock snapshot={planningSnap} onOpenBoard={() => {}} />
      </ToastProvider>,
    );
    expect(screen.queryByTestId("swarm-inline-card")).toBeNull();
    expect(screen.queryByTestId("pinned-swarm-dock")).toBeNull();
  });

  it("keeps ordinary leader steps and unrelated delegates while hiding internal roundtable runs", () => {
    const messages: ChatMessage[] = [
      { id: "start", role: "assistant", text: "先核查入口。", ts: 1 },
      { id: "internal", role: "agent-group", text: "planner", ts: 2, _delegateRunId: "dlg-rt-1" },
      { id: "live", role: "delegate-progress", text: "seat", ts: 3, runId: "dlg-rt-2" },
      { id: "replay", role: "agent-group", text: "judge", ts: 4, runId: "dlg-rt-3", _source: "server" },
      { id: "other", role: "agent-group", text: "other", ts: 5, runId: "dlg-4" },
      { id: "work", role: "tool", toolName: "Read", text: "", ts: 6 },
      { id: "answer", role: "assistant", text: "核查完成。", ts: 7 },
    ];
    expect(filterTimelineInputMessages(messages, "replay").map((m) => m.id))
      .toEqual(["start", "other", "work", "answer"]);
    expect(messages).toHaveLength(7);
  });

  it("waits for opening even with a preselected roster and keeps one board across replay", () => {
    const sess = createSession({ id: "sess-rt-start", agentId: "main" });
    sess._sendingInFlight = true;
    sess._activeClientMessageId = "cmid-start";
    const base = makeRoundtableSnapshot({ posts: [], totalPosts: 0 });
    const planning = { ...base, roundtable: { ...base.roundtable!, stage: "planning" as const, round: 0 } };
    const opening = { ...base, revision: 5, roundtable: { ...base.roundtable!, stage: "opening" as const, round: 1 } };
    const publish = (snapshot: SwarmSnapshot, frameSeq: number) => applyOutboundMessage(sess, {
      type: "outbound.message", sessionKey: "k-rt-start", channel: "webchat",
      peer: { id: "sess-rt-start", kind: "dm" }, clientMessageId: "cmid-start", frameSeq, isFinal: false,
      blocks: [{ kind: "swarm_snapshot", blockId: "rt-1", snapshot }],
    });
    const leader: ChatMessage = { id: "first", role: "assistant", text: "先检查入口。", ts: 1 };
    sess.messages.push(leader);
    publish(planning, 1);
    const key = timelineMessagesFingerprint(sess.messages);
    expect(latestSwarmSnapshot(sess.messages)).toBeNull();
    expect(filterTimelineInputMessages(sess.messages, key)).toEqual([leader]);
    publish(opening, 2);
    publish(planning, 3); // stale frame after reconnect
    expect(timelineMessagesFingerprint(sess.messages)).not.toBe(key);
    const visible = filterTimelineInputMessages(sess.messages, "opened");
    expect(visible.map((m) => m.role)).toEqual(["assistant", "tool"]);
    const current = latestSwarmSnapshot(visible);
    expect(current?.roundtable?.stage).toBe("opening");
    expect(swarmGapStatus({ messages: [leader], narrative: true }, current, null)?.text).toBe("圆桌讨论中");
  });

  it("renders round 0 briefing post, seat effort & selectionReason, rationale, and collapsible whiteboard briefing (OCV5-1128)", () => {
    const longBriefingTail = "【尾部关键核实结论】网关路由层采用单写多读缓冲队列。";
    const longBriefing = `${"议题前置摸排事实与代码上下文核实：已检查支付网关核心流水线、幂等键表结构与熔断阈值配置。".repeat(8)}${longBriefingTail}`;
    expect(longBriefing.length).toBeGreaterThan(260);

    const phase0DoneSnap = makeRoundtableSnapshot({
      phase: "running",
      members: [
        {
          name: "architect",
          displayName: "架构视角",
          family: "Gemini 4 Neon",
          stance: "方案架构与扩展性",
          effort: "xhigh",
          selectionReason: "主导分布式支付主干设计与跨区一致性权衡",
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
          effort: "high",
          selectionReason: "专攻故障注入、双写脑裂与资金安全兜底",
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
          effort: "low",
          selectionReason: "快速核算工期与灰度发布成本",
          role: "worker",
          status: "waiting",
          model: "deepseek-v4-flash",
          stepCount: 1,
          unreadCount: 0,
        },
      ],
      posts: [
        {
          seq: 1,
          agent: "chair-planner",
          channel: "main",
          text: "已完成仓库前置摸排，锁定网关路由与账本幂等键两处核心约束。",
          mentions: [],
          round: 0,
          cycle: 1,
          tag: "briefing",
        },
        {
          seq: 2,
          agent: "architect",
          channel: "main",
          text: "基于 #1 摸排简报，建议首期优先落地全局幂等账本。",
          mentions: [],
          round: 1,
          cycle: 1,
          tag: "position",
          blindHidden: false,
        },
      ],
      totalPosts: 2,
      roundtable: {
        roundtableId: "rt-phase0-briefing",
        stage: "opening",
        round: 1,
        cycle: 1,
        roundsPerCycle: 3,
        maxCycles: 3,
        blindOpeningRevealed: true,
        plannerModel: "antigravity-gemini-4-neon",
        planningBriefing: longBriefing,
        planningRationale: "挑选架构、风控、落地三视角并按任务复杂度分层分配思考强度。",
        planningFallback: true,
      },
    });

    render(
      <ToastProvider>
        <SwarmBoardDrawer
          open
          onOpenChange={() => {}}
          snapshot={phase0DoneSnap}
          sessionId="sess-rt-brief"
          auth={MOCK_AUTH}
        />
      </ToastProvider>,
    );

    // Round 0 group & briefing post card
    const round0Group = screen.getByTestId("roundtable-round-group-0");
    expect(round0Group).toHaveTextContent("会前摸排与组局");
    expect(round0Group).not.toHaveTextContent("第 0 轮");
    const briefingPost = screen.getByTestId("roundtable-post-1");
    expect(briefingPost).toHaveTextContent("主模型组局");
    expect(briefingPost).toHaveTextContent("Gemini 4 Neon");
    expect(screen.getByTestId("roundtable-post-tag-1")).toHaveTextContent("摸排简报");
    const speakerBtn = within(briefingPost).getByRole("button", { name: "主模型组局" });
    expect(speakerBtn).toBeDisabled();

    // Collapse round 0, then click #1 reference in post #2 -> auto-expands round 0
    fireEvent.click(screen.getByTestId("roundtable-round-toggle-0"));
    expect(screen.queryByTestId("roundtable-post-1")).toBeNull();
    fireEvent.click(within(screen.getByTestId("roundtable-post-2")).getByRole("button", { name: "#1" }));
    expect(screen.getByTestId("roundtable-post-1")).toBeInTheDocument();

    // Seat strip effort tags and title details
    expect(screen.getByTestId("roundtable-seat-effort-architect")).toHaveTextContent("极深");
    expect(screen.getByTestId("roundtable-seat-effort-critic")).toHaveTextContent("深度");
    expect(screen.getByTestId("roundtable-seat-effort-pragmatist")).toHaveTextContent("轻量");
    const archPillTitle = screen.getByTestId("roundtable-seat-architect").getAttribute("title") ?? "";
    expect(archPillTitle).toContain("思考强度：极深");
    expect(archPillTitle).toContain("选席理由：主导分布式支付主干设计与跨区一致性权衡");

    // Whiteboard shared briefing section + fallback + collapse/expand
    const wbBriefing = screen.getByTestId("roundtable-wb-briefing");
    expect(wbBriefing).toHaveTextContent("共享摸排简报");
    expect(screen.getByTestId("roundtable-wb-briefing-model")).toHaveTextContent("Gemini 4 Neon");
    expect(screen.getByTestId("roundtable-wb-briefing-fallback")).toHaveTextContent("回退");
    expect(screen.getByTestId("roundtable-wb-briefing-rationale")).toHaveTextContent(
      "挑选架构、风控、落地三视角并按任务复杂度分层分配思考强度。",
    );
    expect(screen.getByTestId("roundtable-wb-briefing-text")).not.toHaveTextContent(longBriefingTail);
    const toggleBtn = screen.getByTestId("roundtable-wb-briefing-toggle");
    expect(toggleBtn).toHaveTextContent("展开完整简报");
    fireEvent.click(toggleBtn);
    expect(screen.getByTestId("roundtable-wb-briefing-text")).toHaveTextContent(longBriefingTail);
    expect(toggleBtn).toHaveTextContent("收起简报");

    cleanup();

    // Only seats speak in this preview. The full briefing and rationale remain in the drawer.
    render(
      <ToastProvider>
        <SwarmInlineCard snapshot={phase0DoneSnap} onOpenBoard={() => {}} />
      </ToastProvider>,
    );
    if (!screen.queryByTestId("roundtable-inline-seat-grid")) {
      fireEvent.click(screen.getByTestId("swarm-collapse-toggle"));
    }
    expect(screen.queryByText(phase0DoneSnap.roundtable!.planningRationale!)).toBeNull();
    const archEffort = screen.getByTestId("roundtable-inline-seat-effort-architect");
    expect(archEffort).toHaveTextContent("极深");
    expect(archEffort).toHaveAttribute("title", "思考强度：极深");

    const archSubtitle = screen.getByTestId("roundtable-inline-seat-subtitle-architect");
    expect(archSubtitle).toHaveTextContent("方案架构与扩展性");
    expect(archSubtitle.getAttribute("title")).toContain("视角：方案架构与扩展性");
    expect(archSubtitle.getAttribute("title")).toContain(
      "选席理由：主导分布式支付主干设计与跨区一致性权衡",
    );

    const criticSubtitle = screen.getByTestId("roundtable-inline-seat-subtitle-critic");
    expect(criticSubtitle).toHaveTextContent("专攻故障注入、双写脑裂与资金安全兜底");

    const inlineCard = screen.getByTestId("swarm-inline-card");
    expect(inlineCard).not.toHaveTextContent("主模型组局");
    expect(inlineCard).not.toHaveTextContent(phase0DoneSnap.posts[0]!.text);
    expect(inlineCard).toHaveTextContent(phase0DoneSnap.posts[1]!.text);
  });

  it("supports sideband pause fallback when active roundtable has no onStopSwarm, prevents double-click, and preserves onStopSwarm / classic swarm behavior (OCV5-1130)", async () => {
    let resolvePause!: (value: {
      ok: true;
      action: "pause";
      roundtableId: string;
      interrupted: boolean;
      stage?: string;
    }) => void;
    wave4Mocks.pauseRoundtable.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePause = resolve;
        }),
    );

    const runningSnap = makeRoundtableSnapshot({
      phase: "running",
      roundtable: {
        ...makeRoundtableSnapshot().roundtable!,
        stage: "cross_exam",
        round: 4,
        cycle: 2,
      },
    });

    const { rerender } = render(
      <ToastProvider>
        <SwarmBoardDrawer
          open
          onOpenChange={() => {}}
          snapshot={runningSnap}
          sessionId="sess-rt-sideband"
          auth={MOCK_AUTH}
        />
      </ToastProvider>,
    );

    // Sideband running roundtable without onStopSwarm still shows "暂停圆桌"
    const pauseTrigger = screen.getByTestId("swarm-abort-trigger");
    expect(pauseTrigger).toHaveTextContent("暂停圆桌");
    fireEvent.click(pauseTrigger);

    const confirmBar = screen.getByTestId("swarm-abort-confirm");
    expect(confirmBar).toBeInTheDocument();
    const confirmBtn = screen.getByTestId("swarm-abort-confirm-btn");
    fireEvent.click(confirmBtn);

    // Anti-reentry while pausing is in-flight
    expect(confirmBtn).toBeDisabled();
    expect(confirmBtn).toHaveTextContent("暂停中…");
    fireEvent.click(confirmBtn);
    expect(wave4Mocks.pauseRoundtable).toHaveBeenCalledTimes(1);
    expect(wave4Mocks.pauseRoundtable).toHaveBeenCalledWith(
      MOCK_AUTH,
      "sess-rt-sideband",
      "user_stop",
    );

    resolvePause({
      ok: true,
      action: "pause",
      roundtableId: "rt-1113-demo",
      interrupted: true,
      stage: "paused_for_user",
    });

    await waitFor(() => {
      expect(screen.queryByTestId("swarm-abort-confirm")).toBeNull();
    });
    expect(screen.getByText("已暂停圆桌讨论")).toBeInTheDocument();

    // Error toast when sideband pause fails
    wave4Mocks.pauseRoundtable.mockRejectedValueOnce(new Error("网络波动导致暂停失败"));
    fireEvent.click(screen.getByTestId("swarm-abort-trigger"));
    fireEvent.click(screen.getByTestId("swarm-abort-confirm-btn"));
    await waitFor(() => {
      expect(screen.getByText("网络波动导致暂停失败")).toBeInTheDocument();
    });
    expect(screen.getByTestId("swarm-abort-confirm-btn")).toBeEnabled();

    // When onStopSwarm IS provided (main WS turn active), call onStopSwarm instead of pauseRoundtable
    wave4Mocks.pauseRoundtable.mockClear();
    const onStopSwarm = vi.fn();
    rerender(
      <ToastProvider>
        <SwarmBoardDrawer
          open
          onOpenChange={() => {}}
          snapshot={runningSnap}
          sessionId="sess-rt-sideband"
          auth={MOCK_AUTH}
          onStopSwarm={onStopSwarm}
        />
      </ToastProvider>,
    );
    fireEvent.click(screen.getByTestId("swarm-abort-confirm-btn"));
    expect(onStopSwarm).toHaveBeenCalledTimes(1);
    expect(wave4Mocks.pauseRoundtable).not.toHaveBeenCalled();

    // Classic swarm without onStopSwarm keeps existing contract (no abort button)
    cleanup();
    render(
      <ToastProvider>
        <SwarmBoardDrawer
          open
          onOpenChange={() => {}}
          snapshot={makeClassicSwarmSnapshot()}
          sessionId="sess-classic"
          auth={MOCK_AUTH}
        />
      </ToastProvider>,
    );
    expect(screen.queryByTestId("swarm-abort-trigger")).toBeNull();
  });

  it("disables '再辩一轮' while running, enables it when paused, and shows concluding state & updated toast (OCV5-1130)", async () => {
    const runningSnap = makeRoundtableSnapshot({
      phase: "running",
      roundtable: {
        ...makeRoundtableSnapshot().roundtable!,
        stage: "cross_exam",
        round: 2,
      },
    });
    const pausedSnap = makeRoundtableSnapshot({
      phase: "interrupted",
      roundtable: {
        ...makeRoundtableSnapshot().roundtable!,
        stage: "paused_for_user",
        round: 2,
      },
    });

    const { rerender } = render(
      <ToastProvider>
        <SwarmBoardDrawer
          open
          onOpenChange={() => {}}
          snapshot={runningSnap}
          sessionId="sess-rt-cmd"
          auth={MOCK_AUTH}
        />
      </ToastProvider>,
    );

    const nextRoundBtn = screen.getByTestId("roundtable-next-round-btn");
    expect(nextRoundBtn).toBeDisabled();
    expect(nextRoundBtn).toHaveAttribute("title", "当前轮次运行中，暂停后可开启下一轮");
    fireEvent.click(nextRoundBtn);
    expect(wave4Mocks.triggerRoundtableNextRound).not.toHaveBeenCalled();

    // Transition to paused_for_user -> '再辩一轮' enabled
    rerender(
      <ToastProvider>
        <SwarmBoardDrawer
          open
          onOpenChange={() => {}}
          snapshot={pausedSnap}
          sessionId="sess-rt-cmd"
          auth={MOCK_AUTH}
        />
      </ToastProvider>,
    );
    const enabledNextRoundBtn = screen.getByTestId("roundtable-next-round-btn");
    expect(enabledNextRoundBtn).toBeEnabled();
    expect(enabledNextRoundBtn).not.toHaveAttribute("title");

    // Conclude button shows '结案中…' while pending and updated toast upon completion
    let resolveConclude!: (value: {
      ok: true;
      action: "conclude";
      roundtableId: string;
      resolutionPath?: string;
    }) => void;
    wave4Mocks.concludeRoundtable.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveConclude = resolve;
        }),
    );

    const concludeBtn = screen.getByTestId("roundtable-conclude-btn");
    expect(concludeBtn).toHaveTextContent("拍板结案");
    fireEvent.click(concludeBtn);
    expect(concludeBtn).toBeDisabled();
    expect(concludeBtn).toHaveTextContent("结案中…");

    resolveConclude({
      ok: true,
      action: "conclude",
      roundtableId: "rt-1113-demo",
      resolutionPath: "roundtable/resolution-rt-1113-demo.md",
    });

    await waitFor(() => {
      expect(screen.getByText("已拍板结案，决议纪要已生成")).toBeInTheDocument();
    });
    expect(concludeBtn).toHaveTextContent("拍板结案");
  });

  it("doesn't open a board for a stop before round one, including persisted Phase 0 snapshots", () => {
    const phase0PausedSnap = makeRoundtableSnapshot({
      phase: "interrupted",
      members: [],
      posts: [],
      totalPosts: 0,
      roundtable: {
        roundtableId: "rt-phase0-paused",
        stage: "paused_for_user",
        round: 0,
        cycle: 1,
        roundsPerCycle: 3,
        maxCycles: 3,
        blindOpeningRevealed: false,
      },
    });

    render(
      <ToastProvider>
        <SwarmBoardDrawer
          open
          onOpenChange={() => {}}
          snapshot={phase0PausedSnap}
          sessionId="sess-rt-p0-paused"
          auth={MOCK_AUTH}
        />
      </ToastProvider>,
    );

    expect(screen.getByTestId("roundtable-stage-badge")).toHaveTextContent("待你拍板");
    const headerBadge = screen.getByTestId("roundtable-cycle-round-badge");
    expect(headerBadge).toHaveTextContent("会前摸排");
    expect(headerBadge).not.toHaveTextContent("第 0/9 轮");

    cleanup();

    render(
      <ToastProvider>
        <SwarmInlineCard snapshot={phase0PausedSnap} onOpenBoard={() => {}} />
      </ToastProvider>,
    );
    expect(screen.queryByTestId("swarm-inline-card")).toBeNull();
    const row: ChatMessage = {
      id: "restored", role: "tool", toolName: SWARM_BOARD_TOOL_NAME, text: "", ts: 10,
      inputJson: { snapshot: phase0PausedSnap }, _turnTapeComplete: true, _source: "server",
    };
    expect(latestSwarmSnapshot([row])).toBeNull();
    expect(filterTimelineInputMessages([row], "restored")).toEqual([]);
    const paused = { ...row, inputJson: { snapshot: {
      ...phase0PausedSnap, roundtable: { ...phase0PausedSnap.roundtable!, round: 1 },
    } } };
    expect(filterTimelineInputMessages([paused], "paused")).toEqual([paused]);
  });

  it("distinguishes timed-out seats ('超时' + 0 发言) and concluded silent seats ('未发言') in seat strip and inline card", () => {
    const timeoutErr = "本轮思考或检索超时（已跳过，避免阻塞全桌）";
    const snap = makeRoundtableSnapshot({
      phase: "completed",
      members: [
        {
          name: "architect",
          displayName: "架构视角",
          family: "Gemini 4 Neon",
          stance: "方案架构",
          role: "worker",
          status: "waiting",
          model: "antigravity-gemini-4-neon",
          stepCount: 2,
          unreadCount: 0,
          costUsd: 0.03,
        },
        {
          name: "critic",
          displayName: "风险审查",
          family: "DeepSeek",
          stance: "故障边界",
          role: "worker",
          status: "stopped",
          model: "deepseek-v4-flash",
          stepCount: 0,
          activity: "本轮超时",
          failed: true,
          lastError: timeoutErr,
          unreadCount: 0,
          costUsd: 0.01,
        },
        {
          name: "silent-observer",
          displayName: "旁听专家",
          family: "GPT-6.2",
          stance: "合规复核",
          role: "worker",
          status: "waiting",
          model: "gpt-6.2-astra",
          stepCount: 0,
          activity: "尚未发言",
          unreadCount: 0,
          costUsd: 0,
        },
      ],
      roundtable: {
        ...makeRoundtableSnapshot().roundtable!,
        stage: "concluded",
      },
    });

    render(
      <ToastProvider>
        <SwarmBoardDrawer
          open
          onOpenChange={() => {}}
          snapshot={snap}
          sessionId="sess-rt-timeout-ui"
          auth={MOCK_AUTH}
        />
      </ToastProvider>,
    );

    const timeoutPill = screen.getByTestId("roundtable-seat-critic");
    expect(timeoutPill).toHaveAttribute("data-failed", "true");
    expect(timeoutPill).toHaveAttribute("data-timeout", "true");
    expect(timeoutPill.getAttribute("title")).toContain(`超时：${timeoutErr}`);
    expect(screen.getByTestId("roundtable-seat-failed-tag-critic")).toHaveTextContent("超时");

    const bannerItem = screen.getByTestId("roundtable-failed-banner-item-critic");
    expect(bannerItem).toHaveTextContent("0 发言");
    expect(bannerItem).toHaveTextContent(timeoutErr);

    expect(screen.getByTestId("roundtable-seat-absent-tag-silent-observer")).toHaveTextContent("未发言");

    cleanup();

    render(
      <ToastProvider>
        <SwarmInlineCard snapshot={snap} onOpenBoard={() => {}} />
      </ToastProvider>,
    );

    fireEvent.click(screen.getByTestId("swarm-collapse-toggle"));
    expect(screen.getByTestId("roundtable-inline-seat-failed-critic")).toHaveTextContent("超时");
    expect(screen.getByTestId("roundtable-inline-seat-absent-silent-observer")).toHaveTextContent("未发言");
  });

  it("renders archived fallback with transcriptPath/resolutionPath copy instead of '正在独立思考' for legacy truncated concluded snapshots", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const legacyArchivedSnap = makeRoundtableSnapshot({
      swarmId: "rt_4c48095bf527",
      phase: "completed",
      posts: [],
      totalPosts: 7,
      truncatedPosts: 7,
      lastPostSeq: 7,
      roundtable: {
        ...makeRoundtableSnapshot().roundtable!,
        roundtableId: "rt_4c48095bf527",
        stage: "concluded",
        round: 2,
        cycle: 1,
        blindOpeningRevealed: true,
        transcriptPath: "roundtable/transcript-rt_4c48095bf527.md",
        resolutionPath: "roundtable/resolution-rt_4c48095bf527.md",
      },
    });

    const { rerender } = render(
      <ToastProvider>
        <SwarmBoardDrawer
          open
          onOpenChange={() => {}}
          snapshot={legacyArchivedSnap}
          sessionId="sess-rt-archived"
          auth={MOCK_AUTH}
        />
      </ToastProvider>,
    );

    const archived = screen.getByTestId("roundtable-feed-archived");
    expect(archived).toHaveTextContent("本场圆桌已完成，共 7 条讨论记录已归档（完整记录见下方纪要文件）");
    expect(screen.queryByText(/圆桌席位正在独立思考/)).toBeNull();
    expect(screen.queryByText(/第 1 轮采用独立盲投/)).toBeNull();
    expect(screen.getByTestId("roundtable-archive-transcript-path")).toHaveTextContent(
      "roundtable/transcript-rt_4c48095bf527.md",
    );
    expect(screen.getByTestId("roundtable-archive-resolution-path")).toHaveTextContent(
      "roundtable/resolution-rt_4c48095bf527.md",
    );

    fireEvent.click(screen.getByTestId("roundtable-copy-transcript-path"));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("roundtable/transcript-rt_4c48095bf527.md");
    });

    // Error phase with 0 posts must also never show '正在独立思考'
    const errorEmptySnap = makeRoundtableSnapshot({
      phase: "error",
      posts: [],
      totalPosts: 0,
      truncatedPosts: undefined,
      roundtable: {
        ...makeRoundtableSnapshot().roundtable!,
        stage: "opening",
      },
    });
    rerender(
      <ToastProvider>
        <SwarmBoardDrawer
          open
          onOpenChange={() => {}}
          snapshot={errorEmptySnap}
          sessionId="sess-rt-err"
          auth={MOCK_AUTH}
        />
      </ToastProvider>,
    );
    expect(screen.getByTestId("roundtable-feed-archived")).toHaveTextContent("本场圆桌异常结束");
    expect(screen.queryByText(/圆桌席位正在独立思考/)).toBeNull();

    // Live active opening round with 0 posts & 0 truncatedPosts still shows '正在独立思考'
    const liveOpeningEmpty = makeRoundtableSnapshot({
      phase: "running",
      posts: [],
      totalPosts: 0,
      truncatedPosts: undefined,
      roundtable: {
        ...makeRoundtableSnapshot().roundtable!,
        stage: "opening",
        round: 1,
        blindOpeningRevealed: false,
      },
    });
    rerender(
      <ToastProvider>
        <SwarmBoardDrawer
          open
          onOpenChange={() => {}}
          snapshot={liveOpeningEmpty}
          sessionId="sess-rt-live-opening"
          auth={MOCK_AUTH}
        />
      </ToastProvider>,
    );
    expect(screen.getByTestId("roundtable-feed-empty")).toHaveTextContent("圆桌席位正在独立思考");
  });

  it("filters disallowed models from '+ 邀人' while keeping Kimi models, and keeps conclude button locked when accepted asynchronously", async () => {
    wave4Mocks.addRoundtableMember.mockResolvedValue({
      ok: true,
      action: "add_member",
      roundtableId: "rt-1113-demo",
      member: {
        name: "kimi-k3-seat",
        displayName: "Kimi K3.1 Pro",
        role: "worker",
        status: "working",
        model: "k3.1-pro",
        stepCount: 0,
        unreadCount: 0,
      },
      triggeredTurn: true,
    });
    wave4Mocks.concludeRoundtable.mockResolvedValue({
      ok: true,
      action: "conclude",
      roundtableId: "rt-1113-demo",
      status: "concluding",
      accepted: true,
    });

    const mixedModels: PublicModel[] = [
      { id: "box-api-claude-opus-5-5", label: "Claude Opus", provider: "anthropic" } as PublicModel,
      { id: "glm-5.3-flash-go", label: "GLM 5.3", provider: "zhipu" } as PublicModel,
      { id: "k3.1-pro", label: "Kimi K3.1 Pro", provider: "moonshot" } as PublicModel,
      { id: "gpt-6.2-astra", label: "GPT 6.2 Astra", provider: "openai" } as PublicModel,
    ];

    const pausedSnap = makeRoundtableSnapshot({
      phase: "completed",
      roundtable: {
        ...makeRoundtableSnapshot().roundtable!,
        stage: "paused_for_user",
      },
    });

    render(
      <ToastProvider>
        <SwarmBoardDrawer
          open
          onOpenChange={() => {}}
          snapshot={pausedSnap}
          sessionId="sess-rt-kimi-async"
          auth={MOCK_AUTH}
          myAgents={[]}
          models={mixedModels}
        />
      </ToastProvider>,
    );

    // 1. Invite popover excludes Claude/GLM and defaults to Kimi k3.1-pro
    fireEvent.click(screen.getByTestId("roundtable-invite-trigger"));
    const modelSelect = (await screen.findByTestId("roundtable-invite-model-select")) as HTMLSelectElement;
    const optionValues = Array.from(modelSelect.options).map((o) => o.value);
    expect(optionValues).toEqual(["k3.1-pro", "gpt-6.2-astra"]);
    expect(modelSelect.value).toBe("k3.1-pro");

    fireEvent.click(screen.getByTestId("roundtable-invite-submit"));
    await waitFor(() => {
      expect(wave4Mocks.addRoundtableMember).toHaveBeenCalledWith(
        MOCK_AUTH,
        "sess-rt-kimi-async",
        expect.objectContaining({ model: "k3.1-pro", triggerTurn: true }),
      );
    });

    // 2. Async conclude returns status='concluding', shows toast and keeps button disabled
    const concludeBtn = screen.getByTestId("roundtable-conclude-btn");
    fireEvent.click(concludeBtn);
    await waitFor(() => {
      expect(screen.getByText("已拍板，正在生成决议纪要…")).toBeInTheDocument();
    });
    expect(concludeBtn).toBeDisabled();
    expect(concludeBtn).toHaveTextContent("结案中…");
  });

  it("applies Soft Studio classes across RoundtableInlineCard and RoundtableDrawer without harsh legacy chrome", () => {
    const runningSnap = makeRoundtableSnapshot();
    render(
      <ToastProvider>
        <SwarmInlineCard snapshot={runningSnap} onOpenBoard={() => {}} />
      </ToastProvider>,
    );

    const inlineCard = screen.getByTestId("swarm-inline-card");
    expect(inlineCard.className).toContain("oc-swarm-studio-card");
    expect(inlineCard).toHaveClass("oc-surface-card");
    expect(inlineCard.className).not.toContain("oc-border-breathe");

    const openBtn = screen.getByTestId("swarm-open-board-btn");
    expect(openBtn.className).toContain("oc-swarm-studio-cta");
    expect(openBtn.className).not.toContain("oc-btn-accent-craft");

    if (!screen.queryByTestId("roundtable-inline-seat-grid")) {
      fireEvent.click(screen.getByTestId("swarm-collapse-toggle"));
    }
    const workingSeat = screen.getByTestId("roundtable-inline-seat-critic");
    expect(workingSeat.className).toContain("oc-swarm-seat-working");

    const idleSeat = screen.getByTestId("roundtable-inline-seat-architect");
    expect(idleSeat.className).toContain("oc-studio-well");

    cleanup();

    const concludedSnap = makeRoundtableSnapshot({
      phase: "completed",
      roundtable: {
        ...makeRoundtableSnapshot().roundtable!,
        stage: "concluded",
      },
    });

    render(
      <ToastProvider>
        <SwarmBoardDrawer
          open
          onOpenChange={() => {}}
          snapshot={concludedSnap}
          sessionId="sess-rt-studio"
          auth={MOCK_AUTH}
          onRoundtableHandoff={() => {}}
        />
      </ToastProvider>,
    );

    const drawer = screen.getByTestId("swarm-board-drawer");
    expect(drawer.className).toContain("oc-swarm-studio-card");
    expect(drawer.innerHTML).not.toContain("bg-grad-cta");
    expect(screen.getByTestId("roundtable-header-bar").className).toContain("oc-swarm-studio-top");
    expect(screen.getByTestId("roundtable-judge-hint").className).toContain("oc-studio-tint");
    expect(screen.getByTestId("roundtable-judge-hint")).toHaveAttribute("data-edge", "left");
    expect(screen.getByTestId("roundtable-handoff-bar").className).toContain("oc-studio-tint");
    expect(screen.getByTestId("roundtable-handoff-bar")).toHaveAttribute("data-tone", "success");
  });
});
