import "@testing-library/jest-dom/vitest";
import type { ComponentProps } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { SwarmSnapshot } from "@openclaude/protocol/browser";
import { liveUnitToMessage } from "../lib/chat/liveUnitsHydrate";
import type { ChatMessage } from "../lib/chat/model";
import { canonicalTaskContinuationError, manualTaskContinuationSource } from "../lib/chat/manualTaskContinuation";
import { MessageListSkeleton, PartialHistorySkeleton } from "./chat/HistorySkeleton";
import { preloadPhaseTimelineSummary, turnOutcome, workSummary } from "./chat/ProcessDisclosure";
import { ProcessSolarIcon, resolveToolSolarKind, type ProcessSolarIconName } from "./chat/ProcessSolarIcons";
import { collectPaneSteps } from "./chat/workPane";
import { MessageList } from "./MessageRenderer";
import { ArtifactInspectContext } from "./tool/context";
import { preloadTimelineCards } from "./chat/lazyTimelineCards";
import { preloadProcessStages } from "./chat/lazyProcessStages";
import { preloadToolBody } from "./tool/lazyToolBody";
import { loadBeforeAll } from "../test/moduleLoad";
import { prefetchMarkdownImpl } from "./Markdown";

// 断言渲染后的 Markdown 正文要等懒加载的 MarkdownImpl;先在用例窗口外取好(src/test/moduleLoad.ts)。
loadBeforeAll(prefetchMarkdownImpl);

// These tests assert expanded tool bodies and TeamPanel synchronously, so lazy chunks must be loaded first.
loadBeforeAll(preloadToolBody);
loadBeforeAll(preloadTimelineCards);
loadBeforeAll(preloadProcessStages);
loadBeforeAll(preloadPhaseTimelineSummary);

afterEach(() => {
  cleanup();
});

function row(id: string, role: ChatMessage["role"], text: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  return { id, role, text, ts: 1_700_000_000_000, ...extra };
}

function renderList(
  messages: ChatMessage[],
  extra: Partial<ComponentProps<typeof MessageList>> = {},
) {
  return render(
    <MessageList
      processDisclosure
      messages={messages}
      sending={false}
      sessionId="session-a"
      cb={{}}
      onRespondPermission={() => {}}
      {...extra}
    />,
  );
}

/** 展开外壳和每一组步骤,让过程里的每一行都渲染出来。 */
function expandDetailButtons(root: HTMLElement, passes = 2) {
  for (let pass = 0; pass < passes; pass += 1) {
    const closed = within(root)
      .queryAllByRole("button")
      .filter((button) => button.getAttribute("aria-expanded") === "false");
    if (!closed.length) break;
    for (const button of closed) fireEvent.click(button);
  }
}

function expandAllProcess() {
  fireEvent.click(screen.getByTestId("process-toggle"));
  for (const toggle of screen.queryAllByTestId("process-detail-toggle")) fireEvent.click(toggle);
  // UI-3:「准备工作 N 步」和每一步的「技术详情」也点开,原卡(命令、输出入口)才渲染。
  for (const prep of screen.queryAllByTestId("process-prep")) fireEvent.click(within(prep).getAllByRole("button")[0]!);
  for (const step of screen.queryAllByTestId("process-step-row")) fireEvent.click(within(step).getAllByRole("button")[0]!);
}

function settledTurn(): ChatMessage[] {
  return [
    row("u1", "user", "做一版库存看板", { status: "replied" }),
    row("stage-1", "assistant", "先核对库存口径", { _clientMessageId: "u1" }),
    row("think-1", "thinking", "**probe-thinking-trace**", { _clientMessageId: "u1" }),
    row("done-child", "agent-group", "已经结束的子任务", {
      _clientMessageId: "u1",
      _completed: true,
      _delegateStatus: "ok",
      _delegate: true,
    }),
    row("bash-1", "tool", "终端", {
      _clientMessageId: "u1",
      toolName: "Bash",
      inputJson: { command: "probe-stock-layout" },
      _completed: true,
      output: "ok",
    }),
    row("img-1", "tool", "生成图片", {
      _clientMessageId: "u1",
      toolName: "codex:imageGeneration",
      inputJson: { type: "imageGeneration", prompt: "仓库货架" },
      _completed: true,
      output: "ok",
    }),
    row("pdf-1", "tool", "PDF", {
      _clientMessageId: "u1",
      toolName: "Bash",
      inputJson: { command: "oc-pdf paper.qmd -o /home/agent/out/paper.pdf" },
      _completed: true,
      output: "wrote pdf",
    }),
    row("answer-1", "assistant", "看板已经做好", { _clientMessageId: "u1" }),
  ];
}

describe("MessageList Manus 过程披露", () => {
  test("默认只见回答和交付物，两级点击才看见阶段和工具", () => {
    renderList(settledTurn());
    expect(screen.getByText("看板已经做好")).toBeInTheDocument();
    expect(screen.queryByText(/paper\.pdf/)).not.toBeInTheDocument();
    expect(screen.queryByText("生成图片")).not.toBeInTheDocument();
    expect(screen.queryByText("先核对库存口径")).not.toBeInTheDocument();
    expect(screen.queryByText("probe-stock-layout")).not.toBeInTheDocument();
    expect(screen.queryByText(/probe-thinking-trace/)).not.toBeInTheDocument();
    expect(screen.queryByText("已经结束的子任务")).not.toBeInTheDocument();
    expect(screen.getByTestId("process-toggle")).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(screen.getByTestId("process-toggle"));
    expect(screen.getByTestId("process-stage")).toHaveTextContent("先核对库存口径");
    expect(screen.queryByText("probe-stock-layout")).not.toBeInTheDocument();
    expect(screen.queryByText(/paper\.pdf/)).not.toBeInTheDocument();
    expect(screen.queryByText(/probe-thinking-trace/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("process-detail-toggle"));
    expect(screen.queryByText("probe-stock-layout")).not.toBeInTheDocument();
    for (const step of screen.getAllByTestId("process-step-row")) {
      fireEvent.click(within(step).getAllByRole("button")[0]!);
    }
    const pdf = screen.getAllByText(/paper\.pdf/)[0]!;
    expect(pdf.closest("[data-testid=process-disclosure]")).not.toBeNull();
    expect(screen.getByText("生成图片").closest("[data-testid=process-disclosure]")).not.toBeNull();
    expect(screen.getByText("probe-stock-layout")).toBeInTheDocument();
    expect(screen.getByText(/probe-thinking-trace/)).toBeInTheDocument();
    expect(screen.getByText("已经结束的子任务")).toBeInTheDocument();
    expect(screen.getByText("看板已经做好")).toBeInTheDocument();
  });

  test("没有工具的普通聊天不套工作过程", () => {
    renderList([
      row("u", "user", "你好"),
      row("a", "assistant", "你好，需要我做什么？", { _clientMessageId: "u" }),
    ]);
    expect(screen.queryByTestId("process-disclosure")).not.toBeInTheDocument();
    expect(screen.getByText("你好，需要我做什么？")).toBeInTheDocument();
    expect(screen.getByTestId("assistant-row")).toBeInTheDocument();
  });

  test("未开启披露的诊断入口仍直接铺开工具", () => {
    render(
      <MessageList messages={settledTurn()} sending={false} cb={{}} onRespondPermission={() => {}} />,
    );
    expect(screen.queryByTestId("process-disclosure")).not.toBeInTheDocument();
    expect(screen.getByText("probe-stock-layout")).toBeInTheDocument();
    expect(screen.getByText("先核对库存口径")).toBeInTheDocument();
  });

  test("执行中长正文留在同一个过程里，手动展开跨 token 和结束后保持", () => {
    const base = settledTurn().filter((message) => message.id !== "pdf-1");
    const long = `${"进度明细。".repeat(30)}看板已经做好`;
    const messages = base.map((message) => (message.id === "answer-1" ? { ...message, text: long } : message));
    const view = renderList(messages, { sending: true });
    expect(screen.getAllByTestId("process-disclosure")).toHaveLength(1);
    expect(screen.getByTestId("turn-activity-footer")).toBeInTheDocument();
    expect(within(screen.getByTestId("process-disclosure")).queryByRole("button", { name: "停止" })).toBeNull();
    expect(screen.getByTestId("process-toggle")).toHaveAttribute("aria-expanded", "true");
    const stage = screen.getAllByTestId("process-stage").find((node) => (node.textContent ?? "").includes("看板已经做好"));
    if (!stage) throw new Error("missing live stage");
    expect(stage).toHaveTextContent("看板已经做好");
    expect(stage.closest("[data-testid=assistant-row]")).toBeNull();
    expect(stage.className).not.toMatch(/line-clamp/);
    expect(screen.queryByTestId("assistant-row")).not.toBeInTheDocument();
    expect(within(screen.getByTestId("process-disclosure")).queryByTestId("assistant-meta")).toBeNull();
    const openStages = screen.getAllByTestId("process-stage");
    expect(openStages.some((node) => (node.textContent ?? "").includes("先核对库存口径"))).toBe(true);
    expect(openStages.some((node) => (node.textContent ?? "").includes("看板已经做好"))).toBe(true);

    fireEvent.click(screen.getByTestId("process-toggle"));
    expect(screen.getByTestId("process-toggle")).toHaveAttribute("aria-expanded", "false");
    const grown = messages.map((message) =>
      message.id === "answer-1" ? { ...message, text: `${long}\n尾部仍在增长` } : message,
    );
    view.rerender(
      <MessageList
        processDisclosure
        messages={grown}
        sending
        sessionId="session-a"
        cb={{}}
        onRespondPermission={() => {}}
      />,
    );
    expect(screen.getByTestId("process-toggle")).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("尾部仍在增长")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("process-toggle"));
    expect(screen.getAllByTestId("process-stage").some((node) => (node.textContent ?? "").includes("尾部仍在增长"))).toBe(true);
    const grownAgain = grown.map((message) =>
      message.id === "answer-1" ? { ...message, text: `${long}\n尾部仍在增长\n又一段` } : message,
    );
    view.rerender(
      <MessageList
        processDisclosure
        messages={grownAgain}
        sending
        sessionId="session-a"
        cb={{}}
        onRespondPermission={() => {}}
      />,
    );
    expect(screen.getByTestId("process-toggle")).toHaveAttribute("aria-expanded", "true");
    expect(screen.getAllByTestId("process-stage").some((node) => (node.textContent ?? "").includes("又一段"))).toBe(true);
    expect(screen.getAllByTestId("process-stage").some((node) => (node.textContent ?? "").includes("先核对库存口径"))).toBe(true);
    expect(screen.getAllByTestId("process-disclosure")).toHaveLength(1);

    view.rerender(
      <MessageList
        processDisclosure
        messages={grownAgain}
        sending={false}
        sessionId="session-a"
        cb={{}}
        onRespondPermission={() => {}}
      />,
    );
    expect(screen.getByTestId("process-toggle")).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("先核对库存口径")).toBeInTheDocument();
    const answer = screen.getByTestId("assistant-row");
    expect(answer).toHaveTextContent("又一段");
    expect(answer.closest("[data-testid=process-disclosure]")).toBeNull();
  });

  // OCV5-459: session webmvawsvz2zkzoxm (Grok, 停止于 86 步). The tape stamped USER_CANCELLED on the last
  // narration and steps ran after it: the narration before it sat outside the shell with a timestamp, then
  // the stamped narration, then 已停止生成. Narration stays in the steps; only the stop line is outside.
  const stoppedTurn = (shape: "tape" | "live"): ChatMessage[] => [
    row("u", "user", "你知道 rea", { status: shape === "tape" ? "replied" : "sent" }),
    row("s3", "assistant", "请求在平台说明处被截断了。", { _clientMessageId: "u", ts: 1_700_000_001_000 }),
    row("t1", "tool", "终端", { _clientMessageId: "u", toolName: "Bash", inputJson: { command: "probe-read-head" }, _completed: true, output: "ok" }),
    row("s4", "assistant", "原始提示还在临时文件里，我直接看结尾。", {
      _clientMessageId: "u",
      ts: 1_700_000_002_000,
      ...(shape === "tape"
        ? { _errorCode: "USER_CANCELLED", _errorDetail: "本轮已由用户停止。", usage: { traceId: "trace-stop" } }
        : {}),
    }),
    row("t2", "tool", "终端", { _clientMessageId: "u", toolName: "Bash", inputJson: { command: "probe-read-tail" }, _completed: true, cancelled: true }),
    ...(shape === "live"
      ? [row("stop", "assistant", "本轮已取消。", { _clientMessageId: "u", _errorCode: "user_cancelled", usage: { traceId: "trace-stop" } })]
      : []),
  ];

  for (const shape of ["tape", "live"] as const) {
    test(`OCV5-459 (${shape}): 停止后过程叙述留在步骤里，消息中间没有时间戳`, () => {
      renderList(stoppedTurn(shape));
      expect(screen.getAllByTestId("process-disclosure")).toHaveLength(1);
      expect(screen.queryByText("请求在平台说明处被截断了。")).not.toBeInTheDocument();
      expect(screen.queryByText("原始提示还在临时文件里，我直接看结尾。")).not.toBeInTheDocument();
      expect(screen.getAllByRole("status", { name: "已停止生成" })).toHaveLength(1);
      const stop = screen.getByRole("status", { name: "已停止生成" });
      expect(stop.closest("[data-testid=process-disclosure]")).toBeNull();
      // The only time on the turn is the stop row's own meta, after the stop line: none in the middle.
      const stopRow = stop.closest("[data-testid=assistant-row]") as HTMLElement;
      // r2: the stop row keeps copy / more like any finished message; meta goes back into them.
      const actions = within(stopRow).getByTestId("assistant-actions");
      expect(within(actions).getByRole("button", { name: "复制" })).toBeInTheDocument();
      expect(within(actions).getByRole("button", { name: "更多操作" })).toBeInTheDocument();
      expect(within(stopRow).getAllByTestId("assistant-meta").every((meta) => actions.contains(meta))).toBe(true);
      for (const time of document.querySelectorAll("time")) {
        expect(time.closest("[data-testid=assistant-row]")).toBe(stopRow);
        expect(stop.compareDocumentPosition(time) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      }
      // The stop line comes after the shell.
      const shell = screen.getByTestId("process-disclosure");
      expect(shell.compareDocumentPosition(stop) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

      fireEvent.click(screen.getByTestId("process-toggle"));
      const stages = screen.getAllByTestId("process-stage").map((node) => node.textContent ?? "").join("\n");
      expect(stages).toContain("请求在平台说明处被截断了。");
      expect(stages).toContain("原始提示还在临时文件里，我直接看结尾。");
      expect(screen.getAllByRole("status", { name: "已停止生成" })).toHaveLength(1);
    });
  }

  test("OCV5-459: 停在回答中途时，已写出的回答仍在步骤外", () => {
    renderList([
      row("u", "user", "写个总结", { status: "replied" }),
      row("t1", "tool", "终端", { _clientMessageId: "u", toolName: "Bash", inputJson: { command: "probe-read" }, _completed: true, output: "ok" }),
      row("a", "assistant", "总结的前半段", { _clientMessageId: "u", _errorCode: "USER_CANCELLED", _errorDetail: "本轮已由用户停止。" }),
    ]);
    expect(screen.getByText("总结的前半段").closest("[data-testid=process-disclosure]")).toBeNull();
    expect(screen.getAllByRole("status", { name: "已停止生成" })).toHaveLength(1);
  });

  test("OCV5-1020: 同轮服务端终态停机行与重放本地停机行并存时只渲染 1 张「已停止」卡片", () => {
    renderList([
      row("u", "user", "接手未竟任务", { status: "sent" }),
      row("t1", "tool", "终端", { _clientMessageId: "u", toolName: "Bash", inputJson: { command: "git status" }, _completed: true, output: "ok" }),
      row("srv-u-t1", "assistant", "本轮已由用户停止。", {
        _clientMessageId: "u",
        _source: "server",
        _turnTapeId: "tape-stop-1",
        _turnTapeComplete: true,
        _errorCode: "USER_CANCELLED",
        _errorDetail: "本轮已由用户停止。",
        usage: { traceId: "trace-stop-srv", totalTokens: 120 },
      }),
      row("local-u-stop-dup", "assistant", "本轮已取消。", {
        _clientMessageId: "u",
        _errorCode: "user_cancelled",
      }),
    ]);
    expect(screen.getAllByRole("status", { name: "已停止生成" })).toHaveLength(1);
  });

  // OCV5-307 回归:OCV5-308 实况 —— 中途一次 model_not_available(detail=error_during_execution JSON)
  // 之后本轮继续跑工具并给出回答,这张错误卡曾单独挂在收起的「工作过程」下面。
  const midTurnError = (code = "model_not_available") =>
    row("err-mid", "assistant", "通用代码已生成商业版候选并推送", {
      _clientMessageId: "u",
      _errorCode: code,
      _errorDetail: '{"subtype":"error_during_execution","result":"Selected model is at capacity."}',
      usage: { traceId: "trace-mid-err" },
    });

  test("OCV5-307 / P1-8: 本轮越过的中途错误收进过程后静默隐藏，不再用黄色安慰卡打扰用户", () => {
    renderList([
      row("u", "user", "继续合并", { status: "replied" }),
      row("t1", "tool", "终端", { _clientMessageId: "u", toolName: "Bash", inputJson: { command: "git fetch" }, _completed: true, output: "ok" }),
      midTurnError(),
      row("t2", "tool", "终端", { _clientMessageId: "u", toolName: "Bash", inputJson: { command: "git merge" }, _completed: true, output: "ok" }),
      row("answer", "assistant", "已合并并推送", { _clientMessageId: "u" }),
    ]);
    // 收起态:只有一个过程壳,错误卡不在顶层
    expect(screen.getAllByTestId("process-disclosure")).toHaveLength(1);
    expect(screen.queryByText("模型暂不可用")).not.toBeInTheDocument();
    expect(screen.getByText("已合并并推送").closest("[data-testid=process-disclosure]")).toBeNull();
    fireEvent.click(screen.getByTestId("process-toggle"));
    const card = screen.getByTestId("process-card");
    expect(within(card).queryByTestId("recovered-error-note")).toBeNull();
    expect(within(card).queryByRole("alert")).toBeNull();
    expect(card.textContent ?? "").not.toMatch(/本轮已继续|切换一个模型|后重发/);
  });

  test("OCV5-307: 以 model_not_available 收尾的轮次，错误卡仍在顶层", () => {
    renderList([
      row("u", "user", "继续合并", { status: "replied" }),
      row("t1", "tool", "终端", { _clientMessageId: "u", toolName: "Bash", inputJson: { command: "git fetch" }, _completed: true, output: "ok" }),
      midTurnError(),
    ]);
    expect(screen.getByText("模型暂不可用").closest("[data-testid=process-disclosure]")).toBeNull();
  });

  test("OCV5-307: 以错误收尾的轮次，错误卡仍是顶层结果且保留继续出口", () => {
    renderList(
      [
        row("u", "user", "继续合并", { status: "replied" }),
        row("t1", "tool", "终端", { _clientMessageId: "u", toolName: "Bash", inputJson: { command: "git fetch" }, _completed: true, output: "ok" }),
        midTurnError("engine_error"),
      ],
      { cb: { onContinueInterrupted: () => {}, resolveInterruptedContinuation: () => row("u", "user", "继续合并") } },
    );
    const retry = screen.getByRole("button", { name: "继续" });
    // 以错误收尾 = 本轮结局:仍是完整错误卡,不是「已继续」说明。
    expect(screen.queryByTestId("recovered-error-note")).toBeNull();
    expect(screen.getByRole("alert")).toBeInTheDocument();
    // 对照组:可重试码在顶层(本轮结局)有重试出口,下面「过程里不给」的断言才有意义。
    expect(retry.closest("[data-testid=process-disclosure]")).toBeNull();
  });

  test("OCV5-307: 过程里的已越过错误卡不再给重试/切换模型(防重复开工)", () => {
    renderList(
      [
        row("u", "user", "继续合并", { status: "replied", _clientMessageId: "u" }),
        row("t1", "tool", "终端", { _clientMessageId: "u", toolName: "Bash", inputJson: { command: "git fetch" }, _completed: true, output: "ok" }),
        midTurnError("engine_error"),
        row("t2", "tool", "终端", { _clientMessageId: "u", toolName: "Bash", inputJson: { command: "git merge" }, _completed: true, output: "ok" }),
        row("answer", "assistant", "已合并并推送", { _clientMessageId: "u" }),
      ],
      { cb: { onRegenerate: () => {}, onOpenModelPicker: () => {} } },
    );
    fireEvent.click(screen.getByTestId("process-toggle"));
    const card = screen.getByTestId("process-card");
    // OCV5-390 / P1-8: a recovered error the turn got past leaves no error note behind.
    expect(within(card).queryByTestId("recovered-error-note")).toBeNull();
    expect(card.textContent ?? "").not.toMatch(/任务执行失败|本轮已继续|出错了/);
    expect(within(card).queryByRole("alert")).toBeNull();
    for (const name of [/重试/, /重新尝试/, /切换模型/, /从断点继续/, /^继续$/]) {
      expect(within(card).queryByRole("button", { name })).toBeNull();
    }
  });

  test("OCV5-307: 终态错误后只有延迟定位行/状态行时不算继续，错误仍在顶层", () => {
    renderList([
      row("u", "user", "继续合并", { status: "replied" }),
      row("t1", "tool", "终端", { _clientMessageId: "u", toolName: "Bash", inputJson: { command: "git fetch" }, _completed: true, output: "ok" }),
      midTurnError(),
      row("locator", "assistant", "", { _clientMessageId: "u", _payloadDeferred: true }),
      row("status", "assistant", "本轮结束", { _clientMessageId: "u", _turnStatusRecord: true }),
    ]);
    expect(screen.getByText("模型暂不可用").closest("[data-testid=process-disclosure]")).toBeNull();
  });

  test("OCV5-307: 已失败的子任务是过程步骤，不在收起的过程外单独成卡", () => {
    renderList([
      row("u", "user", "分派 T2", { status: "replied" }),
      row("t1", "tool", "终端", { _clientMessageId: "u", toolName: "Bash", inputJson: { command: "git status" }, _completed: true, output: "ok" }),
      row("child", "agent-group", "T2 校验迁移", {
        _clientMessageId: "u",
        _delegate: true,
        _completed: true,
        _isError: true,
        _delegateStatus: "failed",
      }),
      row("answer", "assistant", "T2 失败，已改走 T3", { _clientMessageId: "u" }),
    ]);
    expect(screen.getAllByTestId("process-disclosure")).toHaveLength(1);
    expect(screen.queryByText("T2 校验迁移")).not.toBeInTheDocument();
    expect(screen.getByTestId("process-toggle")).toHaveTextContent("派出 1 个子任务");
  });

  test("OCV5-307: 未回答的提问留在过程外，同一轮已回答的提问在过程轨线上", () => {
    renderList([
      row("u", "user", "继续", { status: "replied" }),
      row("bash", "tool", "终端", {
        _clientMessageId: "u",
        toolName: "Bash",
        inputJson: { command: "git status" },
        _completed: true,
        output: "ok",
      }),
      row("ask-done", "permission", "按哪个方向同步？", {
        _clientMessageId: "u",
        toolName: "AskUserQuestion",
        requestId: "req-done",
        _resolved: true,
        _behavior: "allow",
        inputJson: { questions: [{ question: "按哪个方向同步？", options: [{ label: "双向同步" }] }] },
      }),
      row("bash2", "tool", "终端", {
        _clientMessageId: "u",
        toolName: "Bash",
        inputJson: { command: "git merge" },
        _completed: true,
        output: "ok",
      }),
      row("ask-open", "permission", "现在推送吗？", {
        _clientMessageId: "u",
        toolName: "AskUserQuestion",
        requestId: "req-open",
        inputJson: { questions: [{ question: "现在推送吗？", options: [{ label: "推送" }] }] },
      }),
    ]);
    const cards = () => screen.getAllByTestId("permission-card");
    const open = cards().find((card) => card.getAttribute("data-permission-request") === "req-open");
    expect(open?.closest("[data-testid=process-disclosure]")).toBeNull();
    expect(screen.getAllByTestId("process-disclosure")).toHaveLength(1);
    fireEvent.click(screen.getByTestId("process-toggle"));
    const done = cards().find((card) => card.getAttribute("data-permission-request") === "req-done");
    expect(done?.closest("[data-testid=process-card]")).not.toBeNull();
    expect(done?.className).toContain("border-border/80");
    expect(open?.className).toContain("border-accent/45");
  });

  test("已回答的问答卡和它同一次调用的 AskUserQuestion 工具行：工具行不再漏在过程外", () => {
    renderList([
      row("u", "user", "上线吧", { status: "replied" }),
      row("bash", "tool", "终端", {
        _clientMessageId: "u",
        toolName: "Bash",
        inputJson: { command: "git status" },
        _completed: true,
        output: "ok",
      }),
      row("ask-card", "permission", "怎么处理？", {
        _clientMessageId: "u",
        toolName: "AskUserQuestion",
        requestId: "req-ship",
        toolUseId: "toolu_ship",
        _resolved: true,
        _behavior: "allow",
        inputJson: { questions: [{ question: "怎么处理？", options: [{ label: "现在合并并部署" }] }] },
      }),
      row("ask-tool", "tool", "", {
        _clientMessageId: "u",
        toolName: "AskUserQuestion",
        blockId: "toolu_ship",
        _completed: true,
        inputJson: { questions: [{ question: "怎么处理？", options: [{ label: "现在合并并部署" }] }] },
        output: 'User has answered your questions: "怎么处理？"="现在合并并部署".',
      }),
      row("final", "assistant", "已合并", { _clientMessageId: "u" }),
    ]);
    expect(screen.queryByText("向用户提问")).not.toBeInTheDocument();
    expect(screen.getAllByTestId("process-disclosure")).toHaveLength(1);
    fireEvent.click(screen.getByTestId("process-toggle"));
    const card = screen.getAllByTestId("permission-card").find((el) => el.getAttribute("data-permission-request") === "req-ship");
    expect(card?.closest("[data-testid=process-card]")).not.toBeNull();
    expect(screen.queryByText("向用户提问")).not.toBeInTheDocument();
    expect(screen.queryByText(/User has answered your questions/)).not.toBeInTheDocument();
  });

  test("已确认的计划卡和它同一次调用的 ExitPlanMode 工具行：工具行不再漏在过程外，计划书仍在卡里", () => {
    renderList([
      row("u", "user", "先出个方案", { status: "replied" }),
      row("read", "tool", "读取", {
        _clientMessageId: "u",
        toolName: "Read",
        inputJson: { file_path: "/tmp/a.ts" },
        _completed: true,
        output: "ok",
      }),
      row("plan-card", "permission", "退出计划模式", {
        _clientMessageId: "u",
        toolName: "ExitPlanMode",
        requestId: "req-plan",
        toolUseId: "toolu_plan",
        _resolved: true,
        _behavior: "allow",
        inputJson: { plan: "# PLAN_BODY 改前端分组规则" },
      }),
      row("plan-tool", "tool", "", {
        _clientMessageId: "u",
        toolName: "ExitPlanMode",
        toolUseId: "toolu_plan",
        _completed: true,
        inputJson: { plan: "# PLAN_BODY 改前端分组规则" },
        output: "User has approved your plan. You can now start coding.",
      }),
      row("final", "assistant", "按计划改完了", { _clientMessageId: "u" }),
    ]);
    expect(screen.getAllByTestId("process-disclosure")).toHaveLength(1);
    // 过程收起时,外面不应再挂一张「退出计划模式」工具卡。
    expect(screen.queryByText("退出计划模式")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("process-toggle"));
    expect(screen.getAllByText("退出计划模式")).toHaveLength(1);
    const cards = screen.getAllByTestId("permission-card");
    expect(cards).toHaveLength(1);
    expect(cards[0]?.closest("[data-testid=process-card]")).not.toBeNull();
    expect(cards[0]?.textContent ?? "").toContain("PLAN_BODY");
    expect(screen.queryByText(/User has approved your plan/)).not.toBeInTheDocument();
    expect(screen.getAllByText(/PLAN_BODY/)).toHaveLength(1);
  });

  test("问答卡不吞同编号的其他工具行：配对必须工具名也一致", () => {
    renderList([
      row("u", "user", "继续", { status: "replied" }),
      row("ask-card", "permission", "问题？", {
        _clientMessageId: "u",
        toolName: "AskUserQuestion",
        requestId: "req-x",
        toolUseId: "toolu_same",
        _resolved: true,
        _behavior: "allow",
        inputJson: { questions: [{ question: "问题？", options: [{ label: "好" }] }] },
      }),
      row("plan-tool", "tool", "", {
        _clientMessageId: "u",
        toolName: "ExitPlanMode",
        toolUseId: "toolu_same",
        _completed: true,
        inputJson: { plan: "# LONE_PLAN" },
        output: "User has approved your plan.",
      }),
    ]);
    expandAllProcess();
    expect(within(screen.getByTestId("process-disclosure")).getAllByText("退出计划模式").length).toBeGreaterThan(0);
  });

  test("没有配对问答卡的 AskUserQuestion 工具行不被丢掉，作为一步留在过程里（不同 tool_use id 不算配对）", () => {
    renderList([
      row("u", "user", "继续", { status: "replied" }),
      row("ask-card", "permission", "另一个问题？", {
        _clientMessageId: "u",
        toolName: "AskUserQuestion",
        requestId: "req-other",
        toolUseId: "toolu_other",
        _resolved: true,
        _behavior: "allow",
        inputJson: { questions: [{ question: "另一个问题？", options: [{ label: "好" }] }] },
      }),
      row("ask-tool", "tool", "", {
        _clientMessageId: "u",
        toolName: "AskUserQuestion",
        blockId: "toolu_lonely",
        _completed: true,
        inputJson: { questions: [{ question: "孤立的问题？", options: [{ label: "好" }] }] },
        output: "User has answered your questions.",
      }),
    ]);
    expect(screen.queryByText("向用户提问")).not.toBeInTheDocument();
    expandAllProcess();
    expect(within(screen.getByTestId("process-disclosure")).getAllByText("向用户提问").length).toBeGreaterThan(0);
  });

  // 已回答的问答卡是客户端本机的卡:换设备 / 刷新后没有它,durable 重放的 owner reset 也会丢掉已回答的卡,
  // 只剩 server tape 里的工具行。工具行本身从来不是作答入口,不能因为工具名像「提问」就挂到过程外面。
  test("问答卡已不在(换设备 / 重放丢掉已回答的卡):AskUserQuestion / ExitPlanMode 工具行收进过程", () => {
    renderList([
      row("u", "user", "上线吧", { status: "replied" }),
      row("bash", "tool", "终端", {
        _clientMessageId: "u",
        toolName: "Bash",
        inputJson: { command: "git status" },
        _completed: true,
        output: "ok",
      }),
      row("ask-tool", "tool", "", {
        _clientMessageId: "u",
        toolName: "AskUserQuestion",
        blockId: "toolu_ask",
        _completed: true,
        inputJson: { questions: [{ question: "怎么处理？", options: [{ label: "现在合并并部署" }] }] },
        output: 'User has answered your questions: "怎么处理？"="现在合并并部署".',
      }),
      row("plan-tool", "tool", "", {
        _clientMessageId: "u",
        toolName: "ExitPlanMode",
        toolUseId: "toolu_plan",
        _completed: true,
        inputJson: { plan: "# LONE_PLAN" },
        output: "User has approved your plan.",
      }),
      row("final", "assistant", "已合并", { _clientMessageId: "u" }),
    ]);
    expect(screen.getAllByTestId("process-disclosure")).toHaveLength(1);
    expect(screen.queryByText("向用户提问")).not.toBeInTheDocument();
    expect(screen.queryByText("退出计划模式")).not.toBeInTheDocument();
    expect(screen.getByText("已合并")).toBeInTheDocument();
    expandAllProcess();
    const process = within(screen.getByTestId("process-disclosure"));
    expect(process.getAllByText("向用户提问").length).toBeGreaterThan(0);
    expect(process.getAllByText("退出计划模式").length).toBeGreaterThan(0);
  });

  test("提问还在等回答、配对的卡不在时:过程标题说在等你,不说「正在使用向用户提问」", () => {
    render(
      <MessageList
        processDisclosure
        messages={[
          row("u", "user", "帮我定方案", { status: "read" }),
          row("ask-tool", "tool", "", {
            _clientMessageId: "u",
            toolName: "AskUserQuestion",
            blockId: "call_cursor_ask",
            inputJson: { questions: [{ question: "选哪个？", options: [{ label: "A" }] }] },
          }),
        ]}
        sending
        sessionId="session-a"
        cb={{}}
        onRespondPermission={() => {}}
      />,
    );
    expect(screen.getAllByTestId("process-disclosure")).toHaveLength(1);
    expect(screen.getByTestId("process-step-live")).toHaveTextContent("等待你回答");
  });

  // OCV5-307:已回答的提问是这一轮的一个步骤,收进过程作为常显步骤;待审批 / 后台子任务仍在顶层。
  test("已回答的提问进过程，待审批和后台子任务不被折进过程，普通工具失败收在过程里", async () => {
    renderList([
      row("u", "user", "继续", { status: "replied" }),
      row("stage", "assistant", "我先查一下", { _clientMessageId: "u" }),
      row("bash", "tool", "终端", {
        _clientMessageId: "u",
        toolName: "Bash",
        inputJson: { command: "hidden-probe-cmd" },
        _completed: true,
        output: "ok",
      }),
      row("err", "tool", "失败命令", {
        _clientMessageId: "u",
        toolName: "Bash",
        inputJson: { command: "broken-probe" },
        _completed: true,
        error: true,
        output: "probe-error-detail",
      }),
      row("ask", "permission", "现在发布吗？", {
        _clientMessageId: "u",
        toolName: "AskUserQuestion",
        requestId: "req-ask",
        _resolved: true,
        _behavior: "allow",
        inputJson: { questions: [{ question: "现在发布吗？", options: [{ label: "可以" }] }] },
      }),
      row("approval", "tool", "审批", {
        _clientMessageId: "u",
        toolName: "mcp__openclaude-memory__present_task_approval",
        inputJson: { id: "OCV5-265" },
        _completed: false,
        output: "ok",
      }),
      row("live-child", "agent-group", "后台盘点还在跑", {
        _clientMessageId: "u",
        _background: true,
        _completed: false,
        _delegate: true,
      }),
      row("answer", "assistant", "还差你的确认", { _clientMessageId: "u" }),
    ]);
    expect(screen.getByText("还差你的确认")).toBeInTheDocument();
    expect(screen.queryByText("未成功")).not.toBeInTheDocument();
    expect(screen.queryByText("probe-error-detail")).not.toBeInTheDocument();
    // 已结束的轮次过程默认收起:已回答的提问跟着收在里面,不再单独一张卡挂在过程外。
    expect(screen.queryByTestId("permission-card")).not.toBeInTheDocument();
    expect(screen.getByTestId("process-toggle")).toHaveTextContent("运行了 2 条命令");
    expect(screen.getByTestId("process-toggle")).not.toHaveTextContent("问答");
    const approval = await screen.findByText("任务待你确认");
    expect(approval.closest("[data-testid=process-disclosure]")).toBeNull();
    expect(screen.getByText("后台盘点还在跑")).toBeInTheDocument();
    expect(screen.queryByText("hidden-probe-cmd")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("process-toggle"));
    // 展开过程即可看到问答结果,不用再点开「N 项」细节。
    const prompt = screen.getByTestId("process-card");
    expect(within(prompt).getByTestId("permission-card")).toHaveTextContent("已提交");
    fireEvent.click(screen.getAllByTestId("process-detail-toggle")[0]!);
    const details = screen.getByTestId("process-details");
    expect(within(details).getAllByText("未成功").length).toBeGreaterThan(0);
    expect(within(details).getAllByText("probe-error-detail").length).toBeGreaterThan(0);
    expect(details.closest("[data-testid=process-disclosure]")).not.toBeNull();
  });


  test("OCV5-739: ExecuteExtraTool / call_mcp_tool 包装且已完成的 present_task_approval 不被折进工作过程，默认展开且排在本轮最终回复正文下方", async () => {
    renderList([
      row("u-738", "user", "现在开始修", { status: "replied" }),
      row("s-738", "assistant", "两个模型的修复都已经派到后台了，现在先请你确认工单：", {
        _clientMessageId: "u-738",
      }),
      row("search-1", "tool", "查找工具", {
        _clientMessageId: "u-738",
        toolName: "SearchExtraTools",
        inputJson: { query: "select:mcp__openclaude-memory__present_task_approval" },
        _completed: true,
        output: "found",
      }),
      row("approval-738", "tool", "ExecuteExtraTool", {
        _clientMessageId: "u-738",
        toolName: "ExecuteExtraTool",
        inputJson: {
          tool_name: "mcp__openclaude-memory__present_task_approval",
          params: { id: "OCV5-738" },
        },
        _completed: true,
        output: JSON.stringify({
          ok: true,
          kind: "task_approval",
          status: "presented",
          id: "OCV5-738",
        }),
      }),
      row("search-2", "tool", "查找工具", {
        _clientMessageId: "u-738",
        toolName: "SearchExtraTools",
        inputJson: { query: "select:mcp__openclaude-memory__task_get" },
        _completed: true,
        output: "found",
      }),
      row("ans-738", "assistant", "下面有 OCV5-738 的审批卡，请点一下“批准开工”，正式确认这张工单。", {
        _clientMessageId: "u-738",
      }),
    ]);

    const answerEl = screen.getByText(/下面有 OCV5-738 的审批卡/);
    const approvalEl = await screen.findByText("任务待你确认");
    // 1. 审批卡绝不折进工作过程，且 search-1/search-2 合并在同一个工作过程壳内（不分裂出第二个工作过程）
    expect(approvalEl.closest("[data-testid=process-disclosure]")).toBeNull();
    expect(screen.getAllByTestId("process-disclosure")).toHaveLength(1);
    // 2. 审批卡即使 _completed: true 也默认展开可见，且在 DOM 顺序中位于最终回复正文下方
    expect(
      Boolean(answerEl.compareDocumentPosition(approvalEl) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);
  });

  test("两轮、分页、刷新和切会话不会串组或带走展开", () => {
    const messages: ChatMessage[] = [
      row("u1", "user", "第一问", { status: "replied" }),
      row("s1", "assistant", "第一轮阶段", { _clientMessageId: "u1", _historyPageKey: "page-a" }),
      row("t1", "tool", "终端", {
        _clientMessageId: "u1",
        _historyPageKey: "page-a",
        toolName: "Bash",
        inputJson: { command: "turn-one-tool" },
        _completed: true,
        output: "1",
      }),
      row("a1", "assistant", "第一轮回答", { _clientMessageId: "u1", _historyPageKey: "page-a" }),
      row("u2", "user", "第二问", { status: "replied" }),
      row("s2", "assistant", "第二轮阶段", { _clientMessageId: "u2", _historyPageKey: "page-b" }),
      row("t2", "tool", "终端", {
        _clientMessageId: "u2",
        _historyPageKey: "page-b",
        toolName: "Bash",
        inputJson: { command: "turn-two-tool" },
        _completed: true,
        output: "2",
      }),
      row("a2", "assistant", "第二轮回答", { _clientMessageId: "u2", _historyPageKey: "page-b" }),
    ];
    const view = renderList(messages);
    const toggles = screen.getAllByTestId("process-toggle");
    expect(toggles).toHaveLength(2);
    expect(screen.getByText("第一轮回答")).toBeInTheDocument();
    expect(screen.getByText("第二轮回答")).toBeInTheDocument();
    expect(screen.queryByText("turn-one-tool")).not.toBeInTheDocument();
    expect(screen.queryByText("turn-two-tool")).not.toBeInTheDocument();

    fireEvent.click(toggles[0]!);
    expect(screen.getByText("第一轮阶段")).toBeInTheDocument();
    expect(screen.queryByText("第二轮阶段")).not.toBeInTheDocument();

    view.rerender(
      <MessageList
        processDisclosure
        messages={messages.map((message) => ({ ...message }))}
        sending={false}
        sessionId="session-a"
        cb={{}}
        onRespondPermission={() => {}}
      />,
    );
    expect(screen.getByText("第一轮阶段")).toBeInTheDocument();
    expect(screen.queryByText("第二轮阶段")).not.toBeInTheDocument();

    view.rerender(
      <MessageList
        processDisclosure
        messages={messages}
        sending={false}
        sessionId="session-b"
        cb={{}}
        onRespondPermission={() => {}}
      />,
    );
    expect(screen.queryByText("第一轮阶段")).not.toBeInTheDocument();
    expect(screen.queryByText("第二轮阶段")).not.toBeInTheDocument();
    expect(screen.getAllByTestId("process-toggle").every((button) => button.getAttribute("aria-expanded") === "false")).toBe(true);
  });

  test("同一轮跨历史页仍是一组处理过程", () => {
    renderList([
      row("u", "user", "翻页", { status: "replied" }),
      row("s", "assistant", "页一阶段", { _clientMessageId: "u", _historyPageKey: "page-1" }),
      row("t", "tool", "终端", {
        _clientMessageId: "u",
        _historyPageKey: "page-1",
        toolName: "Read",
        inputJson: { file_path: "/tmp/page-one.txt" },
        _completed: true,
        output: "a",
      }),
      row("s2", "assistant", "页二阶段", { _clientMessageId: "u", _historyPageKey: "page-2" }),
      row("t2", "tool", "终端", {
        _clientMessageId: "u",
        _historyPageKey: "page-2",
        toolName: "Read",
        inputJson: { file_path: "/tmp/page-two.txt" },
        _completed: true,
        output: "b",
      }),
      row("a", "assistant", "翻页后的回答", { _clientMessageId: "u", _historyPageKey: "page-2" }),
    ]);
    expect(screen.getAllByTestId("process-toggle")).toHaveLength(1);
    expect(screen.getByText("翻页后的回答").closest("[data-testid=process-disclosure]")).toBeNull();
    fireEvent.click(screen.getByTestId("process-toggle"));
    const disclosure = screen.getByTestId("process-disclosure");
    expect(within(disclosure).getByText("页一阶段")).toBeInTheDocument();
    expect(within(disclosure).getByText("页二阶段")).toBeInTheDocument();
  });

  test("同一轮里步骤编号不一致仍是一张处理过程", () => {
    renderList([
      row("u", "user", "统一替换下", { status: "replied" }),
      row("early", "tool", "终端", {
        _clientMessageId: "live-pack",
        toolName: "Grep",
        inputJson: { pattern: "early-step" },
        _completed: true,
        output: "a",
      }),
      row("later", "tool", "终端", {
        _clientMessageId: "tape-row",
        toolName: "Edit",
        inputJson: { file_path: "later-step.ts" },
        _completed: true,
        output: "b",
      }),
      row("note", "assistant", "运行时选型已经改到 4.7", { _clientMessageId: "tape-row" }),
      row("answer", "assistant", "最终回答在外面", { _clientMessageId: "u" }),
    ]);
    expect(screen.getAllByTestId("process-toggle")).toHaveLength(1);
    expect(screen.getByTestId("process-toggle")).toHaveTextContent("搜索了 1 次");
    expect(screen.getByTestId("process-toggle")).toHaveTextContent("写了 1 个文件");
    expect(screen.getByText("最终回答在外面").closest("[data-testid=process-disclosure]")).toBeNull();
  });

  // OCV5-627: 行为有意改变(原用例断言收起态也挂隐藏读取入口,见 5dbcec5bf):收起的过程不再
  // 下载 >1 MiB 定位桩,展开后才挂读取入口;最终回答在外面,照旧直接取。
  test("延迟加载的最终回答留在外面；过程里的延迟行收起时不取，展开后才挂读取入口", async () => {
    const onFetchTapeRecordPayload = vi.fn(() => new Promise<ChatMessage[] | null>(() => {}));
    const messages: ChatMessage[] = [
      row("u", "user", "看记录", { status: "replied" }),
      row("stage", "assistant", "可见阶段", { _clientMessageId: "u" }),
      row("mid", "assistant", "", {
        _clientMessageId: "u",
        _payloadDeferred: true,
        _turnTapeId: "tape-1",
        _recordOrdinal: 4,
      }),
      row("tool", "tool", "终端", {
        _clientMessageId: "u",
        toolName: "Bash",
        inputJson: { command: "deferred-hidden-tool" },
        _completed: true,
        output: "ok",
      }),
      row("final", "assistant", "", {
        _clientMessageId: "u",
        _payloadDeferred: true,
        _turnTapeId: "tape-1",
        _recordOrdinal: 9,
      }),
    ];
    const view = renderList(messages, { cb: { onFetchTapeRecordPayload } });
    await waitFor(() => {
      expect(screen.getAllByText(/正在加载内容/).length).toBeGreaterThanOrEqual(1);
    });
    expect(screen.queryByText("deferred-hidden-tool")).not.toBeInTheDocument();
    const fetchedOrdinals = () => onFetchTapeRecordPayload.mock.calls.map((call) => (call as unknown[])[1]);
    expect(fetchedOrdinals()).toEqual([9]);
    expect(screen.queryByTestId("process-deferred-hydrate")).toBeNull();
    for (const node of screen.getAllByText(/正在加载内容/)) {
      expect(node.closest("[data-testid=process-disclosure]")).toBeNull();
    }

    fireEvent.click(screen.getByTestId("process-toggle"));
    await waitFor(() => {
      expect(fetchedOrdinals()).toContain(4);
    });
    const inside = screen.getAllByText(/正在加载内容/).filter((node) => node.closest("[data-testid=process-disclosure]"));
    expect(inside.length).toBeGreaterThanOrEqual(1);
    const hydrated = messages.map((message) =>
      message.id === "mid" ? { ...message, _payloadDeferred: undefined, text: "水合后的阶段说明" } : message,
    );
    view.rerender(
      <MessageList
        processDisclosure
        messages={hydrated}
        sending={false}
        sessionId="session-a"
        cb={{ onFetchTapeRecordPayload }}
        onRespondPermission={() => {}}
      />,
    );
    expect(screen.getByText("水合后的阶段说明")).toBeInTheDocument();
    expect(screen.queryByText("deferred-hidden-tool")).not.toBeInTheDocument();
  });

  test("搜索命中折叠阶段时展开并能定位到该段正文", () => {
    renderList(settledTurn(), { find: { onClose: () => {} } });
    expect(screen.queryByText("先核对库存口径")).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: "在会话中查找" }), { target: { value: "库存口径" } });
    const stage = screen.getByTestId("process-stage");
    expect(stage).toHaveTextContent("先核对库存口径");
    expect(stage).toHaveAttribute("data-find-member", "stage-1");
    expect(screen.queryByText("probe-stock-layout")).not.toBeInTheDocument();
    const current = document.querySelector("[data-find-current]");
    expect(current?.textContent ?? "").toContain("先核对库存口径");
  });

  test("带预览、图片或生成附件的助手留在顶层，普通阶段仍走 Markdown", async () => {
    renderList([
      row("u", "user", "出图", { status: "replied" }),
      row("plain", "assistant", "普通阶段见 [口径说明](https://example.com/stock-note)", { _clientMessageId: "u" }),
      row("bash", "tool", "终端", {
        _clientMessageId: "u",
        toolName: "Bash",
        inputJson: { command: "echo complicated-catalog" },
        _completed: true,
        output: "ok",
      }),
      row("preview", "assistant", "看预览\n```htmlpreview\n<div>PREVIEW_STOCK</div>\n```", { _clientMessageId: "u" }),
      row("shot", "assistant", "配图 ![仓库](/home/agent/.openclaude/generated/warehouse.png)", { _clientMessageId: "u" }),
      row("file", "assistant", "文件在 /home/agent/.openclaude/generated/stock-report.docx", { _clientMessageId: "u" }),
      row("answer", "assistant", "最终总结在这里", { _clientMessageId: "u" }),
    ]);
    expect(screen.getByText("最终总结在这里")).toBeInTheDocument();
    expect(screen.queryByText(/普通阶段见/)).not.toBeInTheDocument();
    expect(screen.queryByText("echo complicated-catalog")).not.toBeInTheDocument();
    const preview = await screen.findByTitle("交互内容");
    expect(preview.closest("[data-testid=process-disclosure]")).toBeNull();
    const image = await screen.findByText("仓库");
    expect(image.closest("[data-testid=process-disclosure]")).toBeNull();
    expect(screen.queryByText(/!\[仓库\]/)).not.toBeInTheDocument();
    const file = await screen.findByText("stock-report.docx");
    expect(file.closest("[data-testid=process-disclosure]")).toBeNull();

    fireEvent.click(screen.getByTestId("process-toggle"));
    const link = await screen.findByRole("link", { name: "口径说明" });
    expect(link).toHaveAttribute("href", "https://example.com/stock-note");
    expect(screen.getByTestId("process-toggle")).toHaveTextContent("运行了 1 条命令");
  });

  test("未发布降级正文放进过程后仍然不可见", () => {
    renderList([
      row("u", "user", "继续", { status: "replied" }),
      row("hidden", "assistant", "不该再出现的降级正文", {
        _clientMessageId: "u",
        _hideUnpublishedFallback: true,
      }),
      row("bash", "tool", "终端", {
        _clientMessageId: "u",
        toolName: "Bash",
        inputJson: { command: "true" },
        _completed: true,
        output: "ok",
      }),
      row("answer", "assistant", "可见的最终回答", { _clientMessageId: "u" }),
    ]);
    fireEvent.click(screen.getByTestId("process-toggle"));
    for (const toggle of screen.queryAllByTestId("process-detail-toggle")) {
      fireEvent.click(toggle);
    }
    expect(screen.getByTestId("process-details")).toBeInTheDocument();
    expect(screen.getByText("可见的最终回答")).toBeInTheDocument();
    expect(screen.queryByText("不该再出现的降级正文")).not.toBeInTheDocument();
  });

  test("成功的办公和图像执行记录折进过程，助手没有的生成文件才留在结果层", async () => {
    renderList([
      row("u", "user", "出文件", { status: "replied" }),
      row("stage", "assistant", "先跑命令", { _clientMessageId: "u" }),
      row("img", "tool", "生成图片", {
        _clientMessageId: "u",
        toolName: "codex:imageGeneration",
        inputJson: { type: "imageGeneration", prompt: "货架静物" },
        _completed: true,
        output: "ok",
      }),
      row("pdf", "tool", "PDF", {
        _clientMessageId: "u",
        toolName: "Bash",
        inputJson: { command: "oc-pdf paper.qmd -o /home/agent/out/paper.pdf" },
        _completed: true,
        output: "wrote pdf",
      }),
      row("dup", "tool", "终端", {
        _clientMessageId: "u",
        toolName: "Bash",
        inputJson: { command: "cp x /home/agent/.openclaude/generated/shared-board.csv" },
        _completed: true,
        output: "ok",
      }),
      row("answer", "assistant", "总结在这里\n表在 /home/agent/.openclaude/generated/shared-board.csv", {
        _clientMessageId: "u",
      }),
      row("bad", "tool", "失败", {
        _clientMessageId: "u",
        toolName: "Bash",
        inputJson: { command: "oc-pdf bad.qmd -o /home/agent/out/broken.pdf" },
        _completed: true,
        error: true,
        output: "fail",
      }),
      row("only", "tool", "终端", {
        _clientMessageId: "u",
        toolName: "Bash",
        inputJson: { command: "cp y /home/agent/.openclaude/generated/only-board.csv" },
        _completed: true,
        output: "ok",
      }),
    ]);
    expect(screen.getByText(/总结在这里/)).toBeInTheDocument();
    const shared = await screen.findAllByText(/shared-board\.csv/);
    expect(shared.some((node) => node.closest("[data-testid=process-disclosure]") == null)).toBe(true);
    expect(shared.every((node) => node.closest("[data-testid=process-disclosure]") == null)).toBe(true);
    // 命令里的生成路径不是交付：only 不得作为顶层文件成品出现。
    expect(screen.queryByText(/only-board\.csv/)).not.toBeInTheDocument();
    expect(document.querySelector("[data-chat-virtual-key=only]")).toBeNull();
    expect(screen.queryByText("未成功")).not.toBeInTheDocument();
    expect(screen.queryByText(/paper\.pdf/)).not.toBeInTheDocument();
    expect(screen.queryByText("生成图片")).not.toBeInTheDocument();
    expect(screen.queryByText("货架静物")).not.toBeInTheDocument();

    // OCV5-307:回答之后的 bad/only 不再在回答下面另开一节,回到回答上方唯一的工作过程。
    const toggles = screen.getAllByTestId("process-toggle");
    expect(toggles).toHaveLength(1);
    const answerRow = screen.getByText(/总结在这里/).closest("[data-testid=assistant-row]");
    expect(screen.getByTestId("process-disclosure").compareDocumentPosition(answerRow!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(toggles[0]!);
    fireEvent.click(screen.getAllByTestId("process-detail-toggle")[0]!);
    const first = screen.getAllByTestId("process-details")[0]!;
    expandDetailButtons(first, 3);
    expect(within(first).getAllByText(/paper\.pdf/)[0]!.closest("[data-testid=process-details]")).not.toBeNull();
    expect(within(first).getByText("生成图片").closest("[data-testid=process-details]")).not.toBeNull();
    expect(first.textContent ?? "").toMatch(/cp x \/home\/agent\/\.openclaude\/generated\//);
    const second = first;
    const onlyText = within(second).getByText(/only-board\.csv/);
    expect(onlyText.closest("[data-testid=process-details]")).not.toBeNull();
    expect(within(second).getAllByText("未成功").length).toBeGreaterThan(0);
    expect(onlyText.closest("[title='文件准备中…(容器冷启时稍候)']")).toBeNull();
    expect(document.querySelector("[data-chat-virtual-key=only]")).toBeNull();
  });

  test("请求路径、未完成命令、Read 和办公日志不冒充顶层文件成品", async () => {
    renderList([
      row("u", "user", "打包", { status: "replied" }),
      row("stage", "assistant", "先跑构建", { _clientMessageId: "u" }),
      row("bash", "tool", "终端", {
        _clientMessageId: "u",
        toolName: "Bash",
        inputJson: { command: "python build.py --output /home/agent/.openclaude/generated/not-created.pdf" },
        inputPreview: "python build.py --output /home/agent/.openclaude/generated/not-created.pdf",
        _completed: true,
        output: "ok",
      }),
      row("live", "tool", "终端", {
        _clientMessageId: "u",
        toolName: "Bash",
        inputJson: { command: "python build.py --output /home/agent/.openclaude/generated/still-running.pdf" },
        _completed: false,
        output: "ok",
      }),
      row("read", "tool", "读取", {
        _clientMessageId: "u",
        toolName: "Read",
        inputJson: { file_path: "/home/agent/.openclaude/generated/already-there.docx" },
        _completed: true,
        output: "正文 /home/agent/.openclaude/generated/already-there.docx",
      }),
      row("office", "tool", "PDF", {
        _clientMessageId: "u",
        toolName: "Bash",
        inputJson: { command: "oc-pdf paper.qmd -o /home/agent/.openclaude/generated/guess.pdf" },
        _completed: true,
        output: "wrote /home/agent/.openclaude/generated/guess.pdf",
      }),
      row("answer", "assistant", "构建记录在过程里", { _clientMessageId: "u" }),
    ]);
    expect(screen.getByText("构建记录在过程里")).toBeInTheDocument();
    expect(screen.queryByText(/not-created\.pdf/)).not.toBeInTheDocument();
    expect(screen.queryByText(/still-running\.pdf/)).not.toBeInTheDocument();
    expect(screen.queryByText(/already-there\.docx/)).not.toBeInTheDocument();
    expect(screen.queryByText(/guess\.pdf/)).not.toBeInTheDocument();
    expect(screen.queryByTitle("文件准备中…(容器冷启时稍候)")).not.toBeInTheDocument();
    expect(document.querySelector("[data-chat-virtual-key=bash]")).toBeNull();
    expect(document.querySelector("[data-chat-virtual-key=read]")).toBeNull();
    expect(document.querySelector("[data-chat-virtual-key=office]")).toBeNull();

    fireEvent.click(screen.getByTestId("process-toggle"));
    fireEvent.click(screen.getByTestId("process-detail-toggle"));
    const details = screen.getByTestId("process-details");
    expandDetailButtons(details, 3);
    expect(details.textContent ?? "").toMatch(/not-created\.pdf/);
    expect(details.textContent ?? "").toMatch(/still-running\.pdf/);
    expect(details.textContent ?? "").toMatch(/already-there\.docx/);
    const guesses = screen.getAllByText(/guess\.pdf/);
    expect(guesses.length).toBeGreaterThan(0);
    expect(guesses.every((node) => node.closest("[data-testid=process-details]") != null)).toBe(true);
    expect(screen.getByText("构建记录在过程里").closest("[data-testid=process-disclosure]")).toBeNull();
  });

  test("助手的不同 HTML 预览留在顶层，Bash 里的 htmlpreview 只是终端日志", async () => {
    const alpha = "```htmlpreview\n<div>PREVIEW_ALPHA</div>\n```";
    const beta = "```htmlpreview\n<div>PREVIEW_BETA</div>\n```";
    const sameId = "```htmlpreview id=board-a\n<div>PREVIEW_OTHER</div>\n```";
    const otherId = "```htmlpreview id=board-b\n<div>PREVIEW_OTHER</div>\n```";
    renderList([
      row("u", "user", "出预览", { status: "replied" }),
      row("plain", "tool", "终端", {
        _clientMessageId: "u",
        toolName: "Bash",
        inputJson: { command: "true" },
        _completed: true,
        output: "ok",
      }),
      row("preview", "assistant", `看两份\n${alpha}\n${sameId}`, { _clientMessageId: "u" }),
      row("same-body", "tool", "终端", {
        _clientMessageId: "u",
        toolName: "Bash",
        inputJson: { command: "cat alpha.html" },
        _completed: true,
        output: alpha,
      }),
      row("same-id", "tool", "终端", {
        _clientMessageId: "u",
        toolName: "Bash",
        inputJson: { command: "cat board.html" },
        _completed: true,
        output: sameId,
      }),
      row("html-beta", "tool", "终端", {
        _clientMessageId: "u",
        toolName: "Bash",
        inputJson: { command: "cat beta.html" },
        _completed: true,
        output: beta,
      }),
      row("html-b", "tool", "终端", {
        _clientMessageId: "u",
        toolName: "Bash",
        inputJson: { command: "cat b.html" },
        _completed: true,
        output: otherId,
      }),
      row("answer", "assistant", "预览在上面", { _clientMessageId: "u" }),
    ]);
    expect(document.querySelector("[data-chat-virtual-key=html-beta]")).toBeNull();
    expect(document.querySelector("[data-chat-virtual-key=html-b]")).toBeNull();
    expect(document.querySelector("[data-chat-virtual-key=same-body]")).toBeNull();
    expect(document.querySelector("[data-chat-virtual-key=same-id]")).toBeNull();
    expect(screen.queryByText(/PREVIEW_BETA/)).not.toBeInTheDocument();

    const previews = await screen.findAllByTitle("交互内容");
    expect(previews).toHaveLength(2);
    expect(previews.every((node) => node.tagName === "IFRAME")).toBe(true);
    expect(previews.every((node) => node.closest("[data-testid=process-disclosure]") == null)).toBe(true);
    const docs = previews.map((node) => node.getAttribute("srcdoc") ?? "");
    expect(docs.some((doc) => doc.includes("PREVIEW_ALPHA"))).toBe(true);
    expect(docs.some((doc) => doc.includes("PREVIEW_OTHER"))).toBe(true);
    expect(docs.some((doc) => doc.includes("PREVIEW_BETA"))).toBe(false);
    expect(new Set(docs).size).toBe(2);

    for (const toggle of screen.getAllByTestId("process-toggle")) fireEvent.click(toggle);
    for (const toggle of screen.queryAllByTestId("process-detail-toggle")) fireEvent.click(toggle);
    for (const details of screen.getAllByTestId("process-details")) {
      expandDetailButtons(details, 3);
    }
    const betaSource = screen.getByText(/PREVIEW_BETA/);
    const betaPre = betaSource.closest("pre");
    expect(betaPre?.closest("[data-testid=process-details]")).not.toBeNull();
    expect(betaPre?.closest("[data-chat-virtual-key=html-beta]")).toBeNull();
    expect(betaPre?.textContent ?? "").toMatch(/\$ cat beta\.html/);
    expect(betaPre?.textContent ?? "").toMatch(/```htmlpreview/);
    expect(betaPre?.textContent ?? "").toMatch(/PREVIEW_BETA/);
    const folded = screen.getAllByTestId("process-details").map((node) => node.textContent ?? "").join("\n");
    expect(folded).toMatch(/\$ cat alpha\.html/);
    expect(folded).toMatch(/PREVIEW_ALPHA/);
    expect(folded).toMatch(/id=board-b/);
  });

  test("查询和句末标点归一后同一生成文件才去重，真实文件名保留", async () => {
    renderList([
      row("u", "user", "对一下文件", { status: "replied" }),
      row("noise", "tool", "终端", {
        _clientMessageId: "u",
        toolName: "Bash",
        inputJson: { command: "true" },
        _completed: true,
        output: "ok",
      }),
      row(
        "shot",
        "assistant",
        "图 ![图](/home/agent/.openclaude/generated/my.report.v2.png?x=1)\n表 /home/agent/.openclaude/generated/notes.v2.pdf。",
        { _clientMessageId: "u" },
      ),
      row("dup-image", "tool", "生成图片", {
        _clientMessageId: "u",
        toolName: "codex:imageGeneration",
        inputJson: { type: "imageGeneration", prompt: "同一张" },
        _completed: true,
        output: "imageGeneration → /home/agent/.openclaude/generated/my.report.v2.png",
      }),
      row("other-image", "tool", "生成图片", {
        _clientMessageId: "u",
        toolName: "codex:imageGeneration",
        inputJson: { type: "imageGeneration", prompt: "另一张" },
        _completed: true,
        output: "imageGeneration → /home/agent/.openclaude/generated/other.v2.png",
      }),
      row("dup-report", "tool", "报告", {
        _clientMessageId: "u",
        toolName: "Bash",
        inputJson: { command: "oc-report --schema s" },
        _completed: true,
        output: JSON.stringify({ output: "/home/agent/.openclaude/generated/notes.v2.pdf" }),
      }),
      row("other-report", "tool", "报告", {
        _clientMessageId: "u",
        toolName: "Bash",
        inputJson: { command: "oc-report --schema s" },
        _completed: true,
        output: JSON.stringify({ output: "/home/agent/.openclaude/generated/notes.v2.final.pdf" }),
      }),
      row("answer", "assistant", "对过了", { _clientMessageId: "u" }),
    ]);
    const picture = await screen.findByText("图");
    expect(picture.closest("[data-testid=process-disclosure]")).toBeNull();
    const note = await screen.findByText("notes.v2.pdf");
    expect(note.closest("[data-testid=process-disclosure]")).toBeNull();
    expect(note.textContent).toBe("notes.v2.pdf");
    // 带查询的 my.report.v2.png 与工具返回的同一文件名折成一件；媒体生成一律收进过程(OCV5-1081)，
    // 文档报告卡(oc-report)仅在助手未展示同文件时留在结果层。
    expect(document.querySelector("[data-chat-virtual-key=dup-image]")).toBeNull();
    expect(document.querySelector("[data-chat-virtual-key=other-image]")).toBeNull();
    expect(document.querySelector("[data-chat-virtual-key=dup-report]")).toBeNull();
    const otherReport = document.querySelector("[data-chat-virtual-key=other-report]");
    expect(otherReport?.closest("[data-testid=process-disclosure]")).toBeNull();
  });

  test("浏览器截图(OCV5-374)与媒体生成(OCV5-1081)一律折进处理过程，不单独漏在外面", async () => {
    renderList([
      row("u", "user", "出图", { status: "replied" }),
      row("noise", "tool", "终端", {
        _clientMessageId: "u",
        toolName: "Bash",
        inputJson: { command: "true" },
        _completed: true,
        output: "ok",
      }),
      row("named", "tool", "截图", {
        _clientMessageId: "u",
        toolName: "Bash",
        inputJson: { command: "oc-browser screenshot --filename=/home/agent/.openclaude/generated/requested-only.png" },
        _completed: true,
        output: "Saved screenshot",
      }),
      row("shot", "tool", "截图", {
        _clientMessageId: "u",
        toolName: "Bash",
        inputJson: { command: "oc-browser screenshot" },
        _completed: true,
        output: "saved /home/agent/.openclaude/generated/from-output.png",
      }),
      row("mmx", "tool", "媒体", {
        _clientMessageId: "u",
        toolName: "Bash",
        inputJson: { command: "mmx image generate \"货架\" -o /home/agent/.openclaude/generated/shelf-unique.png" },
        _completed: true,
        output: "/home/agent/.openclaude/generated/shelf-unique.png\nbilling: 12 credits-cents",
      }),
      row("mmx-2", "tool", "媒体", {
        _clientMessageId: "u",
        toolName: "mcp__openclaude-memory__oc_bash",
        inputJson: { command: "oc-minimax image generate --prompt '极简图标' -o /home/agent/.openclaude/generated/icon.png" },
        _completed: true,
        output: "/home/agent/.openclaude/generated/icon.png\nbilling: 12 credits-cents",
      }),
      row("empty-image", "tool", "生成图片", {
        _clientMessageId: "u",
        toolName: "codex:imageGeneration",
        inputJson: { type: "imageGeneration", savedPath: "/home/agent/.openclaude/generated/input-only.png", prompt: "不要凭输入路径" },
        _completed: true,
        output: "ok",
      }),
      row("answer", "assistant", "图在结果里", { _clientMessageId: "u" }),
    ]);
    expect(screen.getByText("图在结果里")).toBeInTheDocument();
    expect(screen.queryByText(/requested-only\.png/)).not.toBeInTheDocument();
    expect(screen.queryByText(/input-only\.png/)).not.toBeInTheDocument();
    expect(document.querySelector("[data-chat-virtual-key=named]")).toBeNull();
    expect(document.querySelector("[data-chat-virtual-key=empty-image]")).toBeNull();
    // 浏览器截图与媒体生成一律折进处理过程，避免过程外堆叠多张折叠空白卡片。
    expect(document.querySelector("[data-chat-virtual-key=shot]")).toBeNull();
    expect(document.querySelector("[data-chat-virtual-key=mmx]")).toBeNull();
    expect(document.querySelector("[data-chat-virtual-key=mmx-2]")).toBeNull();

    // 展开处理过程与步骤明细后，媒体步骤带明确标签与副标题，点开仍可查看生成的图片。
    fireEvent.click(screen.getByTestId("process-toggle"));
    const detailToggle = screen.queryByTestId("process-detail-toggle");
    if (detailToggle) fireEvent.click(detailToggle);
    const shelfTitle = await screen.findByText(/生成图片 shelf-unique\.png · 货架/);
    expect(shelfTitle).toBeInTheDocument();
    expect(screen.getByText(/生成图片 icon\.png · 极简图标/)).toBeInTheDocument();
    const shelfStep = shelfTitle.closest("[data-testid=process-step-row]") as HTMLElement;
    fireEvent.click(within(shelfStep).getAllByRole("button")[0]!);
    expect(await within(shelfStep).findByText("shelf-unique.png")).toBeInTheDocument();
  });

  test("OCV5-1081: 执行中途连续完成多张媒体生成时也全部收进处理过程，不外露空白卡", async () => {
    renderList(
      [
        row("u", "user", "帮我找几个图标", { status: "sending" }),
        row("mmx-done-1", "tool", "媒体", {
          _clientMessageId: "u",
          toolName: "mcp__openclaude-memory__oc_bash",
          inputJson: { command: "mmx image generate '首页图标' -o /home/agent/.openclaude/generated/home.png" },
          _completed: true,
          output: "/home/agent/.openclaude/generated/home.png",
        }),
        row("mmx-done-2", "tool", "媒体", {
          _clientMessageId: "u",
          toolName: "mcp__openclaude-memory__oc_bash",
          inputJson: { command: "oc-minimax image generate --prompt '设置图标' -o /home/agent/.openclaude/generated/settings.png" },
          _completed: true,
          output: "/home/agent/.openclaude/generated/settings.png",
        }),
        row("mmx-running", "tool", "媒体", {
          _clientMessageId: "u",
          toolName: "mcp__openclaude-memory__oc_bash",
          inputJson: { command: "mmx image generate '用户图标' -o /home/agent/.openclaude/generated/user.png" },
          _completed: false,
        }),
      ],
      { sending: true },
    );
    expect(document.querySelector("[data-chat-virtual-key=mmx-done-1]")).toBeNull();
    expect(document.querySelector("[data-chat-virtual-key=mmx-done-2]")).toBeNull();
    expect(document.querySelector("[data-chat-virtual-key=mmx-running]")).toBeNull();
    expect(screen.getByText(/正在生成图片/)).toBeInTheDocument();
  });

  test("OCV5-374:浏览器操作(默认截图 / 存进 generated 的截图)都是过程,不漏到处理过程外面", () => {
    renderList([
      row("u", "user", "做个演示页", { status: "replied" }),
      row("serve", "tool", "终端", {
        _clientMessageId: "u",
        toolName: "Bash",
        inputJson: { command: "python3 -m http.server 8765 --bind 127.0.0.1 --directory /tmp" },
        _completed: true,
        output: "ok",
      }),
      row("browse", "tool", "浏览器", {
        _clientMessageId: "u",
        toolName: "Bash",
        inputJson: {
          command: "oc-browser goto 'http://127.0.0.1:8765/demo.html' && oc-browser resize 1100 900 && oc-browser screenshot",
        },
        _completed: true,
        output: [
          "### Page",
          "- Page URL: http://127.0.0.1:8765/demo.html",
          "- Page Title: Demo",
          "### Result",
          "- [Screenshot of viewport](.playwright-cli/page-2026-10-11T00-50-55-101Z.png)",
        ].join("\n"),
      }),
      row("public", "tool", "浏览器", {
        _clientMessageId: "u",
        toolName: "Bash",
        inputJson: {
          command: "oc-browser goto https://example.com 2>&1 && oc-browser screenshot --filename=/home/agent/.openclaude/generated/demo-3-example.png 2>&1",
        },
        _completed: true,
        output: "- Page URL: https://example.com/\n- [Screenshot of viewport](/home/agent/.openclaude/generated/demo-3-example.png)",
      }),
      row("answer", "assistant", "演示页做好了,截图 `demo-3-example.png`", { _clientMessageId: "u" }),
    ]);
    expect(screen.getByText(/演示页做好了/)).toBeInTheDocument();
    // 浏览器这两步只在处理过程里:顶层没有它们的独立卡。
    expect(document.querySelector("[data-chat-virtual-key=browse]")).toBeNull();
    expect(document.querySelector("[data-chat-virtual-key=public]")).toBeNull();
    expect(screen.getByTestId("process-disclosure")).toBeInTheDocument();
  });

  test("回答元信息用 caption 和本地日期，积分仍在，token 不打印", () => {
    const oldTs = 1_700_000_000_000;
    const recentTs = Date.now() - 2_000;
    renderList([
      row("u", "user", "看时间", { status: "replied", ts: oldTs }),
      row("a", "assistant", "旧日期回答", {
        _clientMessageId: "u",
        ts: oldTs,
        usage: {
          costCredits: "12",
          totalTokens: 1840,
          inputTokens: 1200,
          outputTokens: 640,
          traceId: "abc12345xyz",
        },
      }),
      row("u2", "user", "现在呢", { status: "replied", ts: recentTs }),
      row("a2", "assistant", "近时回答", {
        _clientMessageId: "u2",
        ts: recentTs,
        usage: { costCredits: "3", totalTokens: 420, inputTokens: 300, outputTokens: 120 },
      }),
    ]);
    const metas = screen.getAllByTestId("assistant-meta");
    expect(metas).toHaveLength(2);
    expect(metas[0]).toHaveClass("text-caption");
    const date = new Date(oldTs);
    const localDate = [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");
    expect(metas[0]).toHaveTextContent(localDate);
    expect(metas[0].querySelector("time")).toHaveAttribute("datetime", date.toISOString());
    expect(metas[0]).toHaveTextContent("#abc12345");
    expect(metas[0]).toHaveTextContent("12 积分");
    expect(metas[0]).not.toHaveTextContent(/token/i);
    expect(metas[0].querySelector("time.tabular-nums")?.className ?? "").toContain("text-caption");
    expect(metas[1]).toHaveTextContent("刚刚");
    expect(metas[1]).toHaveTextContent("3 积分");
    expect(metas[1]).not.toHaveTextContent(/token/i);
    expect(screen.queryByTestId("process-disclosure")).not.toBeInTheDocument();
  });

  test("同一轮分段过程始终一个壳，已清除目标不另起顶层卡", async () => {
    const user = row("u", "user", "这班发布", { status: "sent" });
    const thinking = row("th", "thinking", `THINK_HEAD ${"痕迹".repeat(80)} THINK_HIDDEN_TAIL`, { _clientMessageId: "u" });
    const stage = row("st", "assistant", "我先对一下这班发布落在哪", { _clientMessageId: "u" });
    const cleared = row("g", "goal", "", {
      _clientMessageId: "u",
      cleared: true,
      goalStatus: "cleared",
      _turnTapeId: "tape-goal",
    });
    const running = row("cmd", "tool", "终端", {
      _clientMessageId: "u",
      toolName: "Bash",
      inputJson: { command: "LIVE_CMD_MARKER", payload: { raw: true, noise: "RAW_JSON_SECRET" } },
      _completed: false,
    });
    const done = { ...running, _completed: true, output: "CMD_DONE_SECRET" };
    const stageTwo = row("st2", "assistant", "STAGE_TWO 继续核对切流", { _clientMessageId: "u" });
    const read = row("rd", "tool", "读取", {
      _clientMessageId: "u",
      toolName: "Read",
      inputJson: { file_path: "VERSION" },
      _completed: true,
      output: "READ_SECRET",
    });
    const long = `FINAL_LONG ${"段落。".repeat(40)}`;
    const answer = row("ans", "assistant", long, { _clientMessageId: "u" });
    const phases = [
      [thinking],
      [thinking, stage],
      [thinking, stage, cleared],
      [thinking, stage, cleared, running],
      [thinking, stage, cleared, done],
      [thinking, stage, cleared, done, stageTwo],
      [thinking, stage, cleared, done, stageTwo, read],
      [thinking, stage, cleared, done, stageTwo, read, answer],
    ];
    const view = renderList([user, ...phases[0]!], { sending: true });
    const expectOne = () => {
      expect(screen.getAllByTestId("process-disclosure")).toHaveLength(1);
      expect(screen.getByTestId("process-toggle")).toHaveAttribute("aria-expanded", "true");
    };
    expectOne();
    expect(screen.getByTestId("process-step-live")).toHaveTextContent("正在思考");
    expect(screen.getByTestId("process-step-live")).toHaveAttribute("data-live-pending", "true");
    // OCV5-312: 展开时流光在「正在干活」的摘要行上,外壳标题不扫。
    expect(screen.getByTestId("process-step-live").className).not.toContain("oc-live-status-shine");
    expect(screen.getAllByTestId("process-group-summary").filter((node) => node.getAttribute("data-live-working") === "true")).toHaveLength(1);
    expect(screen.getAllByTestId("process-group-summary").find((node) => node.getAttribute("data-live-working") === "true")!.className).toContain("oc-live-status-shine");
    expect(screen.queryByText(/THINK_HIDDEN_TAIL/)).not.toBeInTheDocument();

    view.rerender(<MessageList processDisclosure messages={[user, ...phases[1]!]} sending sessionId="session-a" cb={{}} onRespondPermission={() => {}} />);
    expectOne();
    const liveStage = screen.getByTestId("process-stage");
    expect(liveStage).toHaveTextContent("我先对一下这班发布落在哪");
    expect(liveStage.closest("[data-testid=assistant-row]")).toBeNull();
    expect(screen.queryByTestId("assistant-meta")).not.toBeInTheDocument();

    view.rerender(<MessageList processDisclosure messages={[user, ...phases[2]!]} sending sessionId="session-a" cb={{}} onRespondPermission={() => {}} />);
    expectOne();
    expect(screen.queryByTestId("process-goal")).not.toBeInTheDocument();
    expect(screen.queryByTestId("process-goal-line")).not.toBeInTheDocument();
    expect(screen.queryByText("目标已清除")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "查看原始目标记录" })).not.toBeInTheDocument();
    expect(screen.queryByText(/tape-goal/)).not.toBeInTheDocument();
    expect(screen.getByTestId("process-toggle")).not.toHaveTextContent("目标");
    expect(screen.getByTestId("process-stage")).toHaveTextContent("我先对一下这班发布落在哪");

    view.rerender(<MessageList processDisclosure messages={[user, ...phases[3]!]} sending sessionId="session-a" cb={{}} onRespondPermission={() => {}} />);
    expectOne();
    expect(screen.getByTestId("process-step-live")).toHaveTextContent("正在运行命令");
    expect(screen.getByTestId("process-step-live")).toHaveAttribute("data-live-pending", "true");
    // OCV5-312: 展开时流光在「正在干活」的摘要行上,外壳标题不扫。
    expect(screen.getByTestId("process-step-live").className).not.toContain("oc-live-status-shine");
    expect(screen.getAllByTestId("process-group-summary").filter((node) => node.getAttribute("data-live-working") === "true")).toHaveLength(1);
    expect(screen.getAllByTestId("process-group-summary").find((node) => node.getAttribute("data-live-working") === "true")!.className).toContain("oc-live-status-shine");
    expect(screen.getByTestId("process-step-live")).not.toHaveTextContent("LIVE_CMD_MARKER");
    expect(screen.getByTestId("process-step-live")).not.toHaveTextContent("Bash");
    expect(screen.queryByText("RAW_JSON_SECRET")).not.toBeInTheDocument();

    view.rerender(<MessageList processDisclosure messages={[user, ...phases[4]!]} sending sessionId="session-a" cb={{}} onRespondPermission={() => {}} />);
    expectOne();
    expect(screen.getByTestId("process-step-live")).toHaveTextContent("等待模型响应");
    expect(screen.getByTestId("process-step-live")).toHaveAttribute("data-live-pending", "true");
    // OCV5-312: 展开时流光在「正在干活」的摘要行上,外壳标题不扫。
    expect(screen.getByTestId("process-step-live").className).not.toContain("oc-live-status-shine");
    expect(screen.getAllByTestId("process-group-summary").filter((node) => node.getAttribute("data-live-working") === "true")).toHaveLength(1);
    expect(screen.getAllByTestId("process-group-summary").find((node) => node.getAttribute("data-live-working") === "true")!.className).toContain("oc-live-status-shine");
    expect(screen.getByTestId("process-step-live")).not.toHaveTextContent("LIVE_CMD_MARKER");
    expect(screen.queryByText("CMD_DONE_SECRET")).not.toBeInTheDocument();

    view.rerender(<MessageList processDisclosure messages={[user, ...phases[5]!]} sending sessionId="session-a" cb={{}} onRespondPermission={() => {}} />);
    expectOne();
    expect(screen.getAllByTestId("process-stage").some((node) => (node.textContent ?? "").includes("STAGE_TWO"))).toBe(true);
    expect(screen.getAllByTestId("process-stage").some((node) => (node.textContent ?? "").includes("我先对一下这班发布落在哪"))).toBe(true);
    expect(screen.queryByTestId("process-stage-toggle")).not.toBeInTheDocument();
    expect(screen.queryByText("LIVE_CMD_MARKER")).not.toBeInTheDocument();

    view.rerender(<MessageList processDisclosure messages={[user, ...phases[6]!]} sending sessionId="session-a" cb={{}} onRespondPermission={() => {}} />);
    expectOne();
    expect(screen.getByTestId("process-step-live")).toHaveTextContent("等待模型响应");
    expect(screen.getByTestId("process-step-live")).not.toHaveTextContent("VERSION");
    expect(screen.queryByText("READ_SECRET")).not.toBeInTheDocument();

    view.rerender(<MessageList processDisclosure messages={[user, ...phases[7]!]} sending sessionId="session-a" cb={{}} onRespondPermission={() => {}} />);
    expectOne();
    const body = screen.getAllByTestId("process-stage").find((node) => node.textContent?.includes("FINAL_LONG"));
    expect(body).toBeTruthy();
    expect(body?.className ?? "").not.toMatch(/line-clamp/);
    expect(body?.closest("[data-testid=assistant-row]")).toBeNull();
    expect(screen.getAllByText("我先对一下这班发布落在哪").some((node) => node.closest("[data-testid=process-stage]"))).toBe(true);

    view.rerender(<MessageList processDisclosure messages={[user, ...phases[7]!]} sending={false} sessionId="session-a" cb={{}} onRespondPermission={() => {}} />);
    expect(screen.getAllByTestId("process-disclosure")).toHaveLength(1);
    expect(screen.getByTestId("process-toggle")).toHaveAttribute("aria-expanded", "false");
    const finals = screen.getAllByText(/FINAL_LONG/);
    expect(finals).toHaveLength(1);
    expect(finals[0]?.closest("[data-testid=process-disclosure]")).toBeNull();
    expect(screen.queryByText("会话目标")).not.toBeInTheDocument();
    expect(screen.queryByText("目标已清除")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("process-toggle"));
    expect(screen.queryByRole("button", { name: "查看原始目标记录" })).not.toBeInTheDocument();
    expect(screen.queryByTestId("process-goal")).not.toBeInTheDocument();
  });

  // OCV5-320:#0498a304 实况 —— Codex 目标模式在回答之后回写一条进行中的目标(只在输入框上方钉住,
  // 正文不画),随后又跑了 2 步。这条看不见的目标行不能把步骤挤到回答下面另开一个「已执行 N 个步骤」。
  test("OCV5-320: 回答后的进行中目标回写不把后续步骤推到回答下面", () => {
    const bash = (id: string, command: string) => row(id, "tool", "终端", {
      _clientMessageId: "u",
      toolName: "Bash",
      inputJson: { command },
      _completed: true,
      output: "ok",
    });
    renderList([
      row("u", "user", "完成 OCV5-308", { status: "replied" }),
      bash("before", "probe-before"),
      row("answer", "assistant", "OCV5-308 已处理完", { _clientMessageId: "u" }),
      row("goal", "goal", "完成 OCV5-308", { _clientMessageId: "u", goalStatus: "active", cleared: false }),
      bash("after-1", "probe-after-1"),
      bash("after-2", "probe-after-2"),
    ]);
    const shells = screen.getAllByTestId("process-disclosure");
    expect(shells).toHaveLength(1);
    const answerRow = screen.getByText("OCV5-308 已处理完").closest("[data-testid=assistant-row]");
    expect(answerRow).not.toBeNull();
    expect(shells[0]!.compareDocumentPosition(answerRow!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(screen.getByTestId("process-toggle"));
    for (const toggle of screen.queryAllByTestId("process-detail-toggle")) fireEvent.click(toggle);
    expandDetailButtons(screen.getByTestId("process-details"), 2);
    expect(screen.getByTestId("process-details").textContent ?? "").toMatch(/probe-before[\s\S]*probe-after-1[\s\S]*probe-after-2/);
  });

  test("OCV5-320: 进行中轮次里的目标回写不把过程拆成两节", () => {
    const bash = (id: string, command: string) => row(id, "tool", "终端", {
      _clientMessageId: "u",
      toolName: "Bash",
      inputJson: { command },
      _completed: true,
      output: "ok",
    });
    renderList([
      row("u", "user", "完成 OCV5-308", { status: "sent" }),
      bash("one", "probe-one"),
      row("goal", "goal", "完成 OCV5-308", { _clientMessageId: "u", goalStatus: "active", cleared: false }),
      bash("two", "probe-two"),
    ], { sending: true, turnActivity: { startedAt: Date.now(), agentName: "助手" } });
    expect(screen.getAllByTestId("process-disclosure")).toHaveLength(1);
  });

  test("进行中的目标和待确认不收进过程，普通句子里的目标二字也不当目标卡", () => {
    renderList([
      row("u", "user", "继续", { status: "replied" }),
      row("stage", "assistant", "会话目标已清除这句话只是阶段说明", { _clientMessageId: "u" }),
      row("bash", "tool", "终端", {
        _clientMessageId: "u",
        toolName: "Bash",
        inputJson: { command: "echo goal-not-a-card" },
        _completed: true,
        output: "ok",
      }),
      row("live-goal", "goal", "发布前确认目标", {
        _clientMessageId: "u",
        goalStatus: "active",
        cleared: false,
        _turnTapeId: "tape-live-goal",
      }),
      row("blocked-goal", "goal", "被堵住的目标", {
        _clientMessageId: "u",
        goalStatus: "blocked",
        cleared: false,
        _turnTapeId: "tape-blocked",
      }),
      row("ask", "permission", "目标要不要改", {
        _clientMessageId: "u",
        toolName: "AskUserQuestion",
        requestId: "req-goal-ask",
        _resolved: false,
        inputJson: { questions: [{ question: "目标要不要改", options: [{ label: "保持" }] }] },
      }),
      row("answer", "assistant", "目标先保持", { _clientMessageId: "u" }),
    ]);
    expect(screen.queryByText("发布前确认目标")).not.toBeInTheDocument();
    expect(screen.queryByText("被堵住的目标")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "查看原始目标记录" })).not.toBeInTheDocument();
    expect(screen.getByTestId("process-toggle")).not.toHaveTextContent("目标");
    expect(screen.getByTestId("permission-card").closest("[data-testid=process-disclosure]")).toBeNull();
    expect(screen.getByText("目标先保持").closest("[data-testid=process-disclosure]")).toBeNull();
    expect(screen.queryByText("goal-not-a-card")).not.toBeInTheDocument();
    expect(screen.queryByText("会话目标已清除这句话只是阶段说明")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("process-toggle"));
    fireEvent.click(screen.getByTestId("process-detail-toggle"));
    expandDetailButtons(screen.getByTestId("process-details"), 2);
    expect(screen.getByTestId("process-details").textContent ?? "").toMatch(/goal-not-a-card/);
    expect(screen.getByText("会话目标已清除这句话只是阶段说明").closest("[data-testid=process-stage]")).not.toBeNull();
  });

  test("回答与生成状态不留头像列，已有过程或正文时不再挂独立思考块", () => {
    const view = renderList([
      row("u", "user", "你好", { status: "sent" }),
    ], { sending: true, turnActivity: { startedAt: Date.now(), agentName: "助手" } });
    expect(screen.getByLabelText("生成中")).toHaveTextContent("思考中");
    expect(screen.getByTestId("turn-activity-footer").querySelector(".bg-grad-cta")).toBeNull();
    expect(screen.getByTestId("turn-activity-footer").className).not.toMatch(/ml-\[52px\]|gap-4/);

    view.rerender(
      <MessageList
        processDisclosure
        messages={[
          row("u", "user", "你好", { status: "sent" }),
          row("a", "assistant", "纯聊回答已经写出来了", { _clientMessageId: "u" }),
        ]}
        sending
        sessionId="session-a"
        turnActivity={{ startedAt: Date.now(), agentName: "助手" }}
        cb={{}}
        onRespondPermission={() => {}}
      />,
    );
    const answer = screen.getByTestId("assistant-row");
    expect(answer).toHaveTextContent("纯聊回答已经写出来了");
    expect(answer.querySelector(".bg-grad-cta")).toBeNull();
    expect(answer.className).not.toMatch(/gap-4/);
    expect(screen.queryByLabelText("生成中")).not.toBeInTheDocument();
    expect(screen.queryByTestId("process-disclosure")).not.toBeInTheDocument();

    view.rerender(
      <MessageList
        processDisclosure
        messages={[
          row("u", "user", "继续", { status: "sent" }),
          row("stage", "assistant", "先看实时步骤", { _clientMessageId: "u" }),
          row("tool", "tool", "终端", {
            _clientMessageId: "u",
            toolName: "Bash",
            inputJson: { command: "echo live" },
            _completed: false,
          }),
          row("ask", "permission", "要不要继续", {
            _clientMessageId: "u",
            toolName: "AskUserQuestion",
            requestId: "req-avatar",
            _resolved: true,
            _behavior: "allow",
            inputJson: { questions: [{ question: "要不要继续", options: [{ label: "继续" }] }] },
          }),
        ]}
        sending
        sessionId="session-a"
        turnActivity={{ startedAt: Date.now(), agentName: "助手" }}
        cb={{}}
        onRespondPermission={() => {}}
      />,
    );
    expect(screen.getByTestId("process-disclosure").className).not.toMatch(/ml-\[52px\]/);
    expect(screen.queryByLabelText("生成中")).not.toBeInTheDocument();
    // OCV5-307:进行中的轮次里,已回答的提问留在展开的过程轨线上(不再单独挂在过程外)。
    expect(screen.getByTestId("permission-card").closest("[data-testid=process-card]")).not.toBeNull();
    expect(screen.getByTestId("turn-activity-footer").querySelector(".bg-grad-cta")).toBeNull();

    view.rerender(
      <MessageList
        processDisclosure
        messages={[
          row("u", "user", "继续", { status: "sent" }),
          row("stage", "assistant", "先看实时步骤", { _clientMessageId: "u" }),
        ]}
        sending
        sessionId="session-a"
        turnActivity={{ startedAt: Date.now(), agentName: "助手", recoveryStatus: { kind: "stopping" } }}
        cb={{}}
        onRespondPermission={() => {}}
      />,
    );
    expect(screen.getByText("正在停止…")).toBeInTheDocument();
    expect(screen.getByTestId("turn-activity-footer").querySelector(".bg-grad-cta")).toBeNull();
    cleanup();
    const { unmount } = render(<><MessageListSkeleton /><PartialHistorySkeleton /></>);
    expect(document.querySelector(".bg-grad-cta")).toBeNull();
    unmount();
  });

  test("同轮前一个工具仍在跑时，当前步骤不把后一个已完成当成整段结束", () => {
    renderList([
      row("u", "user", "并行查两处", { status: "sent" }),
      row("running", "tool", "读取", {
        _clientMessageId: "u",
        toolName: "Read",
        inputJson: { file_path: "STILL_RUNNING_FILE" },
        _completed: false,
      }),
      row("done", "tool", "搜索", {
        _clientMessageId: "u",
        toolName: "Grep",
        inputJson: { pattern: "LATER_DONE_PATTERN" },
        _completed: true,
        output: "LATER_DONE_SECRET",
      }),
    ], { sending: true });
    const live = screen.getByTestId("process-step-live");
    expect(live).toHaveTextContent("正在读取文件");
    expect(live).not.toHaveTextContent("Read");
    expect(live).not.toHaveTextContent("STILL_RUNNING_FILE");
    expect(live).not.toHaveTextContent("工具执行完成");
    expect(live).not.toHaveTextContent("LATER_DONE_PATTERN");
    expect(screen.queryByText("LATER_DONE_SECRET")).not.toBeInTheDocument();
  });

  test("进行中的旧阶段正文直接显示，不折成一行摘要", () => {
    const long = `先核对北仓南仓可售口径然后再决定预警是否单列。${"后文不该整段挂上。".repeat(8)}`;
    renderList([
      row("u", "user", "展开旧阶段", { status: "sent" }),
      row("old", "assistant", long, { _clientMessageId: "u" }),
      row("tool", "tool", "终端", {
        _clientMessageId: "u",
        toolName: "Bash",
        inputJson: { command: "echo next" },
        _completed: true,
      }),
      row("now", "assistant", "当前阶段还在写", { _clientMessageId: "u" }),
    ], { sending: true });
    expect(screen.queryByTestId("process-stage-toggle")).not.toBeInTheDocument();
    const bodies = screen.getAllByTestId("process-stage");
    const previous = bodies.find((node) => (node.textContent ?? "").includes("先核对北仓南仓"));
    expect(previous).toBeTruthy();
    expect(previous?.textContent ?? "").toContain("后文不该整段挂上");
    expect(bodies.some((node) => (node.textContent ?? "").includes("当前阶段还在写"))).toBe(true);
  });

  test("进行中的长正文后追加已清除目标，正文仍默认全文可读", () => {
    const user = row("u", "user", "写说明", { status: "sent" });
    const prep = row("prep", "tool", "终端", {
      _clientMessageId: "u",
      toolName: "Bash",
      inputJson: { command: "echo PREP_DONE" },
      _completed: true,
      output: "PREP_SECRET",
    });
    const sentence = "这是还在进行的阶段说明，不该被目标诊断收起。";
    const long = `LONG_BODY_MARKER ${sentence.repeat(8)}`;
    const stage = row("st", "assistant", long, { _clientMessageId: "u" });
    const goal = row("g", "goal", "库存目标", {
      _clientMessageId: "u",
      cleared: true,
      goalStatus: "cleared",
      _turnTapeId: "tape-after-body",
    });
    const view = renderList([user, prep, stage], { sending: true });
    const before = screen.getByTestId("process-stage");
    expect(before).toHaveTextContent("LONG_BODY_MARKER");
    expect(before.textContent ?? "").toContain(sentence.repeat(2));
    expect(before.className).not.toMatch(/line-clamp/);
    expect(screen.getByTestId("process-toggle")).toHaveTextContent("处理过程");

    view.rerender(
      <MessageList
        processDisclosure
        messages={[user, prep, stage, goal]}
        sending
        sessionId="session-a"
        cb={{}}
        onRespondPermission={() => {}}
      />,
    );
    const body = screen.getByTestId("process-stage");
    expect(body).toHaveTextContent("LONG_BODY_MARKER");
    expect(body.textContent ?? "").toContain(sentence.repeat(2));
    expect(body.className).not.toMatch(/line-clamp/);
    expect(screen.queryByTestId("process-stage-toggle")).not.toBeInTheDocument();
    expect(body.closest("[data-testid=process-goal]")).toBeNull();
    expect(screen.queryByTestId("process-goal")).not.toBeInTheDocument();
    expect(screen.queryByText("目标已清除")).not.toBeInTheDocument();
    expect(screen.getByTestId("process-toggle")).not.toHaveTextContent("目标");
    expect(screen.getByTestId("process-disclosure")).toHaveAttribute("data-process-active", "true");
    expect(screen.getByTestId("process-toggle")).toHaveAttribute("aria-expanded", "true");

    fireEvent.click(screen.getByTestId("process-toggle"));
    expect(screen.getByTestId("process-toggle")).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("process-stage")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("process-toggle"));
    expect(screen.getByTestId("process-stage").textContent ?? "").toContain(sentence.repeat(2));

    const next = row("next", "tool", "读取", {
      _clientMessageId: "u",
      toolName: "Read",
      inputJson: { file_path: "NEXT_STEP_FILE" },
      _completed: false,
    });
    view.rerender(
      <MessageList
        processDisclosure
        messages={[user, prep, stage, goal, next]}
        sending
        sessionId="session-a"
        cb={{}}
        onRespondPermission={() => {}}
      />,
    );
    expect(screen.getByTestId("process-stage")).toHaveTextContent("LONG_BODY_MARKER");
    expect(screen.getByTestId("process-stage").textContent ?? "").toContain(sentence.repeat(2));
    expect(screen.getByTestId("process-step-live")).toHaveTextContent("正在读取文件");
    expect(screen.getByTestId("process-step-live")).not.toHaveTextContent("NEXT_STEP_FILE");

    cleanup();
    renderList([user, prep, stage, goal, row("ans", "assistant", "终答在壳外", { _clientMessageId: "u" })]);
    expect(screen.getByTestId("process-toggle")).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("终答在壳外").closest("[data-testid=process-disclosure]")).toBeNull();
    expect(screen.queryByTestId("process-stage")).not.toBeInTheDocument();
  });

  test("流光只在正在干活的那一段：展开挂摘要行，折叠挂标题，结束后没有", () => {
    const user = row("u", "user", "清理磁盘", { status: "sent" });
    const done = row("c1", "tool", "终端", {
      _clientMessageId: "u",
      toolName: "Bash",
      inputJson: { command: "du -sh /tmp" },
      _completed: true,
      output: "1G",
    });
    const mid = row("m", "assistant", "先看了临时目录，接下来清缓存。", { _clientMessageId: "u" });
    const running = row("c2", "tool", "终端", {
      _clientMessageId: "u",
      toolName: "Bash",
      inputJson: { command: "rm -rf /tmp/cache" },
      _completed: false,
    });
    const view = renderList([user, done, mid, running], { sending: true });
    const summaries = screen.getAllByTestId("process-group-summary");
    expect(summaries).toHaveLength(2);
    expect(summaries[0]!.getAttribute("data-live-working")).toBe("false");
    expect(summaries[0]!.className).not.toContain("oc-live-status-shine");
    expect(summaries[0]!.className).toContain("text-faint");
    expect(summaries[1]!.getAttribute("data-live-working")).toBe("true");
    expect(summaries[1]!.className).toContain("oc-live-status-shine");
    // UI-3:展开时唯一的运行状态行就是在干活的那一段;外壳只留「处理中」和计时。
    expect(summaries[1]).toContainElement(screen.getByTestId("process-step-live"));
    expect(screen.getByTestId("process-title")).toHaveTextContent("处理中");
    expect(document.querySelectorAll(".oc-live-status-shine")).toHaveLength(1);

    fireEvent.click(screen.getByTestId("process-toggle"));
    expect(screen.queryByTestId("process-group-summary")).not.toBeInTheDocument();
    expect(screen.getByTestId("process-step-live").className).toContain("oc-live-status-shine");
    expect(document.querySelectorAll(".oc-live-status-shine")).toHaveLength(1);

    view.rerender(
      <MessageList
        processDisclosure
        messages={[user, done, mid, { ...running, _completed: true, output: "ok" }, row("a", "assistant", "清理完成", { _clientMessageId: "u" })]}
        sending={false}
        sessionId="session-a"
        cb={{}}
        onRespondPermission={() => {}}
      />,
    );
    expect(document.querySelectorAll(".oc-live-status-shine")).toHaveLength(0);
    // 结束后的外壳标题也是过程文字:--faint。
    expect(screen.getByTestId("process-title").className).toContain("text-faint");
  });

  test("当前在写正文时不挂流光；过程行回落 --faint，干活行用 --muted 作无动效时的静态强调", () => {
    const user = row("u", "user", "清理磁盘", { status: "sent" });
    const done = row("c1", "tool", "终端", {
      _clientMessageId: "u",
      toolName: "Bash",
      inputJson: { command: "du -sh /tmp" },
      _completed: true,
      output: "1G",
    });
    const writing = row("m", "assistant", "临时目录占了 1G，我先说明一下清理方案。", { _clientMessageId: "u" });
    renderList([user, done, writing], { sending: true });
    const summary = screen.getByTestId("process-group-summary");
    expect(summary.getAttribute("data-live-working")).toBe("false");
    expect(summary.className).toContain("text-faint");
    expect(summary.className).not.toContain("text-muted");
    expect(document.querySelectorAll(".oc-live-status-shine")).toHaveLength(0);
    expect(screen.getByTestId("process-stage")).toHaveTextContent("我先说明一下清理方案");

    cleanup();
    renderList([user, row("c2", "tool", "终端", {
      _clientMessageId: "u",
      toolName: "Bash",
      inputJson: { command: "rm -rf /tmp/cache" },
      _completed: false,
    })], { sending: true });
    const working = screen.getByTestId("process-group-summary");
    expect(working.getAttribute("data-live-working")).toBe("true");
    expect(working.className).toContain("oc-live-status-shine");
    expect(working.className).toContain("text-muted");
  });

  describe("长步骤 / 步骤间隙的活性信号", () => {
    const T0 = 1_790_000_000_000;
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
      vi.setSystemTime(T0);
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    const user = row("u", "user", "清理磁盘", { status: "sent", ts: T0 - 60_000 });
    const done = row("c1", "tool", "终端", {
      _clientMessageId: "u",
      toolName: "Bash",
      inputJson: { command: "du -sh /tmp" },
      _completed: true,
      output: "1G",
      ts: T0 - 50_000,
    });

    test("叙述段写完后静默超过 3 秒，时间轴末尾挂一行活的「等待模型响应」，新步骤一来就消失", () => {
      const mid = row("m", "assistant", "临时目录占了 1G，接下来清缓存。", { _clientMessageId: "u", ts: T0 - 1_000 });
      const activity = { startedAt: T0 - 60_000, lastFrameAt: T0 - 1_000, agentName: "助手" };
      const view = renderList([user, done, mid], { sending: true, turnActivity: activity });
      // 刚写完:还在「组织回复」,不挂尾行,也不挂流光(流式文字本身就是信号)。
      expect(screen.queryByTestId("process-live-tail")).not.toBeInTheDocument();
      expect(screen.getByTestId("process-step-live")).toHaveTextContent("正在组织回复");
      expect(document.querySelectorAll(".oc-live-status-shine")).toHaveLength(0);

      act(() => {
        vi.advanceTimersByTime(3_000);
      });
      const tail = screen.getByTestId("process-live-tail");
      expect(tail).toHaveTextContent("等待模型响应");
      expect(tail).toHaveTextContent("4 秒");
      expect(screen.getByTestId("process-step-live")).toHaveTextContent("等待模型响应");
      // 一轮仍只有一处在扫:展开时是尾行。
      expect(document.querySelectorAll(".oc-live-status-shine")).toHaveLength(1);
      expect(tail.querySelector(".oc-live-status-shine")).not.toBeNull();

      act(() => {
        vi.advanceTimersByTime(10_000);
      });
      expect(screen.getByTestId("process-live-tail")).toHaveTextContent("14 秒");

      // 下一条命令到了:尾行消失,流光落到这条命令所在段的摘要行。
      const next = row("c2", "tool", "终端", {
        _clientMessageId: "u",
        toolName: "Bash",
        inputJson: { command: "rm -rf /tmp/cache" },
        _completed: false,
        ts: Date.now(),
      });
      view.rerender(
        <MessageList
          processDisclosure
          messages={[user, done, mid, next]}
          sending
          sessionId="session-a"
          cb={{}}
          onRespondPermission={() => {}}
          turnActivity={{ ...activity, lastFrameAt: Date.now() }}
        />,
      );
      expect(screen.queryByTestId("process-live-tail")).not.toBeInTheDocument();
      expect(document.querySelectorAll(".oc-live-status-shine")).toHaveLength(1);
    });

    test("本轮停在未决或提交中的用户问答卡时，过程外壳不误挂「等待模型响应」，回答完结后恢复", () => {
      const mid = row("m", "assistant", "要不要我动手？", { _clientMessageId: "u", ts: T0 - 4_000 });
      const ask = row("ask", "permission", "用户问答", {
        _clientMessageId: "u",
        toolName: "AskUserQuestion",
        requestId: "req-wait-suppress",
        _resolved: false,
        inputJson: { questions: [{ question: "按哪个范围推进？", options: [{ label: "只修 P0" }] }] },
        ts: T0 - 4_000,
      });
      const activity = { startedAt: T0 - 60_000, lastFrameAt: T0 - 4_000, agentName: "助手" };
      const view = renderList([user, done, mid, ask], { sending: true, turnActivity: activity });

      expect(screen.getByTestId("permission-card").closest("[data-testid=process-disclosure]")).toBeNull();
      expect(screen.queryByTestId("process-live-tail")).not.toBeInTheDocument();
      expect(screen.queryByText("等待模型响应")).not.toBeInTheDocument();

      view.rerender(
        <MessageList
          processDisclosure
          messages={[user, done, mid, { ...ask, _controlPending: true }]}
          sending
          sessionId="session-a"
          cb={{}}
          onRespondPermission={() => {}}
          turnActivity={activity}
        />,
      );
      expect(screen.queryByTestId("process-live-tail")).not.toBeInTheDocument();
      expect(screen.queryByText("等待模型响应")).not.toBeInTheDocument();

      view.rerender(
        <MessageList
          processDisclosure
          messages={[user, done, mid, { ...ask, _resolved: true, _controlPending: false, _behavior: "allow" }]}
          sending
          sessionId="session-a"
          cb={{}}
          onRespondPermission={() => {}}
          turnActivity={activity}
        />,
      );
      expect(screen.getByTestId("process-live-tail")).toHaveTextContent("等待模型响应");
    });

    test("工具完成后等待模型响应从结果计时，心跳不重置；新工具和终态清除等待", () => {
      const tool = { ...done, completedAt: T0 - 463_029, ts: T0 - 465_266 };
      const activity = { startedAt: T0 - 600_000, lastFrameAt: T0, agentName: "助手" };
      const view = renderList([user, tool], { sending: true, turnActivity: activity });
      expect(screen.getByTestId("process-live-tail")).toHaveTextContent("等待模型响应7 分 43 秒");
      expect(screen.getByTestId("process-group-summary")).toHaveAttribute("data-live-working", "false");
      expect(document.querySelectorAll(".oc-live-status-shine")).toHaveLength(1);
      act(() => vi.advanceTimersByTime(2_000));
      view.rerender(<MessageList processDisclosure messages={[user, tool]} sending sessionId="session-a" cb={{}} onRespondPermission={() => {}}
        turnActivity={{ ...activity, lastFrameAt: Date.now() }} />);
      expect(screen.getByTestId("process-live-tail")).toHaveTextContent("7 分 45 秒");
      const next = row("write", "tool", "写入文件", { _clientMessageId: "u", toolName: "write_file",
        inputJson: { Path: "/work/report.py" }, _completed: false, ts: Date.now() });
      view.rerender(<MessageList processDisclosure messages={[user, tool, next]} sending sessionId="session-a" cb={{}} onRespondPermission={() => {}} turnActivity={activity} />);
      expect(screen.queryByTestId("process-live-tail")).not.toBeInTheDocument();
      expect(screen.getByTestId("process-step-live")).not.toHaveTextContent("等待模型响应");
      view.rerender(<MessageList processDisclosure messages={[user, tool]} sending={false} sessionId="session-a" cb={{}} onRespondPermission={() => {}} turnActivity={activity} />);
      expect(screen.queryByTestId("process-live-tail")).not.toBeInTheDocument();
    });

    const swarmActivity = { startedAt: T0 - 8 * 3600_000, lastFrameAt: T0, agentName: "助手" };
    const swarmWait = row("swarm-wait", "tool", "", {
      _clientMessageId: user.id,
      toolName: "SwarmWait",
      _completed: true,
      ts: T0 - 7 * 3600_000 - 1000,
      completedAt: T0 - 7 * 3600_000,
    });

    function replayedBoard(phase: SwarmSnapshot["phase"], coordinatorWaiting: boolean, updatedAt = T0) {
      const snapshot: SwarmSnapshot = {
        swarmId: "one-swarm", title: "并行核验", phase, revision: 2, updatedAt,
        members: [
          { name: "coordinator", role: "coordinator", status: coordinatorWaiting ? "waiting" : "working",
            waitingOnBoard: coordinatorWaiting, stepCount: 1, unreadCount: 0 },
          { name: "worker", role: "worker", status: "waiting", waitingOnBoard: true, stepCount: 1, unreadCount: 0 },
        ],
        channels: [], posts: [], totalPosts: 0,
      };
      return liveUnitToMessage({
        id: "swarm-board", blockId: "agy-swarm-1", clientMessageId: user.id,
        kind: "tool", toolName: "SwarmBoard", inputJson: { snapshot },
        open: phase === "running", seqFirst: 1, seqLast: 5, recordIdFirst: "r1", recordIdLast: "r5",
      });
    }

    test.each([
      [true, "等待蜂群回复"],
      [false, "蜂群协作中"],
    ] as const)("聚合的进程重放：协调者停泊=%s，折叠表头和展开尾行一致", (parked, label) => {
      // SwarmBoard is replayed as its own interactive card, not a process step.
      // Keep it out of the fold and exercise the real MessageList grouping.
      renderList([user, replayedBoard("running", parked), swarmWait], { sending: true, turnActivity: swarmActivity });
      const shell = screen.getByTestId("process-disclosure");
      const rail = within(shell).getByTestId("process-live-tail");
      expect(rail).toHaveTextContent(label);
      expect(rail).not.toHaveTextContent(/等待模型响应|7 小时/);
      fireEvent.click(within(shell).getByTestId("process-toggle"));
      expect(within(shell).queryByTestId("process-live-tail")).not.toBeInTheDocument();
      expect(within(shell).getByTestId("process-step-live")).toHaveTextContent(label);
    });

    test("单位重放的已完成工具没有真实完成时间，只显示协作进展，不编造尾行时长", () => {
      const step = liveUnitToMessage({
        id: "replayed-post", blockId: "post-1", clientMessageId: user.id,
        kind: "tool", toolName: "SwarmPost", open: false,
        seqFirst: 6, seqLast: 7, recordIdFirst: "r6", recordIdLast: "r7",
      });
      renderList([user, replayedBoard("running", false), step], { sending: true, turnActivity: swarmActivity });
      const group = screen.getByTestId("process-step-group");
      expect(within(group).getByTestId("process-step-live")).toHaveTextContent("蜂群协作中");
      expect(screen.queryByTestId("process-live-tail")).not.toBeInTheDocument();
      expect(within(group).queryByTestId("swarm-inline-card")).not.toBeInTheDocument();
    });

    test.each([
      [true, "等待蜂群回复"],
      [false, "蜂群协作中"],
    ] as const)("看板有较新进展：协调者停泊=%s，不覆盖明确的新思考", (parked, label) => {
      const board = replayedBoard("running", parked);
      const tool = { ...done, completedAt: T0 - 10_000 };
      const view = renderList([user, tool, board], { sending: true, turnActivity: swarmActivity });
      expect(screen.getByTestId("process-live-tail")).toHaveTextContent(label);
      const thinking = row("thinking", "thinking", "继续分析", { _clientMessageId: user.id, ts: T0 });
      view.rerender(<MessageList processDisclosure messages={[user, tool, board, thinking]} sending sessionId="session-a"
        cb={{}} onRespondPermission={() => {}} turnActivity={swarmActivity} />);
      expect(screen.queryByTestId("process-live-tail")).not.toBeInTheDocument();
      expect(screen.getByTestId("process-step-live")).toHaveTextContent("正在思考");
    });

    test("没有看板时，正在执行的等待工具可证明蜂群等待，但完成后不能", () => {
      const wait = { ...swarmWait, toolName: "mcp__openclaude-memory__swarm_wait" };
      const view = renderList([user, { ...wait, _completed: false }], { sending: true, turnActivity: swarmActivity });
      expect(screen.getByTestId("process-step-live")).toHaveTextContent("等待蜂群回复");
      view.rerender(<MessageList processDisclosure messages={[user, wait]} sending sessionId="session-a"
        cb={{}} onRespondPermission={() => {}} turnActivity={swarmActivity} />);
      expect(screen.getByTestId("process-live-tail")).toHaveTextContent("等待模型响应7 小时");
    });

    test("蜂群看板终态、后续普通工具和下一轮不接续旧的等待", () => {
      const modelTool = { ...done, ts: T0 - 11_000, completedAt: T0 - 10_000 };
      const terminal = replayedBoard("completed", true);
      const runningBoard = replayedBoard("running", true, T0 - 20_000);
      const view = renderList([user, runningBoard, swarmWait, modelTool], { sending: true, turnActivity: swarmActivity });
      const expectOrdinaryWait = () => expect(screen.getByTestId("process-live-tail")).toHaveTextContent("等待模型响应10 秒");
      expectOrdinaryWait();

      const redraw = (messages: ChatMessage[], sending = true) => view.rerender(
        <MessageList processDisclosure messages={messages} sending={sending} sessionId="session-a" cb={{}}
          onRespondPermission={() => {}} turnActivity={swarmActivity} />,
      );
      redraw([user, swarmWait, terminal]);
      expect(screen.getByTestId("process-live-tail")).toHaveTextContent("等待模型响应7 小时");
      redraw([user, swarmWait, terminal], false);
      expect(screen.queryByTestId("process-step-live")).not.toBeInTheDocument();

      const next = row("u2", "user", "普通问题", { status: "sent", ts: T0 - 15_000 });
      redraw([{ ...user, status: "replied" }, runningBoard, swarmWait, next, { ...modelTool, _clientMessageId: next.id }]);
      expectOrdinaryWait();
      // A stale board with an explicit older owner must not lend evidence to
      // a later turn even if its replay arrives on the other side of the user row.
      redraw([{ ...user, status: "replied" }, swarmWait, next, runningBoard, { ...swarmWait, id: "next-tool",
        _clientMessageId: next.id, ts: modelTool.ts, completedAt: modelTool.completedAt }]);
      expectOrdinaryWait();
    });

    test("命令连续运行超过 5 秒，在干活的摘要行旁显示每秒在走的「已运行 N 秒」", () => {
      const running = row("c2", "tool", "终端", {
        _clientMessageId: "u",
        toolName: "Bash",
        inputJson: { command: "npm test" },
        _completed: false,
        ts: T0,
      });
      const activity = { startedAt: T0 - 60_000, lastFrameAt: T0, agentName: "助手" };
      renderList([user, done, row("m", "assistant", "跑一下测试。", { _clientMessageId: "u", ts: T0 - 2_000 }), running], {
        sending: true,
        turnActivity: activity,
      });
      expect(screen.queryByTestId("process-step-running-for")).not.toBeInTheDocument();

      act(() => {
        vi.advanceTimersByTime(5_000);
      });
      expect(screen.getByTestId("process-step-running-for")).toHaveTextContent("已运行 5 秒");
      act(() => {
        vi.advanceTimersByTime(70_000);
      });
      expect(screen.getByTestId("process-step-running-for")).toHaveTextContent("已运行 1 分 15 秒");
      // 只挂在正在干活的那一段;已完成的段没有。
      expect(screen.getAllByTestId("process-step-running-for")).toHaveLength(1);
      // 静默时长不影响命令段(不是叙述段),不会冒出「等待模型响应」尾行。
      expect(screen.queryByTestId("process-live-tail")).not.toBeInTheDocument();
    });

    test("早先悬空幽灵工具不劫持当前运行计时与标题（含 thinking 间隔与无 thinking 串行波次）", () => {
      const twoHoursAgo = T0 - (2 * 60 + 41) * 60_000;
      const ghost = row("ghost-135", "tool", "读取文件", {
        _clientMessageId: "u",
        toolName: "Read",
        inputJson: { file_path: "/workspace/a.ts" },
        _completed: false,
        ts: twoHoursAgo,
      });
      const think1 = row("th-1", "thinking", "第一次重试", {
        _clientMessageId: "u",
        ts: twoHoursAgo + 60_000,
      });
      const doneMid = row("done-139", "tool", "读取文件", {
        _clientMessageId: "u",
        toolName: "Read",
        inputJson: { file_path: "/workspace/a.ts" },
        _completed: true,
        output: "ok",
        ts: twoHoursAgo + 61_000,
        completedAt: twoHoursAgo + 64_000,
      });
      const think2 = row("th-2", "thinking", "准备跑测试", {
        _clientMessageId: "u",
        ts: T0 - 1_000,
      });
      const current = row("cur-bash", "tool", "终端", {
        _clientMessageId: "u",
        toolName: "Bash",
        inputJson: { command: "npm test" },
        _completed: false,
        ts: T0,
      });
      const activity = { startedAt: twoHoursAgo - 10_000, lastFrameAt: T0, agentName: "助手" };

      // (1) 有 thinking 间隔：[ghost(17:13), thinking(17:14), done(17:14), thinking(19:54), current(19:54)]
      const view = renderList([user, ghost, think1, doneMid, think2, current], {
        sending: true,
        turnActivity: activity,
      });
      expect(screen.queryByTestId("process-step-running-for")).not.toBeInTheDocument();
      act(() => {
        vi.advanceTimersByTime(5_000);
      });
      expect(screen.getByTestId("process-step-running-for")).toHaveTextContent("已运行 5 秒");
      expect(screen.getByTestId("process-step-running-for")).not.toHaveTextContent("小时");
      expect(screen.getByTestId("process-step-live")).toHaveTextContent("正在运行命令");

      // (2) 无 thinking 间隔：[ghost(T0-100s), retryDone(T0-63s..T0-60s), current(T0)]
      const nowBase = Date.now();
      const ghostNoThink = { ...ghost, id: "g-nt", ts: nowBase - 100_000 };
      const retryNoThink = { ...doneMid, id: "r-nt", ts: nowBase - 63_000, completedAt: nowBase - 60_000 };
      const currentNoThink = { ...current, id: "c-nt", ts: nowBase };
      view.rerender(
        <MessageList
          processDisclosure
          messages={[user, ghostNoThink, retryNoThink, currentNoThink]}
          sending
          sessionId="session-a"
          cb={{}}
          onRespondPermission={() => {}}
          turnActivity={{ startedAt: nowBase - 120_000, lastFrameAt: nowBase, agentName: "助手" }}
        />,
      );
      expect(screen.queryByTestId("process-step-running-for")).not.toBeInTheDocument();
      act(() => {
        vi.advanceTimersByTime(5_000);
      });
      expect(screen.getByTestId("process-step-running-for")).toHaveTextContent("已运行 5 秒");
      expect(screen.getByTestId("process-step-live")).toHaveTextContent("正在运行命令");

      // (3) current 结束后进入 thinking：不再被 ghost 劫持标题或计时
      const afterThink = row("th-3", "thinking", "分析测试结果", {
        _clientMessageId: "u",
        ts: Date.now(),
      });
      view.rerender(
        <MessageList
          processDisclosure
          messages={[user, ghostNoThink, retryNoThink, { ...currentNoThink, _completed: true, completedAt: Date.now() }, afterThink]}
          sending
          sessionId="session-a"
          cb={{}}
          onRespondPermission={() => {}}
          turnActivity={{ startedAt: nowBase - 120_000, lastFrameAt: Date.now(), agentName: "助手" }}
        />,
      );
      expect(screen.getByTestId("process-step-live")).toHaveTextContent("正在思考");
      expect(screen.queryByTestId("process-step-running-for")).not.toBeInTheDocument();

      // (4) current 结束后静默等待模型响应：不再被 ghost 阻断「等待模型响应」或维持分组 live 动画
      const doneAt = Date.now() - 10_000;
      const doneCurrent = { ...currentNoThink, _completed: true, output: "ok", ts: doneAt - 2_000, completedAt: doneAt };
      view.rerender(
        <MessageList
          processDisclosure
          messages={[user, ghostNoThink, retryNoThink, doneCurrent]}
          sending
          sessionId="session-a"
          cb={{}}
          onRespondPermission={() => {}}
          turnActivity={{ startedAt: nowBase - 120_000, lastFrameAt: Date.now(), agentName: "助手" }}
        />,
      );
      expect(screen.queryByTestId("process-step-running-for")).not.toBeInTheDocument();
      expect(screen.getByTestId("process-live-tail")).toHaveTextContent("等待模型响应");
      expect(screen.getByTestId("process-group-summary")).toHaveAttribute("data-live-working", "false");
      const groupToggle = screen.getByTestId("process-detail-toggle");
      expect(within(groupToggle).getByTestId("process-step-node")).toHaveAttribute("data-tone", "idle");
    });

    test("同批并发工具中快工具先结束、慢工具仍在跑时仍正常保留慢工具的「已运行 N 秒」", () => {
      const slow = row("slow-bash", "tool", "终端", {
        _clientMessageId: "u",
        toolName: "Bash",
        inputJson: { command: "npm test" },
        _completed: false,
        ts: T0,
      });
      const fast = row("fast-read", "tool", "读取文件", {
        _clientMessageId: "u",
        toolName: "Read",
        inputJson: { file_path: "/workspace/a.ts" },
        _completed: true,
        output: "ok",
        ts: T0 + 10,
        completedAt: T0 + 100,
      });
      const activity = { startedAt: T0 - 5_000, lastFrameAt: T0 + 100, agentName: "助手" };
      renderList([user, slow, fast], { sending: true, turnActivity: activity });

      act(() => {
        vi.advanceTimersByTime(5_000);
      });
      expect(screen.getByTestId("process-step-live")).toHaveTextContent("正在运行命令");
      expect(screen.getByTestId("process-step-running-for")).toHaveTextContent("已运行 5 秒");
      expect(screen.queryByTestId("process-live-tail")).not.toBeInTheDocument();
      const groupToggle = screen.getByTestId("process-detail-toggle");
      expect(within(groupToggle).getByTestId("process-step-node")).toHaveAttribute("data-tone", "live");
    });

    test("OCV5-1729: 同批并发工具中 T1 仍在跑、T2 先完结、T3 晚到并快速完结时不把 waveStart 错推到 T3 也不误显等待模型", () => {
      const slowT1 = row("slow-t1", "tool", "终端", {
        _clientMessageId: "u",
        toolName: "Bash",
        inputJson: { command: "npm test" },
        _completed: false,
        ts: T0,
      });
      const fastT2 = row("fast-t2", "tool", "读取文件", {
        _clientMessageId: "u",
        toolName: "Read",
        inputJson: { file_path: "/workspace/a.ts" },
        _completed: true,
        output: "ok",
        ts: T0 + 2,
        completedAt: T0 + 10,
      });
      const lateFastT3 = row("late-t3", "tool", "读取文件", {
        _clientMessageId: "u",
        toolName: "Read",
        inputJson: { file_path: "/workspace/b.ts" },
        _completed: true,
        output: "ok",
        ts: T0 + 20,
        completedAt: T0 + 30,
      });
      const activity = { startedAt: T0 - 5_000, lastFrameAt: T0 + 30, agentName: "助手" };
      renderList([user, slowT1, fastT2, lateFastT3], { sending: true, turnActivity: activity });

      act(() => {
        vi.advanceTimersByTime(6_000);
      });
      expect(screen.getByTestId("process-step-live")).toHaveTextContent("正在运行命令");
      expect(screen.getByTestId("process-step-running-for")).toHaveTextContent("已运行 6 秒");
      expect(screen.queryByTestId("process-live-tail")).not.toBeInTheDocument();
      const groupToggle = screen.getByTestId("process-detail-toggle");
      expect(within(groupToggle).getByTestId("process-step-node")).toHaveAttribute("data-tone", "live");
    });

    test("没有会话级帧时刻(历史轮 / 缺省)时两种信号都不出现", () => {
      const mid = row("m", "assistant", "临时目录占了 1G。", { _clientMessageId: "u", ts: T0 - 60_000 });
      const running = row("c2", "tool", "终端", {
        _clientMessageId: "u",
        toolName: "Bash",
        inputJson: { command: "npm test" },
        _completed: false,
        ts: T0 - 60_000,
      });
      renderList([user, done, mid], { sending: true, turnActivity: { startedAt: T0 - 60_000, agentName: "助手" } });
      act(() => {
        vi.advanceTimersByTime(10_000);
      });
      expect(screen.queryByTestId("process-live-tail")).not.toBeInTheDocument();

      cleanup();
      renderList([user, done, running], { sending: true, turnActivity: { startedAt: T0 - 60_000, agentName: "助手" } });
      act(() => {
        vi.advanceTimersByTime(10_000);
      });
      expect(screen.queryByTestId("process-step-running-for")).not.toBeInTheDocument();

      cleanup();
      renderList([user, done, mid], { sending: false, turnActivity: { startedAt: T0 - 60_000, lastFrameAt: T0 - 60_000, agentName: "助手" } });
      expect(screen.queryByTestId("process-live-tail")).not.toBeInTheDocument();
    });
  });

  test("刷新后上一轮的过程和回答不并进最新一轮的处理过程，旧问答卡回到自己那轮（OCV5-313）", () => {
    const u1 = row("u1", "user", "个人版又有合入", { status: "replied", ts: 1_790_953_040_000 });
    const u2 = row("u2", "user", "个人版又有新的提交", { status: "sent", ts: 1_790_957_298_000 });
    const early = row("t1a", "tool", "终端", { _clientMessageId: "u1", toolName: "Bash", inputJson: { command: "git log -3" }, _completed: true, output: "ok" });
    const mid1 = row("a1mid", "assistant", "收到，我再核对这次个人版增量", { _clientMessageId: "u1" });
    const strayTool = row("t1b", "tool", "终端", { _clientMessageId: "u1", toolName: "Bash", inputJson: { command: "npm test" }, _completed: true, output: "ok" });
    const strayFinal = row("a1fin", "assistant", "PREV_TURN_FINAL 最新合入已纳入商业候选并推送", { _clientMessageId: "u1" });
    const oldQ = row("q-old", "permission", "OLD_Q 按哪个方向同步？", {
      toolName: "AskUserQuestion",
      requestId: "req-old",
      _resolved: true,
      _behavior: "allow",
      _source: "local",
      inputJson: { questions: [{ question: "OLD_Q 按哪个方向同步？", options: [{ label: "双向同步" }] }] },
      ts: 1_790_920_012_000,
    } as Partial<ChatMessage>);
    const u0 = row("u0", "user", "将v5个人版和商业版代码同步下", { status: "replied", ts: 1_790_919_924_000 });
    const a0 = row("a0", "assistant", "OLDEST_ANSWER", { _clientMessageId: "u0" });
    const now = row("t2", "tool", "终端", { _clientMessageId: "u2", toolName: "Bash", inputJson: { command: "git fetch" }, _completed: false });
    renderList([u0, a0, u1, early, mid1, u2, strayTool, strayFinal, oldQ, now], { sending: true });
    const shells = screen.getAllByTestId("process-disclosure");
    const live = shells.find((shell) => shell.getAttribute("data-process-active") === "true")!;
    expect(live).toBeTruthy();
    expect(live.textContent ?? "").not.toMatch(/PREV_TURN_FINAL|收到，我再核对/);
    // 上一轮的终答回到上一轮,显示为顶层回答,不在最新一轮的壳里。
    const final = screen.getByText(/PREV_TURN_FINAL/);
    expect(final.closest("[data-process-active=true]")).toBeNull();
    // 旧问答卡排在它被回答的那一轮(最早那轮),在「个人版又有合入」之前,不再挂在最新回答后面。
    // 默认它收在最早那轮已结束的「工作过程」里(已回答的问答进过程),不在页面底部露出。
    expect(screen.queryByText(/OLD_Q/)).not.toBeInTheDocument();
    const oldestShell = shells[0]!;
    expect(oldestShell.getAttribute("data-process-active")).toBe("false");
    fireEvent.click(within(oldestShell).getByTestId("process-toggle"));
    const qNode = within(oldestShell).getAllByText(/OLD_Q/)[0] ?? null;
    expect(qNode).not.toBeNull();
    const laterUser = screen.getByText("个人版又有合入");
    expect(qNode!.compareDocumentPosition(laterUser) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(qNode!.compareDocumentPosition(final) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  test("进行中的工具后追加已完成目标，当前工具仍默认可见", () => {
    const user = row("u", "user", "接着查", { status: "sent" });
    const running = row("cmd", "tool", "终端", {
      _clientMessageId: "u",
      toolName: "Bash",
      inputJson: { command: "LIVE_STILL_RUNNING" },
      _completed: false,
    });
    const goal = row("g", "goal", "做完的目标", {
      _clientMessageId: "u",
      goalStatus: "completed",
      _turnTapeId: "tape-after-tool",
    });
    const view = renderList([user, running], { sending: true });
    expect(screen.getByTestId("process-step-live")).toHaveTextContent("正在运行命令");
    expect(screen.getByTestId("process-step-live")).not.toHaveTextContent("LIVE_STILL_RUNNING");

    view.rerender(
      <MessageList
        processDisclosure
        messages={[user, running, goal]}
        sending
        sessionId="session-a"
        cb={{}}
        onRespondPermission={() => {}}
      />,
    );
    const live = screen.getByTestId("process-step-live");
    expect(live).toHaveTextContent("正在运行命令");
    expect(live).not.toHaveTextContent("LIVE_STILL_RUNNING");
    expect(live).not.toHaveTextContent("已完成");
    expect(screen.getByTestId("process-goal")).toBeInTheDocument();
    expect(screen.getByTestId("process-disclosure")).toHaveAttribute("data-process-active", "true");
    expect(screen.getByTestId("process-toggle")).toHaveTextContent("处理过程");
    expect(screen.getByTestId("process-toggle")).toHaveAttribute("aria-expanded", "true");

    fireEvent.click(screen.getByTestId("process-detail-toggle"));
    expect(screen.getByTestId("process-step-live")).toHaveTextContent("正在运行命令");
    expect(screen.getByTestId("process-details")).not.toHaveTextContent("LIVE_STILL_RUNNING");
    expandDetailButtons(screen.getByTestId("process-details"), 1);
    expect(screen.getByTestId("process-details")).toHaveTextContent("LIVE_STILL_RUNNING");
  });

  test("进行中的长阶段超过128KiB后追加的尾部默认可读，旧阶段不再标成正在写", () => {
    const head = "长段".repeat((128 * 1024) / 2);
    const user = row("u", "user", "写长说明", { status: "sent" });
    const prep = row("prep", "tool", "终端", {
      _clientMessageId: "u",
      toolName: "Bash",
      inputJson: { command: "echo LONG_PREP" },
      _completed: true,
      output: "ok",
    });
    const stage = (text: string) => row("st", "assistant", text, { _clientMessageId: "u" });
    const view = renderList([user, prep, stage(head)], { sending: true });
    view.rerender(
      <MessageList
        processDisclosure
        messages={[user, prep, stage(`${head}\nTAIL_MARKER_NOW`)]}
        sending
        sessionId="session-a"
        cb={{}}
        onRespondPermission={() => {}}
      />,
    );
    const body = screen.getByTestId("process-stage");
    expect(body).toHaveTextContent("TAIL_MARKER_NOW");
    expect(screen.queryByRole("button", { name: "继续显示正文" })).not.toBeInTheDocument();
    expect(body.className).not.toMatch(/\btext-sm\b|\bleading-6\b/);

    const next = row("st2", "assistant", "NEXT_STAGE_ONLY", { _clientMessageId: "u" });
    view.rerender(
      <MessageList
        processDisclosure
        messages={[user, prep, stage(`${head}\nTAIL_MARKER_NOW`), next]}
        sending
        sessionId="session-a"
        cb={{}}
        onRespondPermission={() => {}}
      />,
    );
    expect(screen.getAllByTestId("process-stage").some((node) => (node.textContent ?? "").includes("NEXT_STAGE_ONLY"))).toBe(true);
    expect(screen.getAllByTestId("process-stage").some((node) => (node.textContent ?? "").includes("长段"))).toBe(true);
    expect(screen.queryByTestId("process-stage-toggle")).not.toBeInTheDocument();
    expect(screen.queryByText("TAIL_MARKER_NOW")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "继续显示正文" })).toBeInTheDocument();
    expect(screen.getAllByTestId("process-stage").some((node) => (node.textContent ?? "").includes("NEXT_STAGE_ONLY"))).toBe(true);
  });

  test("实时状态说人话，默认不露命令、路径和任务号，展开仍能审计原命令", () => {
    const user = row("u", "user", "查一下", { status: "sent" });
    const hidden = (live: HTMLElement, pattern: RegExp) => {
      expect(live.textContent ?? "").not.toMatch(pattern);
      expect(live.getAttribute("title")).toBeNull();
      expect(live.getAttribute("aria-label")).toBeNull();
      const toggle = screen.getByTestId("process-detail-toggle");
      expect(`${toggle.getAttribute("title") ?? ""} ${toggle.getAttribute("aria-label") ?? ""} ${toggle.textContent ?? ""}`).not.toMatch(pattern);
    };
    const expectPhrase = (id: string, extra: Partial<ChatMessage>, phrase: string, pattern: RegExp) => {
      cleanup();
      renderList([
        user,
        row(id, "tool", "工具", { _clientMessageId: "u", _completed: false, ...extra }),
      ], { sending: true });
      const live = screen.getByTestId("process-step-live");
      expect(live).toHaveTextContent(phrase);
      hidden(live, pattern);
    };

    expectPhrase("wait", {
      toolName: "Bash",
      inputJson: { command: "OPENCLAUDE_GATEWAY_PORT=18790 oc-memory delegate-wait dlgjob-motion-SECRET" },
    }, "等待子任务完成", /dlgjob|delegate-wait|Bash|18790/);
    expectPhrase("wrap", {
      toolName: "Bash",
      inputJson: { command: "/bin/bash -lc 'oc-memory delegate-wait dlgjob-wrapped-SECRET'" },
    }, "等待子任务完成", /dlgjob|SECRET|bash/);
    expectPhrase("echo", {
      toolName: "Bash",
      inputJson: { command: "echo view_image /tmp/a.png imagegen dlgjob-fake" },
    }, "正在运行命令", /view_image|imagegen|dlgjob|\/tmp/);
    expectPhrase("quoted-wait", {
      toolName: "Bash",
      inputJson: { command: "printf '%s' '; oc-memory delegate-wait dlgjob-quoted'" },
    }, "正在运行命令", /等待子任务完成|dlgjob/);
    expectPhrase("py", {
      toolName: "Bash",
      inputJson: { command: "python build.py --output /tmp/view_image.png --note imagegen" },
    }, "正在运行命令", /view_image|imagegen|\/tmp|python/);
    expectPhrase("shot", {
      toolName: "Bash",
      inputJson: { command: "oc-browser screenshot --filename /home/agent/.openclaude/generated/secret-shot.png" },
    }, "工具执行中", /secret-shot|screenshot|oc-browser|generated/);
    expectPhrase("see", {
      toolName: "view_image",
      inputJson: { path: "/tmp/pic.png" },
    }, "正在查看图片", /\/tmp|pic\.png|view_image/);
    expectPhrase("gen", {
      toolName: "imagegen",
      inputJson: { prompt: "a cat /tmp/out.png" },
    }, "正在生成图片", /\/tmp|imagegen|cat/);
    expectPhrase("codexgen", {
      toolName: "codex:imageGeneration",
      inputJson: { type: "imageGeneration", prompt: "x" },
    }, "正在生成图片", /imageGeneration/);
    expectPhrase("read", {
      toolName: "Read",
      inputJson: { file_path: "/tmp/VERSION" },
    }, "正在读取文件", /VERSION|\/tmp|Read/);
    expectPhrase("readimg", {
      toolName: "Read",
      inputJson: { file_path: "/tmp/imagegen.png" },
    }, "正在读取文件", /imagegen|\/tmp/);
    expectPhrase("search", {
      toolName: "Grep",
      inputJson: { pattern: "delegate-wait dlgjob-search" },
    }, "正在搜索资料", /dlgjob|delegate-wait|Grep/);
    expectPhrase("memsearch", {
      toolName: "Bash",
      inputJson: { command: "oc-memory core-search --query secret-topic" },
    }, "正在搜索资料", /secret-topic|core-search|oc-memory/);
    expectPhrase("unk", {
      toolName: "CustomWidget",
      inputJson: { query: "/tmp/secret" },
    }, "工具执行中", /CustomWidget|\/tmp|secret/);
    expectPhrase("done", {
      toolName: "Read",
      inputJson: { file_path: "/tmp/VERSION" },
      _completed: true,
      output: "ok",
    }, "等待模型响应", /VERSION|\/tmp|Read/);

    cleanup();
    renderList([
      user,
      row("running", "tool", "读取", {
        _clientMessageId: "u",
        toolName: "Read",
        inputJson: { file_path: "/tmp/STILL" },
        _completed: false,
      }),
      row("later", "tool", "搜索", {
        _clientMessageId: "u",
        toolName: "Grep",
        inputJson: { pattern: "LATER" },
        _completed: true,
        output: "hit",
      }),
    ], { sending: true });
    const parallel = screen.getByTestId("process-step-live");
    expect(parallel).toHaveTextContent("正在读取文件");
    expect(parallel.textContent ?? "").not.toMatch(/工具执行完成|STILL|LATER/);

    cleanup();
    renderList([
      user,
      row("err", "tool", "失败命令", {
        _clientMessageId: "u",
        toolName: "Bash",
        inputJson: { command: "broken-probe" },
        _completed: true,
        error: true,
        output: "probe-error-detail",
      }),
    ], { sending: true });
    // OCV5-313: 中途单步未成功是正常流程:摘要行不单独点出「N 步未成功」,也不染红;外壳标题仍说在继续。
    expect(screen.queryByTestId("process-group-missed")).not.toBeInTheDocument();
    expect(screen.queryByText(/步未成功/)).not.toBeInTheDocument();
    expect(document.querySelector("[data-testid=process-disclosure] .text-danger")).toBeNull();
    expect(screen.getByTestId("process-step-live")).toHaveTextContent("等待模型响应");
    expect(screen.queryByText("probe-error-detail")).not.toBeInTheDocument();
    expect(screen.queryByText("工具执行完成")).not.toBeInTheDocument();
    // 点开摘要后,这一步如实标「未成功」,但与其他过程文字同为安静灰字,整块不出现危险色。
    fireEvent.click(screen.getByTestId("process-detail-toggle"));
    const quiet = within(screen.getByTestId("process-details")).getByText("未成功");
    expect(quiet.className).toContain("text-faint");
    expect(document.querySelector("[data-testid=process-disclosure] .text-danger")).toBeNull();

    cleanup();
    renderList([
      user,
      row("audit", "tool", "终端", {
        _clientMessageId: "u",
        toolName: "Bash",
        inputJson: { command: "oc-memory delegate-wait dlgjob-audit-SECRET" },
        _completed: false,
      }),
    ], { sending: true });
    expect(screen.queryByText(/dlgjob-audit-SECRET/)).not.toBeInTheDocument();
    expect(screen.getByTestId("process-step-live")).toHaveTextContent("等待子任务完成");
    expect(screen.getByTestId("process-step-live")).toHaveAttribute("data-live-pending", "true");
    fireEvent.click(screen.getByTestId("process-detail-toggle"));
    // UI-3 / P2-2:步骤行是人话标题，展开后不再冗余裸露 process-raw-command CLI 命令块。
    expect(screen.getByTestId("process-step-row")).toHaveTextContent("等待子任务完成");
    expect(screen.queryByTestId("process-raw-command")).not.toBeInTheDocument();
    fireEvent.click(within(screen.getByTestId("process-step-row")).getAllByRole("button")[0]!);
    expect(screen.queryByTestId("process-raw-command")).not.toBeInTheDocument();
    expect(screen.getByTestId("process-step-live").textContent ?? "").not.toMatch(/dlgjob/);

    cleanup();
    const wrapped = "/bin/bash -lc 'oc-memory delegate-wait dlgjob-wrap-SECRET'";
    renderList([
      user,
      row("wrap-audit", "tool", "终端", {
        _clientMessageId: "u",
        toolName: "Bash",
        inputJson: { command: wrapped },
        _completed: false,
      }),
    ], { sending: true });
    expect(screen.getByTestId("process-step-live")).toHaveTextContent("等待子任务完成");
    expect(screen.getByTestId("process-step-live").textContent ?? "").not.toMatch(/\/bin\/bash|dlgjob/);
    fireEvent.click(screen.getByTestId("process-detail-toggle"));
    fireEvent.click(within(screen.getByTestId("process-step-row")).getAllByRole("button")[0]!);
    expect(screen.queryByTestId("process-raw-command")).not.toBeInTheDocument();
  });

  test("UI-3 人话摘要：按工具类别或命令首词归类，不扫参数；思考、准备工作、目标不算；最多三类", () => {
    expect(workSummary([
      row("t", "tool", "终端", { toolName: "Bash", inputJson: { command: "echo complicated-catalog" } }),
    ])).toBe("运行了 1 条命令");
    expect(workSummary([
      row("t", "tool", "终端", { toolName: "Bash", inputJson: { command: "cat /tmp/a" } }),
    ])).toBe("读了 1 个文件");
    expect(workSummary([
      row("t", "tool", "读取", { toolName: "Read", inputJson: { file_path: "/tmp/a" } }),
    ])).toBe("读了 1 个文件");
    expect(workSummary([
      row("g", "goal", "库存目标", { cleared: true, goalStatus: "cleared" }),
      row("t", "tool", "终端", { toolName: "Bash", inputJson: { command: "echo keep" } }),
    ])).toBe("运行了 1 条命令");
    expect(workSummary([row("g", "goal", "做完的目标", { goalStatus: "completed" })])).toBe("");
    // 查技能、平台自检、--help 是准备工作,思考也不进摘要。
    expect(workSummary([
      row("s", "tool", "查看技能", { toolName: "mcp__openclaude-memory__skill_view", inputJson: { name: "coding-suite" } }),
      row("p", "tool", "终端", { toolName: "Bash", inputJson: { command: "/run/oc/platform/current/bin/oc-system status" } }),
      row("h", "tool", "终端", { toolName: "Bash", inputJson: { command: "oc-browser --help" } }),
      row("th", "thinking", "Planning the timer controls"),
      row("w", "tool", "写入", { toolName: "Write", inputJson: { file_path: "/w/纪要.docx", content: "x" } }),
    ])).toBe("写了 1 个文件");
    // 委派命令和它的子任务卡是同一件事,不重复数。
    expect(workSummary([
      row("d", "tool", "终端", { toolName: "Bash", inputJson: { command: "oc-memory delegate --goal 写计时器" } }),
      row("ag", "agent-group", "写计时器", { _delegate: true }),
    ])).toBe("派出 1 个子任务");
    // 最多三类,次数多的在前。
    expect(workSummary([
      row("r1", "tool", "读取", { toolName: "Read", inputJson: { file_path: "/a" } }),
      row("c1", "tool", "终端", { toolName: "Bash", inputJson: { command: "ls" } }),
      row("r2", "tool", "读取", { toolName: "Read", inputJson: { file_path: "/b" } }),
      row("e1", "tool", "编辑", { toolName: "Edit", inputJson: { file_path: "/a" } }),
      row("g1", "tool", "搜索", { toolName: "WebSearch", inputJson: { query: "q" } }),
    ])).toBe("读了 2 个文件、运行了 1 条命令、写了 1 个文件");
  });

  test("已清除目标不占过程，只剩它时没有空壳，普通句子里的同样字句还在", () => {
    renderList([
      row("u", "user", "目标已清除", { status: "replied" }),
      row("g", "goal", "库存目标", {
        _clientMessageId: "u",
        cleared: true,
        goalStatus: "cleared",
        _turnTapeId: "tape-only",
      }),
    ]);
    expect(screen.getByText("目标已清除")).toBeInTheDocument();
    expect(screen.queryByTestId("process-disclosure")).not.toBeInTheDocument();
    expect(screen.queryByTestId("process-goal")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "查看原始目标记录" })).not.toBeInTheDocument();
    expect(screen.queryByText("tape-only")).not.toBeInTheDocument();
    expect(screen.queryByText("库存目标")).not.toBeInTheDocument();

    cleanup();
    const sample = "**对照重点**\n\n第一段说明。\n\n- 北仓\n\n`sku`";
    const completedGoal = row("done", "goal", "做完的目标", {
      _clientMessageId: "u", goalStatus: "completed", cleared: false, _turnTapeId: "tape-done",
    });
    renderList([
      row("u", "user", "继续", { status: "replied" }),
      row("flag", "goal", "只看清除标记", {
        _clientMessageId: "u",
        cleared: true,
        goalStatus: "active",
        _turnTapeId: "tape-flag",
      }),
      row("status", "goal", "只看状态", {
        _clientMessageId: "u",
        goalStatus: " Cleared ",
        _turnTapeId: "tape-status",
      }),
      completedGoal,
      row("paused", "goal", "暂停的目标", {
        _clientMessageId: "u",
        goalStatus: "paused",
        cleared: false,
      }),
      row("blocked", "goal", "堵住的目标", {
        _clientMessageId: "u",
        goalStatus: "blocked",
        cleared: false,
      }),
      row("bash", "tool", "终端", {
        _clientMessageId: "u",
        toolName: "Bash",
        inputJson: { command: "echo KEEP_STEP" },
        _completed: true,
        output: "ok",
      }),
      row("stage", "assistant", sample, { _clientMessageId: "u" }),
      row("main", "assistant", "目标已清除这句话是主助手回答", {
        _clientMessageId: "u",
        agentId: "main",
        ts: Date.now() - 5_000,
        usage: { costCredits: "9", totalTokens: 27_500, inputTokens: 20_000, outputTokens: 7_500 },
      }),
    ]);
    expect(screen.queryByText("只看清除标记")).not.toBeInTheDocument();
    expect(screen.queryByText("只看状态")).not.toBeInTheDocument();
    expect(screen.queryByText("目标已清除")).not.toBeInTheDocument();
    expect(screen.getByText("目标已清除这句话是主助手回答")).toBeInTheDocument();
    expect(screen.queryByText("暂停的目标")).not.toBeInTheDocument();
    expect(screen.queryByText("堵住的目标")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "查看原始目标记录" })).not.toBeInTheDocument();
    const meta = screen.getByTestId("assistant-meta");
    expect(meta).toHaveTextContent("9 积分");
    expect(meta.querySelector("time")).not.toBeNull();
    expect(meta).not.toHaveTextContent(/token/i);
    expect(screen.getAllByTestId("process-toggle")).toHaveLength(1);
    const goalToggle = screen.getByTestId("process-toggle");
    expect(goalToggle).toHaveTextContent("运行了 1 条命令");
    expect(goalToggle).not.toHaveTextContent("目标");
    fireEvent.click(goalToggle);
    const historical = screen.getByTestId("process-goal");
    expect(within(historical).getByText("做完的目标")).toBeInTheDocument();
    // P0-6: 普通对话流直接隐藏「查看原始目标记录」JSON 调试开关
    expect(within(historical).queryByRole("button", { name: "查看原始目标记录" })).toBeNull();
    expect(historical.querySelector("pre")).toBeNull();
    const stage = screen.getByTestId("process-stage");
    expect(stage.className).not.toMatch(/\btext-sm\b|\bleading-6\b|\btext-muted\b/);
    expect(stage.querySelector(".prose")).not.toBeNull();
    expect(screen.getByText("目标已清除这句话是主助手回答").closest("[data-testid=assistant-row]")?.querySelector(".prose")).not.toBeNull();

    cleanup();
    renderList([
      row("u2", "user", "另一个助手", { status: "replied" }),
      row("other", "assistant", "研究助手的最终回答", {
        _clientMessageId: "u2",
        agentId: "research-assistant",
        ts: Date.now() - 4_000,
        usage: { costCredits: "4", totalTokens: 8_000, inputTokens: 5_000, outputTokens: 3_000, traceId: "agenttrace1" },
      }),
    ]);
    const other = screen.getByTestId("assistant-meta");
    expect(other).toHaveTextContent("4 积分");
    expect(other.querySelector("time")).not.toBeNull();
    expect(other).not.toHaveTextContent(/token/i);
    expect(screen.getByTestId("assistant-speaker")).toHaveTextContent("research-assistant");
  });

  test("正文后面的计划和已答提问收回上面的工作过程，不在回答下面再开一节", () => {
    renderList([
      ...settledTurn(),
      row("plan-late", "plan", "晚到的执行计划", {
        _clientMessageId: "u1",
        steps: [{ step: "核对折叠", status: "completed" }],
      }),
      row("ask-after", "permission", "现在发布吗？", {
        _clientMessageId: "u1",
        toolName: "AskUserQuestion",
        requestId: "req-after-plan",
        _resolved: true,
        _behavior: "allow",
        inputJson: { questions: [{ question: "现在发布吗？", options: [{ label: "可以" }] }] },
      }),
    ]);
    expect(screen.getAllByTestId("process-disclosure")).toHaveLength(1);
    const disclosure = screen.getByTestId("process-disclosure");
    const answer = screen.getByText("看板已经做好").closest("[data-testid=assistant-row]");
    if (!answer) throw new Error("missing answer row");
    expect(disclosure.compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // OCV5-307:回答之后才答完的提问也是本轮步骤,随晚到的计划一起回到回答上方的工作过程;
    // 收起态下不在回答下面单独露出。
    expect(screen.queryByTestId("permission-card")).not.toBeInTheDocument();
    expect(screen.queryByText("核对折叠")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("process-toggle"));
    expect(screen.getByTestId("permission-card").closest("[data-testid=process-disclosure]")).toBe(disclosure);
    fireEvent.click(screen.getByTestId("process-detail-toggle"));
    expect(screen.getByText("核对折叠").closest("[data-testid=process-disclosure]")).toBe(disclosure);
  });

  test("只有回答时，后到的计划单独成节并排在回答前面", () => {
    renderList([
      row("u", "user", "问一句", { status: "replied" }),
      row("a", "assistant", "答完了", { _clientMessageId: "u" }),
      row("p", "plan", "晚到的执行计划", {
        _clientMessageId: "u",
        steps: [{ step: "只剩计划", status: "pending" }],
      }),
    ]);
    expect(screen.getAllByTestId("process-disclosure")).toHaveLength(1);
    const disclosure = screen.getByTestId("process-disclosure");
    const answer = screen.getByText("答完了").closest("[data-testid=assistant-row]");
    if (!answer) throw new Error("missing answer row");
    expect(disclosure.compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(screen.getByTestId("process-toggle"));
    for (const toggle of screen.queryAllByTestId("process-detail-toggle")) fireEvent.click(toggle);
    expect(screen.getByText("只剩计划").closest("[data-testid=process-disclosure]")).toBe(disclosure);
  });

  // OCV5-307:用户报障「工作过程排在回答后面」。回答之后本轮还跑的工具同样收回回答上方的
  // 那一个工作过程,不再在回答下面另开一节。
  test("正文后面的普通工具也收回上面的工作过程，回答下面不再另开一节", () => {
    renderList([
      ...settledTurn(),
      row("late-tool", "tool", "后补命令", {
        _clientMessageId: "u1",
        toolName: "Bash",
        inputJson: { command: "late-probe-cmd" },
        _completed: true,
        output: "ok",
      }),
    ]);
    expect(screen.getAllByTestId("process-disclosure")).toHaveLength(1);
    const answer = screen.getByText("看板已经做好").closest("[data-testid=assistant-row]");
    if (!answer) throw new Error("missing answer row");
    const shell = screen.getByTestId("process-disclosure");
    expect(shell.compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(screen.getByTestId("process-toggle"));
    for (const toggle of screen.getAllByTestId("process-detail-toggle")) fireEvent.click(toggle);
    for (const details of screen.getAllByTestId("process-details")) expandDetailButtons(details, 2);
    expect(screen.getAllByText("late-probe-cmd", { exact: false })[0]!.closest("[data-testid=process-disclosure]")).toBe(shell);
  });

  // OCV5-307 实况(webmuqjhduqb0ifd9 / tape b16e514b):网关把 turn 终态错误(codex serverOverloaded)
  // 记在本轮**最后一段正文**上,之后存的工具行其实发生在错误之前。所以它不是「越过的中途错误」,
  // 而是本轮结局:整张错误卡排在本轮末尾(回答之后),后面那些行收进回答上方唯一的工作过程。
  test("OCV5-307: 记在最后一段正文上的终态错误排在本轮末尾，之后存的行收回上方工作过程", () => {
    renderList(
      [
        row("u", "user", "把新模型都上线", { status: "replied" }),
        row("t0", "tool", "终端", { _clientMessageId: "u", toolName: "Bash", inputJson: { command: "git fetch" }, _completed: true, output: "ok" }),
        row("s2", "assistant", "已明确：新增模型按个人版价格上线", { _clientMessageId: "u" }),
        row("t1", "tool", "终端", { _clientMessageId: "u", toolName: "Bash", inputJson: { command: "git diff" }, _completed: true, output: "ok" }),
        row("err", "assistant", "方案审查已通过，现在进入实现", { _clientMessageId: "u", _errorCode: "model_not_available" }),
        row("t2", "tool", "终端", { _clientMessageId: "u", toolName: "Bash", inputJson: { command: "git merge" }, _completed: true, output: "ok" }),
        row("th", "thinking", "**Resolving Git Conflicts**", { _clientMessageId: "u" }),
        row("t3", "tool", "终端", { _clientMessageId: "u", toolName: "Bash", inputJson: { command: "git push" }, _completed: true, output: "ok" }),
      ],
      { cb: { onOpenModelPicker: () => {} } },
    );
    const shells = screen.getAllByTestId("process-disclosure");
    expect(shells).toHaveLength(1);
    expect(screen.getByTestId("process-toggle")).toHaveTextContent("运行了 4 条命令");
    const answer = screen.getByText("已明确：新增模型按个人版价格上线").closest("[data-testid=assistant-row]");
    const outcome = screen.getByText("模型暂不可用");
    if (!answer) throw new Error("missing answer row");
    expect(shells[0].compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // 终态错误:顶层、在回答之后、是完整错误卡(不是「本轮已继续」说明),且后面再没有过程壳
    expect(outcome.closest("[data-testid=process-disclosure]")).toBeNull();
    expect(answer.compareDocumentPosition(outcome) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByTestId("recovered-error-note")).toBeNull();
    expect(screen.getByText("方案审查已通过，现在进入实现")).toBeInTheDocument();
    expect(outcome.compareDocumentPosition(shells[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeFalsy();
  });

  test("OCV5-307: 回答之后以错误收尾时，错误卡留在回答下方原位，前面的工具仍回到上方工作过程", () => {
    renderList([
      row("u", "user", "同步两边分支", { status: "replied" }),
      row("t0", "tool", "终端", { _clientMessageId: "u", toolName: "Bash", inputJson: { command: "git fetch" }, _completed: true, output: "ok" }),
      row("s2", "assistant", "审查发现一个不能直接合并的问题", { _clientMessageId: "u" }),
      row("t1", "tool", "终端", { _clientMessageId: "u", toolName: "Bash", inputJson: { command: "git merge" }, _completed: true, output: "ok" }),
      row("err", "assistant", "合并中断", { _clientMessageId: "u", _errorCode: "model_not_available" }),
    ]);
    expect(screen.getAllByTestId("process-disclosure")).toHaveLength(1);
    const shell = screen.getByTestId("process-disclosure");
    const answer = screen.getByText("审查发现一个不能直接合并的问题").closest("[data-testid=assistant-row]");
    const error = screen.getByText("模型暂不可用");
    if (!answer) throw new Error("missing answer row");
    expect(shell.compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(answer.compareDocumentPosition(error) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(error.closest("[data-testid=process-disclosure]")).toBeNull();
  });

  // 验收 r1 P1:bounds.next 停在普通回答上,总览写成「完成」,下面却是终态错误。
  // 结局跟同轮终态走(到下一条用户消息为止);下一轮自己的完成不受影响。位置断言仍在上面的用例里。
  test("同轮普通回答之后的终态错误让过程总览写没完成，下一轮仍写完成", () => {
    renderList([
      row("u", "user", "同步两边分支", { status: "replied" }),
      row("t0", "tool", "终端", { _clientMessageId: "u", toolName: "Bash", inputJson: { command: "git fetch" }, _completed: true, output: "ok" }),
      row("s2", "assistant", "审查发现一个不能直接合并的问题", { _clientMessageId: "u" }),
      row("t1", "tool", "终端", { _clientMessageId: "u", toolName: "Bash", inputJson: { command: "git merge" }, _completed: true, output: "ok" }),
      row("err", "assistant", "合并中断", { _clientMessageId: "u", _errorCode: "model_not_available" }),
      row("u2", "user", "下一轮", { status: "replied" }),
      row("t2", "tool", "终端", { _clientMessageId: "u2", toolName: "Bash", inputJson: { command: "git status" }, _completed: true, output: "ok" }),
      row("a2", "assistant", "下一轮已经对齐", { _clientMessageId: "u2" }),
    ]);
    const shells = screen.getAllByTestId("process-disclosure");
    expect(shells).toHaveLength(2);
    expect(within(shells[0]!).getByTestId("process-title")).toHaveTextContent(/^没完成 · 运行了 2 条命令$/);
    expect(within(shells[0]!).getByTestId("process-glyph-done")).toHaveAttribute("data-outcome", "failed");
    expect(within(shells[1]!).getByTestId("process-title")).toHaveTextContent(/^完成 · 运行了 1 条命令$/);
    expect(within(shells[1]!).getByTestId("process-glyph-done")).toHaveAttribute("data-outcome", "done");
    const answer = screen.getByText("审查发现一个不能直接合并的问题").closest("[data-testid=assistant-row]");
    const error = screen.getByText("模型暂不可用");
    if (!answer) throw new Error("missing answer row");
    expect(shells[0]!.compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(answer.compareDocumentPosition(error) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(error.closest("[data-testid=process-disclosure]")).toBeNull();
  });

  test("OCV5-307: 越过的中途错误不把过程总览写成没完成", () => {
    renderList([
      row("u", "user", "继续合并", { status: "replied" }),
      row("t1", "tool", "终端", { _clientMessageId: "u", toolName: "Bash", inputJson: { command: "git fetch" }, _completed: true, output: "ok" }),
      row("err-mid", "assistant", "通用代码已生成商业版候选并推送", {
        _clientMessageId: "u",
        _errorCode: "model_not_available",
        _errorDetail: '{"subtype":"error_during_execution","result":"Selected model is at capacity."}',
        usage: { traceId: "trace-mid-err" },
      }),
      row("t2", "tool", "终端", { _clientMessageId: "u", toolName: "Bash", inputJson: { command: "git merge" }, _completed: true, output: "ok" }),
      row("answer", "assistant", "已合并并推送", { _clientMessageId: "u" }),
    ]);
    expect(screen.getByTestId("process-title")).toHaveTextContent(/^完成 · 运行了 2 条命令$/);
    expect(screen.getByTestId("process-glyph-done")).toHaveAttribute("data-outcome", "done");
  });

  test("连续后台回调无 user 消息分隔时，后续回合报错不连坐把前面已完成回合标成没完成", () => {
    renderList([
      row("u1", "user", "创建 ops admin", { status: "replied", ts: 1_700_000_000_000 }),
      row("t1-bash", "tool", "终端", {
        _clientMessageId: "u1",
        toolName: "Bash",
        inputJson: { command: "echo turn1" },
        _completed: true,
        output: "ok",
        ts: 1_700_000_001_000,
      }),
      row("a1", "assistant", "已派后台执行", {
        _clientMessageId: "u1",
        _turnTapeComplete: true,
        usage: { costCredits: "10" },
        ts: 1_700_000_002_000,
      }),
      // Turn 2: background callback completed
      row("t2-bash", "tool", "终端", {
        _clientMessageId: "ccb-tn-bx3g67syt",
        toolName: "Bash",
        inputJson: { command: "echo turn2-check" },
        _completed: true,
        output: "ok",
        ts: 1_700_000_010_000,
      }),
      row("a2", "assistant", "建号脚本已完成，等待最终核验。", {
        _clientMessageId: "ccb-tn-bx3g67syt",
        _turnTapeComplete: true,
        usage: { costCredits: "25" },
        ts: 1_700_000_020_000,
      }),
      // Turn 3: next background callback crashed with 409 model_config_changed_retry_turn
      row("t3-bash", "tool", "终端", {
        _clientMessageId: "ccb-tn-bgspwa0qx",
        toolName: "Bash",
        inputJson: { command: "echo turn3-verify" },
        _completed: true,
        output: "ok",
        ts: 1_700_000_030_000,
      }),
      row("err3", "assistant", "模型配置已更新，请重发", {
        _clientMessageId: "ccb-tn-bgspwa0qx",
        _errorCode: "model_config_changed_retry_turn",
        usage: { costCredits: "7" },
        ts: 1_700_000_035_000,
      }),
    ]);

    const shells = screen.getAllByTestId("process-disclosure");
    expect(shells).toHaveLength(3);
    expect(within(shells[0]!).getByTestId("process-title")).toHaveTextContent(/^完成 · 运行了 1 条命令$/);
    expect(within(shells[0]!).getByTestId("process-glyph-done")).toHaveAttribute("data-outcome", "done");
    expect(within(shells[0]!).getByTestId("process-round-credits")).toHaveTextContent("本轮 10 积分");

    expect(within(shells[1]!).getByTestId("process-title")).toHaveTextContent(/^完成 · 运行了 1 条命令$/);
    expect(within(shells[1]!).getByTestId("process-glyph-done")).toHaveAttribute("data-outcome", "done");
    expect(within(shells[1]!).getByTestId("process-round-credits")).toHaveTextContent("本轮 25 积分");

    expect(within(shells[2]!).getByTestId("process-title")).toHaveTextContent(/^没完成 · 运行了 1 条命令$/);
    expect(within(shells[2]!).getByTestId("process-glyph-done")).toHaveAttribute("data-outcome", "failed");
    expect(within(shells[2]!).getByTestId("process-round-credits")).toHaveTextContent("本轮 7 积分");
  });

  test("后续无工具的后台回调直接报错时，也不会污染前轮已完成过程外壳", () => {
    renderList([
      row("u1", "user", "执行长任务", { status: "replied", ts: 1_700_000_000_000 }),
      row("t2-bash", "tool", "终端", {
        _clientMessageId: "ccb-tn-turn2",
        toolName: "Bash",
        inputJson: { command: "echo turn2" },
        _completed: true,
        output: "ok",
        ts: 1_700_000_010_000,
      }),
      row("a2", "assistant", "第二轮已完成", {
        _clientMessageId: "ccb-tn-turn2",
        _turnTapeComplete: true,
        ts: 1_700_000_020_000,
      }),
      row("err3", "assistant", "模型配置已更新，请重发", {
        _clientMessageId: "ccb-tn-turn3",
        _errorCode: "model_config_changed_retry_turn",
        ts: 1_700_000_030_000,
      }),
    ]);

    const shells = screen.getAllByTestId("process-disclosure");
    expect(shells).toHaveLength(1);
    expect(within(shells[0]!).getByTestId("process-title")).toHaveTextContent(/^完成 · 运行了 1 条命令$/);
    expect(within(shells[0]!).getByTestId("process-glyph-done")).toHaveAttribute("data-outcome", "done");
  });

  test("turnOutcome 直接调用时也不跨 ccb-tn-* 后台回调边界连坐", () => {
    expect(
      turnOutcome([
        row("a2", "assistant", "第二轮完成", { _clientMessageId: "ccb-tn-turn2", _turnTapeComplete: true }),
        row("err3", "assistant", "第三轮失败", {
          _clientMessageId: "ccb-tn-turn3",
          _errorCode: "model_config_changed_retry_turn",
        }),
      ]),
    ).toBe("done");
    expect(
      turnOutcome([
        row("a1", "assistant", "同轮中间回复", { _clientMessageId: "ccb-tn-turn3" }),
        row("err3", "assistant", "同轮终态失败", {
          _clientMessageId: "ccb-tn-turn3",
          _errorCode: "model_config_changed_retry_turn",
        }),
      ]),
    ).toBe("failed");
  });
});

describe("OCV5-370 过程摘要上的详情面板入口", () => {
  test("本轮改过文件 → 常显「改动 N 个文件」,点开面板里这一轮的产出;不展开过程本身", () => {
    const openPane = vi.fn();
    const messages = settledTurn();
    messages.splice(
      messages.length - 1,
      0,
      row("w-1", "tool", "写入", {
        _clientMessageId: "u1",
        toolName: "Write",
        inputJson: { file_path: "/w/board.html", content: "<h1>库存</h1>" },
        _completed: true,
        output: "ok",
      }),
    );
    render(
      <ArtifactInspectContext.Provider value={{ open: () => {}, openPane }}>
        <MessageList processDisclosure messages={messages} sending={false} sessionId="session-a" cb={{}} onRespondPermission={() => {}} />
      </ArtifactInspectContext.Provider>,
    );
    const chip = screen.getByTestId("process-pane-changes");
    expect(chip).toHaveTextContent("改动 1 个文件");
    // OCV5-1043: 摘要行保持单行不折行，避免移动端把「N 个文件」挤到第二行悬空贴边，且右侧不再被 -mx-2 推出正文边缘。
    const summaryRow = screen.getByTestId("process-summary-row");
    expect(summaryRow).toHaveClass("flex-nowrap", "-ml-2");
    expect(summaryRow).not.toHaveClass("flex-wrap");
    expect(summaryRow).not.toHaveClass("-mx-2");
    expect(summaryRow).toContainElement(screen.getByTestId("process-toggle"));
    expect(summaryRow).toContainElement(chip);
    fireEvent.click(chip);
    // 带上这一轮的一行,面板据此定位到这一轮
    expect(openPane).toHaveBeenCalledWith("outputs", expect.objectContaining({ _clientMessageId: "u1" }));
    expect(screen.getByTestId("process-toggle")).toHaveAttribute("aria-expanded", "false");
  });

  test("OCV5-844: 无文件改动时不渲染 process-pane-steps 图标，已完成多阶段回合收起态不展示阶段条且展开仍支持筛选", () => {
    const openPane = vi.fn();
    const multiStepMessages: ChatMessage[] = [
      row("u1", "user", "检查项目构建", { status: "replied", ts: 1_700_000_000_000 }),
      row("r1", "tool", "读取", { _clientMessageId: "u1", toolName: "Read", inputJson: { file_path: "src/a.ts" }, _completed: true, output: "a" }),
      row("r2", "tool", "搜索", { _clientMessageId: "u1", toolName: "Grep", inputJson: { pattern: "foo" }, _completed: true, output: "hit" }),
      row("v1", "tool", "终端", { _clientMessageId: "u1", toolName: "Bash", inputJson: { command: "pnpm test" }, _completed: true, output: "pass" }),
      row("v2", "tool", "终端", { _clientMessageId: "u1", toolName: "Bash", inputJson: { command: "pnpm typecheck" }, _completed: true, output: "ok" }),
      row("a1", "assistant", "全部检查通过。", { _clientMessageId: "u1", ts: 1_700_000_012_000 }),
    ];
    render(
      <ArtifactInspectContext.Provider value={{ open: () => {}, openPane }}>
        <MessageList processDisclosure messages={multiStepMessages} sending={false} sessionId="session-a" cb={{}} onRespondPermission={() => {}} />
      </ArtifactInspectContext.Provider>,
    );
    // 已完成多阶段回合收起态：仅保留单行摘要「已工作 12 秒」，不渲染阶段条、process-pane-steps 图标与改动胶囊
    expect(screen.getByTestId("process-toggle")).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByTestId("process-meta")).toHaveTextContent("已工作 12 秒");
    expect(screen.queryByTestId("phase-timeline-strip")).not.toBeInTheDocument();
    expect(screen.queryByTestId("process-pane-changes")).not.toBeInTheDocument();
    expect(screen.queryByTestId("process-pane-steps")).not.toBeInTheDocument();

    // OCV5-1076: 点击完成行展开后不再渲染冗余阶段筛选栏与左侧缩进，直接展示时间线步骤
    fireEvent.click(screen.getByTestId("process-toggle"));
    expect(screen.getByTestId("process-toggle")).toHaveAttribute("aria-expanded", "true");
    expect(screen.queryByTestId("phase-filter-bar")).not.toBeInTheDocument();
    const stages = screen.getByTestId("process-stages");
    expect(stages.className).not.toContain("ml-2.5");
    expect(stages.className).not.toContain("pl-3.5");
    expect(within(stages).getAllByTestId("process-step-row")).toHaveLength(4);

    cleanup();
    // 单阶段历史回合同样不渲染冗余阶段条
    renderList([
      row("u1", "user", "跑测试", { status: "replied", ts: 1_700_000_000_000 }),
      row("b1", "tool", "终端", { _clientMessageId: "u1", toolName: "Bash", inputJson: { command: "pnpm test" }, _completed: true, output: "ok" }),
      row("b2", "tool", "终端", { _clientMessageId: "u1", toolName: "Bash", inputJson: { command: "pnpm lint" }, _completed: true, output: "ok" }),
      row("a1", "assistant", "全部通过。", { _clientMessageId: "u1", ts: 1_700_000_005_000 }),
    ]);
    expect(screen.queryByTestId("process-pane-steps")).not.toBeInTheDocument();
    expect(screen.queryByTestId("process-pane-changes")).not.toBeInTheDocument();
    expect(screen.queryByTestId("phase-timeline-strip")).not.toBeInTheDocument();
  });
});

test("OCV5-525: hidden next tail leaves the task summary visible outside the steps", async () => {
  const rows = [
    row("u525", "user", "接手任务", { status: "replied" }),
    row("work525", "tool", "终端", { toolName: "Bash", inputJson: { command: "probe" }, output: "ok", _completed: true, _clientMessageId: "u525" }),
    row("summary525", "assistant", "方案已复核，修改已推送。", { _clientMessageId: "u525" }),
    row("approval525", "tool", "审批卡", { toolName: "ExecuteExtraTool", _completed: true, output: "ok", _clientMessageId: "u525" }),
    row("prediction525", "assistant", '```ui\n{"type":"next","text":"通过"}\n```', { _clientMessageId: "u525" }),
  ];
  const view = renderList(rows);
  const summary = await screen.findByText("方案已复核，修改已推送。");
  expect(summary.closest('[data-testid="process-disclosure"]')).toBeNull();
  expect(screen.getAllByTestId("assistant-row")).toHaveLength(1);
  view.rerender(<MessageList processDisclosure messages={JSON.parse(JSON.stringify(rows))} sending={false} sessionId="session-a" cb={{}} onRespondPermission={() => {}} />);
  expect(await screen.findByText("方案已复核，修改已推送。")).toBeInTheDocument();
  expect(screen.getAllByTestId("assistant-row")).toHaveLength(1);
});

// UI-3（体验官 C1/C2/C4）：过程默认是一行人话；展开后每步是「动词 + 对象」，命令、技能 ID、任务 ID、
// 英文思考小标题只在点开那一步的「技术详情」里；查技能 / 平台自检 / --help 归成「准备工作 N 步」。
test("UI-3 步骤行说人话，技术信息收进技术详情，底层步骤并成准备工作", () => {
  const owner = { _clientMessageId: "u1" };
  renderList([
    row("u1", "user", "做一个番茄钟", { status: "replied", ts: 1_700_000_000_000 }),
    row("sk", "tool", "查看技能", { ...owner, toolName: "mcp__openclaude-memory__skill_view", inputJson: { name: "coding-suite" }, _completed: true, output: "x" }),
    row("sys", "tool", "终端", { ...owner, toolName: "Bash", inputJson: { command: "/run/oc/platform/current/bin/oc-system status" }, _completed: true, output: "ok" }),
    row("th", "thinking", "**Planning the timer controls**\n\n先想按钮。", { ...owner }),
    row("py", "tool", "终端", { ...owner, toolName: "Bash", inputJson: { command: "python - <<'PY'\nprint(1)\nPY" }, _completed: true, output: "1" }),
    row("rd", "tool", "读取", { ...owner, toolName: "Read", inputJson: { file_path: "/home/agent/.openclaude/uploads/周会记录.txt" }, _completed: true, output: "notes" }),
    row("bad", "tool", "读取", { ...owner, toolName: "Read", inputJson: { file_path: "/w/missing.txt" }, _completed: true, error: true, output: "File does not exist." }),
    row("a1", "assistant", "做好了。", { ...owner, ts: 1_700_000_402_000 }),
  ]);
  // 历史轮外壳:结局 + 人话摘要 + 用时;附件和文件分开说;准备工作、思考不进摘要。
  expect(screen.getByTestId("process-title")).toHaveTextContent("完成 · 运行了 1 条命令、读了 1 个附件、读了 1 个文件");
  expect(screen.getByTestId("process-meta")).toHaveTextContent("6 分 42 秒");
  expect(screen.getByTestId("process-glyph-done")).toHaveAttribute("data-outcome", "done");
  fireEvent.click(screen.getByTestId("process-toggle"));
  for (const toggle of screen.queryAllByTestId("process-detail-toggle")) fireEvent.click(toggle);
  const titles = screen.getAllByTestId("process-step-row").map((node) => node.querySelector("button span")?.textContent);
  expect(titles).toEqual(["思考", "运行命令", "读取 周会记录.txt", "读取 missing.txt"]);
  expect(screen.getByTestId("process-prep")).toHaveTextContent("准备工作 2 步");
  // 默认视图里没有命令、技能 ID、英文思考标题;失败的那一步写原因。
  const rail = screen.getByTestId("process-stages");
  expect(rail.textContent ?? "").not.toMatch(/<<'PY'|oc-system|coding-suite|Planning the timer/);
  expect(screen.getByTestId("process-step-reason")).toHaveTextContent("File does not exist.");
  // 点开一步才出现技术详情(原卡,命令原样);耗时不在技术详情里重复。
  fireEvent.click(within(screen.getAllByTestId("process-step-row")[1]!).getAllByRole("button")[0]!);
  const tech = screen.getByTestId("process-step-tech");
  expect(tech).toHaveTextContent("技术详情");
  expect(tech.textContent ?? "").toContain("python - <<'PY'");
  expect(within(tech).queryByTestId("step-duration")).toBeNull();
  fireEvent.click(within(screen.getByTestId("process-prep")).getAllByRole("button")[0]!);
  expect(within(screen.getByTestId("process-prep")).getAllByTestId("process-step-row")).toHaveLength(2);
});

test("UI-3 停止的一轮外壳不写「完成」", () => {
  const owner = { _clientMessageId: "u1" };
  renderList([
    row("u1", "user", "跑一下", { status: "replied" }),
    row("c1", "tool", "终端", { ...owner, toolName: "Bash", inputJson: { command: "ls" }, _completed: true, output: "a" }),
    row("a1", "assistant", "", { ...owner, error: true, _errorCode: "stopped" }),
  ]);
  expect(screen.getByTestId("process-title")).toHaveTextContent("已停止 · 运行了 1 条命令");
  expect(screen.getByTestId("process-title").textContent ?? "").not.toMatch(/完成/);
  expect(screen.getByTestId("process-glyph-done")).toHaveAttribute("data-outcome", "stopped");
  expect(screen.getAllByRole("status", { name: "已停止生成" })).toHaveLength(1);
});

test("UI-3 重试等阶段由 TurnActivity 一行说，过程外壳不再挂第二行「正在…」", () => {
  const owner = { _clientMessageId: "u1" };
  renderList([
    row("u1", "user", "跑一下", { status: "sent" }),
    row("c1", "tool", "终端", { ...owner, toolName: "Bash", inputJson: { command: "ls" }, _completed: true, output: "a" }),
  ], {
    sending: true,
    turnActivity: { startedAt: Date.now() - 5_000, agentName: "主助手", turnStatus: { kind: "retrying", attempt: 1, max: 3, retryAt: Date.now() + 1_000 } },
  });
  expect(screen.queryByTestId("process-step-live")).not.toBeInTheDocument();
  expect(screen.getByTestId("turn-activity-footer")).toHaveTextContent(/重试/);
});

// OCV5-640：同一轮聊天写「已执行 28 个步骤」、右栏写「17 步」。UI-3 起过程条不再写步数(TurnSummary 是人话摘要 + 用时),
// 两处不会再对不上;右栏的步数口径不变。
test("过程条写人话摘要而不是步数，右栏本轮步数口径不变", () => {
  const messages = [
    row("u1", "user", "核对库存", { status: "replied" }),
    row("think-1", "thinking", "先看目录", { _clientMessageId: "u1" }),
    row("bash-1", "tool", "终端", {
      _clientMessageId: "u1",
      toolName: "Bash",
      inputJson: { command: "ls stock" },
      _completed: true,
      output: "a.csv",
    }),
    row("think-2", "thinking", "再读文件", { _clientMessageId: "u1" }),
    row("child-1", "agent-group", "已经结束的子任务", {
      _clientMessageId: "u1",
      _completed: true,
      _delegateStatus: "ok",
      _delegate: true,
    }),
    row("read-1", "tool", "读取", {
      _clientMessageId: "u1",
      toolName: "Read",
      inputJson: { file_path: "stock/a.csv" },
      _completed: true,
      output: "sku,qty",
    }),
    row("think-3", "thinking", "整理结论", { _clientMessageId: "u1" }),
    row("answer-1", "assistant", "库存正常", { _clientMessageId: "u1" }),
  ];
  renderList(messages);
  const panelSteps = collectPaneSteps(messages).turns[0]?.steps.length;
  expect(panelSteps).toBe(2);
  expect(screen.getByTestId("process-title")).toHaveTextContent("完成 · 运行了 1 条命令、派出 1 个子任务、读了 1 个文件");
  expect(screen.getByTestId("process-title").textContent ?? "").not.toMatch(/步/);
  expect(screen.queryByTestId("process-tally")).not.toBeInTheDocument();
});

// P3（体验官 10-29 pm）：没发附件却写「读取 1 个文件」。读技能说明是准备工作；`cat > f <<EOF` 是写；
// 只有读 uploads 目录才叫附件；等子任务不是又一条命令。
test("P3 读取归类：技能说明、heredoc 写文件、附件、等待委派各归其位", () => {
  const bash = (id: string, command: string) => row(id, "tool", "终端", { toolName: "Bash", inputJson: { command } });
  expect(workSummary([bash("s", "cat /home/agent/.openclaude/skills/docx/SKILL.md")])).toBe("");
  expect(workSummary([bash("w", "cat > /home/agent/.openclaude/generated/纪要.md <<'EOF'\n# 纪要\nEOF")])).toBe("写了 1 个文件");
  expect(workSummary([bash("r", "cat /tmp/a.txt 2>/dev/null")])).toBe("读了 1 个文件");
  expect(workSummary([bash("u", "cat /home/agent/.openclaude/uploads/周会.txt")])).toBe("读了 1 个附件");
  expect(workSummary([row("ur", "tool", "读取", { toolName: "Read", inputJson: { file_path: "/home/agent/.openclaude/uploads/周会.txt" } })])).toBe("读了 1 个附件");
  expect(workSummary([bash("dw", "oc-memory delegate-wait dlgjob-mvon5yk2-7398486c106a")])).toBe("");
});

// P3：团队模式下看不出发生了委派。过程里的委派步骤写「委派给 谁：做什么」+ 进行中 / 完成。
test("P3 委派步骤写出谁接了、做什么、进行中 / 完成", () => {
  const owner = { _clientMessageId: "u1" };
  const view = renderList([
    row("u1", "user", "审一下报告", { status: "replied" }),
    row("c1", "tool", "终端", { ...owner, toolName: "Bash", inputJson: { command: "ls" }, _completed: true, output: "a" }),
    row("ag", "agent-group", "检查报告格式", { ...owner, _delegate: true, _delegateAgentId: "researcher", _delegateGoal: "检查报告格式", _completed: true }),
    row("a1", "assistant", "审完了。", { ...owner }),
  ]);
  expect(screen.getByTestId("process-title")).toHaveTextContent("派出 1 个子任务");
  fireEvent.click(screen.getByTestId("process-toggle"));
  for (const toggle of screen.queryAllByTestId("process-detail-toggle")) fireEvent.click(toggle);
  const step = screen.getAllByTestId("process-step-row").find((node) => (node.textContent ?? "").includes("委派给"))!;
  expect(step).toHaveTextContent("委派给 researcher：检查报告格式");
  expect(within(step).getByTestId("process-delegate-state")).toHaveTextContent("完成");
  // 原委派卡(子代理的过程)在技术详情里,标题也写出接手的子代理。
  fireEvent.click(within(step).getAllByRole("button")[0]!);
  expect(within(step).getByTestId("agent-group-assignee")).toHaveTextContent("委派给 researcher");
  view.unmount();

  renderList([
    row("u1", "user", "审一下报告", { status: "sent" }),
    row("ag", "agent-group", "检查报告格式", { ...owner, _delegate: true, _delegateAgentId: "researcher", _delegateGoal: "检查报告格式" }),
  ], { sending: true, turnActivity: { startedAt: Date.now() - 5_000, agentName: "主助手" } });
  expect(screen.getByTestId("process-step-live")).toHaveTextContent("委派给 researcher：检查报告格式");
  for (const toggle of screen.queryAllByTestId("process-detail-toggle")) {
    if (toggle.getAttribute("aria-expanded") !== "true") fireEvent.click(toggle);
  }
  expect(screen.getByTestId("process-delegate-state")).toHaveTextContent("进行中");
});

// U6(A81)：委派卡计数不一致。多个子任务合成单个 TeamPanel(含同一子代理接多单)或 fan-out delegate_tasks 时，
// 过程总览、分组折叠行与委派步骤标题的子任务数必须与实际子任务数一致。
test("U6 委派多子任务在过程总览、分组折叠行与 TeamPanel 步骤间计数一致", () => {
  const owner = { _clientMessageId: "u1" };
  renderList([
    row("u1", "user", "对比三款笔记软件", { status: "replied" }),
    row("c1", "tool", "终端", { ...owner, toolName: "Bash", inputJson: { command: "ls" }, _completed: true, output: "a" }),
    row("ag1", "agent-group", "调研 Notion", { ...owner, _delegate: true, _delegateAgentId: "research-assistant", _delegateGoal: "调研 Notion", _completed: true }),
    row("ag2", "agent-group", "调研 Obsidian", { ...owner, _delegate: true, _delegateAgentId: "research-assistant", _delegateGoal: "调研 Obsidian", _completed: true }),
    row("ag3", "agent-group", "调研 Logseq", { ...owner, _delegate: true, _delegateAgentId: "research-assistant", _delegateGoal: "调研 Logseq", _completed: true }),
    row("a1", "assistant", "三款软件对比如下。", { ...owner }),
  ]);
  expect(screen.getByTestId("process-title")).toHaveTextContent("派出 3 个子任务");
  fireEvent.click(screen.getByTestId("process-toggle"));
  // OCV5-817: 单组工具省略冗余外层 process-step-group，展开外壳后直接露出步骤行。
  for (const toggle of screen.queryAllByTestId("process-detail-toggle")) {
    expect(toggle).toHaveTextContent("派出 3 个子任务");
    fireEvent.click(toggle);
  }
  const step = screen.getAllByTestId("process-step-row").find((node) => (node.textContent ?? "").includes("委派给"))!;
  expect(step).toHaveTextContent("委派给 research-assistant（3 个子任务）");
  fireEvent.click(within(step).getAllByRole("button")[0]!);
  expect(step).toHaveTextContent("3 个专家");

  const fanoutCall = row("df", "tool", "并行委派", {
    ...owner,
    toolName: "mcp__openclaude-memory__delegate_tasks",
    inputJson: {
      tasks: [
        { agentId: "research-assistant", goal: "调研 Notion" },
        { agentId: "research-assistant", goal: "调研 Obsidian" },
        { agentId: "coding-assistant", goal: "校验导入脚本" },
      ],
    },
    _completed: true,
    output: "并行委派 3 个子任务已全部返回:3 成功 / 0 失败。",
  });
  expect(workSummary([fanoutCall])).toBe("派出 3 个子任务");
  expect(
    workSummary([
      fanoutCall,
      row("ag1", "agent-group", "调研 Notion", { _delegate: true, _completed: true }),
      row("ag2", "agent-group", "调研 Obsidian", { _delegate: true, _completed: true }),
      row("ag3", "agent-group", "校验导入脚本", { _delegate: true, _completed: true }),
    ]),
  ).toBe("派出 3 个子任务");
});


test("the real stopped narration projection has one Continue bound to its canonical raw message", () => {
  const user = { id: "stopped-human", role: "user", text: "原始目标", ts: 1, status: "error" } as ChatMessage;
  const stopped = { id: "stopped-narration", role: "assistant", text: "已经完成第一步", ts: 2,
    _errorCode: "USER_CANCELLED", _clientMessageId: user.id } as ChatMessage;
  const tool = { id: "stopped-tool", role: "tool", text: "", ts: 3, toolName: "Read", output: "saved",
    _completed: true, _clientMessageId: user.id } as ChatMessage;
  const messages = [user, stopped, tool];
  const go = vi.fn();
  render(<MessageList messages={messages} sending={false}
    cb={{ resolveInterruptedContinuation: (view) => manualTaskContinuationSource(messages, view),
      onContinueInterrupted: (view) => {
        const canonical = canonicalTaskContinuationError(messages, view);
        if (canonical && manualTaskContinuationSource(messages, view)) go(canonical.id);
      } }} onRespondPermission={() => {}} />);
  const buttons = screen.getAllByRole("button", { name: "继续" });
  expect(buttons).toHaveLength(1);
  fireEvent.click(buttons[0]);
  expect(go).toHaveBeenCalledTimes(1);
  expect(go).toHaveBeenCalledWith(stopped.id);
  expect(messages).toEqual([user, stopped, tool]);
  expect(stopped._continuationSourceId).toBeUndefined();
});


test("real dispatch status keeps one Continue before its hidden duplicate engine error", async () => {
  const user = row("double-failure-human", "user", "原始部署目标", { status: "error", _source: "server" });
  const status = row("turn-status:double-failure-human", "system", "", {
    _source: "server", _turnStatusRecord: true, _dispatchTerminal: true,
    _errorCode: "dispatch_lost", _clientMessageId: user.id });
  const duplicate = row("double-failure-error", "assistant", "", {
    _source: "server", _errorCode: "ENGINE_ERROR", _clientMessageId: user.id });
  const messages = [user, status, duplicate];
  const before = JSON.stringify(messages);
  const go = vi.fn();
  renderList(messages, { cb: {
    resolveInterruptedContinuation: (view) => manualTaskContinuationSource(messages, view), onContinueInterrupted: go,
  } });
  const buttons = await screen.findAllByRole("button", { name: "继续" });
  expect(buttons).toHaveLength(1);
  expect(screen.getAllByText("消息未开始处理")).toHaveLength(1);
  expect(screen.queryByText("任务执行失败")).toBeNull();
  fireEvent.click(buttons[0]);
  expect(go).toHaveBeenCalledTimes(1);
  expect(go).toHaveBeenCalledWith(status);
  expect(JSON.stringify(messages)).toBe(before);
});

test("eleven real failed attempts render one final status and Continue while all 33 raw rows survive", async () => {
  const messages: ChatMessage[] = [];
  for (let attempt = 0; attempt <= 10; attempt++) {
    const id = `dispatch-attempt-${attempt}`;
    messages.push(row(id, "user", attempt ? "RECOVERY_CONTROL" : "原始目标", {
      status: "error", _source: "server", ts: 1_700_000_000_000 + attempt * 3,
      ...(attempt ? { _recoveryOfClientMessageId: `dispatch-attempt-${attempt - 1}`, _recoveryMode: "replay" as const,
        _automaticRecovery: true, _automaticRecoveryRootClientMessageId: "dispatch-attempt-0",
        _automaticRecoveryAttempt: attempt, _automaticRecoveryMax: 10 } : {}) }),
    row(`turn-status:${id}`, "system", "", { _source: "server", _turnStatusRecord: true, _dispatchTerminal: true,
      _errorCode: "dispatch_lost", _clientMessageId: id, ts: 1_700_000_000_001 + attempt * 3 }),
    row(`duplicate:${id}`, "assistant", "", { _source: "server", _errorCode: "ENGINE_ERROR",
      _clientMessageId: id, ts: 1_700_000_000_002 + attempt * 3 }));
  }
  const before = JSON.stringify(messages);
  const go = vi.fn();
  renderList(messages, { cb: {
    resolveInterruptedContinuation: (view) => manualTaskContinuationSource(messages, view), onContinueInterrupted: go,
  } });
  const buttons = await screen.findAllByRole("button", { name: "继续" });
  expect(buttons).toHaveLength(1);
  expect(screen.getAllByText("消息未开始处理")).toHaveLength(1);
  expect(screen.queryByText("任务执行失败")).toBeNull();
  expect(screen.queryByText("RECOVERY_CONTROL")).toBeNull();
  expect(manualTaskContinuationSource(messages, messages[31])).toBe(messages[0]);
  fireEvent.click(buttons[0]);
  expect(go).toHaveBeenCalledTimes(1);
  expect(go).toHaveBeenCalledWith(messages[31]);
  expect(messages).toHaveLength(33);
  expect(JSON.stringify(messages)).toBe(before);
});


test("an admitted manual checkpoint retires the old failed UserCard through running and success", async () => {
  const source = row("retired-user-source", "user", "原始目标", { status: "error", _source: "server" });
  const saved = row("retired-saved-tool", "tool", "", { toolName: "Bash", inputJson: { command: "echo saved" },
    output: "saved", _completed: true, _source: "server", _clientMessageId: source.id });
  const error = row("retired-source-error", "assistant", "", { _errorCode: "ENGINE_ERROR", _source: "server",
    _clientMessageId: source.id, _errorCardSnapshot: { disposition: "card", tone: "red", title: "原失败", message: "原任务未完成" } });
  const original = [source, saved, error];
  const before = JSON.stringify(original);
  let messages = original;
  let sending = false;
  const go = vi.fn();
  const cb = { onContinueInterrupted: go,
    resolveInterruptedContinuation: (view: ChatMessage) => manualTaskContinuationSource(messages, view) };
  const screenState = () => <MessageList processDisclosure messages={messages} sending={sending}
    sessionId="session-a" cb={cb} onRespondPermission={() => {}} />;
  const view = render(screenState());
  expect(await screen.findAllByRole("button", { name: "继续" })).toHaveLength(1);
  const child = row("retired-manual-child", "user", "CHECKPOINT_CONTROL", { status: "sent", _source: "server",
    _recoveryOfClientMessageId: source.id, _recoveryMode: "checkpoint", _automaticRecovery: false });
  const active = row("retired-running-tool", "tool", "", { toolName: "Bash", inputJson: { command: "echo resumed" },
    _completed: false, _source: "server", _clientMessageId: child.id });
  messages = [...original, child, active];
  sending = true;
  view.rerender(screenState());
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByText("发送失败")).toBeNull();
  expect(screen.queryByRole("button", { name: "继续" })).toBeNull();
  expect(screen.queryByText("CHECKPOINT_CONTROL")).toBeNull();
  messages = [...original, { ...child, status: "replied" }, { ...active, _completed: true, output: "done" },
    row("retired-success", "assistant", "继续后完成", { _source: "server", _clientMessageId: child.id })];
  sending = false;
  view.rerender(screenState());
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByText("发送失败")).toBeNull();
  expect(screen.queryByRole("button", { name: "继续" })).toBeNull();
  expect(JSON.stringify(messages.slice(0, original.length))).toBe(before);
  // A later failed human send is independent and must retain its own recovery action.
  const newest = row("new-independent-failure", "user", "新的失败目标", { status: "error" });
  messages = [...messages, newest];
  view.rerender(screenState());
  const action = await screen.findByRole("button", { name: "继续" });
  expect(screen.getAllByRole("button", { name: "继续" })).toHaveLength(1);
  fireEvent.click(action);
  expect(go).toHaveBeenCalledTimes(1);
  expect(go).toHaveBeenCalledWith(newest);
  expect(JSON.stringify(messages.slice(0, original.length))).toBe(before);
});

test("a refused checkpoint returns the original source; a real failed child owns one new Continue", async () => {
  const source = row("refused-user-source", "user", "原始目标", { status: "error", _source: "server" });
  const error = row("refused-source-error", "assistant", "", { _errorCode: "ENGINE_ERROR", _source: "server",
    _clientMessageId: source.id, _recoverySkippedNotice: "未从断点继续，原任务仍已保留。",
    _errorCardSnapshot: { disposition: "card", tone: "red", title: "原失败", message: "原任务未完成" } });
  let messages = [source, error];
  const go = vi.fn();
  const cb = { onContinueInterrupted: go,
    resolveInterruptedContinuation: (view: ChatMessage) => manualTaskContinuationSource(messages, view) };
  const screenState = () => <MessageList messages={messages} sending={false} sessionId="session-a"
    cb={cb} onRespondPermission={() => {}} />;
  const view = render(screenState());
  fireEvent.click(await screen.findByRole("button", { name: "继续" }));
  expect(go).toHaveBeenLastCalledWith(error);
  go.mockClear();
  const child = row("new-failed-child", "user", "CHECKPOINT_CONTROL", { status: "error", _source: "server",
    _recoveryOfClientMessageId: source.id, _recoveryMode: "checkpoint", _automaticRecovery: false });
  const terminal = row("new-child-error", "assistant", "", { _source: "server", _errorCode: "ENGINE_ERROR", _clientMessageId: child.id });
  messages = [source, error, child, terminal];
  view.rerender(screenState());
  const actions = await screen.findAllByRole("button", { name: "继续" });
  expect(actions).toHaveLength(1);
  expect(screen.queryByText("发送失败")).toBeNull();
  fireEvent.click(actions[0]);
  expect(go).toHaveBeenCalledTimes(1);
  expect(go).toHaveBeenCalledWith(terminal);
});

test.each(["committed", "uncommitted", "held"] as const)(
  "manual checkpoint preserves the paid partial answer through completion and reload (%s)",
  async (snapshot) => {
    const source = row("paid-source", "user", "完成报告，保留已执行步骤", { status: "error", _source: "server" });
    const saved = row("paid-saved-tool", "tool", "", { toolName: "Read", inputJson: { file_path: "saved-report.md" },
      output: "SAVED_REPORT_RESULT", _completed: true, _source: "server", _clientMessageId: source.id });
    const diagnostic = 'API Error: {"error":{"code":"MODEL_AUTHORITY_INVALID","status":403,"message":"PRIVATE_DIAGNOSTIC"}}';
    const error = row("paid-partial-error", "assistant", `SAVED_PAID_FIRST_PARAGRAPH\n\nSAVED_PAID_SECOND_PARAGRAPH\n\n${diagnostic}`, {
      _source: "server", _clientMessageId: source.id, _errorCode: "MODEL_AUTHORITY_EXPIRED",
      _turnTapeId: "paid-tape", _turnTapeComplete: true, _dispatchOutcome: "crashed",
      usage: { costCredits: "71", waived: false, inputTokens: 50, outputTokens: 100 },
      _errorHeldForRecovery: snapshot === "held" ? true : undefined,
      _errorCardSnapshot: snapshot === "committed"
        ? { disposition: "card", tone: "red", title: "原中断提示", message: "原任务未完成" }
        : undefined,
    });
    const original = [source, saved, error];
    const before = JSON.stringify(original);
    let messages = original;
    let sending = false;
    const cb = { onContinueInterrupted: vi.fn(),
      resolveInterruptedContinuation: (view: ChatMessage) => manualTaskContinuationSource(messages, view) };
    const screenState = () => <MessageList processDisclosure messages={messages} sending={sending}
      sessionId="session-a" cb={cb} onRespondPermission={() => {}} />;
    const view = render(screenState());
    expect(await screen.findByText("SAVED_PAID_FIRST_PARAGRAPH")).toBeVisible();

    const assertSavedBody = () => {
      expect(screen.getByText("SAVED_PAID_FIRST_PARAGRAPH")).toBeVisible();
      expect(screen.getByText("SAVED_PAID_SECOND_PARAGRAPH")).toBeVisible();
      expect(screen.queryByText(/PRIVATE_DIAGNOSTIC/)).toBeNull();
      expect(screen.queryByText("原中断提示")).toBeNull();
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.queryByRole("button", { name: "继续" })).toBeNull();
      expect(screen.queryByText("MANUAL_CHECKPOINT_CONTROL")).toBeNull();
      expect(JSON.stringify(messages.slice(0, original.length))).toBe(before);
    };
    const assertSavedUsage = () => {
      const answer = screen.getByText("SAVED_PAID_FIRST_PARAGRAPH").closest("[data-testid=assistant-row]");
      if (!answer) throw new Error("missing saved partial answer row");
      expect(within(answer as HTMLElement).getByLabelText("消耗 71 积分")).toHaveTextContent("71 积分");
      expect(screen.queryByLabelText("本轮已免单")).toBeNull();
    };
    const child = row("paid-manual-child", "user", "MANUAL_CHECKPOINT_CONTROL", { status: "sent", _source: "server",
      _recoveryOfClientMessageId: source.id, _recoveryMode: "checkpoint", _automaticRecovery: false });
    const active = row("paid-continuing-tool", "tool", "", { toolName: "Bash", inputJson: { command: "echo continue" },
      _source: "server", _clientMessageId: child.id, _completed: false });
    messages = [...original, child, active];
    sending = true;
    view.rerender(screenState());
    assertSavedBody();

    messages = [...original, { ...child, status: "replied" }, { ...active, _completed: true, output: "done" },
      row("paid-finished", "assistant", "CONTINUED_PAID_ANSWER", { _source: "server", _clientMessageId: child.id })];
    sending = false;
    view.rerender(screenState());
    expect(await screen.findByText("CONTINUED_PAID_ANSWER")).toBeVisible();
    assertSavedBody();
    assertSavedUsage();
    expect(
      screen.getByText("SAVED_PAID_FIRST_PARAGRAPH").compareDocumentPosition(screen.getByText("CONTINUED_PAID_ANSWER")) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.queryByText("没完成")).toBeNull();

    // A fresh component receives only the persisted rows, without a local held-card repair.
    view.unmount();
    messages = JSON.parse(JSON.stringify(messages)) as ChatMessage[];
    render(screenState());
    expect(await screen.findByText("CONTINUED_PAID_ANSWER")).toBeVisible();
    assertSavedBody();
    assertSavedUsage();
    expect(
      screen.getByText("SAVED_PAID_FIRST_PARAGRAPH").compareDocumentPosition(screen.getByText("CONTINUED_PAID_ANSWER")) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.queryByText("没完成")).toBeNull();
  },
);

test("a manually continued diagnostic-only error does not become a saved answer", async () => {
  const source = row("diagnostic-source", "user", "继续原任务", { status: "error", _source: "server" });
  const error = row("diagnostic-only-error", "assistant",
    'API Error: {"error":{"code":"MODEL_AUTHORITY_INVALID","status":403,"message":"PRIVATE_DIAGNOSTIC"}}', {
      _source: "server", _clientMessageId: source.id, _errorCode: "MODEL_AUTHORITY_EXPIRED",
      _errorCardSnapshot: { disposition: "card", tone: "red", title: "原中断提示", message: "原任务未完成" },
    });
  const child = row("diagnostic-manual-child", "user", "MANUAL_CHECKPOINT_CONTROL", { status: "replied", _source: "server",
    _recoveryOfClientMessageId: source.id, _recoveryMode: "checkpoint", _automaticRecovery: false });
  const messages = [source, error, child,
    row("diagnostic-finished", "assistant", "CONTINUED_WITHOUT_DIAGNOSTIC", { _source: "server", _clientMessageId: child.id })];
  const before = JSON.stringify(messages);
  renderList(messages);
  expect(await screen.findByText("CONTINUED_WITHOUT_DIAGNOSTIC")).toBeVisible();
  expect(screen.getAllByTestId("assistant-row")).toHaveLength(1);
  expect(screen.queryByText(/PRIVATE_DIAGNOSTIC|MODEL_AUTHORITY_INVALID/)).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(JSON.stringify(messages)).toBe(before);
});

test("OCV5-834: Codex 活动流无白卡外壳、旁白自然呈现且连续只读探索优雅微折叠", () => {
  const owner = { _clientMessageId: "u-codex" };
  renderList([
    row("u-codex", "user", "排查样式问题", { status: "replied", ts: 1_700_000_000_000 }),
    row("c-note", "assistant", "我先逐个核对相关样式与组件实现。", { ...owner, ts: 1_700_000_001_000 }),
    row("c-r1", "tool", "读取", { ...owner, toolName: "Read", inputJson: { file_path: "src/a.tsx" }, _completed: true }),
    row("c-r2", "tool", "读取", { ...owner, toolName: "Read", inputJson: { file_path: "src/b.tsx" }, _completed: true }),
    row("c-r3", "tool", "搜索", { ...owner, toolName: "Grep", inputJson: { pattern: "oc-codex-rail" }, _completed: true }),
    row("c-e1", "tool", "编辑", { ...owner, toolName: "Edit", inputJson: { file_path: "src/a.tsx", old_string: "a", new_string: "b" }, _completed: true }),
    row("c-ans", "assistant", "已按 Codex 极简流完成重构。", { ...owner, ts: 1_700_000_010_000 }),
  ]);
  fireEvent.click(screen.getByTestId("process-toggle"));
  const stages = screen.getByTestId("process-stages");
  expect(stages.className).not.toContain("oc-surface-card");
  expect(stages.className).toContain("oc-codex-rail");
  expect(within(stages).getByTestId("process-stage")).toHaveTextContent("我先逐个核对相关样式与组件实现。");
  expect(stages.querySelector(".oc-codex-commentary")).not.toBeNull();
  for (const toggle of screen.queryAllByTestId("process-detail-toggle")) fireEvent.click(toggle);
  expect(within(stages).getByTestId("process-explore-cluster")).toHaveTextContent("已探索 3 处文件与代码");
});

test("OCV5-868: 跨 tab/分页尚缺新轮 user 行时，前轮已落盘终答保持在正式回答位、不与新一轮运行中工具粘连进同一过程壳", async () => {
  renderList(
    [
      row("t1-read", "tool", "读取", {
        _source: "server",
        _clientMessageId: "u1-paged",
        _turnTapeId: "tape-1",
        _turnTapeOrdinal: 100,
        _turnTapeComplete: true,
        toolName: "Read",
        inputJson: { file_path: "src/lib/persist.ts" },
        _completed: true,
        ts: 1_700_000_001_000,
      }),
      row("t1-final", "assistant", "要我现在直接建单修复并合入个人版上线吗？", {
        _source: "server",
        _clientMessageId: "u1-paged",
        _turnTapeId: "tape-1",
        _turnTapeOrdinal: 173,
        _turnTapeComplete: true,
        ts: 1_700_000_005_000,
      }),
      row("t2-bash", "tool", "", {
        _clientMessageId: "u2-active",
        _turnOwnerId: "u2-active",
        toolName: "oc_bash",
        inputJson: { command: "npx vitest run" },
        ts: 1_700_000_020_000,
      }),
    ],
    { sending: true },
  );
  const answer = await screen.findByText("要我现在直接建单修复并合入个人版上线吗？");
  expect(answer).toBeVisible();
  // 前轮终答必须在顶层 assistant-row（而非被吞进当前活跃轮的 process-stages 中间叙述）
  expect(answer.closest('[data-testid="assistant-row"]')).not.toBeNull();
  expect(answer.closest('[data-testid="process-stages"]')).toBeNull();
  // 新一轮运行中工具必须位于前轮终答之后（独立活跃过程壳，不被 carry 吸到前轮终答上方）
  const activeStage = screen.getByTestId("process-step-live");
  expect(
    answer.compareDocumentPosition(activeStage) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
});

test("OCV5-1015: 崩溃前已继续跑工具的中间叙述在自动断点恢复期间留在过程时间轴内，不倒置、不露动作条", async () => {
  const user = row("m-t4", "user", "迁移远端反重力账号并验证", { status: "sent", _source: "server", ts: 1_700_000_000_000 });
  const t1 = row("t4-tool-1", "tool", "", {
    _source: "server",
    _clientMessageId: "m-t4",
    toolName: "mcp__openclaude-memory__oc_bash",
    inputJson: { command: "echo step3" },
    _completed: true,
    output: "ok",
    ts: 1_700_000_001_000,
  });
  const step3 = row("t4-s2", "assistant", "已完成第三步：OAuth 凭证已迁入。", {
    _source: "server",
    _clientMessageId: "m-t4",
    ts: 1_700_000_002_000,
  });
  const t2 = row("t4-tool-2", "tool", "", {
    _source: "server",
    _clientMessageId: "m-t4",
    toolName: "mcp__openclaude-memory__oc_bash",
    inputJson: { command: "echo step4-prep" },
    _completed: true,
    output: "ok",
    ts: 1_700_000_003_000,
  });
  // 网关把 503 upstream_failed 盖章在本轮最后一段叙述上，但其后同轮又跑了工具才崩溃
  const step4 = row("t4-s3", "assistant", "已完成第四步：远端节点已注册，接下来刷新通道并核验。", {
    _source: "server",
    _clientMessageId: "m-t4",
    _errorCode: "upstream_failed",
    _errorHeldForRecovery: true,
    usage: { costCredits: "88", traceId: "trace-t4-503" },
    ts: 1_700_000_004_000,
  });
  const t3AfterStep4 = row("t4-tool-3", "tool", "", {
    _source: "server",
    _clientMessageId: "m-t4",
    toolName: "mcp__openclaude-memory__oc_bash",
    inputJson: { command: "echo after-step4" },
    _completed: true,
    output: "ok",
    ts: 1_700_000_005_000,
  });
  const recoveryChild = row("m-rec-5", "user", "↻ 自动从断点继续", {
    status: "sent",
    _source: "server",
    _isAutoRetry: true,
    _automaticRecovery: true,
    _recoveryOfClientMessageId: "m-t4",
    ts: 1_700_000_006_000,
  });
  const t5Running = row("t5-tool-1", "tool", "", {
    _source: "server",
    _clientMessageId: "m-rec-5",
    toolName: "mcp__openclaude-memory__oc_bash",
    inputJson: { command: "echo verifying-node" },
    _completed: false,
    ts: 1_700_000_007_000,
  });

  const liveMessages = [user, t1, step3, t2, step4, t3AfterStep4, recoveryChild, t5Running];
  const cb = { onQuote: vi.fn(), onRegenerate: vi.fn() };
  const view = render(
    <MessageList
      processDisclosure
      messages={liveMessages}
      sending
      sessionId="webmx7qyp3aflbrmn"
      cb={cb}
      onRespondPermission={() => {}}
    />,
  );

  // 1) 自动恢复进行中：唯一过程壳、第四步留在过程内、且位于运行中工具之前（不倒置）、无错误卡/动作条
  expect(screen.getAllByTestId("process-disclosure")).toHaveLength(1);
  const shell = screen.getByTestId("process-disclosure");
  expect(shell).toHaveAttribute("data-process-active", "true");
  const step4Node = await screen.findByText(/已完成第四步：远端节点已注册/);
  expect(step4Node.closest("[data-testid=process-disclosure]")).toBe(shell);
  const liveGroup = within(shell).getAllByTestId("process-step-group").at(-1)!;
  expect(step4Node.compareDocumentPosition(liveGroup) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.queryByTestId("assistant-actions")).toBeNull();
  expect(screen.queryByTestId("assistant-meta")).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();

  // 2) 恢复轮输出终答收口后：第四步随前几步一同收进折叠过程，不悬在终答外
  const finalAnswer = row("t5-final", "assistant", "已完成断点后的排查与修复，节点探测全绿。", {
    _source: "server",
    _clientMessageId: "m-rec-5",
    ts: 1_700_000_020_000,
  });
  view.rerender(
    <MessageList
      processDisclosure
      messages={[
        { ...user, status: "replied" },
        t1,
        step3,
        t2,
        step4,
        t3AfterStep4,
        { ...recoveryChild, status: "replied" },
        { ...t5Running, _completed: true, output: "ok" },
        finalAnswer,
      ]}
      sending={false}
      sessionId="webmx7qyp3aflbrmn"
      cb={cb}
      onRespondPermission={() => {}}
    />,
  );

  expect(await screen.findByText(/已完成断点后的排查与修复/)).toBeVisible();
  expect(screen.getAllByTestId("process-disclosure")).toHaveLength(1);
  expect(screen.queryByText(/已完成第四步：远端节点已注册/)).toBeNull();
  // 展开过程后第四步可见，但作为过程步骤不带动作条或时间戳
  fireEvent.click(screen.getByTestId("process-toggle"));
  const card = screen.getByTestId("process-card");
  expect(within(card).getByText(/已完成第四步：远端节点已注册/)).toBeVisible();
  expect(within(card).queryByTestId("assistant-actions")).toBeNull();
  expect(within(card).queryByTestId("assistant-meta")).toBeNull();
});

test("OCV5-1015: 挂起部分回答后无同轮工具时，恢复子轮运行中工具留在其下方不倒置，且运行中不露动作条", async () => {
  const user = row("u-held-order", "user", "继续生成报告", { status: "sent", _source: "server", ts: 1_700_000_000_000 });
  const t1 = row("t-before", "tool", "", {
    _source: "server",
    _clientMessageId: user.id,
    toolName: "Read",
    inputJson: { file_path: "a.md" },
    _completed: true,
    output: "ok",
    ts: 1_700_000_001_000,
  });
  const partial = row("a-held-partial", "assistant", "已先整理出前半部分结论。", {
    _source: "server",
    _clientMessageId: user.id,
    _errorCode: "upstream_failed",
    _errorHeldForRecovery: true,
    usage: { costCredits: "33", traceId: "trace-held-order" },
    ts: 1_700_000_002_000,
  });
  const child = row("u-held-child", "user", "↻ 自动从断点继续", {
    status: "sent",
    _source: "server",
    _isAutoRetry: true,
    _automaticRecovery: true,
    _recoveryOfClientMessageId: user.id,
    ts: 1_700_000_003_000,
  });
  const t2 = row("t-child-running", "tool", "", {
    _source: "server",
    _clientMessageId: child.id,
    toolName: "Bash",
    inputJson: { command: "echo continuing" },
    _completed: false,
    ts: 1_700_000_004_000,
  });

  render(
    <MessageList
      processDisclosure
      messages={[user, t1, partial, child, t2]}
      sending
      sessionId="session-held-order"
      cb={{ onQuote: vi.fn(), onRegenerate: vi.fn() }}
      onRespondPermission={() => {}}
    />,
  );

  const partialNode = await screen.findByText("已先整理出前半部分结论。");
  const shells = screen.getAllByTestId("process-disclosure");
  const activeShell = shells.find((node) => node.getAttribute("data-process-active") === "true");
  if (!activeShell) throw new Error("missing active recovery process shell");
  expect(partialNode.compareDocumentPosition(activeShell) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.queryByTestId("assistant-actions")).toBeNull();
});

test("OCV5-1015: 非挂起错误后恢复子轮已开始跑工具时，旧错误行直接折叠进过程不再悬在底部", async () => {
  const user = row("u-rec-tool", "user", "排查故障", { status: "sent", _source: "server", ts: 1_700_000_000_000 });
  const t1 = row("t-rec-1", "tool", "", {
    _source: "server",
    _clientMessageId: user.id,
    toolName: "Bash",
    inputJson: { command: "echo probe" },
    _completed: true,
    output: "ok",
    ts: 1_700_000_001_000,
  });
  const errRow = row("a-rec-err", "assistant", "正在切到备用节点排查。", {
    _source: "server",
    _clientMessageId: user.id,
    _errorCode: "upstream_failed",
    _errorCardSnapshot: {
      disposition: "card",
      tone: "red",
      title: "请求出错了",
      message: "上游连接中断",
    },
    ts: 1_700_000_002_000,
  });
  const child = row("u-rec-child", "user", "↻ 自动从断点继续", {
    status: "sent",
    _source: "server",
    _isAutoRetry: true,
    _automaticRecovery: true,
    _recoveryOfClientMessageId: user.id,
    ts: 1_700_000_003_000,
  });
  const t2 = row("t-rec-2", "tool", "", {
    _source: "server",
    _clientMessageId: child.id,
    toolName: "Bash",
    inputJson: { command: "echo recover" },
    _completed: false,
    ts: 1_700_000_004_000,
  });

  render(
    <MessageList
      processDisclosure
      messages={[user, t1, errRow, child, t2]}
      sending
      sessionId="session-rec-tool"
      cb={{ onQuote: vi.fn(), onRegenerate: vi.fn() }}
      onRespondPermission={() => {}}
    />,
  );

  const shell = screen.getByTestId("process-disclosure");
  const errText = await screen.findByText("正在切到备用节点排查。");
  expect(errText.closest("[data-testid=process-disclosure]")).toBe(shell);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByTestId("assistant-actions")).toBeNull();
});

describe("响应过程 · 叠光状态与步骤图标", () => {
  function expectPrism(svg: Element | null) {
    expect(svg).toHaveClass("oc-process-prism");
    expect(svg).toHaveAttribute("width", "16");
    expect(svg).toHaveAttribute("height", "16");
    expect(svg).toHaveAttribute("aria-hidden", "true");
    expect(svg).toHaveAttribute("stroke", "none");
    expect(svg?.querySelector("image, use")).toBeNull();
    // jsdom 29 misses attribute prefixes ending in "(". Check the paint syntax on the DOM value.
    const shapes = svg!.querySelectorAll("[fill]");
    expect(shapes.length).toBeGreaterThan(0);
    for (const shape of shapes) {
      const fill = shape.getAttribute("fill")!;
      expect(fill).toMatch(/^(?:var\(--oc-prism-[a-z-]+\)|url\(#[^)]+\))$/);
      if (!fill.startsWith("url(")) continue;
      const id = fill.slice(5, -1);
      const gradient = svg!.querySelector(`linearGradient[id="${id}"]`);
      expect(gradient?.querySelectorAll("stop")).toHaveLength(2);
      expect(svg!.ownerDocument.getElementById(id)).toBe(gradient);
    }
  }

  function expectStepPaint(svg: Element | null) {
    const kind = svg?.getAttribute("data-solar-step");
    if (["thinking", "command", "tool", "read", "edit"].includes(kind ?? "")) {
      expectPrism(svg);
    } else {
      expect(svg).not.toHaveClass("oc-process-prism");
      expect(svg).toHaveAttribute("stroke", "currentColor");
    }
  }

  test("运行和完成为内嵌双色图标；停止和失败保留结局提示", () => {
    const expectFineLineShellSvg = (svg: Element | null, state: string) => {
      expect(svg).not.toBeNull();
      expect(svg?.getAttribute("fill")).toBe("none");
      expect(svg?.getAttribute("stroke")).toBe("currentColor");
      expect(svg?.getAttribute("class") ?? "").toContain("oc-shell-solar-icon");
      expect(svg?.getAttribute("class") ?? "").toContain(`oc-shell-solar-${state}`);
      expect(svg?.querySelector('[opacity="0.5"]')).toBeNull();
      expect(svg?.querySelector('[fill="currentColor"]')).toBeNull();
      expect(svg?.innerHTML ?? "").not.toMatch(/#[0-9a-f]{3,6}/i);
    };

    // 1) 运行态：双折标志与自身的渐变定义
    renderList(
      [
        row("u-run", "user", "运行中任务", { status: "sent" }),
        row("t-run", "tool", "终端", {
          _clientMessageId: "u-run",
          toolName: "Bash",
          inputJson: { command: "pnpm test" },
          _completed: false,
        }),
      ],
      { sending: true },
    );
    const liveGlyph = screen.getByTestId("process-glyph-live");
    const liveSvg = liveGlyph.querySelector('svg[data-solar-shell="running"]');
    expect(liveSvg).not.toBeNull();
    expectPrism(liveSvg);
    expect(liveSvg?.getAttribute("class") ?? "").toContain("oc-shell-solar-icon");
    expect(liveSvg?.getAttribute("class") ?? "").toContain("oc-shell-solar-running");
    expect(liveSvg?.querySelectorAll("linearGradient")).toHaveLength(2);
    expect(liveSvg?.querySelectorAll("path")).toHaveLength(3);
    expect(liveSvg?.innerHTML ?? "").not.toMatch(/#[0-9a-f]{3,6}/i);
    cleanup();

    // 2) 完成态 done
    renderList([
      row("u-done", "user", "完成任务", { status: "replied" }),
      row("t-done", "tool", "读取", {
        _clientMessageId: "u-done",
        toolName: "Read",
        inputJson: { file_path: "src/app.ts" },
        _completed: true,
        output: "ok",
      }),
      row("a-done", "assistant", "已完成", { _clientMessageId: "u-done" }),
    ]);
    const doneGlyph = screen.getByTestId("process-glyph-done");
    expect(doneGlyph).toHaveAttribute("data-outcome", "done");
    const doneSvg = doneGlyph.querySelector('svg[data-solar-shell="done"]');
    expectPrism(doneSvg);
    expect(doneSvg).toHaveClass("oc-shell-solar-done");
    expect(doneSvg?.querySelector("circle")).not.toBeNull();
    expect(doneSvg?.querySelector("path[stroke]")).not.toBeNull();
    cleanup();

    // 3) 停止态 stopped
    renderList([
      row("u-stop", "user", "停止任务", { status: "replied" }),
      row("t-stop", "tool", "终端", {
        _clientMessageId: "u-stop",
        toolName: "Bash",
        inputJson: { command: "echo hi" },
        _completed: true,
        output: "hi",
      }),
      row("a-stop", "assistant", "已停止", {
        _clientMessageId: "u-stop",
        _errorCode: "USER_CANCELLED",
        _errorDetail: "本轮已由用户停止。",
      }),
    ]);
    const stoppedGlyph = screen.getByTestId("process-glyph-done");
    expect(stoppedGlyph).toHaveAttribute("data-outcome", "stopped");
    expectFineLineShellSvg(stoppedGlyph.querySelector('svg[data-solar-shell="stopped"]'), "stopped");
    cleanup();

    // 4) 失败态 failed
    renderList([
      row("u-fail", "user", "失败任务", { status: "replied" }),
      row("t-fail", "tool", "终端", {
        _clientMessageId: "u-fail",
        toolName: "Bash",
        inputJson: { command: "exit 1" },
        _completed: true,
        output: "err",
      }),
      row("a-fail", "assistant", "出错了", {
        _clientMessageId: "u-fail",
        _errorCode: "engine_error",
        _errorDetail: "boom",
      }),
    ]);
    const failedGlyph = screen.getByTestId("process-glyph-done");
    expect(failedGlyph).toHaveAttribute("data-outcome", "failed");
    expectFineLineShellSvg(failedGlyph.querySelector('svg[data-solar-shell="failed"]'), "failed");
  });

  test("展开后步骤行、探索聚簇、准备工作行按语义渲染图标", () => {
    renderList([
      row("u-steps", "user", "帮我重构并验证", { status: "replied" }),
      row("think-1", "thinking", "先盘点结构", { _clientMessageId: "u-steps" }),
      // 连续 3 条已完成只读探索触发 explore cluster
      row("r1", "tool", "读取", {
        _clientMessageId: "u-steps",
        toolName: "Read",
        inputJson: { file_path: "src/a.ts" },
        _completed: true,
        output: "a",
      }),
      row("r2", "tool", "读取", {
        _clientMessageId: "u-steps",
        toolName: "Read",
        inputJson: { file_path: "src/b.ts" },
        _completed: true,
        output: "b",
      }),
      row("g1", "tool", "搜索", {
        _clientMessageId: "u-steps",
        toolName: "Grep",
        inputJson: { pattern: "Solar" },
        _completed: true,
        output: "hit",
      }),
      row("e1", "tool", "编辑", {
        _clientMessageId: "u-steps",
        toolName: "Edit",
        inputJson: { file_path: "src/a.ts" },
        _completed: true,
        output: "ok",
      }),
      row("b1", "tool", "终端", {
        _clientMessageId: "u-steps",
        toolName: "Bash",
        inputJson: { command: "pnpm vitest run" },
        _completed: true,
        output: "pass",
      }),
      row("w1", "tool", "网页", {
        _clientMessageId: "u-steps",
        toolName: "WebSearch",
        inputJson: { query: "solar icons" },
        _completed: true,
        output: "ok",
      }),
      row("m1", "tool", "图片", {
        _clientMessageId: "u-steps",
        toolName: "codex:imageGeneration",
        inputJson: { type: "imageGeneration", prompt: "icon" },
        _completed: true,
        output: "ok",
      }),
      row("prep1", "tool", "查找工具", {
        _clientMessageId: "u-steps",
        toolName: "SearchExtraTools",
        inputJson: { query: "task" },
        _completed: true,
        output: "ok",
      }),
      row("ans-steps", "assistant", "已完成升级", { _clientMessageId: "u-steps" }),
    ]);

    fireEvent.click(screen.getByTestId("process-toggle"));

    // 探索聚簇使用 search 细线图标
    const cluster = screen.getByTestId("process-explore-cluster");
    const clusterNode = within(cluster).getByTestId("process-step-node");
    expect(clusterNode).toHaveAttribute("data-solar-step", "search");
    expect(clusterNode).toHaveAttribute("data-tone", "idle");
    expect(clusterNode.querySelector('svg[data-solar-step="search"].oc-step-solar-search')).not.toBeNull();

    // 准备工作折叠使用 tool 模块图标
    const prep = screen.getByTestId("process-prep");
    const prepNode = within(prep).getByTestId("process-step-node");
    expect(prepNode).toHaveAttribute("data-solar-step", "tool");
    expect(prepNode.querySelector('svg[data-solar-step="tool"].oc-step-solar-tool')).not.toBeNull();

    // 各类步骤节点具备对应语义 data-solar-step，不依赖外部图像或硬编码色
    const stepNodes = screen.getAllByTestId("process-step-node");
    const stepKinds = stepNodes.map((node) => node.getAttribute("data-solar-step"));
    expect(stepKinds).toContain("thinking");
    expect(stepKinds).toContain("edit");
    expect(stepKinds).toContain("command");
    expect(stepKinds).toContain("web");
    expect(stepKinds).toContain("media");
    expect(stepKinds).toContain("search");
    expect(stepKinds).toContain("tool");

    for (const node of stepNodes) {
      const svg = node.querySelector("svg[data-solar-step]");
      expect(svg).not.toBeNull();
      expect(svg?.getAttribute("fill")).toBe("none");
      expectStepPaint(svg);
      expect(svg?.getAttribute("class") ?? "").not.toMatch(/\boc-solar-/);
      expect(svg?.querySelector('[opacity="0.5"]')).toBeNull();
      expect(svg?.querySelector('[fill="currentColor"]')).toBeNull();
      expect(svg?.innerHTML ?? "").not.toMatch(/#[0-9a-f]{3,6}/i);
    }
  });

  test("等待尾行（等待模型响应 → thinking，蜂群等待 → swarm）渲染带 live 动效的语义图标", () => {
    const T0 = 1_700_000_100_000;
    const u = row("u-wait", "user", "执行并汇总", { status: "sent", ts: T0 - 30_000 });
    const mid = row("m-wait", "assistant", "正在核对", { _clientMessageId: u.id, ts: T0 - 10_000 });
    const doneBash = row("t-wait-done", "tool", "终端", {
      _clientMessageId: u.id,
      toolName: "Bash",
      inputJson: { command: "echo ok" },
      _completed: true,
      output: "ok",
      ts: T0 - 20_000,
      completedAt: T0 - 15_000,
    });
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    try {
      // 1) 等待模型响应 -> thinking + tone="live"
      renderList([u, doneBash, mid], {
        sending: true,
        turnActivity: { startedAt: T0 - 30_000, lastFrameAt: T0 - 5_000, agentName: "助手" },
      });
      const waitTail = screen.getByTestId("process-live-tail");
      const waitNode = within(waitTail).getByTestId("process-step-node");
      expect(waitNode).toHaveAttribute("data-tone", "live");
      expect(waitNode).toHaveAttribute("data-solar-step", "thinking");
      expect(waitNode.className).toContain("oc-codex-icon-live");
      const thinkSvg = waitNode.querySelector('svg[data-solar-step="thinking"].oc-step-solar-thinking');
      expect(thinkSvg).not.toBeNull();
      expect(thinkSvg?.getAttribute("fill")).toBe("none");
      expectPrism(thinkSvg);
      expect(thinkSvg?.querySelector('[opacity="0.5"]')).toBeNull();
      cleanup();

      // 2) 蜂群等待 -> swarm + tone="live"
      const swarmBoardSnapshot: SwarmSnapshot = {
        swarmId: "sw-solar",
        title: "Solar 升级",
        phase: "running",
        revision: 2,
        updatedAt: T0,
        members: [
          { name: "coordinator", role: "coordinator", status: "waiting", waitingOnBoard: true, stepCount: 1, unreadCount: 0 },
          { name: "author", role: "worker", status: "working", waitingOnBoard: false, stepCount: 2, unreadCount: 0 },
        ],
        channels: [],
        posts: [],
        totalPosts: 0,
      };
      const boardRow = liveUnitToMessage({
        id: "sw-board",
        blockId: "agy-swarm-solar",
        clientMessageId: u.id,
        kind: "tool",
        toolName: "SwarmBoard",
        inputJson: { snapshot: swarmBoardSnapshot },
        open: true,
        seqFirst: 1,
        seqLast: 5,
        recordIdFirst: "r1",
        recordIdLast: "r5",
      });
      const swarmWaitTool = row("sw-wait", "tool", "", {
        _clientMessageId: u.id,
        toolName: "SwarmWait",
        _completed: true,
        ts: T0 - 12_000,
        completedAt: T0 - 10_000,
      });
      renderList([u, boardRow, swarmWaitTool], {
        sending: true,
        turnActivity: { startedAt: T0 - 30_000, lastFrameAt: T0, agentName: "助手" },
      });
      const swarmTail = screen.getByTestId("process-live-tail");
      const swarmNode = within(swarmTail).getByTestId("process-step-node");
      expect(swarmNode).toHaveAttribute("data-tone", "live");
      expect(swarmNode).toHaveAttribute("data-solar-step", "swarm");
      expect(swarmNode.className).toContain("oc-codex-icon-live");
      const swarmSvg = swarmNode.querySelector('svg[data-solar-step="swarm"].oc-step-solar-swarm');
      expect(swarmSvg).not.toBeNull();
      expect(swarmSvg?.getAttribute("fill")).toBe("none");
      expect(swarmSvg?.getAttribute("stroke")).toBe("currentColor");
      expect(swarmSvg?.querySelectorAll("circle")).toHaveLength(4);
      expect(swarmSvg?.querySelector('[opacity="0.5"]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  test("18 类 ProcessSolarIcon：叠光与细线图标按类型分流，渐变 ID 不冲突", () => {
    const ALL_STEP_KINDS: readonly ProcessSolarIconName[] = [
      "tool",
      "thinking",
      "swarm",
      "command",
      "read",
      "edit",
      "search",
      "web",
      "plan",
      "goal",
      "subtask",
      "question",
      "permission",
      "warning",
      "media",
      "memory",
      "plugin",
      "skill",
    ];
    const { container } = render(
      <div>
        {ALL_STEP_KINDS.map((kind) => (
          <ProcessSolarIcon key={kind} name={kind} />
        ))}
      </div>,
    );
    const svgs = container.querySelectorAll("svg[data-solar-step]");
    expect(svgs).toHaveLength(18);
    for (const kind of ALL_STEP_KINDS) {
      const svg = container.querySelector(`svg[data-solar-step="${kind}"]`);
      expect(svg).not.toBeNull();
      expect(svg?.getAttribute("fill")).toBe("none");
      expectStepPaint(svg);
      expect(svg?.getAttribute("stroke-width")).toBe("1.55");
      expect(svg?.getAttribute("class") ?? "").toContain(`oc-step-solar-${kind}`);
      expect(svg?.getAttribute("class") ?? "").not.toMatch(/\boc-solar-/);
      expect(svg?.querySelector('[opacity="0.5"]')).toBeNull();
      expect(svg?.querySelector('[fill="currentColor"]')).toBeNull();
      expect(svg?.innerHTML ?? "").not.toMatch(/#[0-9a-f]{3,6}/i);
    }
  });

  test("resolveToolSolarKind 覆盖所有 18 类工具与 CLI 的精准映射", () => {
    expect(resolveToolSolarKind("Bash", { command: "git status" })).toBe("command");
    expect(resolveToolSolarKind("Read", { file_path: "src/a.ts" })).toBe("read");
    expect(resolveToolSolarKind("Edit", { file_path: "src/a.ts" })).toBe("edit");
    expect(resolveToolSolarKind("Write", { file_path: "src/b.ts" })).toBe("edit");
    expect(resolveToolSolarKind("Grep", { pattern: "foo" })).toBe("search");
    expect(resolveToolSolarKind("Glob", { pattern: "*.ts" })).toBe("search");
    expect(resolveToolSolarKind("WebFetch", { url: "https://example.com" })).toBe("web");
    expect(resolveToolSolarKind("Bash", { command: "oc-browser open https://example.com" })).toBe("web");
    expect(resolveToolSolarKind("TodoWrite", {})).toBe("plan");
    expect(resolveToolSolarKind("Bash", { command: "oc-task list" })).toBe("plan");
    expect(resolveToolSolarKind("GoalUpdate", {}, "更新目标")).toBe("goal");
    expect(resolveToolSolarKind("Task", {})).toBe("subtask");
    expect(resolveToolSolarKind("delegate_task", {})).toBe("subtask");
    expect(resolveToolSolarKind("AskUserQuestion", {})).toBe("question");
    expect(resolveToolSolarKind("mcp__openclaude-memory__present_task_approval", {})).toBe("permission");
    expect(resolveToolSolarKind("SwarmManage", {})).toBe("swarm");
    expect(resolveToolSolarKind("Bash", { command: "oc-minimax image -p cat" })).toBe("media");
    expect(resolveToolSolarKind("Bash", { command: "oc-poster gen" })).toBe("media");
    expect(resolveToolSolarKind("Bash", { command: "oc-memory core-search foo" })).toBe("memory");
    expect(resolveToolSolarKind("Write", { file_path: "/home/agent/.openclaude/user.md" }, "记忆更新")).toBe("memory");
    expect(resolveToolSolarKind("Bash", { command: "oc-plugin list" })).toBe("plugin");
    expect(resolveToolSolarKind("use_tool", {})).toBe("plugin");
    expect(resolveToolSolarKind("mcp__custom-server__ping", {})).toBe("plugin");
    expect(resolveToolSolarKind("Skill", {})).toBe("skill");
    expect(resolveToolSolarKind("Bash", { command: "oc-skill train" })).toBe("skill");
    expect(resolveToolSolarKind("UnknownCustomOp", {})).toBe("tool");
  });
});

test("OCV5-1101: 运行中含沙盒预览的中间回复留在折叠壳外时，后续工具仍在运行期间不提前露出结尾动作条", () => {
  const user = row("u-deliverable-live", "user", "帮我整理一份可视化方案并继续跑完分析", {
    status: "sent",
    _source: "server",
    ts: 1_700_000_000_000,
  });
  const previewReply = row(
    "a-deliverable-live",
    "assistant",
    "已先生成初版交互视图：\n\n```htmlpreview\n<div>初步方案</div>\n```",
    {
      _source: "server",
      _clientMessageId: user.id,
      ts: 1_700_000_001_000,
    },
  );
  const runningTool = row("t-after-deliverable", "tool", "", {
    _source: "server",
    _clientMessageId: user.id,
    toolName: "Bash",
    inputJson: { command: "python3 analyze.py" },
    _completed: false,
    ts: 1_700_000_002_000,
  });

  const view = render(
    <MessageList
      processDisclosure
      messages={[user, previewReply, runningTool]}
      sending
      sessionId="session-ocv5-1101"
      cb={{ onQuote: vi.fn(), onRegenerate: vi.fn() }}
      onRespondPermission={() => {}}
    />,
  );

  // 1) 运行中：带 htmlpreview 的回复留在过程壳外可见，下方过程壳处于活跃状态，但绝不提前露出结尾动作条
  expect(screen.getByText(/已先生成初版交互视图/)).toBeInTheDocument();
  expect(screen.getByTestId("process-disclosure")).toHaveAttribute("data-process-active", "true");
  expect(screen.queryByTestId("assistant-actions")).toBeNull();
  expect(screen.queryByTestId("assistant-meta")).toBeNull();

  // 2) 本轮收口后（无论后面是否再输出最终答复）：结尾动作条仅落在真正的终答上
  const finalReply = row("a-deliverable-final", "assistant", "全部统计已跑完，结论如下。", {
    _source: "server",
    _clientMessageId: user.id,
    ts: 1_700_000_005_000,
  });
  view.rerender(
    <MessageList
      processDisclosure
      messages={[
        { ...user, status: "replied" },
        previewReply,
        { ...runningTool, _completed: true, output: "done" },
        finalReply,
      ]}
      sending={false}
      sessionId="session-ocv5-1101"
      cb={{ onQuote: vi.fn(), onRegenerate: vi.fn() }}
      onRespondPermission={() => {}}
    />,
  );

  const bars = screen.getAllByTestId("assistant-actions");
  expect(bars).toHaveLength(1);
  expect(screen.getByText(/全部统计已跑完/)).toBeInTheDocument();
});

describe("OCV5-1170 无后续 assistant 的崩溃/中断回合不误显绿勾「完成」", () => {
  function runtimeRow(
    id: string,
    role: ChatMessage["role"],
    text: string,
    extra: Partial<ChatMessage>,
    runtimeFields: Record<string, unknown> = {},
  ): ChatMessage {
    return Object.assign(row(id, role, text, extra), runtimeFields);
  }

  test("长回合分页仅命中尾部思考/工具且 status/dispatchOutcome 为 crashed 时显示「没完成」而非绿勾", () => {
    renderList([
      runtimeRow(
        "th-1220",
        "thinking",
        "继续排查最后一处边界",
        { _source: "server", _clientMessageId: "u-long", _dispatchOutcome: "crashed", ts: 1_700_000_100_000 },
        { status: "crashed" },
      ),
      runtimeRow(
        "tool-1319",
        "tool",
        "终端",
        {
          _source: "server",
          _clientMessageId: "u-long",
          _dispatchOutcome: "crashed",
          toolName: "Bash",
          inputJson: { command: "pnpm test" },
          _completed: false,
          output: "partial output",
          ts: 1_700_000_200_000,
        },
        { status: "crashed" },
      ),
    ]);

    const shell = screen.getByTestId("process-disclosure");
    expect(within(shell).getByTestId("process-glyph-done")).toHaveAttribute("data-outcome", "failed");
    expect(within(shell).getByTestId("process-title")).toHaveTextContent(/^没完成 · 运行了 1 条命令$/);
    expect(within(shell).getByTestId("process-title").textContent ?? "").not.toMatch(/^完成/);
  });

  test("无后续 assistant 但尾部工具为 stopped / interrupted 或携带停止错误码时显示「已停止」", () => {
    renderList([
      row("u-stop", "user", "跑全量检查", { status: "replied", ts: 1_700_000_000_000 }),
      runtimeRow(
        "tool-stop-1",
        "tool",
        "终端",
        {
          _source: "server",
          _clientMessageId: "u-stop",
          _dispatchOutcome: "interrupted",
          toolName: "Bash",
          inputJson: { command: "npm run check" },
          _completed: false,
          output: "",
          ts: 1_700_000_010_000,
        },
        { status: "interrupted" },
      ),
    ]);

    const shell = screen.getByTestId("process-disclosure");
    expect(within(shell).getByTestId("process-glyph-done")).toHaveAttribute("data-outcome", "stopped");
    expect(within(shell).getByTestId("process-title")).toHaveTextContent(/^已停止 · 运行了 1 条命令$/);
    expect(within(shell).getByTestId("process-title").textContent ?? "").not.toMatch(/完成/);
  });

  test("in-flight 运行中回合与含普通工具未命中的正常完成回合均零回归", () => {
    // 1) 正在流式运行中的回合保持 live 运行态
    renderList(
      [
        row("u-live", "user", "执行检查", { status: "sent", ts: 1_700_000_000_000 }),
        row("tool-live", "tool", "终端", {
          _clientMessageId: "u-live",
          toolName: "Bash",
          inputJson: { command: "rg pattern" },
          _completed: false,
          output: "",
          ts: 1_700_000_001_000,
        }),
      ],
      { sending: true },
    );
    expect(screen.getByTestId("process-glyph-live")).toBeInTheDocument();
    expect(screen.queryByTestId("process-glyph-done")).toBeNull();
    cleanup();

    // 2) 正常完成回合（即使组内单步工具 error: true 未命中、且无后续 assistant）仍显示绿勾「完成」
    renderList([
      row("u-ok", "user", "搜一下配置", { status: "replied", ts: 1_700_000_000_000 }),
      runtimeRow(
        "tool-miss",
        "tool",
        "读取",
        {
          _source: "server",
          _clientMessageId: "u-ok",
          _dispatchOutcome: "completed",
          toolName: "Read",
          inputJson: { file_path: "/w/missing.json" },
          _completed: true,
          error: true,
          output: "File does not exist.",
          ts: 1_700_000_002_000,
        },
        { status: "completed" },
      ),
    ]);
    expect(screen.getByTestId("process-glyph-done")).toHaveAttribute("data-outcome", "done");
    expect(screen.getByTestId("process-title")).toHaveTextContent(/^完成 · 读了 1 个文件$/);
  });

  test("turnOutcome 覆盖空 following 下各类组内终态字段（status / _errorCode / errorCode）与 ccb-tn-* 隔离", () => {
    for (const status of ["crashed", "error", "failed"] as const) {
      expect(
        turnOutcome([], undefined, [runtimeRow("t", "tool", "cmd", {}, { status })]),
      ).toBe("failed");
    }
    for (const status of ["stopped", "interrupted"] as const) {
      expect(
        turnOutcome([], undefined, [runtimeRow("t", "tool", "cmd", {}, { status })]),
      ).toBe("stopped");
    }
    expect(
      turnOutcome([], undefined, [row("t", "tool", "cmd", { _errorCode: "ENGINE_ERROR" })]),
    ).toBe("failed");
    expect(
      turnOutcome([], undefined, [runtimeRow("t", "tool", "cmd", {}, { errorCode: "USER_CANCELLED" })]),
    ).toBe("stopped");
    expect(
      turnOutcome([], undefined, [runtimeRow("t", "tool", "cmd", {}, { errorCode: "RUNNER_CRASHED" })]),
    ).toBe("failed");
    // ccb-tn-* 前轮无 assistant 的工具完成组不被后轮错误连坐
    expect(
      turnOutcome(
        [row("err-next", "assistant", "下一轮失败", { _clientMessageId: "ccb-tn-next", _errorCode: "ENGINE_ERROR" })],
        undefined,
        [runtimeRow("t-prev", "tool", "cmd", { _clientMessageId: "ccb-tn-prev" }, { status: "completed" })],
      ),
    ).toBe("done");
  });
});

describe("OCV5-1185 P0-4B: TurnAggregate 终态收敛（早段工具后崩溃绝不误标「完成」）", () => {
  test("早段工具执行后跟终态崩溃状态行或延迟空定位行时，过程外壳标为 failed（没完成）而非绿色完成勾", () => {
    // 1) assistant 崩溃行之后紧跟 _payloadDeferred 空定位行与无错误码 _turnStatusRecord 行
    expect(
      turnOutcome([
        row("err-crash", "assistant", "子进程异常退出", {
          _clientMessageId: "u-crash",
          _errorCode: "runner_crashed",
        }),
        row("deferred-loc", "assistant", "", {
          _clientMessageId: "u-crash",
          _payloadDeferred: true,
        }),
        row("status-end", "assistant", "本轮结束", {
          _clientMessageId: "u-crash",
          _turnStatusRecord: true,
        }),
      ]),
    ).toBe("failed");

    // 2) system dispatch-terminal 丢失/崩溃帧
    expect(
      turnOutcome([
        row("turn-status:u-lost", "system", "", {
          _clientMessageId: "u-lost",
          _turnStatusRecord: true,
          _dispatchTerminal: true,
          _dispatchLost: true,
          _errorCode: "dispatch_lost",
        }),
      ]),
    ).toBe("failed");

    // 3) 完整渲染 MessageList：早段工具完成后跟终态错误 + 延迟定位行，折叠头必须显示「没完成」
    renderList([
      row("u-mid-crash", "user", "批量重构脚本", { status: "error", ts: 1_700_000_000_000 }),
      row("t-early", "tool", "终端", {
        _clientMessageId: "u-mid-crash",
        toolName: "Bash",
        inputJson: { command: "echo step-1" },
        _completed: true,
        output: "step-1",
        ts: 1_700_000_001_000,
      }),
      row("err-tail", "assistant", "任务执行失败", {
        _clientMessageId: "u-mid-crash",
        _errorCode: "engine_error",
        ts: 1_700_000_003_000,
      }),
      row("deferred-tail", "assistant", "", {
        _clientMessageId: "u-mid-crash",
        _payloadDeferred: true,
        ts: 1_700_000_004_000,
      }),
    ]);

    expect(screen.getByTestId("process-glyph-done")).toHaveAttribute("data-outcome", "failed");
    expect(screen.getByTestId("process-title")).toHaveTextContent(/没完成/);
  });
});

describe("Phase-A records_unpublished 同步态轻量提示", () => {
  test("本轮已结束但仍处于 _recordsPending/records_unpublished 时，摘要显示正在同步完整过程并保留用时与积分，Phase-B 到达后恢复完整步骤统计", () => {
    const t0 = 1_700_000_000_000;
    const baseMessages = [
      row("u-phase-a", "user", "帮我排查线上慢查询", { status: "replied", ts: t0 }),
      row("bash-partial", "tool", "终端", {
        _clientMessageId: "u-phase-a",
        toolName: "Bash",
        inputJson: { command: "echo partial" },
        _completed: true,
        output: "ok",
        ts: t0 + 10_000,
      }),
    ];
    const phaseAAnswer = row("srv-t20-s3", "assistant", "最终结论：已修复。", {
      _clientMessageId: "u-phase-a",
      _source: "server",
      _displayDegraded: true,
      _displayDegradeReason: "records_unpublished",
      _recordsPending: true,
      ts: t0 + 125_000,
      usage: { costCredits: "492" },
    });

    const view = renderList([...baseMessages, phaseAAnswer]);
    expect(screen.getByTestId("process-glyph-done")).toHaveAttribute("data-outcome", "done");
    expect(screen.getByTestId("process-meta")).toHaveTextContent("已工作 2 分 05 秒");
    expect(screen.getByTestId("process-title")).toHaveTextContent("完成 · 正在同步完整过程");
    expect(screen.getByTestId("process-title")).not.toHaveTextContent("运行了 1 条命令");
    expect(screen.getByTestId("process-round-credits")).toHaveTextContent("本轮 492 积分");
    expect(screen.getByText("最终结论：已修复。")).toBeInTheDocument();

    // Phase-B 精确记录到达后（无 _recordsPending / records_unpublished），恢复完整步骤统计
    const phaseBAnswer = row("srv-t20-s3", "assistant", "最终结论：已修复。", {
      _clientMessageId: "u-phase-a",
      _source: "server",
      _timelineRecord: true,
      ts: t0 + 125_000,
      usage: { costCredits: "492" },
    });
    view.rerender(
      <MessageList
        processDisclosure
        messages={[...baseMessages, phaseBAnswer]}
        sending={false}
        sessionId="session-a"
        cb={{}}
        onRespondPermission={() => {}}
      />,
    );
    expect(screen.getByTestId("process-title")).toHaveTextContent("完成 · 运行了 1 条命令");
    expect(screen.getByTestId("process-title")).not.toHaveTextContent("正在同步完整过程");
    expect(screen.getByTestId("process-round-credits")).toHaveTextContent("本轮 492 积分");
  });
});
