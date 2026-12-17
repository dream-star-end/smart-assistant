import { registerDomainViews } from "../src/hooks/domainViews";
import { Markdown } from "../src/components/Markdown";
registerDomainViews({
  Markdown,
  bodies: () => import("../src/components/tool/bodies"),
  agentGroup: () => import("../src/components/chat/AgentGroupCard"),
  processList: () => import("../src/components/chat/delegateProcessList"),
  team: () => import("../src/components/chat/TeamPanel"),
  delegates: () => import("../src/components/chat/PinnedDelegateTracker"),
  tasks: () => import("../src/components/chat/PinnedTaskTracker"),
} as never);
import { useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { MessageList } from "../src/components/MessageRenderer";
import { PinnedGoalBar } from "../src/components/chat/PinnedGoalBar";
import { createStickToBottomController } from "../src/lib/chat/stickToBottom";
import type { ChatMessage } from "../src/lib/chat/model";
import { TooltipProvider } from "../src/components/ui";
import { BASH_CMD, OLD_TS, READ_PATH, STAGE_TEXT, answerText, recentTs } from "./process-disclosure-story.mjs";

type Scene = "gallery" | "stream" | "find" | "attention" | "parallel" | "goals" | "stopped-tape" | "stopped-live";
type Mode = "legacy" | "manus";

function row(id: string, role: ChatMessage["role"], text: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  return { id, role, text, ts: 1_700_000_000_000, ...extra };
}

function galleryMessages(): ChatMessage[] {
  const now = recentTs();
  return [
    row("u1", "user", "做一版库存看板", { status: "replied" }),
    row("stage-1", "assistant", STAGE_TEXT, { _clientMessageId: "u1" }),
    row("bash-1", "tool", "终端", {
      _clientMessageId: "u1",
      toolName: "Bash",
      inputJson: { command: BASH_CMD },
      _completed: true,
      output: "ok",
    }),
    row("read-1", "tool", "读取", {
      _clientMessageId: "u1",
      toolName: "Read",
      inputJson: { file_path: READ_PATH },
      _completed: true,
      output: "threshold",
    }),
    row("answer-1", "assistant", answerText(), {
      _clientMessageId: "u1",
      ts: OLD_TS,
      usage: {
        costCredits: "12",
        totalTokens: 1840,
        inputTokens: 1200,
        outputTokens: 640,
        traceId: "abc12345xyz",
      },
    }),
    row("u-recent", "user", "数字还在吗？", { status: "replied", ts: now }),
    row("a-recent", "assistant", "还在，可售合计 128。", {
      _clientMessageId: "u-recent",
      ts: now,
      usage: { costCredits: "3", totalTokens: 420, inputTokens: 280, outputTokens: 140 },
    }),
  ];
}

function streamMessages(extra: string): ChatMessage[] {
  const body = `${"这是正在写入的长回答，应该整段可见。".repeat(80)}\nSTREAM_TAIL_MARKER${extra}`;
  return [
    row("u-stream", "user", "继续写看板说明", { status: "sent" }),
    row("stage-stream", "assistant", "先核对库存口径，再出桌面和手机两套布局。", { _clientMessageId: "u-stream" }),
    row("bash-stream", "tool", "终端", {
      _clientMessageId: "u-stream",
      toolName: "Bash",
      inputJson: { command: "probe-stock-layout" },
      _completed: true,
      output: "ok",
    }),
    row("answer-stream", "assistant", body, { _clientMessageId: "u-stream" }),
  ];
}

function findMessages(): ChatMessage[] {
  const messages: ChatMessage[] = [
    row("u-find", "user", "先查旧记录", { status: "replied" }),
    row("stage-find", "assistant", "阶段锚点ALPHATOKEN 在折叠的过程里。", { _clientMessageId: "u-find" }),
    row("bash-find", "tool", "终端", {
      _clientMessageId: "u-find",
      toolName: "Bash",
      inputJson: { command: "probe-stock-layout" },
      _completed: true,
      output: "ok",
    }),
    row("answer-find", "assistant", "这一轮的回答在后面。", { _clientMessageId: "u-find" }),
  ];
  for (let i = 0; i < 24; i += 1) {
    const id = `fill-${i}`;
    messages.push(
      row(`user-${id}`, "user", `后续问题 ${i}`, { status: "replied" }),
      row(`assistant-${id}`, "assistant", `填充正文 ${i}。${"占位段落。".repeat(6)}`, { _clientMessageId: `user-${id}` }),
    );
  }
  return messages;
}

function attentionMessages(): ChatMessage[] {
  return [
    row("u-att", "user", "等我确认", { status: "sent" }),
    row("stage-att", "assistant", "我先查一下隐藏命令", { _clientMessageId: "u-att" }),
    row("bash-att", "tool", "终端", {
      _clientMessageId: "u-att",
      toolName: "Bash",
      inputJson: { command: "hidden-probe-cmd" },
      _completed: true,
      output: "ok",
    }),
    row("err-att", "tool", "失败命令", {
      _clientMessageId: "u-att",
      toolName: "Bash",
      inputJson: { command: "broken-probe" },
      _completed: true,
      error: true,
      output: "probe-error-detail",
    }),
    row("ask-att", "permission", "执行命令", {
      _clientMessageId: "u-att",
      toolName: "Bash",
      requestId: "req-browser-deny",
      _resolved: false,
      inputPreview: "ls",
      inputJson: { command: "ls" },
      ts: Date.now(),
    }),
    row("approval-att", "tool", "审批", {
      _clientMessageId: "u-att",
      toolName: "mcp__openclaude-memory__present_task_approval",
      inputJson: { id: "OCV5-265" },
      _completed: false,
      output: "ok",
    }),
    row("answer-att", "assistant", "还差你的确认", { _clientMessageId: "u-att" }),
  ];
}

function parallelMessages(): ChatMessage[] {
  return [
    row("u-par", "user", "两处一起查", { status: "sent" }),
    row("read-par", "tool", "读取", {
      _clientMessageId: "u-par",
      toolName: "Read",
      inputJson: { file_path: "STILL_RUNNING_FILE" },
      _completed: false,
    }),
    row("grep-par", "tool", "搜索", {
      _clientMessageId: "u-par",
      toolName: "Grep",
      inputJson: { pattern: "LATER_DONE_PATTERN" },
      _completed: true,
      output: "LATER_DONE_SECRET",
    }),
  ];
}

// OCV5-459: session webmvawsvz2zkzoxm (Grok, 停止于 86 步). "tape" = the refreshed / other-device shape (Stop
// stamped on the last narration); "live" = the device that pressed Stop (a separate stop row).
function stoppedMessages(shape: "tape" | "live"): ChatMessage[] {
  const owner = { _clientMessageId: "u-stop" };
  const now = recentTs();
  const stamp = { _errorCode: "USER_CANCELLED", _errorDetail: "本轮已由用户停止。", usage: { traceId: "stoptrace01", costCredits: "4" } };
  return [
    row("u-stop", "user", "你知道 rea", { status: shape === "tape" ? "replied" : "sent", ts: now - 300_000 }),
    row("n-stop-1", "assistant", "STOP_NARRATION_ONE 请求在平台说明处被截断了。", { ...owner, ts: now - 240_000 }),
    row("t-stop-1", "tool", "终端", { ...owner, toolName: "Bash", inputJson: { command: "probe-read-head" },
      _completed: true, output: "ok", ts: now - 230_000 }),
    row("n-stop-2", "assistant", "STOP_NARRATION_TWO 原始提示还在临时文件里，我直接看结尾。", {
      ...owner, ts: now - 200_000, ...(shape === "tape" ? stamp : {}) }),
    row("k-stop", "thinking", "看结尾", { ...owner, ts: now - 190_000 }),
    row("t-stop-2", "tool", "终端", { ...owner, toolName: "Bash", inputJson: { command: "probe-read-tail" },
      _completed: true, cancelled: true, ts: now - 180_000 }),
    ...(shape === "live" ? [row("stop-live", "assistant", "本轮已取消。", { ...owner, ts: now - 170_000, ...stamp, _errorCode: "user_cancelled" })] : []),
  ];
}

function messagesFor(scene: Scene, extra: string): ChatMessage[] {
  if (scene === "stopped-tape") return stoppedMessages("tape");
  if (scene === "stopped-live") return stoppedMessages("live");
  if (scene === "stream") return streamMessages(extra);
  if (scene === "find") return findMessages();
  if (scene === "attention") return attentionMessages();
  if (scene === "parallel") return parallelMessages();
  return galleryMessages();
}

function goalMessages(cleared: boolean): ChatMessage[] {
  const owner = { _clientMessageId: "u-goal" };
  const messages = [
    row("u-goal", "user", "保留历史目标诊断", { status: "replied" }),
    row("g-done", "goal", "COMPLETED_GOAL_DIAGNOSTIC", {
      ...owner, goalStatus: "completed", _turnTapeId: "goal-diagnostic-tape",
      _eventHistory: [{ type: "goal.updated", status: "completed",
        objective: "COMPLETED_GOAL_DIAGNOSTIC", marker: "RAW_GOAL_MARKER" }],
    }),
    row("g-active", "goal", "CURRENT_ACTIVE_NOT_IN_TRANSCRIPT", { ...owner, goalStatus: "active" }),
    row("g-paused", "goal", "CURRENT_PAUSED_NOT_IN_TRANSCRIPT", { ...owner, goalStatus: "paused" }),
    row("g-cleared", "goal", "CLEARED_RECORD_NOT_VISIBLE", { ...owner, goalStatus: " Cleared " }),
    row("g-blocked", "goal", "CURRENT_BLOCKED_DOCK_ONLY", {
      ...owner, goalStatus: "blocked", tokensUsed: 120, tokenBudget: 1_000, timeUsedSeconds: 8,
    }),
    row("goal-tool", "tool", "终端", { ...owner, toolName: "Bash",
      inputJson: { command: "echo GOAL_DIAGNOSTIC_COMMAND" }, _completed: true, output: "ok" }),
    row("goal-answer", "assistant", "目标更新不是普通回答。", owner),
  ];
  if (cleared) messages.push(row("g-latest-cleared", "goal", "LATEST_CLEARED_NO_FALLBACK", {
    ...owner, goalStatus: "active", cleared: true,
  }));
  return messages;
}

function Harness() {
  const [mode, setMode] = useState<Mode>("manus");
  const [scene, setScene] = useState<Scene>("gallery");
  const [sending, setSending] = useState(false);
  const [extra, setExtra] = useState("");
  const [findOpen, setFindOpen] = useState(false);
  const [respondCount, setRespondCount] = useState(0);
  const [goalCleared, setGoalCleared] = useState(false);
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const stick = useRef(createStickToBottomController()).current;
  const followBottomRef = useMemo(() => ({
    get current() {
      return stick.following.current;
    },
    set current(value: boolean) {
      stick.following.current = value;
    },
    scrollToBottom: stick.scrollToBottom,
    jumpToBottom: stick.jumpToBottom,
    correctTo: stick.correctTo,
    releaseUserIntent: stick.releaseUserIntent,
  }), [stick]);
  const messages = scene === "goals" ? goalMessages(goalCleared) : messagesFor(scene, extra);
  const scrolled = scene === "find" || scene === "stream";

  const page = {
    setMode,
    setScene(next: Scene) {
      setScene(next);
      setExtra("");
      setSending(next === "stream" || next === "parallel");
      setFindOpen(next === "find");
      setRespondCount(0);
      setGoalCleared(false);
    },
    setSending,
    appendAnswer(text: string) {
      setExtra((value) => value + text);
    },
    respondCount,
    clearLatestGoal() { setGoalCleared(true); },
  };
  (window as unknown as { __processPage: typeof page }).__processPage = page;

  const list = (
    <MessageList
      processDisclosure={mode === "manus"}
      messages={messages}
      sending={sending}
      sessionId={`browser-${scene}`}
      cb={{}}
      onRespondPermission={() => setRespondCount((count) => count + 1)}
      scrollParent={scrolled ? scroller ?? undefined : undefined}
      followBottomRef={scrolled ? followBottomRef : undefined}
      find={findOpen ? { onClose: () => setFindOpen(false) } : undefined}
    />
  );

  return (
    <TooltipProvider>
      <div data-testid="process-harness" data-mode={mode} data-scene={scene} data-respond-count={respondCount}>
        {scrolled ? (
          <div
            ref={setScroller}
            data-testid="process-chat-scroll"
            className="chat-scroll-area overflow-x-hidden"
            style={{ height: 420, overflowY: "scroll" }}
            onScroll={() => {
              if (scroller) stick.onScroll(scroller);
            }}
          >
            {list}
          </div>
        ) : list}
        {scene === "goals" ? <PinnedGoalBar messages={messages} /> : null}
      </div>
    </TooltipProvider>
  );
}

createRoot(document.getElementById("root")!).render(<Harness />);
