import "@testing-library/jest-dom/vitest";
import { resolveTurnErrorCard as resolveFromBarrel } from "@openclaude/client-core";
import { resolveTurnErrorCard } from "@openclaude/client-core/chat/turnErrorCardResolver";
import { USER_ERROR_CATALOG } from "@openclaude/protocol/browser";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { ChatMessage } from "../../../lib/chat/model";
import { commitErrorCardSnapshot, freezeErrorCardSnapshots } from "../../../lib/chat/render";
import { MessageList } from "../../MessageRenderer";
import { AssistantCard, type RenderCtx } from "../cards";
import { TurnStatusCard } from "../TurnErrorNotice";

vi.mock("../../../lib/clientFriction", () => ({
  reportClientFriction: vi.fn(() => "eid"),
  reportClientFrictionOnce: vi.fn(() => "eid"),
  resetClientFrictionOnceForTests: vi.fn(),
}));

afterEach(cleanup);

const IDLE_CTX: RenderCtx = { isLast: true, sending: false, inActiveTurn: true };

function msg(over: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: "m-err-1",
    role: "assistant",
    text: "",
    ts: 1,
    _clientMessageId: "u-1",
    ...over,
  } as ChatMessage;
}

describe("resolveTurnErrorCard: barrel & monotonic snapshot lock (OCV5-1181)", () => {
  test("client-core 公共入口具名导出与子路径模块为同一函数引用", () => {
    expect(resolveFromBarrel).toBe(resolveTurnErrorCard);
  });

  test("冻结快照铁律：NO_RESPONSE/PHANTOM_TURN 命中有效 frozenCard 时绝不被「这轮没有回复」覆写", () => {
    const waivedRow = msg({
      _errorCode: "NO_RESPONSE",
      usage: { waived: true },
    });
    commitErrorCardSnapshot(waivedRow);
    const resolvedWaived = resolveTurnErrorCard(waivedRow);
    expect(resolvedWaived.kind).toBe("card");
    expect(resolvedWaived.card).toMatchObject({
      source: "frozen_snapshot",
      tone: "attention",
      title: "本轮已自动免单",
      fixedBody: "任务未能产生有效回复。本轮未扣费，并已发送站内信说明。",
    });

    const redLockedRow = msg({
      id: "m-red-locked",
      _errorCode: "PHANTOM_TURN",
      usage: { waived: true },
      _errorCardSnapshot: {
        disposition: "card",
        tone: "red",
        title: "任务执行失败",
        message: "首次冻结的红卡正文不可改写。",
      },
    });
    const resolvedLocked = resolveTurnErrorCard(redLockedRow);
    expect(resolvedLocked.kind).toBe("card");
    expect(resolvedLocked.card).toMatchObject({
      source: "frozen_snapshot",
      tone: "failed",
      title: "任务执行失败",
      fixedBody: "首次冻结的红卡正文不可改写。",
    });

    render(<AssistantCard msg={redLockedRow} ctx={IDLE_CTX} cb={{}} />);
    const alert = screen.getByRole("alert");
    expect(alert).toHaveAttribute("data-notice-tone", "failed");
    expect(alert).toHaveTextContent("任务执行失败");
    expect(alert).toHaveTextContent("首次冻结的红卡正文不可改写。");
    expect(screen.queryByText("这轮没有回复")).toBeNull();
  });

  test("无冻结快照时 NO_RESPONSE 保持默认兜底文案且按真实免单决定色调", () => {
    const unwaived = resolveTurnErrorCard(msg({ _errorCode: "NO_RESPONSE" }));
    expect(unwaived.kind).toBe("card");
    expect(unwaived.card).toMatchObject({
      source: "presented_error",
      tone: "failed",
      title: "这轮没有回复",
      waived: false,
    });

    const waived = resolveTurnErrorCard(
      msg({ _errorCode: "NO_RESPONSE", usage: { waived: true } }),
    );
    expect(waived.kind).toBe("card");
    expect(waived.card).toMatchObject({
      source: "presented_error",
      tone: "attention",
      title: "这轮没有回复",
      waived: true,
    });
  });

  test("已封口失败行上的旧软卡「结果正在收尾」允许重算为红卡，非软卡快照保持锁定", () => {
    const soft = {
      disposition: "card" as const,
      tone: "yellow" as const,
      title: "结果正在收尾",
      message: "结果正在自动同步，已生成的内容已保留，不会重复扣费。",
    };
    const sealedSoft = resolveTurnErrorCard(
      msg({
        _errorCode: "ENGINE_ERROR",
        _errorDetail: "BOX_REPLAY_PENDING",
        _turnTapeComplete: true,
        _dispatchOutcome: "crashed",
        _errorCardSnapshot: soft,
      }),
    );
    expect(sealedSoft.card).toMatchObject({
      source: "presented_error",
      tone: "failed",
      title: "任务执行失败",
    });

    const unsealedSoft = resolveTurnErrorCard(
      msg({
        _errorCode: "ENGINE_ERROR",
        _errorDetail: "BOX_REPLAY_PENDING",
        _errorCardSnapshot: soft,
      }),
    );
    expect(unsealedSoft.card).toMatchObject({
      source: "frozen_snapshot",
      tone: "attention",
      title: "结果正在收尾",
    });
  });
});

describe("resolveTurnErrorCard & TurnStatusCard: 根治 _turnStatusRecord 红变黄与伪免单", () => {
  test.each(["engine_error", "upstream_failed", "runner_crashed"] as const)(
    "未免单崩溃状态卡 %s 保持 failed 红卡且不谎报免单",
    (code) => {
      const row = msg({
        id: `status-${code}`,
        role: "system",
        _turnStatusRecord: true,
        _dispatchTerminal: true,
        _errorCode: code,
      });
      const resolved = resolveTurnErrorCard(row);
      expect(resolved.kind).toBe("card");
      expect(resolved.card).toMatchObject({
        role: "status",
        tone: "failed",
        waived: false,
      });

      render(<TurnStatusCard msg={row} cb={{}} currentTurn />);
      const status = screen.getByRole("status");
      expect(status).toHaveAttribute("data-notice-tone", "failed");
      expect(status).not.toHaveTextContent("本轮已自动免单");
      cleanup();
    },
  );

  test.each(["LIVENESS_TIMEOUT", "IDLE_TIMEOUT", "NO_RESPONSE", "PHANTOM_TURN"] as const)(
    "可免单码 %s 在 _turnStatusRecord 上按真实 usage.waived 决定标题与色调",
    (code) => {
      const unwaivedRow = msg({
        id: `status-unwaived-${code}`,
        role: "system",
        _turnStatusRecord: true,
        _errorCode: code,
      });
      const unwaived = resolveTurnErrorCard(unwaivedRow);
      expect(unwaived.card).toMatchObject({
        role: "status",
        tone: "failed",
        title: "任务未正常完成",
        waived: false,
      });
      render(<TurnStatusCard msg={unwaivedRow} cb={{}} currentTurn />);
      const unwaivedCard = screen.getByRole("status");
      expect(unwaivedCard).toHaveAttribute("data-notice-tone", "failed");
      expect(unwaivedCard).not.toHaveTextContent("本轮已自动免单");
      cleanup();

      const waivedRow = msg({
        id: `status-waived-${code}`,
        role: "system",
        _turnStatusRecord: true,
        _errorCode: code,
        usage: { waived: true },
      });
      const waived = resolveTurnErrorCard(waivedRow);
      expect(waived.card).toMatchObject({
        role: "status",
        tone: "attention",
        title: "本轮已自动免单",
        waived: true,
      });
      render(<TurnStatusCard msg={waivedRow} cb={{}} currentTurn />);
      const waivedCard = screen.getByRole("status");
      expect(waivedCard).toHaveAttribute("data-notice-tone", "attention");
      expect(waivedCard).toHaveTextContent("本轮已自动免单");
      cleanup();
    },
  );

  test.each([
    "dispatch_not_accepted",
    "dispatch_lost",
    "admission_restart_unexecuted",
    "service_restart",
  ] as const)("未计费拒绝/预期重启状态卡 %s 保持 attention 黄卡", (code) => {
    const row = msg({
      id: `status-expected-${code}`,
      role: "system",
      _turnStatusRecord: true,
      _errorCode: code,
    });
    const resolved = resolveTurnErrorCard(row);
    expect(resolved.kind).toBe("card");
    expect(resolved.card).toMatchObject({
      role: "status",
      tone: "attention",
    });

    render(<TurnStatusCard msg={row} cb={{}} currentTurn />);
    expect(screen.getByRole("status")).toHaveAttribute("data-notice-tone", "attention");
    cleanup();
  });

  test("_turnStatusRecord 命中有效 frozenCard 时锁定冻结色调与标题", () => {
    const row = msg({
      id: "status-frozen-red",
      role: "system",
      _turnStatusRecord: true,
      _errorCode: "dispatch_lost",
      _errorCardSnapshot: {
        disposition: "card",
        tone: "red",
        title: "已冻结失败标题",
        message: "已冻结失败正文",
      },
    });
    render(<TurnStatusCard msg={row} cb={{}} currentTurn />);
    const status = screen.getByRole("status");
    expect(status).toHaveAttribute("data-notice-tone", "failed");
    expect(status).toHaveTextContent("已冻结失败标题");
    expect(status).toHaveTextContent("已冻结失败正文");
  });

  test("挂起等待恢复裁决的 _turnStatusRecord 不提前绘制卡片", () => {
    const row = msg({
      id: "status-held",
      role: "system",
      _turnStatusRecord: true,
      _errorCode: "dispatch_lost",
      _errorHeldForRecovery: true,
    });
    expect(resolveTurnErrorCard(row).kind).toBe("held");
    render(<TurnStatusCard msg={row} cb={{}} currentTurn />);
    expect(screen.queryByRole("status")).toBeNull();
  });
});

describe("resolveTurnErrorCard: 放弃自动恢复卡 (standaloneError / m-recovery-giveup-*) 色调守恒", () => {
  test.each(["ENGINE_ERROR", "upstream_failed", "runner_crashed"] as const)(
    "带红卡根因 %s 的 m-recovery-giveup-* 保持 failed 红卡，不降级为黄卡",
    (causeCode) => {
      const giveUp = msg({
        id: "m-recovery-giveup-u1",
        role: "assistant",
        text: "自动恢复已停止",
        _userError: USER_ERROR_CATALOG.automatic_retry_exhausted,
        _mergedFailureCause: {
          errorCode: causeCode,
          requestId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          attemptClientMessageId: "m-recover-1",
        },
      });
      const resolved = resolveTurnErrorCard(giveUp);
      expect(resolved.kind).toBe("card");
      expect(resolved.card).toMatchObject({
        source: "standalone_user_error",
        tone: "failed",
      });

      render(<AssistantCard msg={giveUp} ctx={IDLE_CTX} cb={{}} />);
      expect(screen.getByRole("alert")).toHaveAttribute("data-notice-tone", "failed");
      cleanup();
    },
  );

  test.each([
    "REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED",
    "model_capacity",
    "rate_limited",
    "dispatch_lost",
  ] as const)("带黄卡/预期根因 %s 的 m-recovery-giveup-* 保持 attention 黄卡", (causeCode) => {
    const giveUp = msg({
      id: "m-recovery-giveup-u2",
      role: "assistant",
      text: "自动恢复已停止",
      _userError: USER_ERROR_CATALOG.automatic_retry_paused,
      _mergedFailureCause: {
        errorCode: causeCode,
      },
    });
    const resolved = resolveTurnErrorCard(giveUp);
    expect(resolved.card).toMatchObject({
      source: "standalone_user_error",
      tone: "attention",
    });

    render(<AssistantCard msg={giveUp} ctx={IDLE_CTX} cb={{}} />);
    expect(screen.getByRole("alert")).toHaveAttribute("data-notice-tone", "attention");
    cleanup();
  });

  test("无 _mergedFailureCause 时 automatic_retry_exhausted / automatic_retry_paused 保持 attention", () => {
    for (const code of ["automatic_retry_exhausted", "automatic_retry_paused"] as const) {
      const giveUp = msg({
        id: `m-recovery-giveup-${code}`,
        role: "assistant",
        text: "自动恢复已停止",
        _userError: USER_ERROR_CATALOG[code],
      });
      expect(resolveTurnErrorCard(giveUp).card?.tone).toBe("attention");
    }
  });

  test("MessageList 端到端：红卡崩溃耗尽自动恢复折叠为单张红卡，绝不红变黄", () => {
    const user: ChatMessage = {
      id: "u-red-root",
      role: "user",
      text: "帮我跑测试",
      ts: 1000,
      status: "error",
    };
    const messages: ChatMessage[] = [
      user,
      {
        id: "m-recover-red-1",
        role: "user",
        text: "continue",
        ts: 2000,
        _automaticRecovery: true,
        _recoveryOfClientMessageId: "u-red-root",
        _automaticRecoveryRootClientMessageId: "u-red-root",
        _automaticRecoveryAttempt: 1,
      },
      {
        id: "srv-err-red-1",
        role: "assistant",
        text: "",
        ts: 2100,
        _source: "server",
        _clientMessageId: "m-recover-red-1",
        _errorCode: "ENGINE_ERROR",
        usage: { traceId: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" },
      },
      {
        id: "m-recovery-giveup-u-red-root",
        role: "assistant",
        text: "自动恢复已停止：已达到自动恢复次数上限。",
        ts: 2200,
        _source: "server",
        _clientMessageId: "u-red-root",
        _userError: USER_ERROR_CATALOG.automatic_retry_exhausted,
      },
    ];

    render(
      <MessageList
        sessionId="sess-red-giveup"
        messages={messages}
        sending={false}
        cb={{
          onContinueInterrupted: vi.fn(),
          resolveInterruptedContinuation: () => user,
        }}
        onRespondPermission={() => {}}
      />,
    );

    const alerts = screen.getAllByRole("alert");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toHaveAttribute("data-notice-tone", "failed");
    expect(alerts[0]).toHaveTextContent("自动重试已停止");
  });

  test("MessageList 端到端：已免单 LIVENESS_TIMEOUT 源行耗尽自动恢复后保持 attention 黄卡，未免单则保持 failed 红卡", () => {
    for (const [waived, expectedTone] of [
      [true, "attention"],
      [false, "failed"],
    ] as const) {
      const user: ChatMessage = {
        id: `u-waive-root-${String(waived)}`,
        role: "user",
        text: "长耗时分析",
        ts: 1000,
        status: "error",
      };
      const rootId = user.id;
      const messages: ChatMessage[] = [
        user,
        {
          id: `m-recover-waive-${String(waived)}`,
          role: "user",
          text: "continue",
          ts: 2000,
          _automaticRecovery: true,
          _recoveryOfClientMessageId: rootId,
          _automaticRecoveryRootClientMessageId: rootId,
          _automaticRecoveryAttempt: 1,
        },
        {
          id: `srv-err-waive-${String(waived)}`,
          role: "assistant",
          text: "",
          ts: 2100,
          _source: "server",
          _clientMessageId: `m-recover-waive-${String(waived)}`,
          _errorCode: "LIVENESS_TIMEOUT",
          usage: { traceId: "cccccccccccccccccccccccccccccccc", waived },
        },
        {
          id: `m-recovery-giveup-${rootId}`,
          role: "assistant",
          text: "自动恢复已停止：已达到自动恢复次数上限。",
          ts: 2200,
          _source: "server",
          _clientMessageId: rootId,
          _userError: USER_ERROR_CATALOG.automatic_retry_exhausted,
        },
      ];

      render(
        <MessageList
          sessionId={`sess-waive-giveup-${String(waived)}`}
          messages={messages}
          sending={false}
          cb={{
            onContinueInterrupted: vi.fn(),
            resolveInterruptedContinuation: () => user,
          }}
          onRespondPermission={() => {}}
        />,
      );

      const alerts = screen.getAllByRole("alert");
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toHaveAttribute("data-notice-tone", expectedTone);
      cleanup();
    }
  });

  test("被替代原卡已冻结 yellow 快照（即使 usage 未挂载）合并到 give-up 卡后仍保持 attention 与 waived", () => {
    const user: ChatMessage = {
      id: "u-frozen-yellow-root",
      role: "user",
      text: "长耗时分析",
      ts: 1000,
      status: "error",
    };
    const messages: ChatMessage[] = [
      user,
      {
        id: "m-recover-fy-1",
        role: "user",
        text: "continue",
        ts: 2000,
        _automaticRecovery: true,
        _recoveryOfClientMessageId: user.id,
        _automaticRecoveryRootClientMessageId: user.id,
        _automaticRecoveryAttempt: 1,
      },
      {
        id: "srv-err-fy-1",
        role: "assistant",
        text: "",
        ts: 2100,
        _source: "server",
        _clientMessageId: "m-recover-fy-1",
        _errorCode: "LIVENESS_TIMEOUT",
        _errorCardSnapshot: {
          disposition: "card",
          tone: "yellow",
          title: "本轮已自动免单",
          message: "响应超时，已自动免单",
        },
      },
      {
        id: "m-recovery-giveup-u-frozen-yellow-root",
        role: "assistant",
        text: "自动恢复已停止",
        ts: 2200,
        _source: "server",
        _clientMessageId: user.id,
        _userError: USER_ERROR_CATALOG.automatic_retry_exhausted,
      },
    ];

    render(
      <MessageList
        sessionId="sess-fy-giveup"
        messages={messages}
        sending={false}
        cb={{
          onContinueInterrupted: vi.fn(),
          resolveInterruptedContinuation: () => user,
        }}
        onRespondPermission={() => {}}
      />,
    );

    const alerts = screen.getAllByRole("alert");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toHaveAttribute("data-notice-tone", "attention");
    cleanup();

    const directWaivedGiveUp = msg({
      id: "m-recovery-giveup-direct-waived",
      role: "assistant",
      text: "自动恢复已停止",
      _userError: USER_ERROR_CATALOG.automatic_retry_exhausted,
      _mergedFailureCause: {
        errorCode: "LIVENESS_TIMEOUT",
        waived: true,
      },
    });
    expect(resolveTurnErrorCard(directWaivedGiveUp).card).toMatchObject({
      tone: "attention",
      waived: true,
    });
  });

  test("OCV5-1170 × OCV5-1181 合流：分段 Tape 拆出的独立错误尾行携带同轮免单凭据后冻结并渲染为 attention 黄卡", () => {
    const prefix = "lossless-turn-v2:sess-seg:main:6";
    const anchorRow = msg({
      id: `${prefix}-s0`,
      role: "assistant",
      text: "前半段分析结论",
      ts: 1000,
      _source: "server",
      _clientMessageId: "m-seg-1",
      usage: { costCredits: "180", waived: true },
    });
    const trailingTool = msg({
      id: `${prefix}-tool-b1`,
      role: "tool",
      text: "",
      ts: 1100,
      _source: "server",
      _clientMessageId: "m-seg-1",
      _dispatchOutcome: "crashed",
    });
    const detachedTailErrorRow = msg({
      id: prefix,
      role: "assistant",
      text: "",
      ts: 1200,
      _source: "server",
      _clientMessageId: "m-seg-1",
      _isError: true,
      _errorCode: "LIVENESS_TIMEOUT",
      _dispatchOutcome: "crashed",
      usage: { waived: true },
    });
    const timeline = [anchorRow, trailingTool, detachedTailErrorRow];
    freezeErrorCardSnapshots(timeline);

    expect(anchorRow._errorCardSnapshot).toBeUndefined();
    expect(detachedTailErrorRow._errorCardSnapshot).toMatchObject({
      disposition: "card",
      tone: "yellow",
      title: "本轮已自动免单",
    });
    const resolved = resolveTurnErrorCard(detachedTailErrorRow);
    expect(resolved.kind).toBe("card");
    expect(resolved.card).toMatchObject({
      source: "frozen_snapshot",
      tone: "attention",
      title: "本轮已自动免单",
      waived: true,
    });
    render(<AssistantCard msg={detachedTailErrorRow} ctx={IDLE_CTX} cb={{}} />);
    expect(screen.getByRole("alert")).toHaveAttribute("data-notice-tone", "attention");
    expect(screen.getByRole("alert")).toHaveTextContent("本轮已自动免单");
  });
});
