import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { TodoItem } from "./PinnedTaskTracker";
import {
  deriveActivePlanStep,
  formatActivityDisplay,
  formatRetryActivityDisplay,
  splitElapsedSeconds,
  stripElapsedSeconds,
  TurnActivity,
  type TurnActivityInfo,
} from "./TurnActivity";

// Render and tick against one clock; a busy worker must not add a second
// between constructing startedAt and the component reading Date.now().
beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function todo(content: string, status: string, activeForm?: string): TodoItem {
  return { content, status, activeForm };
}

describe("deriveActivePlanStep（团队模式队长当前步骤推导）", () => {
  test("优先取 in_progress 的 activeForm（进行时文案）", () => {
    const step = deriveActivePlanStep([
      todo("确认现象", "completed"),
      todo("修复计划卡", "in_progress", "正在修复计划卡"),
      todo("回归测试", "pending"),
    ]);
    expect(step).toBe("正在修复计划卡");
  });

  test("in_progress 无 activeForm → 取 content", () => {
    expect(deriveActivePlanStep([todo("跑测试", "in_progress")])).toBe("跑测试");
  });

  test("无 in_progress → 取第一条未完成（即将执行）", () => {
    const step = deriveActivePlanStep([
      todo("A", "completed"),
      todo("B", "pending"),
      todo("C", "pending"),
    ]);
    expect(step).toBe("B");
  });

  test("全部完成 / 空 → null", () => {
    expect(deriveActivePlanStep([todo("A", "completed")])).toBeNull();
    expect(deriveActivePlanStep([])).toBeNull();
  });
});

describe("TurnActivity（激活 computeTypingLabel 死代码：阶段反馈接线）", () => {
  function renderTA(info: Partial<TurnActivityInfo>) {
    const full: TurnActivityInfo = { startedAt: Date.now(), agentName: "助手", ...info };
    render(<TurnActivity info={full} />);
  }

  test("个人助理：先给真实等待状态，五秒后提示可停止，真实进度和确认优先", () => {
    const info = { personalAssistant: true, startedAt: Date.now(), agentName: "主助手" };
    const { rerender } = render(<TurnActivity info={info} />);
    const line = screen.getByLabelText("生成中");
    expect(line).toHaveTextContent("等待助理回复");
    expect(line).not.toHaveTextContent("可随时停止");
    act(() => { vi.advanceTimersByTime(5000); });
    expect(line).toHaveTextContent("可随时停止");
    expect(line.querySelector("[data-elapsed]")).toHaveAttribute("aria-hidden", "true");
    rerender(<TurnActivity info={{ ...info, progressHint: "thinking" }} />);
    expect(line).not.toHaveTextContent("等待助理回复");
    rerender(<TurnActivity info={{ ...info, turnStatus: "waiting_for_user" }} />);
    expect(line).toHaveTextContent("等待你确认后继续");
    expect(line).not.toHaveTextContent("可随时停止");
  });

  test("基础：computeTypingLabel 产出「思考中」+ 秒数", () => {
    renderTA({ startedAt: Date.now() - 10_000 });
    expect(screen.getByLabelText("生成中").textContent).toContain("思考中");
    expect(screen.getByLabelText("生成中").textContent).toContain("10s");
  });

  test("compacting → 正在压缩上下文", () => {
    renderTA({ startedAt: Date.now() - 3000, turnStatus: "compacting" });
    expect(screen.getByLabelText("生成中").textContent).toContain("正在压缩上下文");
  });

  test("compacting 秒数从压缩开始算,不从本轮开始算(OCV5-704)", () => {
    renderTA({ startedAt: Date.now() - 1_943_000, statusSince: Date.now() - 17_000, turnStatus: "compacting" });
    const text = screen.getByLabelText("生成中").textContent ?? "";
    expect(text).toContain("正在压缩上下文");
    expect(text).toContain("17s");
    expect(text).not.toContain("1943s");
  });

  test("engine_starting → 正在准备 + 细线呼吸光环 + 流光（去冗余前缀/括号/省略号，不暴露启动引擎）", () => {
    renderTA({ startedAt: Date.now() - 8000, agentName: "全能助手", turnStatus: "engine_starting" });
    const row = screen.getByLabelText("生成中");
    const phase = row.querySelector("[data-activity-phase]");
    const elapsed = row.querySelector("[data-elapsed]");
    expect(phase?.textContent).toBe("正在准备");
    expect(phase?.className).toContain("oc-live-status-shine");
    expect(elapsed?.textContent).toContain("8s");
    expect(elapsed?.textContent).not.toContain("(");
    expect(row.textContent ?? "").not.toContain("全能助手");
    expect(row.textContent ?? "").not.toContain("…");
    expect(row.textContent ?? "").not.toContain("启动引擎");
    expect(row.textContent ?? "").not.toContain("思考中");
    expect(screen.getByTestId("activity-ring")).toHaveAttribute("data-state", "running");
    expect(row.querySelector("[data-solar-shell='running']")).not.toBeNull();
  });

  test("模型思考中(working detail=thinking)→ 深度思考中;结束后不回落「执行操作」", () => {
    const startedAt = Date.now() - 12_000;
    const { rerender } = render(
      <TurnActivity info={{ startedAt, agentName: "助手", lastFrameAt: Date.now(), progressHint: "thinking" }} />,
    );
    const during = screen.getByLabelText("生成中").textContent ?? "";
    expect(during).toContain("深度思考中");
    expect(during).not.toContain("启动引擎");
    rerender(<TurnActivity info={{ startedAt, agentName: "助手", lastFrameAt: Date.now() }} />);
    const after = screen.getByLabelText("生成中").textContent ?? "";
    expect(after).not.toContain("执行操作");
  });

  test("INC-20261028-STALE-ENGINE-STARTING: 切回时启动态已过期 → 不显示正在启动引擎 (1184s)", () => {
    const now = Date.now();
    renderTA({ startedAt: now - 1_184_000, lastFrameAt: now - 1_163_000, turnStatus: "engine_starting" });
    const text = screen.getByLabelText("生成中").textContent ?? "";
    expect(text).not.toContain("正在准备中");
    expect(text).not.toContain("启动引擎");
    expect(text).not.toContain("无新数据");
    expect(text).toContain("仍在思考中");
  });

  test("切回且连接未恢复 → 正在后台处理中(断线由全局连接条承载),已发送计时不进读屏", () => {
    const now = Date.now();
    renderTA({
      startedAt: now - 1_184_000,
      lastFrameAt: now - 1_163_000,
      turnStatus: "engine_starting",
      transport: "connecting",
    });
    const node = screen.getByLabelText("生成中");
    expect(node.textContent ?? "").toContain("正在后台处理中");
    expect(node.textContent ?? "").not.toContain("连接已断开");
    expect(node.querySelector("[data-elapsed]")?.textContent ?? "").toContain("已发送 19 分钟");
  });

  test("hello detached 快照 → 正在后台处理中（不提示过程可能未同步）", () => {
    renderTA({ startedAt: Date.now() - 600_000, lastFrameAt: Date.now(), turnStatus: null, detached: true });
    const text = screen.getByLabelText("生成中").textContent ?? "";
    expect(text).toContain("正在后台处理中");
    expect(text).not.toContain("过程可能未同步");
  });

  test("engine_resuming → 正在准备(长等待也不升级成深度思考)", () => {
    renderTA({ startedAt: Date.now() - 35_000, turnStatus: "engine_resuming" });
    const text = screen.getByLabelText("生成中").textContent ?? "";
    expect(text).toContain("正在准备");
    expect(text).not.toContain("深度思考");
  });

  test("waiting_for_user → 静态等待指示，不流光，不再显示模型卡住", () => {
    renderTA({ startedAt: Date.now() - 20 * 60_000, turnStatus: "waiting_for_user" });
    const phase = screen.getByText("等待你确认后继续");
    expect(phase).toBeTruthy();
    expect(phase.className).not.toContain("oc-live-status-shine");
    expect(screen.getByTestId("activity-ring")).toHaveAttribute("data-state", "waiting");
  });

  // W3:仍是唯一一处自动重试提示、去蓝色卡片改为极简行内态、不用警示色;没有服务端进度时不写次数,兼容常量 max 不当作 N 显示。
  // 保留 OCV5-523 原始断言标题以匹配 e2e/session-display/incidents.json 的回归锚点。
  test("OCV5-523: retrying → one model-busy retry hint, no counter or warning colour", () => {
    renderTA({
      startedAt: Date.now(),
      turnStatus: { kind: "retrying", attempt: 2, max: 10, retryAt: Date.now() + 4500 },
    });
    const node = screen.getByTestId("automatic-retry-status");
    const t = node.textContent ?? "";
    expect(node).toHaveAttribute("aria-label", "生成中");
    expect(node).toHaveAttribute("data-retry-display", "inline");
    expect(node).toHaveAttribute("data-retry-state", "running");
    expect(node).not.toHaveAttribute("data-notice-tone");
    expect(node.querySelector(".oc-callout")).toBeNull();
    expect(node.querySelector("[data-activity-phase]")?.textContent).toBe("正在自动重试");
    expect(node.querySelector("[data-activity-phase]")?.className).toContain("oc-live-status-shine");
    expect(screen.getByTestId("activity-ring")).toHaveAttribute("data-state", "retrying");
    expect(t).toContain("正在自动重试");
    expect(t).not.toMatch(/\d|后重试/);
  });

  test("W3: 服务端给了实际上限 → 行内态渲染流光文案 + 迷你进度点 + n/N + 经过秒数", () => {
    renderTA({
      startedAt: Date.now() - 8_000,
      turnStatus: {
        kind: "retrying", attempt: 2, max: 10, retryAt: Date.now(),
        retryStatus: { state: "running", attempt: 2, maxAttempts: 3, message: "正在自动重试（2/3）。", actions: [] },
      },
    });
    const node = screen.getByTestId("automatic-retry-status");
    expect(node.querySelector("[data-activity-phase]")?.textContent).toBe("正在自动重试");
    expect(node.querySelector("[data-retry-count]")?.textContent).toBe("2/3");
    const dots = node.querySelectorAll("[data-retry-dots] .oc-retry-dot");
    expect(dots).toHaveLength(3);
    expect(node.querySelectorAll("[data-retry-dots] .oc-retry-dot-active")).toHaveLength(2);
    const elapsed = node.querySelector("[data-elapsed]");
    expect(elapsed).toHaveAttribute("aria-hidden", "true");
    expect(elapsed?.textContent).toContain("8s");
  });

  test("OCV5-1215: scheduled 用服务端截止时间倒计时，不在浏览器重新发起请求", () => {
    const retryAt = Date.now() + 30_000;
    renderTA({
      startedAt: Date.now(),
      turnStatus: {
        kind: "retrying", attempt: 5, max: 10, retryAt,
        retryStatus: { state: "scheduled", attempt: 5, maxAttempts: 5, retryAt, message: "等待自动重试", actions: [] },
      },
    });
    const node = screen.getByTestId("automatic-retry-status");
    expect(node).toHaveTextContent("30 秒后重试");
    expect(node).toHaveTextContent("5/5");
    act(() => vi.advanceTimersByTime(29_000));
    expect(node).toHaveTextContent("1 秒后重试");
    act(() => vi.advanceTimersByTime(1_000));
    expect(node).not.toHaveTextContent("秒后重试");
  });

  test("W3: scheduled 等待退避态 → 「等待自动重试」+ 对应进度点与微呼吸图标", () => {
    renderTA({
      startedAt: Date.now() - 3_000,
      turnStatus: {
        kind: "retrying", attempt: 1, max: 10, retryAt: Date.now() + 2000,
        retryStatus: { state: "scheduled", attempt: 1, maxAttempts: 3, message: "正在等待自动重试（1/3），请稍候。", actions: [] },
      },
    });
    const node = screen.getByTestId("automatic-retry-status");
    expect(node).toHaveAttribute("data-retry-state", "scheduled");
    expect(screen.getByTestId("activity-ring")).toHaveAttribute("data-state", "retry-scheduled");
    expect(node.querySelector("[data-activity-phase]")?.textContent).toBe("等待自动重试");
    expect(node.querySelector("[data-retry-count]")?.textContent).toBe("1/3");
    expect(node.querySelectorAll("[data-retry-dots] .oc-retry-dot-active")).toHaveLength(1);
  });

  test("formatRetryActivityDisplay：区分标准进度、仅 attempt、自定义文案与非进行中降级", () => {
    expect(formatRetryActivityDisplay({})).toEqual({
      primary: "正在自动重试",
      progress: null,
      attemptLabel: null,
      scheduled: false,
    });
    expect(
      formatRetryActivityDisplay({
        retryStatus: { state: "running", attempt: 2, message: "正在自动重试（第 2 次）。", actions: [] },
      }),
    ).toEqual({
      primary: "正在自动重试",
      progress: null,
      attemptLabel: "第 2 次",
      scheduled: false,
    });
    expect(
      formatRetryActivityDisplay({
        retryStatus: { state: "running", attempt: 1, maxAttempts: 3, message: "正在切换备用通道重试。", actions: [] },
      }),
    ).toEqual({
      primary: "正在切换备用通道重试",
      progress: { attempt: 1, maxAttempts: 3 },
      attemptLabel: null,
      scheduled: false,
    });
    expect(
      formatRetryActivityDisplay({
        retryStatus: { state: "exhausted", attempt: 3, maxAttempts: 3, message: "已达到自动重试上限。", actions: [] },
      }),
    ).toEqual({
      primary: "正在自动重试",
      progress: null,
      attemptLabel: null,
      scheduled: false,
    });
  });

  test("OCV5-523: a queued recovery keeps the shared retry hint during admission", () => {
    renderTA({
      dispatch: { phase: "sending", queued: 1, serviceStarting: false },
      turnStatus: { kind: "retrying", attempt: 1, max: 10, retryAt: Date.now() },
    });
    expect(screen.getByLabelText("生成中").textContent).toContain("正在自动重试");
    expect(screen.queryByText("正在发送…")).not.toBeInTheDocument();
  });

  test("连接恢复与 Stop 复用活动行，不冒充模型重试", () => {
    const { unmount } = render(
      <TurnActivity info={{
        startedAt: Date.now(),
        agentName: "助手",
        recoveryStatus: { kind: "retrying", attempt: 4 },
      }} />,
    );
    expect(screen.getByLabelText("生成中")).toHaveTextContent("正在同步进展…");
    expect(screen.queryByText(/模型繁忙|实时内容/)).not.toBeInTheDocument();
    unmount();

    renderTA({
      recoveryStatus: { kind: "stopping", masterPersisted: true },
      turnStatus: { kind: "retrying", attempt: 2, max: 10, retryAt: Date.now() + 1000 },
    });
    expect(screen.getByLabelText("生成中")).toHaveTextContent("正在停止…");
    expect(screen.queryByText(/模型繁忙/)).not.toBeInTheDocument();
  });

  test("团队模式：leaderStep → 「队长正在执行:<step>」", () => {
    renderTA({ startedAt: Date.now() - 8000, leaderStep: "修复计划卡" });
    const t = screen.getByLabelText("生成中").textContent ?? "";
    expect(t).toContain("队长正在执行");
    expect(t).toContain("修复计划卡");
  });

  test("冷启后缀兼容：coldStart → 追加「容器首次加载中」", () => {
    renderTA({ startedAt: Date.now(), coldStart: true });
    expect(screen.getByLabelText("生成中").textContent).toContain("容器首次加载中");
  });

  test("静默升级：久无新帧 → 深度思考中", () => {
    renderTA({ startedAt: Date.now() - 40_000, lastFrameAt: Date.now() - 35_000 });
    expect(screen.getByLabelText("生成中").textContent).toContain("深度思考中");
  });

  test("progressHint 在仍有新帧时展示中文动作，不回显工具名/路径", () => {
    renderTA({
      startedAt: Date.now() - 10_000,
      lastFrameAt: Date.now() - 1_000,
      progressHint: "Read foo.ts",
    });
    const t = screen.getByLabelText("生成中").textContent ?? "";
    expect(t).toContain("读取文件");
    expect(t).not.toContain("Read");
    expect(t).not.toContain("foo.ts");
  });

  test("卡住时 leftover progressHint 不掩盖无新数据", () => {
    renderTA({
      startedAt: Date.now() - 40_000,
      lastFrameAt: Date.now() - 35_000,
      progressHint: "Read foo.ts",
    });
    const t = screen.getByLabelText("生成中").textContent ?? "";
    expect(t).toContain("深度思考中");
    expect(t).not.toContain("Read foo.ts");
  });

  test("上桌后底栏不标思考中", () => {
    renderTA({
      startedAt: Date.now() - 12_000,
      lastFrameAt: Date.now() - 1_000,
      hasPlated: true,
    });
    const t = screen.getByLabelText("生成中").textContent ?? "";
    expect(t).toContain("正在生成内容");
    expect(t).not.toContain("思考中");
  });

  test("units 首包后 retrying 不再显示正在同步进展", () => {
    renderTA({
      recoveryStatus: { kind: "retrying", attempt: 2 },
      hasVisibleProcess: true,
    });
    expect(screen.queryByText("正在同步进展…")).not.toBeInTheDocument();
  });
});

// M-04:活动行是 aria-live=polite 区域,而文案含每秒变化的「(Ns)」→ 读屏每秒被朗读一次。
// 现在秒数段包进 aria-hidden 的 span(不进无障碍树),阶段文案文本节点只在阶段切换时才变。
describe("TurnActivity 读屏播报只跟阶段文案(M-04)", () => {
  function renderTA(info: Partial<TurnActivityInfo>) {
    render(<TurnActivity info={{ startedAt: Date.now(), agentName: "助手", ...info }} />);
  }

  test("splitElapsedSeconds:秒数段被单独切出,拼回去逐字等于原文", () => {
    const text = "主助手 深度思考中 (40s · 35s 无新数据) · 复杂问题可能需要一两分钟,可随时停止";
    const segments = splitElapsedSeconds(text);
    expect(segments.map((s) => s.text).join("")).toBe(text);
    expect(segments.filter((s) => s.elapsed).map((s) => s.text)).toEqual([" (40s · 35s 无新数据)"]);
    expect(stripElapsedSeconds(text)).toBe("主助手 深度思考中 · 复杂问题可能需要一两分钟,可随时停止");
    expect(stripElapsedSeconds("主助手 正在启动引擎 (8s)…")).toBe("主助手 正在启动引擎…");
    // 重试计数「（2/10）」不是秒数,不能被误剥。
    expect(stripElapsedSeconds("模型繁忙，正在重试中（2/10）")).toBe("模型繁忙，正在重试中（2/10）");
    expect(splitElapsedSeconds("主助手 思考中")).toEqual([{ text: "主助手 思考中", elapsed: false }]);
  });

  test("formatActivityDisplay：剥离冗余助手前缀与括号，保留团队队长前缀与补充说明", () => {
    expect(formatActivityDisplay("全能助手 正在准备中 (6s)…", "全能助手", "engine-starting")).toEqual({
      primary: "正在准备",
      elapsed: "6s",
      tail: null,
    });
    expect(formatActivityDisplay("全能助手 正在准备中…", "全能助手", "engine-starting")).toEqual({
      primary: "正在准备",
      elapsed: null,
      tail: null,
    });
    expect(
      formatActivityDisplay(
        "助手 深度思考中 (40s) · 复杂问题可能需要一两分钟,可随时停止",
        "助手",
        "long-thinking",
      ),
    ).toEqual({
      primary: "深度思考中",
      elapsed: "40s",
      tail: "· 复杂问题可能需要一两分钟,可随时停止",
    });
    expect(formatActivityDisplay("队长正在执行:修复计划卡 (8s)", "助手", "")).toEqual({
      primary: "队长正在执行:修复计划卡",
      elapsed: "8s",
      tail: null,
    });
  });

  test("秒数段对读屏 aria-hidden，计时以等宽无括号形式展示", () => {
    renderTA({ startedAt: Date.now() - 10_000 });
    const row = screen.getByLabelText("生成中");
    expect(row).toHaveAttribute("aria-live", "polite");
    expect(row.querySelector("[data-activity-phase]")?.textContent).toBe("思考中");
    const hidden = row.querySelector("[data-elapsed]");
    expect(hidden).not.toBeNull();
    expect(hidden).toHaveAttribute("aria-hidden", "true");
    expect(hidden?.textContent).toContain("10s");
    expect(hidden?.textContent).not.toContain("(");
  });

  test("每秒 tick 只改秒数 span 的文本节点,阶段文案的文本节点保持同一引用", () => {
    vi.setSystemTime(new Date("2026-09-15T00:00:10Z"));
    const startedAt = Date.now() - 10_000;
    renderTA({ startedAt, lastFrameAt: Date.now() });
    const row = screen.getByLabelText("生成中");
    const phaseEl = row.querySelector("[data-activity-phase]")!;
    const phaseNode = Array.from(phaseEl.childNodes).find((node) => node.nodeType === Node.TEXT_NODE);
    expect(phaseNode?.textContent).toBe("思考中");
    expect(row.querySelector("[data-elapsed]")).toHaveTextContent(/\b10s\b/);

    act(() => {
      vi.advanceTimersByTime(3_000);
    });
    expect(row.querySelector("[data-activity-phase]")).toBe(phaseEl);
    const phaseNodeAfter = Array.from(phaseEl.childNodes).find((node) => node.nodeType === Node.TEXT_NODE);
    // 阶段未变:文本节点未被替换、内容未变(live region 无可播报的变更)。
    expect(phaseNodeAfter).toBe(phaseNode);
    expect(phaseNodeAfter?.textContent).toBe("思考中");
    // 秒数确实在跳,只是跳在 aria-hidden 里。
    expect(row.querySelector("[data-elapsed]")).toHaveTextContent(/\b13s\b/);
  });

  test("显式终态 phase=terminal 时立即停表收敛，不再推进 1s setInterval（OCV5-1150）", () => {
    const startedAt = Date.parse("2026-09-15T00:00:00Z");
    const settledAt = Date.parse("2026-09-15T00:00:07Z");
    vi.setSystemTime(new Date(settledAt));
    renderTA({
      startedAt,
      lastFrameAt: settledAt,
      settledAt,
      phase: {
        kind: "terminal",
        clientMessageId: "u-term",
        outcome: "completed",
        settledAt,
      },
    });
    const row = screen.getByLabelText("生成中");
    expect(row.querySelector("[data-elapsed]")?.textContent).toContain("7s");

    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(row.querySelector("[data-elapsed]")?.textContent).toContain("7s");
  });
});
