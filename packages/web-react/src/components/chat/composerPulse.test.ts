import { describe, expect, test } from "vitest";
import type { ChatMessage } from "../../lib/chat/model";
import {
  deriveComposerTurnPulse,
  deriveTurnPhaseLabel,
  formatPulseElapsed,
  resolveContextPressureBadge,
  runningToolPhrase,
} from "./composerPulse";

function msg(partial: Partial<ChatMessage> & { role: ChatMessage["role"] }): ChatMessage {
  return {
    id: partial.id ?? "m1",
    text: partial.text ?? "",
    ts: partial.ts ?? 1_700_000_000_000,
    ...partial,
  };
}

describe("deriveTurnPhaseLabel", () => {
  test("maps stopping / compacting / retrying / engine_starting / default accurately", () => {
    expect(deriveTurnPhaseLabel({ stopping: true })).toBe("正在中断");
    expect(deriveTurnPhaseLabel({ recoveryStatus: { kind: "stopping" } })).toBe("正在中断");
    expect(deriveTurnPhaseLabel({ turnStatus: "compacting" })).toBe("正在压缩上下文");
    expect(deriveTurnPhaseLabel({ compacting: true })).toBe("正在压缩上下文");
    expect(
      deriveTurnPhaseLabel({
        turnStatus: { kind: "retrying", attempt: 1, max: 3, retryAt: Date.now() + 5_000 },
      }),
    ).toBe("自动重试中");
    expect(deriveTurnPhaseLabel({ recoveryStatus: { kind: "retrying" } })).toBe("自动重试中");
    expect(deriveTurnPhaseLabel({ turnStatus: "engine_starting" })).toBe("启动环境中");
    expect(deriveTurnPhaseLabel({ turnStatus: "engine_resuming" })).toBe("启动环境中");
    expect(deriveTurnPhaseLabel({ environmentPreparing: true })).toBe("启动环境中");
    expect(deriveTurnPhaseLabel({})).toBe("工作中");
  });
});

describe("runningToolPhrase", () => {
  test("returns sanitized Chinese phrases without leaking paths or commands", () => {
    expect(
      runningToolPhrase(
        msg({
          role: "tool",
          toolName: "Read",
          inputJson: { file_path: "/secret/env/.env" },
        }),
      ),
    ).toBe("正在读取文件");
    expect(
      runningToolPhrase(
        msg({
          role: "tool",
          toolName: "Bash",
          inputJson: { command: "rg -n password /etc" },
        }),
      ),
    ).toBe("正在搜索资料");
    expect(
      runningToolPhrase(
        msg({
          role: "tool",
          toolName: "Bash",
          inputJson: { command: "npx vitest run" },
        }),
      ),
    ).toBe("正在运行命令");
    expect(runningToolPhrase(msg({ role: "tool", toolName: "AskUserQuestion" }))).toBe("等待你回答");
    expect(runningToolPhrase(msg({ role: "tool", toolName: "swarm_wait" }))).toBe("等待蜂群回复");
  });
});

describe("deriveComposerTurnPulse", () => {
  test("prioritizes active running tool > _turnProgressHint > deriveActivePlanStep(todos)", () => {
    const timeline: ChatMessage[] = [
      msg({ id: "u1", role: "user", text: "帮我检查" }),
      msg({
        id: "t-todo",
        role: "tool",
        toolName: "TodoWrite",
        _completed: true,
        inputJson: {
          todos: [
            { content: "阅读代码", status: "completed" },
            { content: "核对接口字段", activeForm: "正在核对接口字段", status: "in_progress" },
            { content: "补充测试", status: "pending" },
          ],
        },
      }),
      msg({
        id: "t-read",
        role: "tool",
        toolName: "Read",
        _completed: false,
        inputJson: { file_path: "/repo/a.ts" },
      }),
    ];

    // 1. Active running tool wins
    const withTool = deriveComposerTurnPulse({
      activeSess: {
        _turnProgressHint: "thinking",
        _turnStartedAt: 1_700_000_000_000,
      },
      timelineMessages: timeline,
    });
    expect(withTool).toEqual({
      phaseLabel: "工作中",
      summary: "正在读取文件",
      todoProgress: { done: 1, total: 3 },
      turnStartedAt: 1_700_000_000_000,
    });

    // 2. After tool completes, _turnProgressHint wins
    const completedTimeline = timeline.map((row) =>
      row.id === "t-read" ? { ...row, _completed: true } : row,
    );
    const withHint = deriveComposerTurnPulse({
      activeSess: {
        _turnProgressHint: "Grep secret_key src/",
        _turnStartedAt: 1_700_000_000_000,
      },
      timelineMessages: completedTimeline,
    });
    expect(withHint.summary).toBe("搜索代码");
    expect(withHint.todoProgress).toEqual({ done: 1, total: 3 });

    // 3. Without progress hint, active plan step wins
    const withPlan = deriveComposerTurnPulse({
      activeSess: {
        _turnStartedAt: 1_700_000_000_000,
      },
      timelineMessages: completedTimeline,
    });
    expect(withPlan.summary).toBe("正在核对接口字段");
  });

  test("ignores unfinished tools from previous turns", () => {
    const timeline: ChatMessage[] = [
      msg({ id: "u1", role: "user", text: "第一轮" }),
      msg({ id: "t-old", role: "tool", toolName: "Read", _completed: false }),
      msg({ id: "u2", role: "user", text: "第二轮" }),
    ];
    const pulse = deriveComposerTurnPulse({
      activeSess: { _turnProgressHint: "thinking", _lastFrameAt: 1_700_000_010_000 },
      timelineMessages: timeline,
    });
    expect(pulse.summary).toBe("深度思考中");
    expect(pulse.turnStartedAt).toBe(1_700_000_010_000);
  });
});

describe("formatPulseElapsed & resolveContextPressureBadge", () => {
  test("formats elapsed seconds compactly as m:ss and h:mm:ss", () => {
    expect(formatPulseElapsed(0)).toBe("0:00");
    expect(formatPulseElapsed(42_000)).toBe("0:42");
    expect(formatPulseElapsed(605_000)).toBe("10:05");
    expect(formatPulseElapsed(3_725_000)).toBe("1:02:05");
  });

  test("only shows context badge at >= 60% or nearLimit/critical", () => {
    expect(
      resolveContextPressureBadge({
        engine: "ccb",
        scope: "native_context",
        dimension: "tokens",
        level: "warning",
        usedRatio: 0.59,
        updatedAt: Date.now(),
      }),
    ).toBeNull();

    expect(
      resolveContextPressureBadge({
        engine: "ccb",
        scope: "native_context",
        dimension: "tokens",
        level: "warning",
        usedRatio: 0.6,
        updatedAt: Date.now(),
      }),
    ).toEqual({ pct: 60, tone: "neutral" });

    expect(
      resolveContextPressureBadge({
        engine: "ccb",
        scope: "native_context",
        dimension: "tokens",
        level: "warning",
        usedRatio: 0.78,
        updatedAt: Date.now(),
      }),
    ).toEqual({ pct: 78, tone: "warning" });

    expect(
      resolveContextPressureBadge({
        engine: "ccb",
        scope: "native_context",
        dimension: "tokens",
        level: "critical",
        usedRatio: 0.93,
        updatedAt: Date.now(),
      }),
    ).toEqual({ pct: 93, tone: "critical" });

    expect(
      resolveContextPressureBadge({
        engine: "ccb",
        scope: "native_context",
        dimension: "tokens",
        level: "warning",
        usedRatio: 0.55,
        nearLimit: true,
        updatedAt: Date.now(),
      }),
    ).toEqual({ pct: 55, tone: "warning" });
  });
});
