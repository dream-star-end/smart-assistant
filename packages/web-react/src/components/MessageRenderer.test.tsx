import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createSession, type ChatMessage } from "../lib/chat/model";
import type { OutboundMessageWire } from "../lib/chat/frames";
import { applyOutboundMessage } from "../lib/chat/reducer";
import { applyServerIncremental } from "../lib/persist";
import { messageSignature } from "../lib/chat/render";
import { manualTaskContinuationSource } from "../lib/chat/manualTaskContinuation";
import { MessageList, MessageRenderer, TIMELINE_INITIAL_TAIL_ITEMS, shouldShowScrollToBottom } from "./MessageRenderer";
import { AgentGroupCard } from "./chat/AgentGroupCard";
import * as AgentGroupMod from "./chat/AgentGroupCard";
import * as MarkdownMod from "./Markdown";
import { PAINT_MIN_ITEMS } from "../lib/chat/timelinePaint";
import { createStickToBottomController } from "../lib/chat/stickToBottom";
import { resetPermissionAutoOpenMemory, type PermissionRespond } from "./chat/PermissionCard";
import { ResponseRatingProvider } from "./chat/ResponseRating";
import type { CardCallbacks } from "./chat/cards";
import {
  THINKING_HEADLINES_ONLY,
  THINKING_MULTI_SEGMENT,
} from "./tool/__fixtures__/sessionToolTexts";
import { ChatInteractionContext, ToolCardActionsContext } from "./tool/context";
import { preloadTimelineCards } from "./chat/lazyTimelineCards";
import { preloadProcessStages } from "./chat/lazyProcessStages";
import { preloadToolBody } from "./tool/lazyToolBody";
import { loadBeforeAll } from "../test/moduleLoad";

// 渲染工具卡展开体与低频时间线卡片的断言先在用例窗口外取好(src/test/moduleLoad.ts)。
loadBeforeAll(preloadToolBody);
loadBeforeAll(preloadTimelineCards);
loadBeforeAll(preloadProcessStages);

afterEach(() => {
  cleanup();
  resetPermissionAutoOpenMemory();
});

// MarkdownImpl 是 React.lazy 的重 chunk。全量并行时首次 transform/import 偶尔会耗尽
// RTL 统一的 5s 查询窗口；测试先显式等模块就绪，再让 findBy* 只等待 React 提交 DOM。
// 冷态 Suspense fallback 由 Markdown.test.tsx 的永久 suspend 替身独立覆盖。
loadBeforeAll(() => import("./MarkdownImpl"));

function mk(role: ChatMessage["role"], extra: Partial<ChatMessage> = {}): ChatMessage {
  return { id: "m1", role, text: "", ts: 1000, ...extra };
  // ⚠️ 默认 ts=1000 是 1970 年。permission 卡的自动弹框有存活上界
  // （PermissionCard 的 PENDING_PERMISSION_TTL_MS：超过服务端 TTL 的未决卡按孤儿处理、
  // 不再自动弹），所以待审批用例必须显式给一个新鲜 ts,否则测的就不是真实场景。
}

/** 打开(最后一条)助手回复动作条的「更多」菜单 —— OCV5-359 起次要动作都在里面。 */
function openAssistantMenu(): HTMLElement {
  const bars = screen.getAllByTestId("assistant-actions");
  fireEvent.pointerDown(within(bars[bars.length - 1]!).getByRole("button", { name: "更多操作" }), {
    button: 0,
    ctrlKey: false,
    pointerType: "mouse",
  });
  return screen.getByRole("menu");
}

function renderMsg(
  message: ChatMessage,
  opts: {
    isLast?: boolean;
    sending?: boolean;
    inActiveTurn?: boolean;
    cb?: CardCallbacks;
    onRespond?: PermissionRespond;
    readOnly?: boolean;
  } = {},
) {
  const isLast = opts.isLast ?? true;
  const sending = opts.sending ?? false;
  return render(
    <MessageRenderer
      message={message}
      sig={messageSignature(message, { isLast, sending })}
      isLast={isLast}
      sending={sending}
      inActiveTurn={opts.inActiveTurn ?? true}
      cb={opts.cb ?? {}}
      onRespondPermission={opts.onRespond ?? (() => {})}
      readOnly={opts.readOnly}
    />,
  );
}

describe("MessageRenderer 角色分派 + 非工具卡", () => {
  test("assistant：渲染 markdown 正文（懒加载 chunk 解析后富文本生效）", async () => {
    renderMsg(mk("assistant", { text: "你好**世界**" }));
    // Markdown 经 React.lazy 异步加载：占位期渲染纯文本整段「你好**世界**」。
    // 用精确匹配「世界」跳过占位（占位无独立「世界」节点），等到真正的富文本解析完成，
    // 届时 **世界** 被渲染为 <strong>世界</strong> —— 既验证内容到位，又验证懒加载边界确实落地。
    const strong = await screen.findByText("世界");
    expect(strong.tagName).toBe("STRONG");
  });

  test("已挂载 Bash 卡在相同 totalBytes 的后序 tail 到达时刷新真实正文", () => {
    const before = mk("tool", {
      id: "bash-tail-memo",
      toolName: "Bash",
      inputJson: { command: "long-running-command" },
      _completed: true,
      bashTail: { tail: "旧后台输出", totalBytes: 42, truncatedHead: false },
    });
    const view = renderMsg(before);
    fireEvent.click(screen.getByRole("button", { name: /终端/ }));
    expect(document.body.textContent).toContain("旧后台输出");

    const after: ChatMessage = {
      ...before,
      bashTail: { tail: "新后台输出", totalBytes: 42, truncatedHead: true },
    };
    view.rerender(
      <MessageRenderer
        message={after}
        sig={messageSignature(after, { isLast: true, sending: false })}
        isLast
        sending={false}
        inActiveTurn
        cb={{}}
        onRespondPermission={() => {}}
      />,
    );
    expect(document.body.textContent).not.toContain("旧后台输出");
    expect(document.body.textContent).toContain("新后台输出");
  });

  test("已挂载 Write 卡按 structured input revision 实时刷新同一张 diff", () => {
    const tool = mk("tool", {
      id: "live-write-snapshot",
      toolName: "Write",
      _partial: true,
      _inputRevision: 1,
      inputJson: {
        file_path: "/tmp/live.txt",
        kind: "add",
        changes: [{ path: "/tmp/live.txt", kind: { type: "add" }, diff: "LINE-0001" }],
      },
    });
    const view = renderMsg(tool, { sending: true });
    expect(document.body.textContent).toContain("LINE-0001");
    expect(screen.getAllByText("写入文件")).toHaveLength(1);

    tool.inputJson = {
      file_path: "/tmp/live.txt",
      kind: "add",
      changes: [{
        path: "/tmp/live.txt",
        kind: { type: "add" },
        diff: "LINE-0001\nLINE-0002",
      }],
    };
    tool._inputRevision = 2;
    view.rerender(
      <MessageRenderer
        message={tool}
        sig={messageSignature(tool, { isLast: true, sending: true })}
        isLast
        sending
        inActiveTurn
        cb={{}}
        onRespondPermission={() => {}}
      />,
    );

    expect(document.body.textContent).toContain("LINE-0002");
    expect(screen.getAllByText("写入文件")).toHaveLength(1);
  });

  test("assistant：超长终态正文逐段挂载且最终字符可达", () => {
    const marker = "EXACT_ASSISTANT_FINAL_MARKER";
    renderMsg(mk("assistant", { text: `${"x".repeat(270_000)}${marker}` }));
    expect(document.body.textContent).not.toContain(marker);
    fireEvent.click(screen.getByRole("button", { name: "继续显示正文" }));
    expect(document.body.textContent).not.toContain(marker);
    fireEvent.click(screen.getByRole("button", { name: "继续显示正文" }));
    expect(document.body.textContent).toContain(marker);
  });

  test("assistant：超长流式正文保留最新真实尾部，同时惰性挂载中段", async () => {
    const middle = "EXACT_STREAM_MIDDLE_MARKER";
    const tail = "EXACT_STREAM_LIVE_TAIL";
    const text = `${"h".repeat(160_000)}${middle}${"t".repeat(160_000)}${tail}`;
    renderMsg(mk("assistant", { text }), { sending: true, isLast: true });
    await waitFor(() => expect(document.body.textContent).toContain(tail));
    expect(document.body.textContent).not.toContain(middle);
    fireEvent.click(screen.getByRole("button", { name: /继续显示中间正文/ }));
    expect(document.body.textContent).toContain(middle);
    expect(document.body.textContent).toContain(tail);
  });

  test("thinking：超长真实思考展开后逐段挂载且最终字符可达", () => {
    const marker = "EXACT_THINKING_FINAL_MARKER";
    renderMsg(mk("thinking", { text: `${"r".repeat(270_000)}${marker}` }));
    fireEvent.click(screen.getByRole("button", { name: /已思考/ }));
    expect(document.body.textContent).not.toContain(marker);
    fireEvent.click(screen.getByRole("button", { name: "继续显示正文" }));
    expect(document.body.textContent).not.toContain(marker);
    fireEvent.click(screen.getByRole("button", { name: "继续显示正文" }));
    expect(document.body.textContent).toContain(marker);
  });

  test("assistant：余额不足错误卡含「开通 Lite」CTA，点击触发 onTopUp", () => {
    const onTopUp = vi.fn();
    renderMsg(mk("assistant", { _errorCode: "insufficient_credits", _errorDetail: "shortfall 120" }), {
      cb: { onTopUp, subscriptionPaid: false },
    });
    expect(screen.getByText("免费额度已用完")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /开通 Lite/ }));
    expect(onTopUp).toHaveBeenCalledTimes(1);
  });

  test("assistant：历史已免单权威错误隐藏原始 JSON 并在原会话继续", () => {
    const onContinueInterrupted = vi.fn();
    const raw = '{"error":{"code":"MODEL_AUTHORITY_INVALID","status":403,"message":"forbidden"}}';
    const { container } = renderMsg(mk("assistant", {
      text: raw,
      _errorCode: "ENGINE_ERROR",
      _errorDetail: raw,
      usage: { waived: true },
    }), { cb: { onContinueInterrupted, resolveInterruptedContinuation: () => mk("user") } });
    expect(screen.getByText("本轮已自动免单")).toBeInTheDocument();
    expect(screen.getByText(/已发送站内信说明/)).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/MODEL_AUTHORITY_INVALID|forbidden|403/);
    fireEvent.click(screen.getByRole("button", { name: "继续" }));
    expect(onContinueInterrupted).toHaveBeenCalledTimes(1);
  });

  test("assistant：截断 banner 含「继续」，点击触发 onContinue", () => {
    const onContinue = vi.fn();
    renderMsg(mk("assistant", { text: "半句话", _truncated: "max_tokens" }), {
      isLast: true,
      sending: false,
      cb: { onContinue },
    });
    fireEvent.click(screen.getByRole("button", { name: "继续" }));
    expect(onContinue).toHaveBeenCalledTimes(1);
  });

  test("assistant：空轮提示", () => {
    renderMsg(mk("assistant", { _emptyTurn: true }));
    expect(screen.getByText(/没有产生新内容/)).toBeInTheDocument();
  });

  test("assistant：触屏动作按钮保留 44px 命中区，复制与重新生成能力不减少", () => {
    const onRegenerate = vi.fn();
    renderMsg(mk("assistant", { text: "可复制的回答" }), { cb: { onRegenerate } });
    const copy = screen.getByRole("button", { name: "复制" });
    const more = screen.getByRole("button", { name: "更多操作" });
    for (const button of [copy, more]) {
      expect(button).toHaveClass("[@media(hover:none)]:size-11");
    }
    // OCV5-359:纯文本 / 重新生成收进「更多」菜单,菜单项触屏同样 44px。
    const menu = openAssistantMenu();
    const plain = within(menu).getByRole("menuitem", { name: "复制纯文本" });
    const regenerate = within(menu).getByRole("menuitem", { name: "重新生成" });
    for (const item of [plain, regenerate]) {
      expect(item).toHaveClass("[@media(hover:none)]:min-h-11");
    }
    fireEvent.click(regenerate);
    expect(onRegenerate).toHaveBeenCalledTimes(1);
  });

  test("user：气泡 + 状态角标", () => {
    renderMsg(mk("user", { text: "提问", status: "sent" }), { sending: true });
    expect(screen.getByText("提问")).toBeInTheDocument();
    expect(screen.getByText("已受理")).toBeInTheDocument();
  });

  // M-01:教程回放 / 后台会话查看器以 readOnly 挂载,此前每条用户消息仍出现可点的死「编辑」。
  test("readOnly 列表:用户行不出「编辑」「引用」,助手行不出「引用」「重新生成」「反馈」", () => {
    const cb: CardCallbacks = {
      onEditResend: vi.fn(),
      onQuote: vi.fn(),
      onRegenerate: vi.fn(),
      onFeedback: vi.fn(),
    };
    render(
      <MessageList
        messages={[
          mk("user", { id: "ro-u", text: "问题", status: "replied" }),
          mk("assistant", { id: "ro-a", text: "回答" }),
        ]}
        sending={false}
        cb={cb}
        onRespondPermission={() => {}}
        readOnly
      />,
    );
    expect(screen.getByText("问题")).toBeInTheDocument();
    for (const name of ["编辑", "引用", "重新生成", "反馈"]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
    // 复制仍可用(只读面不禁止留存内容)。
    expect(screen.getAllByRole("button", { name: "复制" })).toHaveLength(2);
    const menu = openAssistantMenu();
    for (const name of ["引用", "重新生成", "反馈"]) {
      expect(within(menu).queryByRole("menuitem", { name })).toBeNull();
    }
  });

  test("非只读列表:同一组回调下用户行有「编辑」、助手行有「重新生成」(对照)", () => {
    render(
      <MessageList
        messages={[
          mk("user", { id: "rw-u", text: "问题", status: "replied" }),
          mk("assistant", { id: "rw-a", text: "回答" }),
        ]}
        sending={false}
        cb={{ onEditResend: vi.fn(), onRegenerate: vi.fn() }}
        onRespondPermission={() => {}}
      />,
    );
    expect(screen.getByRole("button", { name: "编辑" })).toBeInTheDocument();
    expect(within(openAssistantMenu()).getByRole("menuitem", { name: "重新生成" })).toBeInTheDocument();
  });

  // M-05:footer(本轮活动指示 / 软提示 / 尾部骨架)嵌在 px-5 的列表根内又自带 px-5,比时间线多缩进 20px。
  test("footer 与列表根共用一份内边距,不再双份 px-5", () => {
    render(
      <MessageList
        messages={[mk("user", { id: "pad-u", text: "问题" })]}
        sending
        cb={{}}
        onRespondPermission={() => {}}
      />,
    );
    const footer = screen.getByTestId("timeline-footer");
    expect(footer).not.toHaveClass("px-5");
    expect(footer.closest('[data-testid="timeline-short-list"]')).toHaveClass("px-5");
    expect(screen.getByTestId("turn-activity-footer")).toBeInTheDocument();
  });

  test("thinking：流式态使用稳定的「思考过程」标题并展开", () => {
    renderMsg(mk("thinking", { text: "推理中..." }), { isLast: true, sending: true });
    expect(screen.getByText("思考过程")).toBeInTheDocument();
    expect(screen.getByText("推理中...")).toBeInTheDocument();
  });

  test("用户时间线不暴露原始思考 JSON 入口，真实思考正文仍完整可见", () => {
    const marker = "EXACT_VISIBLE_THINKING_BODY";
    renderMsg(mk("thinking", {
      id: "thinking-no-raw",
      text: marker,
      _turnTapeId: "tape-thinking",
      _turnTapeComplete: true,
      _eventHistory: [{ internal: "RAW_THINKING_JSON_MUST_NOT_BE_A_UI_ENTRY" }],
    }));
    fireEvent.click(screen.getByRole("button", { name: /已思考/ }));
    expect(screen.getByText(marker)).toBeInTheDocument();
    expect(screen.queryByText(/查看原始思考记录/)).toBeNull();
    expect(document.body.textContent).not.toContain("RAW_THINKING_JSON_MUST_NOT_BE_A_UI_ENTRY");
  });

  test("thinking：完成态截断标题保留完整悬浮文本", () => {
    renderMsg(mk("thinking", { text: "**这是一个很长的完整思考摘要标题**\n正文" }));
    expect(screen.getByTitle("已思考 · 这是一个很长的完整思考摘要标题")).toBeInTheDocument();
  });

  test("plan：活跃段 + 本轮进行中 → structured steps 交给 PinnedTaskTracker，inline 不重复渲染", () => {
    const { container } = renderMsg(
      mk("plan", {
        text: "计划",
        steps: [
          { step: "第一步", status: "completed" },
          { step: "第二步", status: "inProgress" },
        ],
      }),
      { inActiveTurn: true, sending: true },
    );
    expect(container.textContent).toBe("");
    expect(screen.queryByText("第一步")).toBeNull();
    expect(screen.queryByText("第二步")).toBeNull();
  });

  test("plan：历史段 structured steps 渲染只读 PlanCard(翻历史可见当时计划)", () => {
    renderMsg(
      mk("plan", {
        text: "计划",
        steps: [
          { step: "第一步", status: "completed" },
          { step: "第二步", status: "inProgress" },
        ],
      }),
      { inActiveTurn: false, sending: false },
    );
    expect(screen.getByText("第一步")).toBeInTheDocument();
    expect(screen.getByText("第二步")).toBeInTheDocument();
    expect(screen.getByTitle("计划")).toHaveClass("min-w-0", "flex-1", "truncate");
  });

  test("plan：活跃段但本轮已结束(sending=false,HUD 已隐藏)→ 渲染只读卡兜底", () => {
    renderMsg(mk("plan", { text: "计划", steps: [{ step: "第一步", status: "pending" }] }), {
      inActiveTurn: true,
      sending: false,
    });
    expect(screen.getByText("第一步")).toBeInTheDocument();
  });

  test("plan：text-only 仍渲染 inline 兜底", () => {
    renderMsg(mk("plan", { text: "计划", explanation: "先说明后执行" }));
    expect(screen.getByText("计划")).toBeInTheDocument();
    expect(screen.getByText("先说明后执行")).toBeInTheDocument();
  });

  test("system：居中提示", () => {
    renderMsg(mk("system", { text: "会话已恢复" }));
    const notice = screen.getByText("会话已恢复");
    expect(notice).toBeInTheDocument();
    expect(notice).toHaveClass("max-w-full", "break-words", "rounded-xl");
  });

  test("goal → 当前目标不在消息流重复渲染", () => {
    renderMsg(mk("goal", {
      text: "目标",
      goalStatus: "active",
      tokensUsed: 120,
      tokenBudget: 1_000,
      timeUsedSeconds: 8,
    }));
    expect(screen.queryByText("目标")).not.toBeInTheDocument();
    expect(screen.queryByText("active")).not.toBeInTheDocument();
    expect(screen.queryByText("Token 120 / 1,000 · 8s")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "查看原始目标记录" })).not.toBeInTheDocument();
  });
});

describe("tool / agent-group 集成", () => {
  test("tool role → 委托 ToolCard 渲染（完成态）", () => {
    renderMsg(mk("tool", { toolName: "Bash", inputJson: { command: "ls" }, _completed: true, output: "x" }));
    expect(screen.getByText("完成")).toBeInTheDocument();
  });

  test("oc-* 成功日志前缀不标未成功；信封 exitCode 非 0 才未成功", () => {
    renderMsg(
      mk("tool", {
        toolName: "Bash",
        inputJson: { command: "true" },
        output: JSON.stringify({
          success: {
            command: "true",
            exitCode: 0,
            stdout: "",
            stderr: "oc-cursor: using Cursor credential slot 2/3",
          },
          isBackground: false,
        }),
        _completed: true,
      }),
    );
    expect(screen.getByText("完成")).toBeInTheDocument();
    expect(screen.queryByText("未成功")).not.toBeInTheDocument();
    cleanup();
    renderMsg(
      mk("tool", {
        toolName: "Bash",
        inputJson: { command: "oc-memory delegate --help" },
        output: JSON.stringify({
          success: {
            command: "oc-memory delegate --help",
            exitCode: 1,
            stdout: "",
            stderr: 'oc-memory: delegate requires --goal "<text>"',
          },
          isBackground: false,
        }),
        _completed: true,
      }),
    );
    expect(screen.getByText("未成功")).toBeInTheDocument();
    expect(screen.queryByText("完成")).not.toBeInTheDocument();
  });

  test("历史持久化的微博 confirmation_required Bash 工具行恢复为可操作确认卡", async () => {
    const confirmationId = "315bfd38-7d9f-4a69-8e74-6d34e52aad50";
    const message = mk("tool", {
      id: "persisted-weibo-confirmation",
      toolName: "Bash",
      inputJson: {
        command: `echo '{"text":"测试微博"}' | oc-plugin call weibo create_post 2>&1`,
      },
      output: `${JSON.stringify({
        oc_connect: { type: "confirmation_required", id: confirmationId },
      })}\n写操作需要确认`,
      error: false,
      _completed: true,
    });
    const getDetail = vi.fn().mockResolvedValue({
      id: confirmationId,
      provider: "weibo",
      action: "create_post",
      summary: "发布微博：测试微博",
      detail: { text: "测试微博" },
      status: "pending",
      expiresAt: "2999-01-01T00:00:00.000Z",
    });
    const decide = vi.fn();
    const sendUserText = vi.fn();
    const { container } = render(
      <ToolCardActionsContext.Provider value={{ connectorConfirm: { getDetail, decide } }}>
        <ChatInteractionContext.Provider value={{ sendUserText }}>
          <MessageRenderer
            message={message}
            sig={messageSignature(message, { isLast: true, sending: false })}
            isLast
            sending={false}
            inActiveTurn={false}
            cb={{}}
            onRespondPermission={() => {}}
          />
        </ChatInteractionContext.Provider>
      </ToolCardActionsContext.Provider>,
    );

    expect(await screen.findByText("写操作待确认 · 发布微博")).toBeInTheDocument();
    expect(screen.getByText("发布微博：测试微博")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "确认执行" })).toBeEnabled());
    expect(getDetail).toHaveBeenCalledWith(confirmationId);
    expect(container.textContent).not.toContain("oc_connect");
    expect(container.textContent).not.toContain("oc-plugin call");
  });

  const TODO_TOOL = () =>
    mk("tool", {
      toolName: "TodoWrite",
      inputJson: {
        todos: [
          { content: "步骤一", status: "completed" },
          { content: "步骤二", status: "pending" },
        ],
      },
      _completed: true,
    });

  test("TodoWrite：活跃段 + 本轮进行中 → 抑制 inline(HUD 接管)", () => {
    const { container } = renderMsg(TODO_TOOL(), { inActiveTurn: true, sending: true });
    expect(container.textContent).toBe("");
  });

  test("TodoWrite：历史段渲染只读紧凑卡(含步骤与完成状态)", () => {
    renderMsg(TODO_TOOL(), { inActiveTurn: false, sending: false });
    expect(screen.getByText("任务列表")).toBeInTheDocument();
    expect(screen.getByText("1/2")).toBeInTheDocument();
    // 展开可见各步骤与状态
    fireEvent.click(screen.getByRole("button"));
    expect(screen.getByText("步骤一")).toBeInTheDocument();
    expect(screen.getByText("步骤二")).toBeInTheDocument();
  });

  test("TodoWrite：活跃段但本轮已结束(HUD 已隐藏)→ 渲染只读卡兜底", () => {
    renderMsg(TODO_TOOL(), { inActiveTurn: true, sending: false });
    expect(screen.getByText("任务列表")).toBeInTheDocument();
  });

  test("agent-group → 折叠头 + 运行中 + 递归子块（文本）", () => {
    renderMsg(
      mk("agent-group", {
        text: "子任务A",
        _completed: false,
        childBlocks: [{ kind: "text", text: "子代理输出" }],
      }),
    );
    expect(screen.getByText("子任务A")).toBeInTheDocument();
    expect(screen.getByText("运行中")).toBeInTheDocument();
    // 运行中默认展开 → 子块文本可见。
    expect(screen.getByText("子代理输出")).toBeInTheDocument();
  });

  test("delegate-progress fallback renders child tool blocks with ToolCard", () => {
    renderMsg(
      mk("delegate-progress", {
        _completed: false,
        childBlocks: [
          { kind: "tool_use", blockId: "child-bash", toolName: "Bash", inputJson: { command: "pwd" }, _completed: false },
        ],
      }),
    );
    expect(screen.getByText("委派子任务")).toBeInTheDocument();
    expect(screen.getByText("终端")).toBeInTheDocument();
    expect(screen.getAllByText("pwd").length).toBeGreaterThanOrEqual(1);
  });

  test("delegate-progress fallback keeps final summary when child blocks exist（完成默认折叠，展开见子块）", () => {
    renderMsg(
      mk("delegate-progress", {
        _completed: true,
        summary: "委派最终结果",
        childBlocks: [
          { kind: "tool_use", blockId: "child-bash", toolName: "Bash", inputJson: { command: "pwd" }, _completed: true },
        ],
      }),
    );
    // 完成态默认折叠：摘要在折叠页脚可见，子块暂隐藏。
    expect(screen.getByText("委派最终结果")).toBeInTheDocument();
    expect(screen.queryByText("终端")).toBeNull();
    // 点击头部展开 → 子工具卡可见。
    fireEvent.click(screen.getByRole("button"));
    expect(screen.getByText("终端")).toBeInTheDocument();
  });

  test("delegate-progress：点击头部折叠/展开（进行中默认展开）", () => {
    renderMsg(
      mk("delegate-progress", {
        _completed: false,
        childBlocks: [
          { kind: "tool_use", blockId: "child-bash", toolName: "Bash", inputJson: { command: "pwd" }, _completed: false },
        ],
      }),
    );
    // 进行中默认展开 → 子块可见。
    expect(screen.getByText("终端")).toBeInTheDocument();
    // 点击头部（进行中态此时有头部 + 子工具卡两个 button，取首个=头部）收起。
    fireEvent.click(screen.getAllByRole("button")[0]);
    expect(screen.queryByText("终端")).toBeNull();
    // 再点头部展开。
    fireEvent.click(screen.getByRole("button"));
    expect(screen.getByText("终端")).toBeInTheDocument();
  });

  test("delegate-progress fallback keeps legacy entries when child blocks exist", () => {
    renderMsg(
      mk("delegate-progress", {
        _completed: false,
        entries: [{ phase: "text", text: "legacy output", ts: 1 }],
        childBlocks: [
          { kind: "tool_use", blockId: "child-bash", toolName: "Bash", inputJson: { command: "pwd" }, _completed: false },
        ],
      }),
    );
    expect(screen.getByText("legacy output")).toHaveClass("whitespace-pre-wrap", "break-words");
    expect(screen.getByText("终端")).toBeInTheDocument();
  });

  test("delegate-progress 跳过 start/done 控制行，过滤后为空则不渲染 entries 列表", () => {
    renderMsg(
      mk("delegate-progress", {
        _completed: false,
        entries: [
          { phase: "start", text: "开始委派 main: true", ts: 1 },
          { phase: "done", text: "委派结束", ts: 2 },
        ],
      }),
    );
    expect(screen.queryByText(/开始委派/)).not.toBeInTheDocument();
    expect(screen.queryByText(/委派结束/)).not.toBeInTheDocument();
    expect(screen.queryByText("[start]")).not.toBeInTheDocument();
    expect(screen.queryByText("[done]")).not.toBeInTheDocument();
    expect(screen.queryByRole("list")).not.toBeInTheDocument();
  });

  test("delegate-progress 仍展示 start/done 之间的进度行", () => {
    renderMsg(
      mk("delegate-progress", {
        _completed: false,
        entries: [
          { phase: "start", text: "开始委派 main: true", ts: 1 },
          { phase: "text", text: "正在写代码", ts: 2 },
          { phase: "done", text: "委派结束", ts: 3 },
        ],
      }),
    );
    expect(screen.getByText("正在写代码")).toBeInTheDocument();
    expect(screen.queryByText(/开始委派/)).not.toBeInTheDocument();
    expect(screen.queryByText(/委派结束/)).not.toBeInTheDocument();
  });

  test("delegate-progress entries 按批挂载但可以看到从第一条到最后一条", () => {
    renderMsg(
      mk("delegate-progress", {
        _completed: false,
        entries: Array.from({ length: 205 }, (_, index) => ({
          phase: "text",
          text: `delegate-entry-${index}`,
          ts: index,
        })),
      }),
    );

    expect(screen.getByText("delegate-entry-0")).toBeInTheDocument();
    expect(screen.queryByText("delegate-entry-100")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /继续加载委派记录/ }));
    expect(screen.getByText("delegate-entry-100")).toBeInTheDocument();
    expect(screen.queryByText("delegate-entry-204")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /继续加载委派记录/ }));
    expect(screen.getByText("delegate-entry-204")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /继续加载委派记录/ })).not.toBeInTheDocument();
  });
});

describe("permission 审批", () => {
  test("已允许（普通工具）→ 状态展示", () => {
    renderMsg(mk("permission", { toolName: "Bash", requestId: "r1", _resolved: true, _behavior: "allow" }));
    expect(screen.getByText("已允许")).toBeInTheDocument();
    // F5:工具名走中文标签(Bash→终端),不再裸英文
    expect(screen.getByText("终端")).toBeInTheDocument();
  });

  test("待审批普通工具 → 自动弹审批框，允许经 onRespondPermission 回送", () => {
    const onRespond = vi.fn();
    renderMsg(mk("permission", { toolName: "Bash", requestId: "r1", _resolved: false, inputPreview: "ls -la", ts: Date.now() }), {
      onRespond,
      sending: true,
    });
    // 自动弹出的 modal（Radix portal）含「允许」。
    fireEvent.click(screen.getByRole("button", { name: "允许" }));
    expect(onRespond).toHaveBeenCalledWith({ requestId: "r1", behavior: "allow" });
  });

  test("只读 surface 的待审批工具只展示历史状态，不弹框也不提供写动作", () => {
    const onRespond = vi.fn();
    renderMsg(
      mk("permission", {
        toolName: "Bash",
        requestId: "r-readonly",
        _resolved: false,
        inputPreview: "rm -rf /tmp/example",
        ts: Date.now(),
      }),
      { onRespond, readOnly: true },
    );
    expect(screen.getByText("等待审批…")).toBeInTheDocument();
    expect(screen.getByText(/只读查看/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "审批" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "允许" })).not.toBeInTheDocument();
    expect(screen.queryByText("工具权限请求")).not.toBeInTheDocument();
    expect(onRespond).not.toHaveBeenCalled();
  });

  test("AskUserQuestion → 答题框，选项提交回送 updatedInput.answers", () => {
    const onRespond = vi.fn();
    renderMsg(
      mk("permission", {
        toolName: "AskUserQuestion",
        ts: Date.now(),
        requestId: "r2",
        _resolved: false,
        inputJson: {
          questions: [{ question: "选择颜色？", options: [{ label: "红" }, { label: "蓝" }] }],
        },
      }),
      { onRespond, sending: true },
    );
    // 自动弹出答题框（modal portal）。题干同时出现在时间线卡的待决摘要里（PermissionCard PC-02），按对话框内断言。
    expect(within(screen.getByRole("dialog", { name: "用户问答" })).getByText("选择颜色？")).toBeInTheDocument();
    fireEvent.click(screen.getByText("红"));
    fireEvent.click(screen.getByRole("button", { name: "提交" }));
    expect(onRespond).toHaveBeenCalledTimes(1);
    const arg = onRespond.mock.calls[0][0];
    expect(arg.requestId).toBe("r2");
    expect(arg.behavior).toBe("allow");
    expect(arg.updatedInput.answers).toEqual({ "选择颜色？": "红" });
  });

  test("非 in-flight 历史权限行不自动弹，卡片仍在且可手动打开", () => {
    const onRespond = vi.fn();
    renderMsg(
      mk("permission", {
        toolName: "AskUserQuestion",
        ts: Date.now(),
        requestId: "r-history",
        _resolved: false,
        inputJson: {
          questions: [{ question: "选择颜色？", options: [{ label: "红" }, { label: "蓝" }] }],
        },
      }),
      { onRespond, sending: false, inActiveTurn: true },
    );
    expect(screen.getByTestId("permission-card")).toBeInTheDocument();
    expect(screen.getByText("等待回答…")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "回答" }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(onRespond).not.toHaveBeenCalled();
  });

  // INC-20260904-STOP-LEAVES-PERMISSION-PENDING (fix C)：master 自动恢复 turn
  // (`m-recover-*`) 未被本标签页 adopt 时 sending=false，但引擎确实阻塞在提问上。
  test("未 adopt 的恢复 turn 所属 AskUserQuestion：sending=false 也自动弹答题框", () => {
    const onRespond = vi.fn();
    renderMsg(
      mk("permission", {
        toolName: "AskUserQuestion",
        ts: Date.now(),
        requestId: "r-recover-live",
        _resolved: false,
        _turnOwnerId: "m-recover-abc123",
        inputJson: {
          questions: [{ question: "现在部署吗？", options: [{ label: "是" }, { label: "否" }] }],
        },
      }),
      { onRespond, sending: false, inActiveTurn: true },
    );
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    fireEvent.click(screen.getByText("是"));
    fireEvent.click(screen.getByRole("button", { name: "提交" }));
    expect(onRespond).toHaveBeenCalledTimes(1);
    expect(onRespond.mock.calls[0][0].requestId).toBe("r-recover-live");
  });

  test("恢复 turn 所属权限行：已结清 / 已过期 / 只读 / 非当前段 均不自动弹", () => {
    const base = {
      toolName: "AskUserQuestion",
      _turnOwnerId: "m-recover-abc123",
      inputJson: {
        questions: [{ question: "现在部署吗？", options: [{ label: "是" }, { label: "否" }] }],
      },
    } satisfies Partial<ChatMessage>;

    renderMsg(
      mk("permission", { ...base, ts: Date.now(), requestId: "r-recover-resolved", _resolved: true, _behavior: "deny" }),
      { sending: false },
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    cleanup();
    resetPermissionAutoOpenMemory();

    // ts 远早于 TTL → 孤儿卡，不自动弹。
    renderMsg(
      mk("permission", { ...base, ts: Date.now() - 3 * 60 * 60_000, requestId: "r-recover-expired", _resolved: false }),
      { sending: false },
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    cleanup();
    resetPermissionAutoOpenMemory();

    renderMsg(
      mk("permission", { ...base, ts: Date.now(), requestId: "r-recover-readonly", _resolved: false }),
      { sending: false, readOnly: true },
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    cleanup();
    resetPermissionAutoOpenMemory();

    renderMsg(
      mk("permission", { ...base, ts: Date.now(), requestId: "r-recover-past-turn", _resolved: false }),
      { sending: false, inActiveTurn: false },
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  test("非恢复 turn 所属的权限行 sending=false 仍不自动弹（保持原语义）", () => {
    renderMsg(
      mk("permission", {
        toolName: "AskUserQuestion",
        ts: Date.now(),
        requestId: "r-normal-owner",
        _resolved: false,
        _turnOwnerId: "m-abc123def456",
        inputJson: {
          questions: [{ question: "现在部署吗？", options: [{ label: "是" }, { label: "否" }] }],
        },
      }),
      { sending: false, inActiveTurn: true },
    );
    expect(screen.getByTestId("permission-card")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  test("user_stop 结清的提问卡展示「本轮已停止」状态", () => {
    renderMsg(
      mk("permission", {
        toolName: "AskUserQuestion",
        requestId: "r-user-stop",
        _resolved: true,
        _behavior: "deny",
        _settledReason: "user_stop",
        inputJson: { questions: [{ question: "现在部署吗？", options: [{ label: "是" }] }] },
      }),
    );
    expect(screen.getByText("本轮已停止，提问已关闭")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  test("同数组 live push 自动弹框；不渲染冗余吸顶 dock；settle 后关闭不发 permission_response", async () => {
    const onRespond = vi.fn();
    const messages: ChatMessage[] = [
      mk("user", { id: "u-live", text: "问", ts: Date.now() }),
    ];
    const view = render(
      <MessageList messages={messages} sending cb={{}} onRespondPermission={onRespond} />,
    );
    expect(screen.queryByTestId("pending-permission-dock")).toBeNull();
    messages.push(
      mk("permission", {
        id: "p-live",
        toolName: "Bash",
        requestId: "req-live-arr",
        _resolved: false,
        inputPreview: "ls",
        ts: Date.now(),
      }),
    );
    view.rerender(
      <MessageList messages={messages} sending cb={{}} onRespondPermission={onRespond} />,
    );
    expect(screen.queryByTestId("pending-permission-dock")).toBeNull();
    await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());
    messages[1]!._resolved = true;
    messages[1]!._behavior = "allow";
    view.rerender(
      <MessageList messages={messages} sending cb={{}} onRespondPermission={onRespond} />,
    );
    expect(screen.queryByTestId("pending-approval-bar")).toBeNull();
    expect(onRespond).not.toHaveBeenCalled();
  });

  test("权限卡被虚拟化卸载时离屏唯一悬浮条仍打开同一请求且不 decide", async () => {
    const onRespond = vi.fn();
    const filler = Array.from({ length: 120 }, (_, i) =>
      mk("assistant", { id: `fill-${i}`, text: `正文 ${i}`, ts: Date.now() - 120_000 + i }),
    );
    const pending = mk("permission", {
      id: "p-offscreen",
      toolName: "Bash",
      requestId: "req-offscreen",
      _resolved: false,
      inputPreview: "ls",
      ts: Date.now(),
    });
    render(
      <MessageList
        messages={[pending, ...filler]}
        sending
        cb={{}}
        onRespondPermission={onRespond}
      />,
    );
    expect(screen.queryByTestId("pending-permission-dock")).toBeNull();
    await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByTestId("pending-approval-bar")).toBeInTheDocument();
    fireEvent.click(within(screen.getByTestId("pending-approval-bar")).getByRole("button", { name: "打开" }));
    await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());
    expect(onRespond).not.toHaveBeenCalled();
  });

  test("AskUserQuestion 已提交 → 展示问答摘要", () => {
    renderMsg(
      mk("permission", {
        toolName: "AskUserQuestion",
        requestId: "r3",
        _resolved: true,
        _behavior: "allow",
        _answers: { "选择颜色？": "蓝" },
        inputJson: { questions: [{ question: "选择颜色？", options: [{ label: "红" }, { label: "蓝" }] }] },
      }),
    );
    expect(screen.getByText("→ 蓝")).toBeInTheDocument();
  });
});

describe("MessageList 失败轮单一错误出口", () => {
  const failedUser = mk("user", {
    id: "u-paired-error",
    text: "你是什么模型",
    status: "error",
  });

  test("可见助手错误卡接管失败说明与继续，用户行不重复展示", () => {
    const onContinueInterrupted = vi.fn();
    const messages = [
      failedUser,
      mk("assistant", {
        id: "a-paired-error",
        _clientMessageId: failedUser.id,
        _errorCode: "codex_route_unavailable",
        _errorDetail: "",
      }),
    ];
    render(
      <MessageList
        messages={messages}
        sending={false}
        cb={{
          onContinueInterrupted,
          resolveInterruptedContinuation: () => failedUser,
        }}
        onRespondPermission={() => {}}
      />,
    );

    expect(screen.getByText("你是什么模型")).toBeInTheDocument();
    expect(screen.queryByText("发送失败")).toBeNull();
    const retries = screen.getAllByRole("button", { name: "继续" });
    expect(retries).toHaveLength(1);
    // W3:错误卡正文是错误目录的人话(codex_route_unavailable)。
    expect(screen.getByRole("alert")).toHaveTextContent("模型连接暂时不可用，请稍后重试。");
    expect(document.body).not.toHaveTextContent("GPT");
    expect(screen.queryByText("查看请求信息")).toBeNull();

    fireEvent.click(retries[0]);
    expect(onContinueInterrupted).toHaveBeenCalledTimes(1);
    expect(onContinueInterrupted).toHaveBeenCalledWith(messages[1]);
  });

  test("没有可见错误卡的 transport-only 失败仍保留用户行继续", () => {
    render(
      <MessageList
        messages={[failedUser]}
        sending={false}
        cb={{ onContinueInterrupted: vi.fn() }}
        onRespondPermission={() => {}}
      />,
    );
    expect(screen.getByText("发送失败")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "继续" })).toHaveLength(1);
  });

  test("自动恢复最终耗尽时把隐藏 child 的错误归回可见原问题", () => {
    const recoveryChild = mk("user", {
      id: "u-hidden-recovery-child",
      text: "AUTO_RECOVERY_CONTROL_ROW",
      status: "error",
      _isAutoRetry: true,
      _automaticRecovery: true,
      _recoveryOfClientMessageId: failedUser.id,
    });
    const onContinueInterrupted = vi.fn();
    render(
      <MessageList
        messages={[
          failedUser,
          mk("assistant", {
            id: "a-intermediate-recovery-error",
            _clientMessageId: failedUser.id,
            _errorCode: "model_capacity",
          }),
          recoveryChild,
          mk("assistant", {
            id: "a-final-recovery-error",
            _clientMessageId: recoveryChild.id,
            _errorCode: "codex_route_unavailable",
          }),
        ]}
        sending={false}
        cb={{
          onContinueInterrupted,
          resolveInterruptedContinuation: (error) => error._clientMessageId === recoveryChild.id ? recoveryChild : undefined,
        }}
        onRespondPermission={() => {}}
      />,
    );

    expect(screen.getByText("你是什么模型")).toBeInTheDocument();
    expect(screen.queryByText("AUTO_RECOVERY_CONTROL_ROW")).toBeNull();
    expect(screen.queryByText("发送失败")).toBeNull();
    const retries = screen.getAllByRole("button", { name: "继续" });
    expect(retries).toHaveLength(1);
    fireEvent.click(retries[0]);
    expect(onContinueInterrupted).toHaveBeenCalledWith(expect.objectContaining({ id: "a-final-recovery-error" }));
  });

  test("自动恢复已成功时，原消息不再显示发送失败和继续", () => {
    render(
      <MessageList
        messages={[
          failedUser,
          mk("assistant", {
            id: "a-hidden-source-error",
            _clientMessageId: failedUser.id,
            _errorCode: "engine_error",
          }),
          mk("user", {
            id: "u-auto-success-child",
            text: "↻ 自动重试",
            status: "replied",
            _isAutoRetry: true,
            _automaticRecovery: true,
            _recoveryOfClientMessageId: failedUser.id,
            _recoveryMode: "replay",
          }),
          mk("assistant", {
            id: "a-auto-success",
            text: "你好，我在。",
            _clientMessageId: "u-auto-success-child",
          }),
        ]}
        sending={false}
        cb={{ onContinueInterrupted: vi.fn() }}
        onRespondPermission={() => {}}
      />,
    );
    expect(screen.getByText("你是什么模型")).toBeInTheDocument();
    expect(screen.getByText("你好，我在。")).toBeInTheDocument();
    expect(screen.queryByText("发送失败")).toBeNull();
    expect(screen.queryByRole("button", { name: "继续" })).toBeNull();
    expect(screen.queryByText("↻ 自动重试")).toBeNull();
  });

  test("自动恢复子轮的错误卡被滤掉时，原消息仍显示发送失败", () => {
    const onRetrySend = vi.fn();
    const onContinueInterrupted = vi.fn();
    const original = structuredClone(failedUser);
    render(
      <MessageList
        messages={[
          failedUser,
          mk("user", {
            id: "u-auto-filtered-child",
            text: "↻ 自动重试",
            status: "error",
            _isAutoRetry: true,
            _automaticRecovery: true,
            _recoveryOfClientMessageId: failedUser.id,
          }),
          mk("assistant", {
            id: "a-filtered-child-error",
            _clientMessageId: "u-auto-filtered-child",
            _errorCode: "engine_error",
            _historyProjection: true,
          } as unknown as Partial<ChatMessage>),
        ]}
        sending={false}
        cb={{ onRetrySend, onContinueInterrupted }}
        onRespondPermission={() => {}}
      />,
    );
    expect(screen.getByText("发送失败")).toBeInTheDocument();
    const buttons = screen.getAllByRole("button", { name: "继续" });
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0]);
    expect(onContinueInterrupted).toHaveBeenCalledTimes(1);
    expect(onContinueInterrupted).toHaveBeenCalledWith(failedUser);
    expect(onRetrySend).not.toHaveBeenCalled();
    expect(failedUser).toEqual(original);
    expect(screen.queryByText("↻ 自动重试")).toBeNull();
  });

  test("OCV5-645 自动恢复子行在、源行无快照但已有正文:正文照常显示,只藏错误卡", () => {
    render(
      <MessageList
        messages={[
          { ...failedUser, status: "sent" },
          mk("assistant", {
            id: "a-held-source-with-answer",
            _clientMessageId: failedUser.id,
            _errorCode: "engine_error",
            _errorHeldForRecovery: true,
            text: "HELD_SOURCE_PARTIAL_ANSWER\n\n[turn failed: BOX_REPLAY_PENDING]",
          }),
          mk("user", {
            id: "u-held-recovery-child",
            text: "↻ 自动从断点继续",
            _isAutoRetry: true,
            _automaticRecovery: true,
            _recoveryOfClientMessageId: failedUser.id,
          }),
        ]}
        sending={false}
        cb={{ onRetrySend: vi.fn(), onRegenerate: vi.fn() }}
        onRespondPermission={() => {}}
      />,
    );
    expect(screen.getByText("HELD_SOURCE_PARTIAL_ANSWER")).toBeInTheDocument();
    expect(screen.queryByText("↻ 自动从断点继续")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("结果正在收尾")).toBeNull();
  });

  test("手动恢复子行不渲染，只靠血缘字段也能隐藏", () => {
    const recoveryChild = mk("user", {
      id: "u-manual-recovery-child",
      text: "MANUAL_RECOVERY_CONTROL_ROW_SHOULD_HIDE",
      _recoveryOfClientMessageId: failedUser.id,
      _recoveryMode: "checkpoint",
      _automaticRecovery: false,
    });
    render(
      <MessageList
        messages={[failedUser, recoveryChild]}
        sending={false}
        cb={{}}
        onRespondPermission={() => {}}
      />,
    );
    expect(screen.getByText("你是什么模型")).toBeInTheDocument();
    expect(screen.queryByText("MANUAL_RECOVERY_CONTROL_ROW_SHOULD_HIDE")).toBeNull();
  });

  test("刷新后丢失 _isAutoRetry 时，仅 _recoveryOfClientMessageId 的恢复子行仍不渲染", () => {
    render(
      <MessageList
        messages={[
          failedUser,
          mk("user", {
            id: "u-lineage-only-recovery",
            text: "LINEAGE_ONLY_RECOVERY_ROW_SHOULD_HIDE",
            _recoveryOfClientMessageId: failedUser.id,
          }),
        ]}
        sending={false}
        cb={{}}
        onRespondPermission={() => {}}
      />,
    );
    expect(screen.getByText("你是什么模型")).toBeInTheDocument();
    expect(screen.queryByText("LINEAGE_ONLY_RECOVERY_ROW_SHOULD_HIDE")).toBeNull();
  });

  test("被手动恢复的源错误卡不再显示，恢复轮自身最终错误仍显示", () => {
    const recoveryChild = mk("user", {
      id: "u-manual-recovery-failed",
      text: "MANUAL_RECOVERY_CONTROL_ROW_SHOULD_HIDE",
      _recoveryOfClientMessageId: failedUser.id,
      _recoveryMode: "replay",
      _automaticRecovery: false,
    });
    render(
      <MessageList
        messages={[
          failedUser,
          mk("assistant", {
            id: "a-source-error-after-manual",
            text: "SOURCE_PARTIAL_ANSWER_AFTER_MANUAL_RECOVERY",
            _clientMessageId: failedUser.id,
            _errorCode: "model_capacity",
          }),
          recoveryChild,
          mk("assistant", {
            id: "a-manual-recovery-final-error",
            text: "RECOVERY_ROUND_FINAL_ERROR_SHOULD_SHOW",
            _clientMessageId: recoveryChild.id,
            _errorCode: "codex_route_unavailable",
          }),
        ]}
        sending={false}
        cb={{}}
        onRespondPermission={() => {}}
      />,
    );
    expect(screen.getByText("你是什么模型")).toBeInTheDocument();
    expect(screen.queryByText("MANUAL_RECOVERY_CONTROL_ROW_SHOULD_HIDE")).toBeNull();
    expect(screen.getByText("SOURCE_PARTIAL_ANSWER_AFTER_MANUAL_RECOVERY")).toBeInTheDocument();
    expect(screen.getByText("RECOVERY_ROUND_FINAL_ERROR_SHOULD_SHOW")).toBeInTheDocument();
    // W3:错误卡正文是错误目录的人话(codex_route_unavailable)。
    expect(screen.getByRole("alert")).toHaveTextContent("模型连接暂时不可用，请稍后重试。");
  });
});

describe("OCV5-307 从断点继续后已提交的失败卡收起", () => {
  const failedUser = mk("user", { id: "u-continued-source", text: "部署并验证", status: "sent" });
  const committed = (id: string, text: string) => mk("assistant", {
    id, text: "SOURCE_PARTIAL_ANSWER", _clientMessageId: failedUser.id, _errorCode: "engine_error",
    _errorCardSnapshot: { disposition: "card", tone: "red", title: "任务执行失败", message: text },
  });
  const child = (extra: Partial<ChatMessage>) => mk("user", {
    id: "u-continue-child", text: "↻ 从断点继续", status: "sent", _isAutoRetry: true,
    _recoveryOfClientMessageId: failedUser.id, _recoveryMode: "checkpoint",
    _automaticRecovery: false, ...extra,
  });
  const renderList = (messages: ChatMessage[]) => render(
    <MessageList messages={messages} sending={false}
      cb={{ onRegenerate: vi.fn(), onContinueInterrupted: vi.fn(),
        resolveInterruptedContinuation: () => undefined }}
      onRespondPermission={() => {}} />,
  );

  test("手动继续进行中：原失败卡与重新尝试一并收起", () => {
    renderList([failedUser, committed("a-committed", "首次提交的失败提示"), child({}),
      mk("assistant", { id: "a-resumed", text: "RESUMED_PROGRESS", _clientMessageId: "u-continue-child" })]);
    expect(screen.queryByText("首次提交的失败提示")).toBeNull();
    expect(screen.getByText("SOURCE_PARTIAL_ANSWER")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: /重新尝试|从断点继续/ })).toBeNull();
    expect(screen.getByText("RESUMED_PROGRESS")).toBeInTheDocument();
  });

  test("继续轮自己失败：只显示继续轮的真实失败卡", () => {
    renderList([failedUser, committed("a-committed", "首次提交的失败提示"), child({ status: "error" }),
      mk("assistant", { id: "a-child-error", text: "CHILD_REAL_FAILURE", _clientMessageId: "u-continue-child",
        _errorCode: "codex_route_unavailable" })]);
    expect(screen.queryByText("首次提交的失败提示")).toBeNull();
    expect(screen.getByText("SOURCE_PARTIAL_ANSWER")).toBeInTheDocument();
    expect(screen.getByText("CHILD_REAL_FAILURE")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toBeInTheDocument();
  });

  test("继续请求没发出去（无自身错误卡）或自动恢复：已见的失败卡保持可见", () => {
    const { unmount } = renderList([failedUser, committed("a-committed", "首次提交的失败提示"),
      child({ status: "error" })]);
    expect(screen.getAllByText("首次提交的失败提示").length).toBeGreaterThan(0);
    unmount();
    renderList([failedUser, committed("a-committed", "首次提交的失败提示"),
      child({ _automaticRecovery: true })]);
    expect(screen.getAllByText("首次提交的失败提示").length).toBeGreaterThan(0);
  });
});

describe("MessageList 每张调用卡 token 实时展示", () => {
  test("思考和工具卡保留自己的调用量，最终助手只显示时间积分请求ID", () => {
    const messages: ChatMessage[] = [
      mk("user", { id: "u-live-token", text: "继续" }),
      mk("thinking", {
        id: "th-live-token",
        text: "分析中",
        _callUsage: {
          callId: "a1-ccb-1",
          targetIds: ["th-live-token"],
          usage: { totalTokens: 64 },
        },
      }),
      mk("tool", {
        id: "tool-live-token",
        toolName: "Bash",
        inputJson: { command: "pwd" },
        _completed: false,
        _callUsage: {
          callId: "a1-ccb-2",
          targetIds: ["tool-live-token"],
          usage: { totalTokens: 128 },
        },
      }),
      mk("assistant", { id: "a-live-token", text: "阶段结果", usage: { totalTokens: 256, costCredits: "7", traceId: "live0001" } }),
      mk("plan", { id: "plan-live-token", text: "下一步计划" }),
    ];
    const view = render(
      <MessageList
        messages={messages}
        sending
        liveTurnUsage={{
          clientMessageId: "u-live-token",
          usage: { totalTokens: 256 },
        }}
        cb={{}}
        onRespondPermission={() => {}}
      />,
    );
    expect(screen.getByText("64")).toBeInTheDocument();
    expect(screen.getByText("128")).toBeInTheDocument();
    expect(screen.queryByText("256")).not.toBeInTheDocument();
    expect(screen.getByText("阶段结果")).toBeInTheDocument();
    expect(screen.queryByTestId("assistant-meta")).not.toBeInTheDocument();

    messages[2]._callUsage = {
      callId: "a1-ccb-2",
      targetIds: ["tool-live-token"],
      usage: { totalTokens: 2_048 },
    };
    messages[3] = { ...messages[3], usage: { totalTokens: 512, costCredits: "9", traceId: "live0002" } };
    view.rerender(
      <MessageList
        messages={messages}
        sending
        liveTurnUsage={{
          clientMessageId: "u-live-token",
          usage: { totalTokens: 512 },
        }}
        cb={{}}
        onRespondPermission={() => {}}
      />,
    );
    expect(screen.getByText("2.05k")).toBeInTheDocument();
    expect(screen.queryByText("128")).not.toBeInTheDocument();
    expect(screen.queryByText("512")).not.toBeInTheDocument();
    expect(screen.getByText("阶段结果")).toBeInTheDocument();
    expect(screen.queryByTestId("assistant-meta")).not.toBeInTheDocument();
    expect(screen.queryByText("256")).not.toBeInTheDocument();
    view.rerender(<MessageList messages={messages} sending={false} cb={{}} onRespondPermission={() => {}} />);
    expect(screen.getByText("64")).toBeInTheDocument();
    expect(screen.getByText("2.05k")).toBeInTheDocument();
    expect(screen.getByText("阶段结果")).toBeInTheDocument();
    const settledMeta = screen.getByTestId("assistant-meta");
    expect(settledMeta).toHaveTextContent("9 积分");
    expect(settledMeta.querySelector("time")).toHaveAttribute("datetime", new Date(1000).toISOString());
    expect(within(settledMeta).getByRole("button", { name: "复制请求ID live0002" })).toBeInTheDocument();
    expect(settledMeta).not.toHaveTextContent(/token|256|512/i);
  });

  test("浏览器估算和 exact 接棒均不在最终助手脚注打印", () => {
    const messages: ChatMessage[] = [
      mk("user", { id: "u-estimated-token", text: "继续" }),
      mk("tool", {
        id: "tool-estimated-token",
        toolName: "Bash",
        inputJson: { command: "pwd" },
        _completed: false,
      }),
      mk("assistant", { id: "a-estimated-token", text: "处理中", usage: { totalTokens: 128, costCredits: "2", traceId: "estim001" } }),
    ];
    const view = render(
      <MessageList
        messages={messages}
        sending
        liveTurnUsage={{
          clientMessageId: "u-estimated-token",
          usage: { totalTokens: 128, estimated: true },
        }}
        cb={{}}
        onRespondPermission={() => {}}
      />,
    );
    expect(screen.queryByText("约128")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("本轮估算约 128 token")).not.toBeInTheDocument();
    expect(screen.getByText("处理中")).toBeInTheDocument();
    expect(screen.queryByTestId("assistant-meta")).not.toBeInTheDocument();
    messages[2] = { ...messages[2], usage: { totalTokens: 128, costCredits: "3", traceId: "estim002" } };

    view.rerender(
      <MessageList
        messages={messages}
        sending
        liveTurnUsage={{
          clientMessageId: "u-estimated-token",
          usage: { totalTokens: 128 },
        }}
        cb={{}}
        onRespondPermission={() => {}}
      />,
    );
    expect(screen.queryByText("128")).not.toBeInTheDocument();
    expect(screen.queryByText("约128")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("本轮估算约 128 token")).not.toBeInTheDocument();
    expect(screen.getByText("处理中")).toBeInTheDocument();
    expect(screen.queryByTestId("assistant-meta")).not.toBeInTheDocument();
    view.rerender(<MessageList messages={messages} sending={false} cb={{}} onRespondPermission={() => {}} />);
    expect(screen.getByText("处理中")).toBeInTheDocument();
    const settledMeta = screen.getByTestId("assistant-meta");
    expect(settledMeta).toHaveTextContent("3 积分");
    expect(settledMeta.querySelector("time")).toHaveAttribute("datetime", new Date(1000).toISOString());
    expect(within(settledMeta).getByRole("button", { name: "复制请求ID estim002" })).toBeInTheDocument();
    expect(settledMeta).not.toHaveTextContent(/token|约128|128/i);
  });

  test("历史轮恢复每张卡自己的 durable 调用消耗，不复制最终助手总量", () => {
    const messages: ChatMessage[] = [
      mk("user", { id: "u-history-token", text: "运行" }),
      mk("tool", {
        id: "tool-history-token",
        toolName: "Bash",
        inputJson: { command: "pwd" },
        _completed: true,
        _callUsage: {
          callId: "a1-ccb-1",
          targetIds: ["tool-history-token"],
          usage: { totalTokens: 111 },
        },
      }),
      mk("assistant", {
        id: "a-history-token",
        text: "完成",
        usage: { totalTokens: 333, costCredits: "11", traceId: "hist0001" },
      }),
    ];
    render(
      <MessageList
        messages={messages}
        sending={false}
        cb={{}}
        onRespondPermission={() => {}}
      />,
    );
    expect(screen.getByText("111")).toBeInTheDocument();
    expect(screen.queryByText("333")).not.toBeInTheDocument();
    expect(screen.getByTestId("assistant-row")).toHaveTextContent("完成");
    expect(screen.getByTestId("assistant-meta")).toHaveTextContent("11 积分");
    expect(within(screen.getByTestId("assistant-meta")).getByRole("button", { name: "复制请求ID hist0001" })).toBeInTheDocument();
    expect(screen.getByTestId("assistant-meta")).not.toHaveTextContent(/token/i);
  });

  test("旧缓存缺 targetIds/callId 的调用用量不会炸掉整条会话", () => {
    const legacy = mk("tool", {
      id: "legacy-call-usage",
      toolName: "Bash",
      inputJson: { command: "pwd" },
      _completed: true,
      _callUsage: {
        usage: { totalTokens: 42 },
      } as unknown as ChatMessage["_callUsage"],
    });
    render(
      <MessageList
        messages={[legacy, mk("assistant", { id: "legacy-call-answer", text: "正常回答" })]}
        sending={false}
        cb={{}}
        onRespondPermission={() => {}}
      />,
    );
    expect(screen.getByText("正常回答")).toBeInTheDocument();
    expect(screen.getByText("42")).toBeInTheDocument();
  });
});

describe("MessageList coalesceTeam 聚合(零回归关键路径)", () => {
  function g(id: string, text: string, extra: Partial<ChatMessage> = {}): ChatMessage {
    return { id, role: "agent-group", text, ts: 1000, _delegate: true, ...extra };
  }
  function renderList(messages: ChatMessage[]) {
    return render(
      <MessageList messages={messages} sending={false} cb={{}} onRespondPermission={() => {}} />,
    );
  }

  test("连续 ≥2 条 agent-group → 聚成团队面板", () => {
    renderList([g("g1", "任务A"), g("g2", "任务B")]);
    expect(screen.getByText("团队协作 · 2 个专家")).toBeInTheDocument();
  });

  test("旧缓存把 usage.delegates 存成对象时跳过成本聚合而不炸整条会话", () => {
    renderList([
      mk("assistant", {
        id: "legacy-delegates",
        text: "旧缓存回答仍应显示",
        usage: { delegates: { reviewer: "3", length: 1 } } as unknown as ChatMessage["usage"],
      }),
    ]);
    expect(screen.getByText("旧缓存回答仍应显示")).toBeInTheDocument();
  });

  test("单条 agent-group → 退化回 AgentGroupCard,不出团队面板", () => {
    renderList([g("g1", "独立任务", {
      _completed: true,
      childBlocks: [{ kind: "text", text: "独立任务真实过程" }],
    })]);
    expect(screen.queryByText(/团队协作/)).not.toBeInTheDocument();
    expect(screen.getByText("独立任务")).toBeInTheDocument(); // AgentGroupCard 头部
    fireEvent.click(screen.getByText("独立任务"));
    expect(screen.getByText("独立任务真实过程")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "查看原始完整记录" })).not.toBeInTheDocument();
  });

  test("被其它消息夹断的 agent-group → 不聚合(各自独立卡)", () => {
    renderList([g("g1", "任务A"), mk("user", { id: "u1", text: "插话" }), g("g2", "任务B")]);
    expect(screen.queryByText(/团队协作/)).not.toBeInTheDocument();
    expect(screen.getByText("任务A")).toBeInTheDocument();
    expect(screen.getByText("任务B")).toBeInTheDocument();
  });

  test("三条连续 → 团队面板计数为 3", () => {
    renderList([g("g1", "A"), g("g2", "B"), g("g3", "C")]);
    expect(screen.getByText("团队协作 · 3 个专家")).toBeInTheDocument();
  });

  // ── (turn 锚点, 叙事阶段) 归组:工具/thinking/骨架混排不劈裂,队长叙事文本才断组 ──
  test("同一 turn 内穿插工具行/thinking → 仍聚成一个团队面板(混排不劈裂)", () => {
    renderList([
      mk("user", { id: "u1", text: "组队" }),
      g("g1", "任务A"),
      mk("tool", { id: "t1", toolName: "Bash", _completed: true }),
      mk("thinking", { id: "th1", text: "思考下一步" }),
      g("g2", "任务B"),
    ]);
    expect(screen.getByText("团队协作 · 2 个专家")).toBeInTheDocument();
  });

  test("队长叙事文本行断组:文本之后的委派另起阶段,不吸回上方面板(时序诚实)", () => {
    renderList([
      mk("user", { id: "u1", text: "组队" }),
      g("g1", "任务A"),
      mk("assistant", { id: "a1", text: "队长阶段性整合" }),
      g("g2", "任务B"),
    ]);
    // 两个阶段各只有 1 个委派 → 都退化为单卡,不出面板;g2 按时序在文本之后。
    expect(screen.queryByText(/团队协作/)).not.toBeInTheDocument();
    expect(screen.getByText("任务A")).toBeInTheDocument();
    expect(screen.getByText("任务B")).toBeInTheDocument();
  });

  test("叙事断组后各阶段独立聚合:2 并行 + 文本 + 2 并行 → 两个面板", () => {
    renderList([
      mk("user", { id: "u1", text: "组队" }),
      g("g1", "A1"),
      g("g2", "A2"),
      mk("assistant", { id: "a1", text: "第一批完成,继续" }),
      g("g3", "B1"),
      g("g4", "B2"),
    ]);
    expect(screen.getAllByText("团队协作 · 2 个专家")).toHaveLength(2);
  });

  test("跨两轮的委派各自成面板(user 边界 = 独立 turn,不跨轮合并)", () => {
    renderList([
      mk("user", { id: "u1", text: "轮1" }),
      g("g1", "A1"),
      g("g2", "A2"),
      mk("user", { id: "u2", text: "轮2" }),
      g("g3", "B1"),
      g("g4", "B2"),
    ]);
    expect(screen.getAllByText("团队协作 · 2 个专家")).toHaveLength(2);
  });

  test("server 骨架行与本地富卡混排同一 turn → 聚一个面板,超时成员单独计数", () => {
    const serverMember: ChatMessage = {
      id: "srv-g2",
      role: "agent-group",
      text: "server 队员",
      ts: 1000,
      _source: "server",
      _delegate: true,
      _delegateGoal: "server 队员",
      _completed: true,
      _delegateStatus: "timeout",
    };
    renderList([
      mk("user", { id: "u1", text: "组队" }),
      g("g1", "本地队员", { _completed: true }),
      mk("tool", { id: "t1", toolName: "Bash", _completed: true }),
      serverMember,
    ]);
    expect(screen.getByText("团队协作 · 2 个专家")).toBeInTheDocument();
    expect(screen.getByText(/1 完成/)).toBeInTheDocument();
    expect(screen.getByText(/1 超时/)).toBeInTheDocument();
  });

  test("旧缓存 empty incremental 自愈后：团队面板与用户问答 DOM 都在最终答复前", async () => {
    const user = mk("user", {
      id: "u-order",
      text: "一起排查",
      _orderSeq: 1,
      _source: "server",
    });
    const final = mk("assistant", {
      id: "a-order",
      text: "最终修复结论",
      _orderSeq: 2,
      _source: "server",
      _clientMessageId: user.id,
    });
    const poisoned = [
      user,
      final,
      g("g-order-1", "排查前端", { _completed: true }),
      g("g-order-2", "排查同步", { _completed: true }),
      mk("permission", {
        id: "p-order",
        toolName: "AskUserQuestion",
        requestId: "req-order",
        _resolved: true,
        _behavior: "deny",
        _settledReason: "disconnect",
        inputJson: { questions: [{ question: "是否继续？", options: [{ label: "继续" }] }] },
      }),
    ];
    const repaired = applyServerIncremental(poisoned, []);

    const { container } = renderList(repaired);
    await screen.findByText("最终修复结论");
    const team = container.querySelector('[data-testid="team-panel"]')!;
    const permission = container.querySelector('[data-testid="permission-card"]')!;
    const assistant = screen.getByText("最终修复结论").closest('[data-testid="assistant-row"]')!;
    expect(team.compareDocumentPosition(permission) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(permission.compareDocumentPosition(assistant) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText("连接断开，已自动拒绝")).toBeInTheDocument();
  });
});

describe("AgentGroupCard server-authored 骨架行渲染(债A)", () => {
  test("无 childBlocks 的 server 骨架行 → 骨架卡:目标 + 完成徽记 + 结果摘要", () => {
    renderMsg(
      mk("agent-group", {
        id: "srv-g",
        _source: "server",
        _delegate: true,
        text: "跨设备研究",
        _delegateGoal: "跨设备研究",
        _completed: true,
        _delegateStatus: "ok",
        _resultPreview: "server 端结果摘要",
      }),
    );
    expect(screen.getByText("跨设备研究")).toBeInTheDocument(); // 目标(表头)
    expect(screen.getByText("完成")).toBeInTheDocument(); // 终态徽记
    expect(screen.getByText("server 端结果摘要")).toBeInTheDocument(); // resultSummary(折叠态页脚)
  });

  test("server 骨架行 status=timeout → 超时徽记(即使 _completed 缺省)", () => {
    renderMsg(
      mk("agent-group", {
        id: "srv-t",
        _source: "server",
        _delegate: true,
        text: "超时任务",
        _delegateStatus: "timeout",
      }),
    );
    expect(screen.getByText("超时")).toBeInTheDocument();
    expect(screen.queryByText("运行中")).not.toBeInTheDocument(); // server 行永不"运行中"
  });

  test("多枚终态徽记与成本在窄屏可换行，信息仍完整", () => {
    renderMsg(
      mk("agent-group", {
        id: "srv-review",
        _source: "server",
        _delegate: true,
        _delegateAgentId: "hidden-reviewer",
        text: "质量审查",
        _completed: true,
        _reviewVerdict: "PASS",
      }),
    );
    const verdict = screen.getByText("通过");
    expect(screen.getByText("完成")).toBeInTheDocument();
    expect(verdict.parentElement).toHaveClass("flex-wrap", "max-w-[55%]");
  });
});

describe("审查裁决徽记 + per-delegate 成本(债C/债D)", () => {
  function g(id: string, text: string, extra: Partial<ChatMessage> = {}): ChatMessage {
    return { id, role: "agent-group", text, ts: 1000, _delegate: true, ...extra };
  }
  function renderList(messages: ChatMessage[]) {
    return render(
      <MessageList messages={messages} sending={false} cb={{}} onRespondPermission={() => {}} />,
    );
  }

  test("单个审查员委派卡(退化态,经 MessageRenderer)→ 头部 PASS 徽记 + delegateCost 积分", () => {
    render(
      <MessageRenderer
        message={mk("agent-group", {
          text: "审查草稿",
          _delegate: true,
          _delegateAgentId: "hidden-reviewer",
          _completed: true,
          _delegateStatus: "ok",
          _reviewVerdict: "PASS",
        })}
        sig="agverdict"
        isLast={false}
        sending={false}
        inActiveTurn={false}
        delegateCost="7"
        cb={{}}
        onRespondPermission={() => {}}
      />,
    );
    expect(screen.getByText("通过")).toBeInTheDocument();
    expect(screen.getByText("7 积分")).toBeInTheDocument();
  });

  test("单个审查员卡 NEEDS_FIX → 「未通过」徽记(执行态 ok 与裁决正交)", () => {
    render(
      <MessageRenderer
        message={mk("agent-group", {
          text: "审查草稿",
          _delegate: true,
          _delegateAgentId: "hidden-reviewer",
          _completed: true,
          _delegateStatus: "ok",
          _reviewVerdict: "NEEDS_FIX",
        })}
        sig="agnf"
        isLast={false}
        sending={false}
        inActiveTurn={false}
        cb={{}}
        onRespondPermission={() => {}}
      />,
    );
    expect(screen.getByText("未通过")).toBeInTheDocument();
    expect(screen.getByText("完成")).toBeInTheDocument(); // 执行态徽记照常
  });

  test("coalesceTeam:审查员卡永不入面板;usage.delegates 按 agentId 落到各自单卡", () => {
    renderList([
      mk("user", { id: "u1", text: "组队" }),
      g("g1", "审查", { _delegateAgentId: "hidden-reviewer", _completed: true, _reviewVerdict: "PASS" }),
      g("g2", "写代码", { _delegateAgentId: "coding-assistant", _completed: true }),
      mk("assistant", {
        id: "a1",
        text: "完成",
        usage: {
          delegates: [
            { agentId: "hidden-reviewer", costCredits: "3" },
            { agentId: "coding-assistant", costCredits: "5" },
          ],
        },
      }),
    ]);
    // 审查员被排除后本阶段只剩 1 个可入面板成员 → 无面板,两张单卡各带成本/裁决。
    expect(screen.queryByText(/团队协作/)).not.toBeInTheDocument();
    expect(screen.getByText("3 积分")).toBeInTheDocument();
    expect(screen.getByText("5 积分")).toBeInTheDocument();
    expect(screen.getByText("通过")).toBeInTheDocument();
  });

  test("典型团队叙事流:并行批次面板 → 队长整合文本 → 审查卡按时序独立在后(债D 成本齐全)", () => {
    const { container } = renderList([
      mk("user", { id: "u1", text: "组队" }),
      g("g1", "调研", { _delegateAgentId: "research-assistant", _completed: true }),
      g("g2", "写代码", { _delegateAgentId: "coding-assistant", _completed: true }),
      mk("assistant", {
        id: "a1",
        text: "队长整合结论",
        usage: {
          delegates: [
            { agentId: "research-assistant", costCredits: "2" },
            { agentId: "coding-assistant", costCredits: "5" },
            { agentId: "hidden-reviewer", costCredits: "3" },
          ],
        },
      }),
      g("g3", "审查草稿", { _delegateAgentId: "hidden-reviewer", _completed: true, _reviewVerdict: "PASS" }),
    ]);
    // 面板只含并行两人;审查卡独立出现,且 DOM 顺序在整合文本之后。
    expect(screen.getByText("团队协作 · 2 个专家")).toBeInTheDocument();
    expect(screen.getByText("通过")).toBeInTheDocument();
    const html = container.innerHTML;
    expect(html.indexOf("队长整合结论")).toBeGreaterThan(html.indexOf("团队协作"));
    expect(html.indexOf("审查草稿")).toBeGreaterThan(html.indexOf("队长整合结论"));
    // 审查卡自己的成本徽记(单卡 delegateCost 路径)。
    expect(screen.getByText("3 积分")).toBeInTheDocument();
  });
});

describe("MetaRow turn 终态门控(积分/请求ID 不得先于 turn 结束出现)", () => {
  const withUsage = (): ChatMessage[] => [
    mk("user", { id: "u1", text: "提问" }),
    mk("assistant", {
      id: "a1",
      text: "队长引擎已收笔,但审查编排还在跑",
      _completed: true,
      usage: { traceId: "trace1234abcd", costCredits: "42" },
    }),
  ];
  test("turn 进行中(sending=true)且行属活跃段 → 尾注不渲染", () => {
    render(
      <MessageList messages={withUsage()} sending={true} cb={{}} onRespondPermission={() => {}} />,
    );
    expect(screen.queryByText(/42 积分/)).not.toBeInTheDocument();
    expect(screen.queryByText(/#trace123/)).not.toBeInTheDocument();
  });
  test("turn 结束(sending=false)→ 尾注照常渲染", () => {
    render(
      <MessageList messages={withUsage()} sending={false} cb={{}} onRespondPermission={() => {}} />,
    );
    expect(screen.getByText(/42 积分/)).toBeInTheDocument();
    expect(screen.getByText(/#trace123/)).toBeInTheDocument();
  });
  test("历史段行(后有新 user)在新 turn 进行中仍显示尾注(门控只作用于活跃段)", () => {
    render(
      <MessageList
        messages={[...withUsage(), mk("user", { id: "u2", text: "下一问" })]}
        sending={true}
        cb={{}}
        onRespondPermission={() => {}}
      />,
    );
    expect(screen.getByText(/42 积分/)).toBeInTheDocument();
  });
});

describe("MessageList 归档显式分页(§4/§5)", () => {
  const noArchive = { archivedCount: 0, archivedThroughSeq: 0, loading: false, error: false };
  function renderList(
    messages: ChatMessage[],
    archive?: Partial<typeof noArchive> & { onLoadOlder?: () => void | Promise<void> },
  ) {
    const onLoadOlder = archive?.onLoadOlder ?? (() => {});
    return render(
      <MessageList
        messages={messages}
        sending={false}
        cb={{}}
        onRespondPermission={() => {}}
        archive={archive ? { ...noArchive, ...archive, onLoadOlder } : undefined}
      />,
    );
  }
  // 轻量 user 行(无 _seq → archivedLoaded=0),批量造尾巴。
  function users(n: number): ChatMessage[] {
    return Array.from({ length: n }, (_, i) => mk("user", { id: `u${i}`, text: `m${i}` }));
  }

  test("已加载的 130 条热尾全部属于数据模型，非滚动面渲染完整列表", () => {
    renderList(users(130), { archivedCount: 500, archivedThroughSeq: 5 });
    expect(screen.getByText("m0")).toBeInTheDocument();
    expect(screen.getByText("m129")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /查看更早历史记录（还有 500 条）/ })).toBeInTheDocument();
  });

  test("无归档时不造客户端 100 条总量上限", () => {
    renderList(users(130));
    expect(screen.getByText("m0")).toBeInTheDocument();
    expect(screen.getByText("m129")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /查看更早历史记录/ })).toBeNull();
  });

  test("仅本轮还有未加载步骤时，自动补齐且不显示加载按钮", async () => {
    const onLoadOlderLiveUnits = vi.fn(async () => ({ ok: true, hasMore: true }));
    render(
      <MessageList
        processDisclosure
        messages={[
          mk("user", { id: "u-open", text: "升级 codex" }),
          mk("tool", { id: "tool-open", toolName: "Bash", text: "ls", output: "ok", _completed: true }),
          mk("thinking", { id: "think-open", text: "看看版本" }),
        ]}
        sending={false}
        cb={{}}
        onRespondPermission={() => {}}
        archive={{
          hasMore: false,
          loading: false,
          error: false,
          onLoadOlder: () => {},
          liveHasMoreBefore: true,
          liveUnitsCursor: "u:40",
          onLoadOlderLiveUnits,
        }}
      />,
    );
    expect(screen.queryByRole("button", { name: /查看更早历史记录/ })).toBeNull();
    expect(screen.getAllByTestId("process-toggle")).toHaveLength(1);
    const disclosure = screen.getByTestId("process-disclosure");
    expect(screen.getByText("升级 codex").closest("[data-testid=process-disclosure]")).toBeNull();
    expect(screen.queryByRole("button", { name: "加载更早的处理步骤" })).toBeNull();
    await waitFor(() => expect(onLoadOlderLiveUnits).toHaveBeenCalledTimes(1));
    expect(within(disclosure).queryByRole("button", { name: "加载更早的处理步骤" })).toBeNull();
  });

  test("游标前移后继续自动补齐更早步骤", async () => {
    const onLoadOlderLiveUnits = vi.fn(async () => ({ ok: true, hasMore: true }));
    const view = render(
      <MessageList
        processDisclosure
        sessionId="s-live"
        messages={[
          mk("user", { id: "u-cursor", text: "继续" }),
          mk("tool", { id: "tool-cursor", toolName: "Bash", text: "pwd", output: "ok", _completed: true }),
        ]}
        sending={false}
        cb={{}}
        onRespondPermission={() => {}}
        archive={{
          hasMore: false,
          loading: false,
          error: false,
          onLoadOlder: () => {},
          liveHasMoreBefore: true,
          liveUnitsCursor: "u:40",
          onLoadOlderLiveUnits,
        }}
      />,
    );
    await waitFor(() => expect(onLoadOlderLiveUnits).toHaveBeenCalledTimes(1));
    view.rerender(
      <MessageList
        processDisclosure
        sessionId="s-live"
        messages={[
          mk("user", { id: "u-cursor", text: "继续" }),
          mk("tool", { id: "tool-cursor", toolName: "Bash", text: "pwd", output: "ok", _completed: true }),
        ]}
        sending={false}
        cb={{}}
        onRespondPermission={() => {}}
        archive={{
          hasMore: false,
          loading: false,
          error: false,
          onLoadOlder: () => {},
          liveHasMoreBefore: true,
          liveUnitsCursor: "u:20",
          onLoadOlderLiveUnits,
        }}
      />,
    );
    await waitFor(() => expect(onLoadOlderLiveUnits).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("button", { name: "加载更早的处理步骤" })).toBeNull();
  });

  describe("本轮更早步骤补载", () => {
    type Page = { ok: boolean; error?: boolean; hasMore: boolean };
    const failed = { ok: false, error: true, hasMore: true };
    const loaded = { ok: true, hasMore: false };
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });
    const tick = async (ms = 0) => {
      await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    };
    const loader = () => screen.queryByTestId("older-live-steps-loader");
    const list = (onLoadOlderLiveUnits: () => Promise<Page>, liveUnitsCursor = "u:10", sessionId = "s-live-retry") => (
      <MessageList
        processDisclosure
        sessionId={sessionId}
        messages={[
          mk("user", { id: "u-live", text: "继续" }),
          mk("tool", { id: "tool-live", toolName: "Bash", text: "pwd", output: "ok", _completed: true }),
        ]}
        sending
        cb={{}}
        onRespondPermission={() => {}}
        archive={{
          ...noArchive, onLoadOlder: () => {}, liveHasMoreBefore: true, liveUnitsCursor, onLoadOlderLiveUnits,
        }}
      />
    );

    test("更早步骤加载失败时才出现重试，点击再请求一次", async () => {
      let finish!: (page: Page) => void;
      const load = vi.fn(async (): Promise<Page> => failed);
      render(list(load));
      await tick();
      await tick(1_499);
      expect(load).toHaveBeenCalledTimes(1);
      expect(loader()).toBeNull();
      await tick(1);
      await tick(5_000);
      expect(load).toHaveBeenCalledTimes(2);
      expect(screen.queryByText("加载失败，点击重试")).toBeNull();
      expect(screen.queryByRole("button", { name: "加载更早的处理步骤" })).toBeNull();
      const toggle = screen.getByTestId("process-toggle");
      expect(within(screen.getByTestId("process-stages")).getByRole("button", { name: "重试加载更早步骤" })).toBeEnabled();
      fireEvent.click(toggle);
      expect(loader()).toBeNull();
      fireEvent.click(toggle);
      load.mockImplementationOnce(() => new Promise<Page>((resolve) => { finish = resolve; }));
      const retry = screen.getByRole("button", { name: "重试加载更早步骤" });
      fireEvent.click(retry);
      expect(retry).toBeDisabled();
      expect(retry).toHaveAccessibleName("正在加载更早步骤…");
      fireEvent.click(retry);
      await act(async () => { finish(loaded); });
      await tick(5_000);
      expect(load).toHaveBeenCalledTimes(3);
      expect(loader()).toBeNull();
    });

    test("短暂失败后自动补齐，全程不显示重试入口", async () => {
      const load = vi.fn(async (): Promise<Page> => loaded).mockResolvedValueOnce(failed);
      render(list(load));
      await tick();
      expect(loader()).toBeNull();
      await tick(1_500);
      expect(load).toHaveBeenCalledTimes(2);
      expect(loader()).toBeNull();
    });

    test("严格模式不重复发起请求，切换会话后同名游标不继承旧页的失败", async () => {
      let finish!: (page: Page) => void;
      const old = vi.fn(() => new Promise<Page>((resolve) => { finish = resolve; }));
      const next = vi.fn(async () => loaded);
      const view = render(<StrictMode>{list(old)}</StrictMode>);
      expect(old).toHaveBeenCalledTimes(1);
      view.rerender(<StrictMode>{list(next, "u:10", "other")}</StrictMode>);
      await tick();
      expect(next).toHaveBeenCalledTimes(1);
      await act(async () => { finish(failed); });
      await tick(5_000);
      expect(old).toHaveBeenCalledTimes(1);
      expect(next).toHaveBeenCalledTimes(1);
      expect(loader()).toBeNull();
    });

    test("过期响应不重试也不误报加载失败", async () => {
      const load = vi.fn(async () => ({ ok: false, hasMore: true }));
      render(list(load));
      await tick();
      await tick(5_000);
      expect(load).toHaveBeenCalledTimes(1);
      expect(loader()).toBeNull();
    });

    test.each([1, 2])("失败 %i 次后游标更新，旧重试与提示不影响新页", async (attempts) => {
      const oldPage = vi.fn(async () => failed);
      const nextPage = vi.fn(async () => loaded);
      const view = render(list(oldPage));
      await tick();
      if (attempts === 2) await tick(1_500);
      expect(oldPage).toHaveBeenCalledTimes(attempts);
      expect(Boolean(loader())).toBe(attempts === 2);
      view.rerender(list(nextPage, "u:5"));
      await tick();
      expect(nextPage).toHaveBeenCalledTimes(1);
      expect(loader()).toBeNull();
      await tick(5_000);
      expect(oldPage).toHaveBeenCalledTimes(attempts);
      expect(nextPage).toHaveBeenCalledTimes(1);
      expect(loader()).toBeNull();
    });
  });

  test("既有更早对话又有本轮未加载步骤时，顶部按钮只翻对话", async () => {
    const onLoadOlder = vi.fn();
    const onLoadOlderLiveUnits = vi.fn(async () => ({ ok: true, hasMore: true }));
    render(
      <MessageList
        processDisclosure
        messages={[
          mk("user", { id: "u-both", text: "上一页问题" }),
          mk("tool", { id: "tool-both", toolName: "Bash", text: "pwd", output: "ok", _completed: true }),
        ]}
        sending={false}
        cb={{}}
        onRespondPermission={() => {}}
        archive={{
          hasMore: true,
          loading: false,
          error: false,
          onLoadOlder,
          liveHasMoreBefore: true,
          liveUnitsCursor: "u:15",
          onLoadOlderLiveUnits,
        }}
      />,
    );
    await waitFor(() => expect(onLoadOlderLiveUnits).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "查看更早历史记录" }));
    await waitFor(() => expect(onLoadOlder).toHaveBeenCalledTimes(1));
    expect(onLoadOlderLiveUnits).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "加载更早的处理步骤" })).toBeNull();
  });

  test("统一时间线保留最新思考、工具和回答，完成态思考默认折叠且可完整展开", () => {
    const rows = [
      mk("user", { id: "u-latest", text: "最新问题", ts: 1, _timelineRecord: true }),
      mk("thinking", {
        id: "thinking-latest",
        text: "最新真实思考",
        ts: 2,
        _timelineRecord: true,
        _timelineUnitKey: "tape:t:0:0:thinking-latest",
      }),
      mk("tool", {
        id: "tool-latest",
        text: "最新真实工具输出",
        output: "最新真实工具输出",
        toolName: "Bash",
        _completed: true,
        ts: 3,
        _timelineRecord: true,
        _timelineUnitKey: "tape:t:1:0:tool-latest",
      }),
      mk("assistant", {
        id: "answer-latest",
        text: "最新真实回答",
        ts: 4,
        _timelineRecord: true,
        _timelineUnitKey: "tape:t:2:0:answer-latest",
      }),
      mk("runtime-event", {
        id: "turn-process:stale",
        _turnTapeProcess: true,
        text: "绝不能展示",
      }),
    ];
    render(
      <MessageList messages={rows} sending={false} cb={{}} onRespondPermission={() => {}} />,
    );
    expect(screen.queryByText("最新真实思考")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /已思考/ }));
    expect(screen.getByText("最新真实思考")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /终端/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /终端/ }));
    expect(screen.getByText("最新真实工具输出")).toBeInTheDocument();
    expect(screen.getByText("最新真实回答")).toBeInTheDocument();
    expect(screen.queryByText(/Agent 调用过程|查看原始思考记录|绝不能展示/)).toBeNull();
  });

  test("统一时间线思考从实时态结束后自动折叠，点击仍恢复完整正文", () => {
    const thinking = mk("thinking", {
      id: "thinking-live-to-complete",
      text: "EXACT_LIVE_TO_COMPLETE_THINKING",
      ts: 2,
      _timelineRecord: true,
      _timelineUnitKey: "tape:t:0:0:thinking-live-to-complete",
    });
    const renderState = (sending: boolean) => (
      <MessageList
        messages={[thinking]}
        sending={sending}
        cb={{}}
        onRespondPermission={() => {}}
      />
    );
    const view = render(renderState(true));

    expect(screen.getByRole("button", { name: "思考过程" })).toBeInTheDocument();
    expect(screen.getByText("EXACT_LIVE_TO_COMPLETE_THINKING")).toBeInTheDocument();

    view.rerender(renderState(false));

    expect(screen.queryByText("EXACT_LIVE_TO_COMPLETE_THINKING")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /已思考/ }));
    expect(screen.getByText("EXACT_LIVE_TO_COMPLETE_THINKING")).toBeInTheDocument();
  });

  test("自动恢复只保留原问题、真实过程和最终结果，不展示控制 user 行或中间错误卡", () => {
    const rows: ChatMessage[] = [
      mk("user", { id: "retry-root", text: "原始用户问题", status: "error", ts: 1 }),
      mk("assistant", {
        id: "retry-intermediate-error",
        text: "INTERMEDIATE_ERROR_SHOULD_HIDE",
        ts: 2,
        _source: "server",
        _clientMessageId: "retry-root",
        _errorCode: "model_capacity",
      }),
      mk("user", {
        id: "retry-child",
        text: "AUTO_RETRY_CONTROL_ROW_SHOULD_HIDE",
        ts: 3,
        _source: "server",
        _isAutoRetry: true,
        _automaticRecovery: true,
        _recoveryOfClientMessageId: "retry-root",
      }),
      mk("thinking", {
        id: "retry-thinking",
        text: "恢复后的真实过程",
        ts: 4,
        _source: "server",
        _clientMessageId: "retry-child",
      }),
      mk("assistant", {
        id: "retry-final",
        text: "最终恢复结果",
        ts: 5,
        _source: "server",
        _clientMessageId: "retry-child",
      }),
    ];
    render(<MessageList messages={rows} sending={false} cb={{}} onRespondPermission={() => {}} />);
    expect(screen.getByText("原始用户问题")).toBeInTheDocument();
    expect(screen.getByText("最终恢复结果")).toBeInTheDocument();
    expect(screen.queryByText("INTERMEDIATE_ERROR_SHOULD_HIDE")).toBeNull();
    expect(screen.queryByText("AUTO_RETRY_CONTROL_ROW_SHOULD_HIDE")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /已思考/ }));
    expect(screen.getByText("恢复后的真实过程")).toBeInTheDocument();
  });

  test("缺 id 的坏消息只变成占位，前后正常消息仍渲染", () => {
    render(
      <MessageList
        messages={[
          mk("user", { id: "u-ok", text: "正常用户问题" }),
          { role: "assistant", text: "缺 id 的坏行", ts: 2 } as unknown as ChatMessage,
          mk("assistant", { id: "a-ok", text: "正常助手回复" }),
        ]}
        sending={false}
        cb={{}}
        onRespondPermission={() => {}}
      />,
    );
    expect(screen.getByText("正常用户问题")).toBeInTheDocument();
    expect(screen.getByText("正常助手回复")).toBeInTheDocument();
    expect(screen.getByText("该条内容暂时无法显示")).toBeInTheDocument();
  });

  test("生产滚动容器尚未绑定时不先挂载整个超长会话", () => {
    render(
      <MessageList
        messages={users(10_000)}
        sending={false}
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={null}
      />,
    );
    expect(screen.queryByText("正在准备会话…")).toBeNull();
    expect(screen.queryByText("m0")).toBeNull();
    expect(screen.queryByText("m9999")).toBeNull();
  });

  test("滚动到任意位置都不会触发历史请求", async () => {
    const onLoadOlder = vi.fn();
    const scroller = document.createElement("div");
    scroller.className = "chat-scroll-area";
    document.body.appendChild(scroller);
    render(
      <MessageList
        messages={[
          ...users(300).map((message, index) => ({
            ...message,
            id: `tail-${index}`,
            text: `很长的最终尾部 ${index}`,
            ts: index + 2,
          })),
        ]}
        sending={false}
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
        historyGeneration="far-control"
        archive={{ ...noArchive, archivedCount: 100, archivedThroughSeq: 5, onLoadOlder }}
      />,
    );
    fireEvent.wheel(scroller, { deltaY: -600 });
    fireEvent.scroll(scroller, { target: { scrollTop: 0 } });
    await act(async () => {});
    expect(onLoadOlder).not.toHaveBeenCalled();
    scroller.remove();
  });

  test("任何 runtime 传输审计记录都不进入会话卡片，真实 Agent 记录完整保留", () => {
    const onRegenerate = vi.fn();
    const visible: ChatMessage[] = [
      mk("user", { id: "u-visible", text: "可见提问", status: "sent", ts: 1 }),
      mk("runtime-event", {
        id: "turn-process:tape-visible",
        text: "",
        ts: 1,
        _turnTapeProcess: true,
        _turnTapeProcessExpanded: true,
        _turnTapeProcessCursor: null,
        _turnTapeId: "tape-visible",
      }),
      mk("thinking", { id: "th-visible", text: "**可见思考**", ts: 2 }),
      mk("tool", {
        id: "tool-visible",
        text: "",
        toolName: "exec_command",
        inputJson: { cmd: "printf ok" },
        output: "ok",
        _completed: true,
        ts: 3,
      }),
      mk("runtime-event", {
        id: "runtime-progress-visible",
        text: "",
        ts: 3.5,
        _runtimeSource: "gateway",
        _runtimeEvent: { type: "progress", subtype: "tool_delta", exact: "非重复运行事件" },
      }),
      mk("assistant", { id: "a-visible", text: "可见最终答复", ts: 4 }),
    ];
    const runtime = Array.from({ length: 193 }, (_, i) => ({
      id: `runtime-${i}`,
      role: "runtime-event",
      text: "",
      ts: 5 + i,
      _runtimeSource: "ccb",
      _runtimeEvent: { type: "stream_event", event: { index: i } },
    })) as unknown as ChatMessage[];
    const bashTails = Array.from({ length: 80 }, (_, i) => ({
      id: `bash-tail-${i}`,
      role: "runtime-event",
      text: "",
      ts: 210 + i,
      _runtimeSource: "ccb",
      _runtimeEvent: {
        type: "system",
        subtype: "bash_output_tail",
        tool_use_id: "tool-visible",
        tail: `真实后台输出 ${i}`,
        total_bytes: i + 1,
      },
    })) as unknown as ChatMessage[];
    const batchLocator = mk("runtime-event", {
      id: "srv-turn-runtime-batch-0-127-aabbccddeeff",
      text: "",
      ts: 300,
      _payloadDeferred: true,
      _turnTapeId: "tape-visible",
      _recordOrdinal: 99,
    });
    const onFetchTapeRecordPayload = vi.fn().mockResolvedValue([
      mk("runtime-event", {
        id: "batch-duplicate",
        _runtimeSource: "ccb",
        _runtimeEvent: { type: "stream_event", event: { type: "message_delta" } },
      }),
      mk("runtime-event", {
        id: "batch-progress",
        _runtimeSource: "ccb",
        _runtimeEvent: { type: "tool_progress", tool_use_id: "tool-visible", elapsed_time_seconds: 1 },
      }),
    ]);

    render(
      <MessageList
        messages={[...visible, ...runtime, ...bashTails, batchLocator]}
        sending={false}
        cb={{ onRegenerate, onFetchTapeRecordPayload }}
        onRespondPermission={() => {}}
      />,
    );

    expect(screen.getByText("可见提问")).toBeInTheDocument();
    expect(screen.getByText("可见最终答复")).toBeInTheDocument();
    expect(screen.getByText(/已思考/)).toBeInTheDocument();
    expect(within(openAssistantMenu()).getByRole("menuitem", { name: "重新生成" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /progress · tool_delta/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /bash_output_tail/ })).toBeNull();
    expect(onFetchTapeRecordPayload).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /tool_progress/ })).toBeNull();
    expect(screen.queryAllByText("查看原始记录")).toHaveLength(0);
  });

  test("未识别的 immutable tape 角色不会被静默丢弃", () => {
    const marker = "EXACT_FUTURE_ROLE_PAYLOAD";
    renderMsg({
      id: "future-role-1",
      role: "future-engine-event" as ChatMessage["role"],
      text: marker,
      ts: 1,
      _turnTapeId: "tape-future-role",
      _turnTapeComplete: true,
    });

    expect(screen.getByText("原始 Agent 记录 · future-engine-event")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /原始 Agent 记录/ }));
    expect(document.body.textContent).toContain(marker);
  });

  test("统一时间线中的未来角色即使没有 tape id 也不会被静默丢弃", () => {
    const marker = "EXACT_FUTURE_TIMELINE_PAYLOAD";
    renderMsg({
      id: "future-timeline-role-1",
      role: "future-timeline-event" as ChatMessage["role"],
      text: marker,
      ts: 2,
      _timelineRecord: true,
      _timelineUnitKey: "outer:88:future-timeline-role-1",
    });

    expect(screen.getByText("原始 Agent 记录 · future-timeline-event")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /原始 Agent 记录/ }));
    expect(document.body.textContent).toContain(marker);
  });

  test("计划卡普通流隐藏原始记录开关，仅只读/调试态保留完整事件序列入口", () => {
    const marker = "EXACT_PLAN_EVENT_HISTORY_MARKER";
    const planMsg: ChatMessage = {
      id: "plan-tape-1",
      role: "plan",
      text: "执行计划",
      ts: 1,
      steps: [{ step: "完成修复", status: "completed" }],
      _turnTapeId: "tape-plan",
      _turnTapeComplete: true,
      _eventHistory: [
        { kind: "plan", partial: true, future_field: marker },
        { kind: "plan", partial: false, steps: [{ step: "完成修复", status: "completed" }] },
      ],
    };
    renderMsg(planMsg);
    expect(screen.getByText("完成修复")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "查看原始计划记录" })).toBeNull();

    cleanup();
    renderMsg(planMsg, { readOnly: true });
    expect(document.body.textContent).not.toContain(marker);
    fireEvent.click(screen.getByRole("button", { name: "查看原始计划记录" }));
    expect(document.body.textContent).toContain(marker);
  });

  test("rolling old cache里的 substitution 行会被丢弃，不能覆盖真实答复", () => {
    const projection = mk("system", {
      id: "projection-checkpoint:tape-1",
      text: "绝不能展示的 checkpoint",
      _historyProjection: { kind: "legacy-checkpoint" },
    } as unknown as Partial<ChatMessage>);
    renderList([mk("assistant", { id: "answer", text: "正常答复" }), projection]);
    expect(screen.getByText("正常答复")).toBeInTheDocument();
    expect(screen.queryByText("绝不能展示的 checkpoint")).toBeNull();
  });

  test("本地翻尽 + 有归档未拉 → 只显示显式按钮，点击才加载一页", async () => {
    const onLoadOlder = vi.fn();
    renderList(users(3), { archivedCount: 500, archivedThroughSeq: 5, onLoadOlder });
    expect(onLoadOlder).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /查看更早历史记录（还有 500 条）/ }));
    await waitFor(() => expect(onLoadOlder).toHaveBeenCalledTimes(1));
  });

  test("生产滚动到顶部也不请求归档，只有点击按钮才请求", async () => {
    const onLoadOlder = vi.fn();
    const scroller = document.createElement("div");
    scroller.className = "chat-scroll-area";
    document.body.appendChild(scroller);
    render(
      <MessageList
        messages={users(30)}
        sending={false}
        cb={{}}
        onRespondPermission={() => {}}
        archive={{ ...noArchive, archivedCount: 500, archivedThroughSeq: 5, onLoadOlder }}
        scrollParent={scroller}
      />,
    );

    fireEvent.scroll(scroller, { target: { scrollTop: 0 } });
    await act(async () => {});
    expect(onLoadOlder).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /查看更早历史记录/ }));
    await waitFor(() => expect(onLoadOlder).toHaveBeenCalledTimes(1));
    scroller.remove();
  });

  test("统一历史请求在途时按钮原位禁用，不会发起第二条分页请求", async () => {
    let finishArchive!: () => void;
    const archivePage = new Promise<void>((resolve) => { finishArchive = resolve; });
    const onLoadOlder = vi.fn(() => archivePage);

    render(
      <MessageList
        messages={[mk("assistant", { id: "answer", text: "最新回答" })]}
        sending={false}
        cb={{}}
        onRespondPermission={() => {}}
        archive={{ ...noArchive, archivedCount: 20, archivedThroughSeq: 5, onLoadOlder }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /查看更早历史记录（还有 20 条）/ }));
    await waitFor(() => expect(onLoadOlder).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("button", { name: "加载中…" })).toBeDisabled();

    await act(async () => finishArchive());
    expect(onLoadOlder).toHaveBeenCalledTimes(1);
  });

  test("本地翻尽 + 无归档 → 无按钮", () => {
    renderList(users(3), { archivedCount: 0 });
    expect(screen.queryByRole("button", { name: /查看更早历史记录/ })).toBeNull();
  });

  test("云端加载中 → 原位禁用按钮并给出明确反馈", () => {
    renderList(users(3), { archivedCount: 500, archivedThroughSeq: 5, loading: true });
    const button = screen.getByRole("button", { name: "加载中…" });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("aria-busy", "true");
  });

  test("云端加载失败 → 按钮显示「加载失败，点击重试」且可点(重试)", async () => {
    const onLoadOlder = vi.fn();
    renderList(users(3), { archivedCount: 500, archivedThroughSeq: 5, error: true, onLoadOlder });
    const btn = screen.getByRole("button", { name: /加载失败，点击重试/ });
    expect(btn).not.toBeDisabled();
    fireEvent.click(btn);
    await waitFor(() => expect(onLoadOlder).toHaveBeenCalledTimes(1));
  });

  test("拉回一页归档后不回退本地翻页:带 _seq≤水位 的前插行可见,仍是云端态", () => {
    // 3 尾巴 + 100 已拉归档行(_seq 1..100 ≤ 水位 100);archivedCount 500。
    const archived: ChatMessage[] = Array.from({ length: 100 }, (_, i) =>
      mk("user", { id: `a${i}`, text: `arch${i}`, _seq: i + 1 }),
    );
    const tail: ChatMessage[] = Array.from({ length: 3 }, (_, i) =>
      mk("user", { id: `t${i}`, text: `tail${i}`, _seq: 200 + i }),
    );
    renderList([...archived, ...tail], { archivedCount: 500, archivedThroughSeq: 100 });
    // 刚拉回的归档行未被再次藏起 → arch0 / arch99 都在 DOM。
    expect(screen.getByText("arch0")).toBeInTheDocument();
    expect(screen.getByText("arch99")).toBeInTheDocument();
    // 仍是云端态,剩余 = 500-100 = 400；已加载行常驻，继续点击才取下一页。
    expect(screen.getByRole("button", { name: /查看更早历史记录（还有 400 条）/ })).toBeInTheDocument();
    expect(screen.queryByText(/加载更多历史/)).toBeNull();
  });
});

describe("连续 thinking 行渲染层合并(codex 空正文标题卡)", () => {
  function renderList(messages: ChatMessage[], sending = false) {
    return render(
      <MessageList messages={messages} sending={sending} cb={{}} onRespondPermission={() => {}} />,
    );
  }
  const think = (id: string, text: string): ChatMessage => mk("thinking", { id, text });

  test("连续多条 thinking(真实 codex 摘要)→ 合并成单张卡(分组数量=1)", () => {
    renderList([
      mk("user", { id: "u1", text: "演示工具卡", status: "sent" }),
      think("th1", THINKING_HEADLINES_ONLY),
      think("th2", THINKING_MULTI_SEGMENT),
    ]);
    // 完成态折叠,单一"已思考 · 摘要"表头 → 恰好 1 张思考卡(合并生效,非两排空卡)。
    expect(screen.getAllByText(/已思考/)).toHaveLength(1);
    // 折叠态摘要取最新段(th2)首个粗体标题。
    expect(screen.getByText(/已思考 · Creating generated tool-card-demo\.txt file/)).toBeInTheDocument();
  });

  test("组内末条流式(sending)→ 整卡稳定显示「思考过程」,不显示「已思考」", () => {
    renderList(
      [
        mk("user", { id: "u1", text: "q", status: "sent" }),
        think("th1", "**Step one**"),
        think("th2", "**Step two**"),
      ],
      true,
    );
    expect(screen.getByText("思考过程")).toBeInTheDocument();
    expect(screen.queryByText(/已思考/)).toBeNull();
  });

  test("中间夹 goal 行 → 打断 thinking，目标不进消息流", () => {
    renderList([
      mk("user", { id: "u1", text: "q", status: "sent" }),
      think("th1", "**Alpha**"),
      mk("goal", { id: "g1", text: "目标", goalStatus: "active" }),
      think("th2", "**Beta**"),
    ]);
    expect(screen.getAllByText(/已思考/)).toHaveLength(2);
    expect(screen.queryByText("目标")).toBeNull();
  });

  test("被会渲染的 assistant 叙事行打断 → 分成两张思考卡", () => {
    renderList([
      mk("user", { id: "u1", text: "q", status: "sent" }),
      think("th1", "**Alpha**"),
      mk("assistant", { id: "a1", text: "中间答复" }),
      think("th2", "**Beta**"),
    ]);
    expect(screen.getAllByText(/已思考/)).toHaveLength(2);
  });

  test("富化正文:`**标题**` 渲染为粗体,展开后 DOM 无裸星号", async () => {
    const { container } = renderList([
      mk("user", { id: "u1", text: "q", status: "sent" }),
      think("th1", THINKING_HEADLINES_ONLY),
    ]);
    // 完成态默认折叠 → 点开表头展开正文。
    fireEvent.click(screen.getByRole("button", { name: /已思考/ }));
    // Markdown 经 React.lazy 异步加载:占位期是含 `**` 的纯文本,富文本解析完成后 `**标题**`→<strong>。
    const strong = await screen.findByText("Planning tool usage strategy");
    expect(strong.tagName).toBe("STRONG");
    // 富化后整卡 DOM 不得残留裸 `**`(现网星号裸露 bug 的回归钉)。
    expect(container.textContent).not.toContain("**");
  });

  test("展开合并卡 → 两条 thinking 消息的段都在(多段渲染)", async () => {
    renderList([
      mk("user", { id: "u1", text: "q", status: "sent" }),
      think("th1", THINKING_HEADLINES_ONLY),
      think("th2", THINKING_MULTI_SEGMENT),
    ]);
    fireEvent.click(screen.getByRole("button", { name: /已思考/ }));
    // 首条消息(th1)末标题 + 末条消息(th2)末标题都被富化为粗体 → 证明两段都进了同一张卡。
    const s1 = await screen.findByText("Planning explicit collaboration spawn");
    expect(s1.tagName).toBe("STRONG");
    const s2 = await screen.findByText("Debugging template literal parsing");
    expect(s2.tagName).toBe("STRONG");
  });

  test("MessageRenderer 单条兜底路径:仍渲染单段思考卡(流式态)", () => {
    render(
      <MessageRenderer
        message={mk("thinking", { id: "solo", text: "推理中..." })}
        sig={messageSignature(mk("thinking", { id: "solo", text: "推理中..." }), { isLast: true, sending: true })}
        isLast={true}
        sending={true}
        inActiveTurn={true}
        cb={{}}
        onRespondPermission={() => {}}
      />,
    );
    expect(screen.getByText("思考过程")).toBeInTheDocument();
    expect(screen.getByText("推理中...")).toBeInTheDocument();
  });
});

describe("长时间线普通 DOM 分页与活跃状态稳定性", () => {
  const processRow = (
    id: string,
    pageKey: string,
    ordinal: number,
  ): ChatMessage => ({
    id,
    role: "system",
    text: `真实过程 ${id}`,
    ts: ordinal,
    _source: "server",
    _turnTapeId: "tape-chunks",
    _turnTapeOrdinal: ordinal,
    _turnTapeProcessLoadedFrom: "tape-chunks::sha::turn-process:tape-chunks",
    _turnTapeProcessPageKey: pageKey,
  } as ChatMessage);

  test("每条真实记录各占一个列表项，不按物理页合并成巨型滚动项", () => {
    const pageA = Array.from({ length: 70 }, (_, index) => processRow(`a-${index}`, "page-a", index));
    const pageB = Array.from({ length: 35 }, (_, index) => processRow(`b-${index}`, "page-b", 100 + index));
    const { container } = render(
      <MessageList
        messages={[...pageA, ...pageB]}
        sending={false}
        cb={{}}
        onRespondPermission={() => {}}
      />,
    );

    expect(container.querySelector("[data-tape-page-chunk]")).not.toBeInTheDocument();
    expect(container.querySelectorAll("[data-chat-virtual-key]")).toHaveLength(105);
    expect(screen.getByText("真实过程 a-0")).toBeInTheDocument();
    expect(screen.getByText("真实过程 b-34")).toBeInTheDocument();
  });

  test("sending 期间只有一份同 DOM 活动状态，tool/thinking/assistant 切换不再闪烁", () => {
    const user = mk("user", { id: "stable-user", text: "问题", status: "sent" });
    const tool = mk("tool", {
      id: "stable-tool",
      toolName: "Bash",
      inputJson: { command: "sleep 1" },
      _completed: false,
    });
    const view = render(
      <MessageList
        messages={[user, tool]}
        sending
        turnActivity={{ startedAt: Date.now(), agentName: "助手" }}
        cb={{}}
        onRespondPermission={() => {}}
      />,
    );
    const status = screen.getByLabelText("生成中");
    expect(screen.getAllByLabelText("生成中")).toHaveLength(1);

    const thinking = mk("thinking", { id: "stable-thinking", text: "真实思考过程" });
    view.rerender(
      <MessageList
        messages={[user, tool, thinking]}
        sending
        turnActivity={{ startedAt: Date.now(), agentName: "助手" }}
        cb={{}}
        onRespondPermission={() => {}}
      />,
    );
    expect(screen.getAllByLabelText("生成中")).toHaveLength(1);
    expect(screen.getByLabelText("生成中")).toBe(status);
    expect(screen.getByText("思考过程")).toBeInTheDocument();

    const assistant = mk("assistant", { id: "stable-answer", text: "正在生成正文" });
    view.rerender(
      <MessageList
        messages={[user, tool, thinking, assistant]}
        sending
        turnActivity={{ startedAt: Date.now(), agentName: "助手" }}
        cb={{}}
        onRespondPermission={() => {}}
      />,
    );
    expect(screen.getByText("正在生成正文")).toBeInTheDocument();
    expect(screen.queryByLabelText("生成中")).not.toBeInTheDocument();
    expect(screen.getByTestId("turn-activity-footer").querySelector(".bg-grad-cta")).toBeNull();
  });

  test("移动端冷会话首条记录未到时仍显示加载/活动状态，不留整屏空白", () => {
    const scroller = document.createElement("div");
    document.body.appendChild(scroller);
    render(
      <MessageList
        messages={[]}
        sending
        historyLoading
        turnActivity={{ startedAt: Date.now(), agentName: "助手" }}
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
      />,
      { container: scroller },
    );
    expect(screen.getByLabelText("生成中")).toBeInTheDocument();
    expect(screen.queryByLabelText("正在加载会话内容")).toBeNull();
  });

  test("新会话首条 optimistic 行走普通 DOM 短列表", () => {
    const scroller = document.createElement("div");
    document.body.appendChild(scroller);
    render(
      <MessageList
        messages={[mk("user", { id: "new-session-user", text: "第一条消息", status: "sending" })]}
        sending
        turnActivity={{ startedAt: Date.now(), agentName: "助手" }}
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
      />,
      { container: scroller },
    );

    expect(screen.getByTestId("timeline-short-list")).toBeInTheDocument();
    expect(screen.getByText("第一条消息")).toBeInTheDocument();
    expect(screen.getByLabelText("生成中")).toBeInTheDocument();
    expect(screen.getByTestId("turn-activity-footer").parentElement).toHaveClass("w-full");
    expect(screen.queryByTestId("virtuoso-item-list")).toBeNull();
    scroller.remove();
  });

  test("生产 Footer 组件身份稳定，stream delta 不重挂活动 DOM", async () => {
    const scroller = document.createElement("div");
    document.body.append(scroller);
    const history = Array.from({ length: 90 }, (_, index) =>
      mk("user", { id: "virtual-history-" + index, text: "历史记录 " + index, status: "sent" }),
    );
    const user = mk("user", { id: "virtual-user", text: "问题", status: "sent" });
    const tool = mk("tool", {
      id: "virtual-tool",
      toolName: "Bash",
      inputJson: { command: "sleep 1" },
      _completed: false,
    });
    const view = render(
      <MessageList
        messages={[...history, user, tool]}
        sending
        turnActivity={{ startedAt: Date.now(), agentName: "助手" }}
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
      />,
      { container: scroller },
    );
    expect(screen.getByTestId("timeline-short-list")).toBeInTheDocument();
    expect(screen.queryByTestId("virtuoso-item-list")).toBeNull();
    const status = await screen.findByLabelText("生成中");

    view.rerender(
      <MessageList
        messages={[...history, user, tool, mk("thinking", { id: "virtual-thinking", text: "真实思考" })]}
        sending
        turnActivity={{ startedAt: Date.now(), agentName: "助手" }}
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
      />,
    );
    expect(await screen.findByLabelText("生成中")).toBe(status);
    scroller.remove();
  });

  test("滚动容器首屏只挂最新一段，不把整段长会话一次性提交进 DOM", () => {
    const scroller = document.createElement("div");
    document.body.appendChild(scroller);
    const rows = Array.from({ length: 220 }, (_, index) =>
      mk("user", { id: "window-row-" + index, text: "历史记录 " + index, status: "sent" }),
    );
    render(
      <MessageList
        messages={rows}
        sending={false}
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
      />,
      { container: scroller },
    );
    expect(scroller.querySelectorAll("[data-chat-virtual-key]")).toHaveLength(TIMELINE_INITIAL_TAIL_ITEMS);
    expect(screen.getByText("历史记录 219")).toBeInTheDocument();
    expect(screen.queryByText("历史记录 0")).toBeNull();
    expect(screen.getByRole("button", { name: /查看更早历史记录（还有 140 条）/ })).toBeInTheDocument();
    scroller.remove();
  });

  test("流式追加不卸掉已挂载窗口顶部的行", () => {
    const scroller = document.createElement("div");
    document.body.appendChild(scroller);
    const rows = Array.from({ length: 220 }, (_, index) =>
      mk("user", { id: "append-row-" + index, text: "追加记录 " + index, status: "sent" }),
    );
    const view = render(
      <MessageList
        messages={rows}
        sending
        turnActivity={{ startedAt: Date.now(), agentName: "助手" }}
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
      />,
      { container: scroller },
    );
    expect(screen.getByText("追加记录 140")).toBeInTheDocument();
    expect(screen.queryByText("追加记录 139")).toBeNull();

    view.rerender(
      <MessageList
        messages={[
          ...rows,
          mk("user", { id: "append-row-220", text: "追加记录 220", status: "sending" }),
        ]}
        sending
        turnActivity={{ startedAt: Date.now(), agentName: "助手" }}
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
      />,
    );
    expect(screen.getByText("追加记录 140")).toBeInTheDocument();
    expect(screen.getByText("追加记录 220")).toBeInTheDocument();
    expect(screen.queryByText("追加记录 139")).toBeNull();
    scroller.remove();
  });

  test("上滚或点击按钮揭示已驻留更早行，且不发历史网络请求", async () => {
    const onLoadOlder = vi.fn();
    const scroller = document.createElement("div");
    document.body.appendChild(scroller);
    const rows = Array.from({ length: 220 }, (_, index) =>
      mk("user", { id: "expand-row-" + index, text: "驻留记录 " + index, status: "sent" }),
    );
    render(
      <MessageList
        messages={rows}
        sending={false}
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
        archive={{
          hasMore: true,
          loading: false,
          error: false,
          onLoadOlder,
        }}
      />,
      { container: scroller },
    );
    expect(scroller.querySelectorAll("[data-chat-virtual-key]")).toHaveLength(TIMELINE_INITIAL_TAIL_ITEMS);
    scroller.scrollTop = 0;
    fireEvent.scroll(scroller);
    await act(async () => {});
    expect(onLoadOlder).not.toHaveBeenCalled();
    const afterScroll = scroller.querySelectorAll("[data-chat-virtual-key]").length;
    expect(afterScroll).toBeGreaterThan(TIMELINE_INITIAL_TAIL_ITEMS);
    expect(afterScroll).toBeLessThan(rows.length);

    fireEvent.click(screen.getByRole("button", { name: /查看更早历史记录/ }));
    await act(async () => {});
    expect(onLoadOlder).not.toHaveBeenCalled();
    expect(scroller.querySelectorAll("[data-chat-virtual-key]").length).toBeGreaterThan(afterScroll);
    scroller.remove();
  });

  test("无 followBottomRef 时首次挂载仍贴底", () => {
    const scroller = document.createElement("div");
    document.body.appendChild(scroller);
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 200 });
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 800 });
    scroller.scrollTop = 0;
    const rows = Array.from({ length: 90 }, (_, index) =>
      mk("user", { id: "no-follow-snap-" + index, text: "只读贴底 " + index, status: "sent" }),
    );
    render(
      <MessageList
        messages={rows}
        sending={false}
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
      />,
      { container: scroller },
    );
    expect(scroller.scrollTop).toBe(800);
    scroller.remove();
  });

  test("首开内容高度晚长时跟随底部", () => {
    const observers: ResizeObserverCallback[] = [];
    vi.stubGlobal("ResizeObserver", class {
      constructor(cb: ResizeObserverCallback) {
        observers.push(cb);
      }
      observe() {}
      disconnect() {}
      unobserve() {}
    });
    const stick = createStickToBottomController();
    const followBottomRef = stick.canRestick;
    const scroller = document.createElement("div");
    document.body.appendChild(scroller);
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 200 });
    let height = 500;
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => height });
    scroller.scrollTop = 300;
    const rows = Array.from({ length: 90 }, (_, index) =>
      mk("user", { id: "late-grow-" + index, text: "晚长记录 " + index, status: "sent" }),
    );
    render(
      <MessageList
        messages={rows}
        sending={false}
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
        followBottomRef={followBottomRef}
      />,
      { container: scroller },
    );
    expect(observers.length).toBeGreaterThan(0);
    height = 900;
    act(() => {
      for (const cb of observers) cb([] as unknown as ResizeObserverEntry[], {} as ResizeObserver);
    });
    expect(followBottomRef.current).toBe(true);
    expect(scroller.scrollTop).toBe(700);
    vi.unstubAllGlobals();
    scroller.remove();
  });

  test("上滚后内容再长不拉回底部", () => {
    const observers: ResizeObserverCallback[] = [];
    vi.stubGlobal("ResizeObserver", class {
      constructor(cb: ResizeObserverCallback) {
        observers.push(cb);
      }
      observe() {}
      disconnect() {}
      unobserve() {}
    });
    const stick = createStickToBottomController();
    const followBottomRef = stick.canRestick;
    const scroller = document.createElement("div");
    document.body.appendChild(scroller);
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 200 });
    let height = 800;
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => height });
    scroller.scrollTop = 600;
    const rows = Array.from({ length: 90 }, (_, index) =>
      mk("user", { id: "stay-up-" + index, text: "上滚记录 " + index, status: "sent" }),
    );
    render(
      <MessageList
        messages={rows}
        sending={false}
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
        followBottomRef={followBottomRef}
      />,
      { container: scroller },
    );
    followBottomRef.current = false;
    scroller.scrollTop = 40;
    height = 1400;
    act(() => {
      for (const cb of observers) cb([] as unknown as ResizeObserverEntry[], {} as ResizeObserver);
    });
    expect(scroller.scrollTop).toBe(40);
    vi.unstubAllGlobals();
    scroller.remove();
  });

  test("向上扩窗口时 ResizeObserver 不把视口拽到底部", async () => {
    const observers: ResizeObserverCallback[] = [];
    vi.stubGlobal("ResizeObserver", class {
      constructor(cb: ResizeObserverCallback) {
        observers.push(cb);
      }
      observe() {}
      disconnect() {}
      unobserve() {}
    });
    const stick = createStickToBottomController();
    const followBottomRef = stick.canRestick;
    const scroller = document.createElement("div");
    document.body.appendChild(scroller);
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 200 });
    let height = 1000;
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => height });
    scroller.scrollTop = 0;
    const rows = Array.from({ length: 220 }, (_, index) =>
      mk("user", { id: "preserve-row-" + index, text: "驻留记录 " + index, status: "sent" }),
    );
    render(
      <MessageList
        messages={rows}
        sending={false}
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
        followBottomRef={followBottomRef}
      />,
      { container: scroller },
    );
    fireEvent.click(screen.getByRole("button", { name: /查看更早历史记录/ }));
    await act(async () => {});
    expect(followBottomRef.current).toBe(false);
    const topBeforeGrow = scroller.scrollTop;
    height = 1800;
    act(() => {
      for (const cb of observers) cb([] as unknown as ResizeObserverEntry[], {} as ResizeObserver);
    });
    expect(scroller.scrollTop).toBe(topBeforeGrow);
    expect(scroller.scrollTop).not.toBe(height);
    vi.unstubAllGlobals();
    scroller.remove();
  });

  test("视口足够高且窗口≥80 时只绘制附近行，数据窗口计数仍完整", async () => {
    const scroller = document.createElement("div");
    document.body.appendChild(scroller);
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 600 });
    scroller.scrollTop = 0;
    const rows = Array.from({ length: 220 }, (_, index) =>
      mk("user", { id: "paint-row-" + index, text: "绘制记录 " + index, status: "sent" }),
    );
    render(
      <MessageList
        messages={rows}
        sending={false}
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
      />,
      { container: scroller },
    );
    fireEvent.click(screen.getByRole("button", { name: /查看更早历史记录/ }));
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: /查看更早历史记录/ }));
    await act(async () => {});
    const list = screen.getByTestId("timeline-short-list");
    expect(list.getAttribute("data-timeline-window-count")).toBe("220");
    const painted = Number(list.getAttribute("data-timeline-paint-count"));
    // PAINT_ENABLE_ITEMS 160→80, overscan 改按像素后 PAINT_MIN_ITEMS 36→12；
    // 600px 视口邻域远小于整段 220 行，spacer 仍在。
    expect(painted).toBeGreaterThanOrEqual(PAINT_MIN_ITEMS);
    expect(painted).toBeLessThan(220);
    expect(
      scroller.querySelector("[data-testid=timeline-paint-spacer-bottom]") ||
      scroller.querySelector("[data-testid=timeline-paint-spacer-top]"),
    ).toBeTruthy();
    scroller.remove();
  });

  test("live→tape generation 变化不重挂活动 Footer，滚动身份保持", async () => {
    const scroller = document.createElement("div");
    document.body.appendChild(scroller);
    const user = mk("user", { id: "generation-user", text: "问题", status: "sent" });
    const activeRows = [
      user,
      ...Array.from({ length: 220 }, (_, index) =>
        mk("thinking", { id: "live-row-" + index, text: "实时记录 " + index }),
      ),
    ];
    const view = render(
      <MessageList
        messages={activeRows}
        sending
        turnActivity={{ startedAt: Date.now(), agentName: "助手" }}
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
        historyGeneration="generation-4"
      />,
      { container: scroller },
    );
    const before = await screen.findByLabelText("生成中");

    view.rerender(
      <MessageList
        messages={activeRows}
        sending
        turnActivity={{ startedAt: Date.now(), agentName: "助手" }}
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
        historyGeneration="generation-5"
      />,
    );

    expect(await screen.findByLabelText("生成中")).toBe(before);
    expect(screen.getByTestId("timeline-short-list")).toBeInTheDocument();
    expect(screen.queryByTestId("virtuoso-item-list")).toBeNull();
    scroller.remove();
  });

  test("同一 generation 的新 turn 不重挂活动 Footer，乐观用户行立即可见", async () => {
    const scroller = document.createElement("div");
    document.body.appendChild(scroller);
    const activeRows = Array.from({ length: 220 }, (_, index) =>
      mk("user", { id: "active-row-" + index, text: "历史记录 " + index, status: "sent" }),
    );
    const view = render(
      <MessageList
        messages={activeRows}
        sending
        turnActivity={{ startedAt: Date.now(), agentName: "助手" }}
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
        historyGeneration="generation-7"
      />,
      { container: scroller },
    );
    const before = await screen.findByLabelText("生成中");

    view.rerender(
      <MessageList
        messages={[
          ...activeRows,
          mk("user", { id: "new-active-turn", text: "新问题", status: "sending" }),
        ]}
        sending
        turnActivity={{ startedAt: Date.now(), agentName: "助手" }}
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
        historyGeneration="generation-7"
      />,
    );

    expect(await screen.findByLabelText("生成中")).toBe(before);
    expect(screen.getByText("新问题")).toBeInTheDocument();
    scroller.remove();
  });

  test("画窗开启且已离底时，乐观用户行仍绘制，不落进底 spacer", () => {
    const stick = createStickToBottomController();
    stick.following.current = false;
    const scroller = document.createElement("div");
    document.body.appendChild(scroller);
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 600 });
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 20_000 });
    scroller.scrollTop = 19_400;
    const history = Array.from({ length: 90 }, (_, index) =>
      mk("user", { id: "echo-hist-" + index, text: "历史记录 " + index, status: "sent" }),
    );
    const view = render(
      <MessageList
        messages={history}
        sending={false}
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
        followBottomRef={stick.canRestick}
      />,
      { container: scroller },
    );
    view.rerender(
      <MessageList
        messages={[
          ...history,
          mk("user", { id: "echo-user", text: "刚刚发送", status: "sending" }),
        ]}
        sending
        turnActivity={{ startedAt: Date.now(), agentName: "助手" }}
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
        followBottomRef={stick.canRestick}
      />,
    );
    expect(screen.getByText("刚刚发送")).toBeInTheDocument();
    const userRow = scroller.querySelector('[data-chat-virtual-key="echo-user"]');
    expect(userRow).toBeInstanceOf(HTMLElement);
    expect(userRow).toHaveClass("chat-timeline-row-live");
    scroller.remove();
  });

  test("贴底流式且本轮 user 靠近画窗时仍绘制用户气泡", () => {
    const stick = createStickToBottomController();
    const scroller = document.createElement("div");
    document.body.appendChild(scroller);
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 600 });
    const history = Array.from({ length: 80 }, (_, index) =>
      mk("user", { id: "stream-hist-" + index, text: "历史记录 " + index, status: "sent" }),
    );
    const user = mk("user", { id: "stream-user", text: "本轮问题", status: "sent" });
    const tools = Array.from({ length: 8 }, (_, index) =>
      mk("tool", {
        id: "stream-tool-" + index,
        toolName: "Bash",
        inputJson: { command: "echo " + index },
        _completed: true,
      }),
    );
    render(
      <MessageList
        messages={[...history, user, ...tools]}
        sending
        turnActivity={{ startedAt: Date.now(), agentName: "助手" }}
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
        followBottomRef={stick.canRestick}
      />,
      { container: scroller },
    );
    expect(screen.getByText("本轮问题")).toBeInTheDocument();
    expect(scroller.querySelector('[data-chat-virtual-key="stream-user"]')).toBeInstanceOf(HTMLElement);
    scroller.remove();
  });

  test("空闲贴底不钉上轮 user：尾部很长时用户行可卸出画窗", () => {
    const stick = createStickToBottomController();
    const scroller = document.createElement("div");
    document.body.appendChild(scroller);
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 600 });
    const history = Array.from({ length: 80 }, (_, index) =>
      mk("user", { id: "idle-hist-" + index, text: "历史记录 " + index, status: "sent" }),
    );
    const user = mk("user", { id: "idle-user", text: "上轮问题", status: "sent" });
    const tools = Array.from({ length: 40 }, (_, index) =>
      mk("tool", {
        id: "idle-tool-" + index,
        toolName: "Bash",
        inputJson: { command: "echo " + index },
        _completed: true,
      }),
    );
    render(
      <MessageList
        messages={[...history, user, ...tools]}
        sending={false}
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
        followBottomRef={stick.canRestick}
      />,
      { container: scroller },
    );
    expect(screen.queryByText("上轮问题")).toBeNull();
    expect(scroller.querySelector('[data-chat-virtual-key="idle-user"]')).toBeNull();
    scroller.remove();
  });

  test("后台恢复不重挂时间线，hidden→visible 后活动 Footer 身份保持", async () => {
    const scroller = document.createElement("div");
    document.body.appendChild(scroller);
    const rows = Array.from({ length: 220 }, (_, index) =>
      mk("user", { id: "foreground-row-" + index, text: "历史记录 " + index, status: "sent" }),
    );
    const visibility = { value: "visible" as DocumentVisibilityState };
    const visibilitySpy = vi.spyOn(document, "visibilityState", "get")
      .mockImplementation(() => visibility.value);
    const view = render(
      <MessageList
        messages={rows}
        sending
        turnActivity={{ startedAt: Date.now(), agentName: "助手" }}
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
        historyGeneration="generation-7"
      />,
      { container: scroller },
    );
    const before = await screen.findByLabelText("生成中");

    fireEvent(window, new Event("focus"));
    fireEvent(document, new Event("visibilitychange"));
    expect(await screen.findByLabelText("生成中")).toBe(before);

    visibility.value = "hidden";
    fireEvent(document, new Event("visibilitychange"));
    visibility.value = "visible";
    fireEvent(document, new Event("visibilitychange"));

    expect(await screen.findByLabelText("生成中")).toBe(before);
    expect(screen.queryByTestId("timeline-fatal-error")).toBeNull();
    visibilitySpy.mockRestore();
    view.unmount();
    scroller.remove();
  });

  test("贴底后空闲预热行高，用户手势立即中止", async () => {
    const queued: Array<() => void> = [];
    const cancelIdle = vi.fn();
    vi.stubGlobal("requestIdleCallback", (cb: () => void) => {
      queued.push(cb);
      return queued.length;
    });
    vi.stubGlobal("cancelIdleCallback", cancelIdle);
    const scroller = document.createElement("div");
    document.body.appendChild(scroller);
    const rows = Array.from({ length: 40 }, (_, index) =>
      mk("user", { id: "warm-row-" + index, text: "预热 " + index, status: "sent" }),
    );
    render(
      <MessageList
        messages={rows}
        sending={false}
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
      />,
      { container: scroller },
    );
    await act(async () => {});
    expect(queued.length).toBeGreaterThan(0);
    fireEvent.wheel(scroller);
    expect(cancelIdle).toHaveBeenCalled();
    vi.unstubAllGlobals();
    scroller.remove();
  });

  test("进会话即预取 MarkdownImpl chunk", () => {
    const spy = vi.spyOn(MarkdownMod, "prefetchMarkdownImpl");
    const scroller = document.createElement("div");
    document.body.appendChild(scroller);
    render(
      <MessageList
        messages={[mk("user", { id: "prefetch-user", text: "hi", status: "sent" })]}
        sending={false}
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
      />,
      { container: scroller },
    );
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
    scroller.remove();
  });

  test("初始尾部 deferred locator 不等 IntersectionObserver 即兑付", async () => {
    vi.stubGlobal("IntersectionObserver", class {
      observe() {}
      disconnect() {}
      unobserve() {}
      takeRecords() { return []; }
    });
    const onFetchTapeRecordPayload = vi.fn().mockResolvedValue([
      mk("assistant", { id: "eager-body", text: "提前兑付的正文" }),
    ]);
    const scroller = document.createElement("div");
    document.body.appendChild(scroller);
    const rows = [
      ...Array.from({ length: 12 }, (_, index) =>
        mk("user", { id: "eager-early-" + index, text: "早记录 " + index, status: "sent" }),
      ),
      mk("assistant", {
        id: "eager-body",
        text: "",
        _payloadDeferred: true,
        _turnTapeId: "tape-eager",
        _recordOrdinal: 3,
      }),
    ];
    render(
      <MessageList
        messages={rows}
        sending={false}
        cb={{ onFetchTapeRecordPayload }}
        onRespondPermission={() => {}}
        scrollParent={scroller}
      />,
      { container: scroller },
    );
    await waitFor(() => expect(onFetchTapeRecordPayload).toHaveBeenCalled());
    expect(await screen.findByText("提前兑付的正文")).toBeInTheDocument();
    vi.unstubAllGlobals();
    scroller.remove();
  });

  test("deferred late-delegate card keeps owner after Range body expand", async () => {
    const ownerTurn = "a".repeat(64);
    const continuationTurn = "c".repeat(64);
    const seen: ChatMessage[] = [];
    const real = AgentGroupCard;
    const spy = vi.spyOn(AgentGroupMod, "AgentGroupCard").mockImplementation((props) => {
      seen.push(props.msg);
      return real(props);
    });
    const onFetchTapeRecordPayload = vi.fn().mockResolvedValue([
      mk("agent-group", {
        id: "srv-late-agentgroup-dlg-late-1",
        text: "晚到子任务正文",
      }),
    ]);
    render(
      <MessageRenderer
        message={mk("agent-group", {
          id: "srv-late-agentgroup-dlg-late-1",
          text: "",
          _payloadDeferred: true,
          _payloadBytes: 1_100_000,
          _turnTapeId: "late-tape",
          _recordOrdinal: 0,
          _continuationOfTurnKey: ownerTurn,
          _delegateRunId: "dlg-late-1",
          _turnKey: continuationTurn,
        })}
        sig="late-deferred"
        isLast={false}
        sending={false}
        inActiveTurn={false}
        cb={{ onFetchTapeRecordPayload }}
        onRespondPermission={() => {}}
      />,
    );
    expect(await screen.findByText("晚到子任务正文")).toBeInTheDocument();
    expect(onFetchTapeRecordPayload).toHaveBeenCalled();
    const expanded = seen.at(-1);
    expect(expanded?._continuationOfTurnKey).toBe(ownerTurn);
    expect(expanded?._delegateRunId).toBe("dlg-late-1");
    expect(expanded?._turnKey).toBe(continuationTurn);
    spy.mockRestore();
  });
});

describe("context_rebuilt system 提示行(P0-5 降噪为极简人话分割线)", () => {
  test("role:'system' 上下文重建行 → 极简人话分割线渲染，不再重复引擎实现细节", () => {
    const text = "已重新加载会话上下文（最近 40 条对话摘要）。更早的细节助手可能记不全，如需引用旧内容可直接粘贴。";
    render(
      <MessageList
        messages={[
          mk("user", { id: "u1", text: "继续" }),
          mk("system", { id: "sys-ctxrebuild-s1-n1", text }),
        ]}
        sending={false}
        cb={{}}
        onRespondPermission={() => {}}
      />,
    );
    const divider = screen.getByTestId("context-rebuilt-divider");
    expect(divider).toHaveTextContent("已衔接近期对话，可继续交流");
    expect(screen.queryByText(/实时内容未完全加载/)).toBeNull();
  });
});

describe("MessageList 活跃段归属(turnSegment 收口)", () => {
  const todoTool = (id: string): ChatMessage =>
    mk("tool", {
      id,
      toolName: "TodoWrite",
      inputJson: { todos: [{ content: "旧任务", status: "in_progress" }] },
      _completed: true,
    });
  function renderList(messages: ChatMessage[], sending: boolean) {
    return render(
      <MessageList messages={messages} sending={sending} cb={{}} onRespondPermission={() => {}} />,
    );
  }

  test("当前 turn 的 TodoWrite 在发送中被抑制(HUD 接管)", () => {
    renderList([mk("user", { id: "u1", text: "做任务" }), todoTool("t1")], true);
    expect(screen.queryByText("任务列表")).toBeNull();
  });

  test("上一轮的 TodoWrite 在新 turn 中按历史段渲染只读卡(不再被抑制)", () => {
    renderList(
      [
        mk("user", { id: "u1", text: "做任务" }),
        todoTool("t1"),
        mk("user", { id: "u2", text: "换个话题" }),
      ],
      true,
    );
    expect(screen.getByText("任务列表")).toBeInTheDocument();
  });
});

// ═══════════════ 生成占位卡（需求 C）触发面 ═══════════════
describe("生成占位卡渲染", () => {
  const JOB = "a".repeat(32);

  test("本地占位行（imageEdit 提交）→ MessageList 拦截渲染占位卡", () => {
    render(
      <MessageList
        messages={[
          mk("user", { id: "u1", text: "把杯子改成玻璃杯" }),
          mk("system", {
            id: "ph1",
            _genPlaceholder: { jobId: JOB, aspect: "9:16", status: "running", startedAt: Date.now() },
          }),
        ]}
        sending={true}
        cb={{}}
        onRespondPermission={() => {}}
      />,
    );
    expect(screen.getByTestId("generating-placeholder")).toBeInTheDocument();
    expect(screen.getByText("正在生成 · 约几十秒")).toBeInTheDocument();
  });

  test("本地占位行 failed → 渲染失败态", () => {
    render(
      <MessageList
        messages={[
          mk("system", {
            id: "ph1",
            _genPlaceholder: {
              jobId: JOB,
              aspect: 1,
              status: "failed",
              startedAt: Date.now(),
              reason: "模型服务暂时不可用",
            },
          }),
        ]}
        sending={false}
        cb={{}}
        onRespondPermission={() => {}}
      />,
    );
    expect(screen.getByText("图片生成失败")).toBeInTheDocument();
    expect(screen.getByText("模型服务暂时不可用")).toBeInTheDocument();
  });

  test("模型原生 imagegen（codex:imageGeneration）running → 占位卡", () => {
    renderMsg(mk("tool", { toolName: "codex:imageGeneration", inputJson: { prompt: "a cat" } }));
    expect(screen.getByTestId("generating-placeholder")).toBeInTheDocument();
  });

  test("模型原生 imagegen 完成 → 回落 ToolCardSlot（不再出占位卡）", () => {
    renderMsg(
      mk("tool", {
        toolName: "codex:imageGeneration",
        _completed: true,
        inputJson: { prompt: "a cat", status: "completed", savedPath: "/gen/cat.png" },
      }),
    );
    expect(screen.queryByTestId("generating-placeholder")).toBeNull();
  });

  test("模型原生 imagegen 失败态（input.status=failed）→ 不出占位卡，回落工具卡", () => {
    renderMsg(
      mk("tool", { toolName: "codex:imageGeneration", inputJson: { prompt: "x", status: "failed" } }),
    );
    expect(screen.queryByTestId("generating-placeholder")).toBeNull();
  });
});

// ═══════════════ 评价反馈行只挂每轮末条 assistant 正文（boss 07-11） ═══════════════
describe("ResponseRating 只挂轮末条 assistant 正文(中间回复不出)", () => {
  // OCV5-359 去掉了「这条回复怎么样?」引导语,评价行以 thumb 所在的 response-rating 节点计数。
  const RATING = "response-rating";
  // 经 ResponseRatingProvider(非 null value)才会真正挂 ResponseRatingCard;App 侧同款包裹。
  function renderRatable(messages: ChatMessage[], sending = false) {
    return render(
      <ResponseRatingProvider value={{ ratings: new Map(), submit: () => {} }}>
        <MessageList messages={messages} sending={sending} cb={{}} onRespondPermission={() => {}} />
      </ResponseRatingProvider>,
    );
  }

  test("一轮含 文本A→工具卡→文本B(终态):A 底部无评价行、B 有", () => {
    const { container } = renderRatable([
      mk("user", { id: "u1", text: "提问" }),
      mk("assistant", { id: "aA", text: "第一段回复内容" }),
      mk("tool", { id: "t1", toolName: "Bash", _completed: true, output: "ok" }),
      mk("assistant", { id: "aB", text: "第二段回复内容", _completed: true }),
    ]);
    // 全轮只出 1 行评价(轮末条 B),中间段 A 不出。
    expect(screen.getAllByTestId(RATING)).toHaveLength(1);
    expect(screen.queryByText("这条回复怎么样?")).toBeNull();
    // 且这唯一的评价行位于末条 B 之后(DOM 顺序诚实:非误挂在中间段 A 上)。
    expect(screen.getByText("第二段回复内容")).toBeInTheDocument();
    const html = container.innerHTML;
    expect(html.indexOf(`data-testid="${RATING}"`)).toBeGreaterThan(html.indexOf("第二段回复内容"));
  });

  test("两个历史轮 → 各自末条都有评价(不是仅全会话末条)", () => {
    renderRatable([
      mk("user", { id: "u1", text: "轮1" }),
      mk("assistant", { id: "a1m", text: "轮1中间段" }),
      mk("tool", { id: "t1", toolName: "Bash", _completed: true }),
      mk("assistant", { id: "a1e", text: "轮1末尾段" }),
      mk("user", { id: "u2", text: "轮2" }),
      mk("assistant", { id: "a2e", text: "轮2末尾段" }),
    ]);
    // 轮1末尾 + 轮2末尾 各一行 = 2;轮1中间段不出。
    expect(screen.getAllByTestId(RATING)).toHaveLength(2);
  });

  test("流式中(sending)末条不出评价行(终态门控保留)", () => {
    // 末条即流式 assistant → isLive 抑制。
    renderRatable(
      [mk("user", { id: "u1", text: "问" }), mk("assistant", { id: "a1", text: "流式回复中" })],
      true,
    );
    expect(screen.queryByTestId(RATING)).toBeNull();
  });

  test("流式中:已完成的轮末条 assistant 亦不出(活跃段 sending 门控优先于 flag)", () => {
    // A 已完成(非 live)且是本轮末条正文,但本轮仍在流(后面挂着运行中的工具)→ 活跃段门控抑制。
    renderRatable(
      [
        mk("user", { id: "u1", text: "问" }),
        mk("assistant", { id: "aA", text: "已完成的一段", _completed: true }),
        mk("tool", { id: "t1", toolName: "Bash", _completed: false }),
      ],
      true,
    );
    expect(screen.queryByTestId(RATING)).toBeNull();
  });
});

describe("流式指针按 messageId 换行（A4）", () => {
  function sess() {
    return createSession({ id: "s1", agentId: "main" });
  }
  function msgFrame(over: Record<string, unknown>): OutboundMessageWire {
    return {
      type: "outbound.message",
      sessionKey: "agent:main:webchat:dm:s1",
      channel: "webchat",
      peer: { id: "s1", kind: "dm" },
      blocks: [],
      isFinal: false,
      ...over,
    } as unknown as OutboundMessageWire;
  }

  // chat.test.ts checks reducer IDs and rows. Here verify an actual mounted
  // renderer receives the next frame even though the row is mutated in place.
  test("缺省 messageId 的后续分片更新已挂载的正文，不丢字也不重复创建气泡", () => {
    const s = sess();
    const cb = {};
    const onRespondPermission = () => {};
    function renderFrame(frameSeq: number, text: string) {
      applyOutboundMessage(s, msgFrame({ frameSeq, blocks: [{ kind: "text", text }] }));
      const row = s.messages.find((m) => m.role === "assistant")!;
      return (
        <MessageRenderer
          message={row}
          sig={messageSignature(row, { isLast: true, sending: true })}
          isLast
          sending
          inActiveTurn
          cb={cb}
          onRespondPermission={onRespondPermission}
        />
      );
    }
    const view = render(renderFrame(1, "Hel"));
    const bubble = screen.getByTestId("assistant-row");
    expect(bubble).toHaveTextContent("Hel");
    view.rerender(renderFrame(2, "lo"));
    expect(screen.getByTestId("assistant-row")).toBe(bubble);
    expect(bubble).toHaveTextContent("Hello");
  });
});

describe("主时间线回到底部 FAB", () => {
  test("shouldShowScrollToBottom 仅在离底且有消息时为真", () => {
    expect(shouldShowScrollToBottom(false, 2)).toBe(true);
    expect(shouldShowScrollToBottom(true, 2)).toBe(false);
    expect(shouldShowScrollToBottom(undefined, 2)).toBe(false);
    expect(shouldShowScrollToBottom(false, 0)).toBe(false);
    expect(shouldShowScrollToBottom(false, 2, 8)).toBe(false);
    expect(shouldShowScrollToBottom(false, 2, 0)).toBe(false);
    expect(shouldShowScrollToBottom(false, 2, 81)).toBe(true);
  });

  test("离底时按钮可见，贴底时仍挂载但不可见不可点，点击调用显式 jumpToBottom", async () => {
    const jumpToBottom = vi.fn(() => { followBottomRef.current = true; scroller.scrollTop = 500; });
    const followBottomRef = {
      current: false,
      jumpToBottom,
      scrollToBottom: vi.fn(),
    };
    const scroller = document.createElement("div");
    Object.defineProperties(scroller, { scrollHeight: { value: 1000 }, clientHeight: { value: 500 } });
    document.body.appendChild(scroller);
    const rows = [
      mk("user", { id: "fab-u1", text: "问题", status: "replied" }),
      mk("assistant", { id: "fab-a1", text: "回答" }),
    ];
    const view = render(
      <MessageList
        messages={rows}
        sending={false}
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
        followBottomRef={followBottomRef}
      />,
      { container: scroller },
    );
    const btn = screen.getByTestId("scroll-to-bottom");
    expect(btn).toHaveAttribute("aria-label", "回到底部");
    expect(btn).toHaveAttribute("tabindex", "0");
    expect(btn.className).not.toContain("pointer-events-none");
    expect(btn.className).toContain("bg-elevated/90");
    expect(btn.className).toContain("border-border-control");
    expect(btn.className).toContain("backdrop-blur-md");
    expect(btn.className).toContain("left-1/2");
    expect(btn.className).toContain("-translate-x-1/2");
    expect(btn.className).not.toContain("right-0");
    expect(btn.className).not.toContain("bg-fg");
    const topFade = screen.getByTestId("timeline-top-fade");
    expect(topFade).toHaveClass("pointer-events-none", "sticky", "top-0", "h-3", "-mb-3", "bg-gradient-to-b", "from-bg");
    expect(screen.getByTestId("scroll-to-bottom-dock")).toHaveAttribute("data-visible", "true");
    jumpToBottom.mockClear();
    fireEvent.click(btn);
    expect(jumpToBottom).toHaveBeenCalledTimes(1);
    expect(jumpToBottom).toHaveBeenCalledWith(scroller);
    expect(followBottomRef.current).toBe(true);

    followBottomRef.current = true;
    view.rerender(
      <MessageList
        messages={rows}
        sending={false}
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
        followBottomRef={followBottomRef}
      />,
    );
    fireEvent.scroll(scroller);
    // 贴底后按钮**仍在 DOM 里**:它是滚动内容(ResizeObserver root)的子节点,随
    // following 挂载/卸载会改 scrollHeight → 浏览器 clamp → 被判成用户离底 → 再挂载,
    // 几何自激(2026-09-07 回弹复现根因)。只允许切 opacity/pointer-events。
    await waitFor(() => {
      expect(screen.getByTestId("scroll-to-bottom-dock")).toHaveAttribute("data-visible", "false");
    });
    const hidden = screen.getByTestId("scroll-to-bottom");
    expect(hidden.className).toContain("pointer-events-none");
    expect(hidden.className).toContain("opacity-0");
    expect(hidden).toHaveAttribute("tabindex", "-1");
    expect(screen.getByTestId("scroll-to-bottom-dock")).toHaveAttribute("aria-hidden", "true");
    scroller.remove();
  });

  test("按钮容器零高度且抵消 space-y 间距：following 翻转不改变滚动内容几何", () => {
    const followBottomRef = { current: false, jumpToBottom: vi.fn() };
    const scroller = document.createElement("div");
    Object.defineProperties(scroller, { scrollHeight: { value: 1000 }, clientHeight: { value: 500 } });
    document.body.appendChild(scroller);
    const rows = [
      mk("user", { id: "fab-geo-u1", text: "问题", status: "replied" }),
      mk("assistant", { id: "fab-geo-a1", text: "回答" }),
    ];
    render(
      <MessageList
        messages={rows}
        sending={false}
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
        followBottomRef={followBottomRef}
      />,
      { container: scroller },
    );
    const dock = screen.getByTestId("scroll-to-bottom-dock");
    // 列表根是 space-y-4:任何新增的流内子节点都会给前一个兄弟加 16px 下边距。
    // dock 自身 h-0 + -mt-4 把这 16px 抵消回去,总高与没有按钮时完全一致。
    expect(dock.className).toContain("h-0");
    expect(dock.className).toContain("-mt-4");
    expect(dock.className).toContain("sticky");
    const btn = screen.getByTestId("scroll-to-bottom");
    // 按钮脱离文档流(absolute),不参与父级高度计算。
    expect(btn.className).toContain("absolute");
    expect(dock.parentElement).toBe(screen.getByTestId("timeline-short-list"));
    scroller.remove();
  });

  test("无 controller（followBottomRef 缺省）时不渲染按钮容器", () => {
    const scroller = document.createElement("div");
    document.body.appendChild(scroller);
    render(
      <MessageList
        messages={[mk("assistant", { id: "fab-noctl-a1", text: "回答" })]}
        sending={false}
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
      />,
      { container: scroller },
    );
    expect(screen.queryByTestId("scroll-to-bottom-dock")).toBeNull();
    expect(screen.queryByTestId("scroll-to-bottom")).toBeNull();
    scroller.remove();
  });
});

describe("MessageList 会话内查找", () => {
  test("输入 query 计数正确、命中行有 data-find-current；下一处走 correctTo 且不调用 scrollIntoView", () => {
    const scroller = document.createElement("div");
    document.body.appendChild(scroller);
    const scrollIntoView = vi.spyOn(Element.prototype, "scrollIntoView");
    const followBottomRef = {
      current: true,
      correctTo: vi.fn(),
      scrollToBottom: vi.fn(),
    };
    const rows = [
      mk("user", { id: "find-u1", text: "苹果派", status: "sent" }),
      mk("assistant", { id: "find-a1", text: "苹果很好吃" }),
      mk("user", { id: "find-u2", text: "香蕉", status: "sent" }),
      mk("tool", { id: "find-t1", text: "苹果工具", toolName: "Bash" }),
    ];
    render(
      <MessageList
        messages={rows}
        sending={false}
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
        followBottomRef={followBottomRef}
        find={{ onClose: vi.fn() }}
      />,
      { container: scroller },
    );
    fireEvent.change(screen.getByRole("textbox", { name: "在会话中查找" }), {
      target: { value: "苹果" },
    });
    expect(screen.getByText("1/2")).toBeInTheDocument();
    const current = scroller.querySelector("[data-find-current]");
    expect(current).toHaveAttribute("data-chat-virtual-key", "find-u1");
    fireEvent.click(screen.getByRole("button", { name: "下一处" }));
    expect(followBottomRef.current).toBe(false);
    expect(followBottomRef.correctTo).toHaveBeenCalled();
    expect(scrollIntoView).not.toHaveBeenCalled();
    scroller.remove();
  });

  test("关闭查找条后焦点归还到打开前的元素，而不是掉到 body（a11y-B messages#1）", () => {
    const scroller = document.createElement("div");
    document.body.appendChild(scroller);
    // 模拟顶栏「会话内查找」入口：打开查找条前焦点停在它上面。
    const opener = document.createElement("button");
    opener.textContent = "会话内查找";
    document.body.appendChild(opener);
    opener.focus();
    expect(document.activeElement).toBe(opener);
    const followBottomRef = {
      current: true,
      correctTo: vi.fn(),
      scrollToBottom: vi.fn(),
    };
    const baseProps = {
      messages: [mk("user", { id: "find-focus-u1", text: "苹果派", status: "sent" as const })],
      sending: false,
      cb: {},
      onRespondPermission: () => {},
      scrollParent: scroller,
      followBottomRef,
    };
    const { rerender } = render(<MessageList {...baseProps} />, { container: scroller });
    // 打开查找条：Input 的 autoFocus 在提交阶段抢走焦点。
    rerender(<MessageList {...baseProps} find={{ onClose: vi.fn() }} />);
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "在会话中查找" }));
    // Esc / 点关闭钮后 App 把 find 置空：Input 卸载，焦点应回到入口。
    rerender(<MessageList {...baseProps} />);
    expect(screen.queryByRole("textbox", { name: "在会话中查找" })).toBeNull();
    expect(document.activeElement).toBe(opener);
    opener.remove();
    scroller.remove();
  });

  test("关闭查找条时焦点已被别处接管则不抢回（a11y-B messages#1）", () => {
    const scroller = document.createElement("div");
    document.body.appendChild(scroller);
    const opener = document.createElement("button");
    document.body.appendChild(opener);
    const elsewhere = document.createElement("button");
    document.body.appendChild(elsewhere);
    opener.focus();
    const followBottomRef = {
      current: true,
      correctTo: vi.fn(),
      scrollToBottom: vi.fn(),
    };
    const baseProps = {
      messages: [mk("user", { id: "find-focus-u2", text: "苹果派", status: "sent" as const })],
      sending: false,
      cb: {},
      onRespondPermission: () => {},
      scrollParent: scroller,
      followBottomRef,
    };
    const { rerender } = render(<MessageList {...baseProps} />, { container: scroller });
    rerender(<MessageList {...baseProps} find={{ onClose: vi.fn() }} />);
    // 用户用鼠标点到了别的控件再关闭查找条：焦点合法地在别处，不应被拽回入口。
    elsewhere.focus();
    rerender(<MessageList {...baseProps} />);
    expect(document.activeElement).toBe(elsewhere);
    elsewhere.remove();
    opener.remove();
    scroller.remove();
  });

  test("OCV5-628:还没输入时不报「无匹配」，输入后才出计数", () => {
    render(
      <MessageList
        messages={[mk("user", { id: "f628-u1", text: "苹果派", status: "sent" })]}
        sending={false}
        cb={{}}
        onRespondPermission={() => {}}
        find={{ onClose: vi.fn() }}
      />,
    );
    expect(screen.queryByTestId("find-count")).toBeNull();
    expect(screen.queryByText("无匹配")).toBeNull();
    fireEvent.change(screen.getByRole("textbox", { name: "在会话中查找" }), { target: { value: "香蕉" } });
    expect(screen.getByTestId("find-count")).toHaveTextContent("无匹配");
    fireEvent.change(screen.getByRole("textbox", { name: "在会话中查找" }), { target: { value: "  " } });
    expect(screen.queryByTestId("find-count")).toBeNull();
  });

  test("OCV5-628:云端还有更早记录时如实说明查找范围，「搜更早」走显式归档分页，输入本身不发请求", async () => {
    const onLoadOlder = vi.fn(async () => {});
    const props = {
      messages: [mk("user", { id: "f628-u2", text: "苹果派", status: "sent" as const })],
      sending: false,
      cb: {},
      onRespondPermission: () => {},
      find: { onClose: vi.fn() },
    };
    const { rerender } = render(
      <MessageList {...props} archive={{ hasMore: true, loading: false, error: false, onLoadOlder }} />,
    );
    const box = screen.getByRole("textbox", { name: "在会话中查找" });
    expect(screen.queryByTestId("find-scope-hint")).toBeNull();

    fireEvent.change(box, { target: { value: "香蕉" } });
    const hint = screen.getByTestId("find-scope-hint");
    expect(hint).toHaveTextContent("已加载部分无匹配");
    expect(hint).toHaveTextContent("更早的记录还没加载，不在查找范围内");
    expect(onLoadOlder).not.toHaveBeenCalled();
    fireEvent.click(within(hint).getByRole("button", { name: "搜更早" }));
    await waitFor(() => expect(onLoadOlder).toHaveBeenCalledTimes(1));

    // 有命中时仍说明范围，但不再说「无匹配」。
    fireEvent.change(box, { target: { value: "苹果" } });
    expect(screen.getByTestId("find-count")).toHaveTextContent("1/1");
    expect(screen.getByTestId("find-scope-hint")).not.toHaveTextContent("无匹配");

    // 加载中按钮原位禁用；已到最早记录后提示消失。
    rerender(<MessageList {...props} archive={{ hasMore: true, loading: true, error: false, onLoadOlder }} />);
    expect(within(screen.getByTestId("find-scope-hint")).getByRole("button", { name: /加载中/ })).toBeDisabled();
    rerender(<MessageList {...props} archive={{ hasMore: false, loading: false, error: false, onLoadOlder }} />);
    expect(screen.queryByTestId("find-scope-hint")).toBeNull();
    expect(onLoadOlder).toHaveBeenCalledTimes(1);
  });
});


describe("补更早过程步骤时已渲染内容不跳动", () => {
  const CLIENT = 200;
  const USER_H = 80;
  const HEADER = 40;
  const TOGGLE_H = 40;
  const OTHER_STAGE = 180;
  const ANCHOR_BASE = 180;

  function installGeometry(scroller: HTMLElement, heightOfAnchor: () => number) {
    const original = HTMLElement.prototype.getBoundingClientRect;
    const layout = () => {
      const rows = [...scroller.querySelectorAll<HTMLElement>("[data-chat-virtual-key]")];
      let y = 0;
      const placed: {
        row: HTMLElement;
        top: number;
        height: number;
        parts: { el: HTMLElement; top: number; height: number }[];
      }[] = [];
      for (const row of rows) {
        if (!row.querySelector("[data-testid=process-disclosure]")) {
          placed.push({ row, top: y, height: USER_H, parts: [] });
          y += USER_H;
          continue;
        }
        const nodes = [...row.querySelectorAll<HTMLElement>(
          "[data-testid='process-stage'], [data-testid='process-detail-toggle']",
        )];
        const stages = nodes.filter((node) => node.getAttribute("data-testid") === "process-stage");
        const anchor = stages[stages.length - 1] ?? null;
        let cursor = y + HEADER;
        const parts: { el: HTMLElement; top: number; height: number }[] = [];
        for (const node of nodes) {
          const height = node === anchor
            ? heightOfAnchor()
            : node.getAttribute("data-testid") === "process-stage"
              ? OTHER_STAGE
              : TOGGLE_H;
          parts.push({ el: node, top: cursor, height });
          cursor += height;
        }
        const height = Math.max(HEADER, cursor - y);
        placed.push({ row, top: y, height, parts });
        y += height;
      }
      return { scrollHeight: y, placed };
    };
    const box = (top: number, height: number) => ({
      x: 0,
      y: top,
      top,
      left: 0,
      right: 320,
      bottom: top + height,
      width: 320,
      height,
      toJSON() { return this; },
    });
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: CLIENT });
    Object.defineProperty(scroller, "scrollHeight", {
      configurable: true,
      get: () => layout().scrollHeight,
    });
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      if (this === scroller) return box(0, CLIENT) as DOMRect;
      if (!scroller.contains(this)) return original.call(this);
      const { placed } = layout();
      for (const row of placed) {
        if (this === row.row) return box(row.top - scroller.scrollTop, row.height) as DOMRect;
        for (const part of row.parts) {
          if (this === part.el || part.el.contains(this)) {
            return box(part.top - scroller.scrollTop, part.height) as DOMRect;
          }
        }
      }
      return box(0, 0) as DOMRect;
    };
    return () => {
      HTMLElement.prototype.getBoundingClientRect = original;
    };
  }

  function rows(includeOlder: boolean) {
    return [
      mk("user", { id: "jump-user", text: "请继续", status: "sent" }),
      ...(includeOlder
        ? [mk("assistant", { id: "older-note", text: "更早的中间说明" })]
        : []),
      mk("tool", {
        id: "jump-tool",
        toolName: "Bash",
        text: "pwd",
        output: "/work",
        _completed: true,
      }),
      mk("assistant", { id: "jump-anchor", text: "已渲染锚点正文" }),
    ];
  }

  function anchorTop(scroller: HTMLElement): number {
    const stages = [...scroller.querySelectorAll<HTMLElement>("[data-testid='process-stage']")];
    const anchor = stages.find((stage) => stage.getAttribute("data-find-member") === "jump-anchor")
      ?? stages[stages.length - 1];
    if (!anchor) throw new Error("已渲染锚点行没有挂上");
    return anchor.getBoundingClientRect().top;
  }

  async function preload(onLoad: ReturnType<typeof vi.fn>) {
    await waitFor(() => expect(onLoad).toHaveBeenCalled());
  }

  test("贴底自动补更早过程步骤时，已渲染锚点不因前插位移", async () => {
    let anchorHeight = ANCHOR_BASE + 40;
    let resolveLoad: (value: { ok: boolean; hasMore: boolean }) => void = () => {};
    const onLoadOlderLiveUnits = vi.fn(
      () => new Promise<{ ok: boolean; hasMore: boolean }>((resolve) => {
        resolveLoad = resolve;
      }),
    );
    const stick = createStickToBottomController();
    const followBottomRef = stick.canRestick;
    const scroller = document.createElement("div");
    document.body.appendChild(scroller);
    const restore = installGeometry(scroller, () => anchorHeight);
    const view = render(
      <MessageList
        processDisclosure
        sessionId="s-live-jump"
        messages={rows(false)}
        sending
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
        followBottomRef={followBottomRef}
        archive={{
          hasMore: false,
          loading: false,
          error: false,
          onLoadOlder: () => {},
          liveHasMoreBefore: true,
          liveUnitsCursor: "u:40",
          onLoadOlderLiveUnits,
        }}
      />,
      { container: scroller },
    );
    await preload(onLoadOlderLiveUnits);
    anchorHeight += 100;
    view.rerender(
      <MessageList
        processDisclosure
        sessionId="s-live-jump"
        messages={rows(false)}
        sending
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
        followBottomRef={followBottomRef}
        archive={{
          hasMore: false,
          loading: false,
          error: false,
          onLoadOlder: () => {},
          liveHasMoreBefore: true,
          liveUnitsCursor: "u:40",
          onLoadOlderLiveUnits,
        }}
      />,
    );
    const before = anchorTop(scroller);
    await act(async () => {
      view.rerender(
        <MessageList
          processDisclosure
          sessionId="s-live-jump"
          messages={rows(true)}
          sending
          cb={{}}
          onRespondPermission={() => {}}
          scrollParent={scroller}
          followBottomRef={followBottomRef}
          archive={{
            hasMore: false,
            loading: false,
            error: false,
            onLoadOlder: () => {},
            liveHasMoreBefore: true,
            liveUnitsCursor: "u:40",
            onLoadOlderLiveUnits,
          }}
        />,
      );
      resolveLoad({ ok: true, hasMore: true });
      await Promise.resolve();
    });
    const after = anchorTop(scroller);
    expect(screen.queryByRole("button", { name: "加载更早的处理步骤" })).toBeNull();
    expect(
      Math.abs(after - before),
      `锚点 top ${before} -> ${after}，位移 ${after - before}px，scrollTop=${scroller.scrollTop} following=${followBottomRef.current}`,
    ).toBeLessThanOrEqual(0.5);
    expect(followBottomRef.current).toBe(true);
    restore();
    scroller.remove();
  });

  test("离底补更早过程步骤时按前插后的真实位置保持锚点", async () => {
    let anchorHeight = ANCHOR_BASE + 40;
    let resolveLoad: (value: { ok: boolean; hasMore: boolean }) => void = () => {};
    const onLoadOlderLiveUnits = vi.fn(
      () => new Promise<{ ok: boolean; hasMore: boolean }>((resolve) => {
        resolveLoad = resolve;
      }),
    );
    const stick = createStickToBottomController();
    const followBottomRef = stick.canRestick;
    followBottomRef.current = false;
    const scroller = document.createElement("div");
    document.body.appendChild(scroller);
    scroller.scrollTop = 120;
    const restore = installGeometry(scroller, () => anchorHeight);
    const view = render(
      <MessageList
        processDisclosure
        sessionId="s-live-jump-up"
        messages={rows(false)}
        sending
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
        followBottomRef={followBottomRef}
        archive={{
          hasMore: false,
          loading: false,
          error: false,
          onLoadOlder: () => {},
          liveHasMoreBefore: true,
          liveUnitsCursor: "u:40",
          onLoadOlderLiveUnits,
        }}
      />,
      { container: scroller },
    );
    scroller.scrollTop = 120;
    followBottomRef.current = false;
    await preload(onLoadOlderLiveUnits);
    anchorHeight += 100;
    view.rerender(
      <MessageList
        processDisclosure
        sessionId="s-live-jump-up"
        messages={rows(false)}
        sending
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
        followBottomRef={followBottomRef}
        archive={{
          hasMore: false,
          loading: false,
          error: false,
          onLoadOlder: () => {},
          liveHasMoreBefore: true,
          liveUnitsCursor: "u:40",
          onLoadOlderLiveUnits,
        }}
      />,
    );
    scroller.scrollTop = 120;
    const before = anchorTop(scroller);
    await act(async () => {
      view.rerender(
        <MessageList
          processDisclosure
          sessionId="s-live-jump-up"
          messages={rows(true)}
          sending
          cb={{}}
          onRespondPermission={() => {}}
          scrollParent={scroller}
          followBottomRef={followBottomRef}
          archive={{
            hasMore: false,
            loading: false,
            error: false,
            onLoadOlder: () => {},
            liveHasMoreBefore: true,
            liveUnitsCursor: "u:40",
            onLoadOlderLiveUnits,
          }}
        />,
      );
      resolveLoad({ ok: true, hasMore: true });
      await Promise.resolve();
    });
    const after = anchorTop(scroller);
    expect(
      Math.abs(after - before),
      `离底锚点 top ${before} -> ${after}，位移 ${after - before}px，scrollTop=${scroller.scrollTop}`,
    ).toBeLessThanOrEqual(0.5);
    expect(followBottomRef.current).toBe(false);
    restore();
    scroller.remove();
  });

  test("补页期间有上滑手势则结束时不恢复跟随", async () => {
    let resolveLoad: (value: { ok: boolean; hasMore: boolean }) => void = () => {};
    const onLoadOlderLiveUnits = vi.fn(
      () => new Promise<{ ok: boolean; hasMore: boolean }>((resolve) => {
        resolveLoad = resolve;
      }),
    );
    const stick = createStickToBottomController();
    const followBottomRef = stick.canRestick;
    const scroller = document.createElement("div");
    document.body.appendChild(scroller);
    const restore = installGeometry(scroller, () => ANCHOR_BASE + 40);
    render(
      <MessageList
        processDisclosure
        sessionId="s-live-gesture"
        messages={rows(false)}
        sending
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
        followBottomRef={followBottomRef}
        archive={{
          hasMore: false,
          loading: false,
          error: false,
          onLoadOlder: () => {},
          liveHasMoreBefore: true,
          liveUnitsCursor: "u:40",
          onLoadOlderLiveUnits,
        }}
      />,
      { container: scroller },
    );
    await preload(onLoadOlderLiveUnits);
    fireEvent.wheel(scroller);
    followBottomRef.current = false;
    await act(async () => {
      resolveLoad({ ok: true, hasMore: true });
      await Promise.resolve();
    });
    expect(followBottomRef.current).toBe(false);
    expect(screen.queryByRole("button", { name: "加载更早的处理步骤" })).toBeNull();
    restore();
    scroller.remove();
  });
});


test("frozen error keeps original card and displays recovery rejection once", () => {
  const notice = "未从断点继续：服务端没有确认到可恢复的中断断点，原任务仍已保留。";
  render(<MessageList messages={[
    mk("user", { id: "notice-source", text: "原请求" }),
    mk("assistant", { id: "notice-error", text: "", _clientMessageId: "notice-source", _errorCode: "ENGINE_ERROR",
      _recoverySkippedNotice: notice,
      _errorCardSnapshot: { disposition: "card", tone: "red", title: "首次错误标题", message: "首次错误正文不可改" } }),
  ]} sending={false} cb={{ onContinueInterrupted: () => {}, resolveInterruptedContinuation: () => mk("user") }} onRespondPermission={() => {}} />);
  expect(screen.getAllByText("首次错误标题")).toHaveLength(1);
  expect(screen.getByText("首次错误标题").closest("[role=alert]")).toHaveAttribute("data-notice-tone", "failed");
  expect(screen.getAllByText("首次错误正文不可改")).toHaveLength(1);
  expect(screen.getAllByText(notice)).toHaveLength(1);
  expect(screen.getAllByRole("button", { name: "继续" })).toHaveLength(1);
});


test("silent error rejection uses only the existing warning feedback surface", () => {
  const notice = "拒绝反馈不可重复";
  render(<MessageList messages={[
    mk("user", { id: "silent-source", text: "原请求" }),
    mk("assistant", { id: "silent-error", text: "", _clientMessageId: "silent-source", _errorCode: "engine_error",
      _recoverySkippedNotice: notice, _errorCardSnapshot: { disposition: "silent" } }),
  ]} sending={false} cb={{ onContinueInterrupted: () => {}, resolveInterruptedContinuation: () => mk("user") }} onRespondPermission={() => {}} />);
  expect(screen.getAllByText(notice)).toHaveLength(1);
  expect(screen.getAllByText("未能自动继续")).toHaveLength(1);
  expect(screen.queryByTestId("recovery-skipped-notice")).toBeNull();
});


test("OCV5-1383: live publication releases a held terminal card without replacing the message array", () => {
  const error = mk("assistant", {
    id: "held-error", _clientMessageId: "held-source", text: "", _errorCode: "engine_error",
    _errorHeldForRecovery: true,
  });
  const messages = [mk("user", { id: "held-source", text: "请求" }), error];
  const props = { messages, processDisclosure: true, sending: false, cb: {}, onRespondPermission: () => {} };
  const view = render(<MessageList {...props} messageRevision={1} />);
  expect(screen.queryByRole("alert")).toBeNull();
  error._errorHeldForRecovery = undefined;
  error._errorCardSnapshot = { disposition: "card", tone: "red", title: "终态错误", message: "已用完重试次数" };
  view.rerender(<MessageList {...props} messageRevision={2} />);
  expect(screen.getByRole("alert")).toHaveTextContent("终态错误");
  view.rerender(<MessageList {...props} messageRevision={2} />);
  expect(screen.getAllByText("终态错误")).toHaveLength(1);
});

test("same-reference recovery feedback updates through memo without rewriting the frozen error", () => {
  const row = mk("assistant", { id: "memo-error", text: "", _clientMessageId: "memo-source", _errorCode: "engine_error",
    _errorCardSnapshot: { disposition: "card", tone: "red", title: "固定标题", message: "固定错误正文" } });
  const messages = [mk("user", { id: "memo-source", text: "请求" }), row];
  const props = { messages, sending: false, cb: { onContinueInterrupted: () => {}, resolveInterruptedContinuation: () => mk("user") }, onRespondPermission: () => {} };
  const view = render(<MessageList {...props} />);
  const context = { isLast: true, sending: false };
  const absent = messageSignature(row, context);
  row._recoverySkippedNotice = "反馈甲";
  const first = messageSignature(row, context);
  expect(first).not.toBe(absent); view.rerender(<MessageList {...props} />);
  expect(screen.getAllByText("反馈甲")).toHaveLength(1);
  row._recoverySkippedNotice = "反馈乙";
  expect(messageSignature(row, context)).not.toBe(first); view.rerender(<MessageList {...props} />);
  expect(screen.queryByText("反馈甲")).toBeNull(); expect(screen.getAllByText("反馈乙")).toHaveLength(1);
  row._recoverySkippedNotice = "";
  expect(messageSignature(row, context)).not.toBe(absent); view.rerender(<MessageList {...props} />);
  expect(screen.queryByText("反馈乙")).toBeNull(); expect(screen.queryByTestId("recovery-skipped-notice")).toBeNull();
  expect(screen.getAllByText("固定标题")).toHaveLength(1); expect(screen.getAllByText("固定错误正文")).toHaveLength(1);
  expect(screen.getByText("固定标题").closest("[role=alert]")).toHaveAttribute("data-notice-tone", "failed");
  expect(screen.getAllByRole("button", { name: "继续" })).toHaveLength(1);
});


test("frozen rejection already in original message appears only once", () => {
  const notice = "未从断点继续：原任务仍已保留。";
  render(<MessageList messages={[
    mk("user", { id: "same-notice-source", text: "原请求" }),
    mk("assistant", { id: "same-notice-error", text: "", _clientMessageId: "same-notice-source", _errorCode: "ENGINE_ERROR",
      _recoverySkippedNotice: notice,
      _errorCardSnapshot: { disposition: "card", tone: "red", title: "首次错误标题", message: notice } }),
  ]} sending={false} cb={{ onContinueInterrupted: () => {}, resolveInterruptedContinuation: () => mk("user") }} onRespondPermission={() => {}} />);
  expect(screen.getAllByText(notice)).toHaveLength(1);
  expect(screen.getAllByText("首次错误标题")).toHaveLength(1);
  expect(screen.getByText("首次错误标题").closest("[role=alert]")).toHaveAttribute("data-notice-tone", "failed");
  expect(screen.getAllByRole("button", { name: "继续" })).toHaveLength(1);
});

describe("OCV5-390: one action row per turn, on its final answer", () => {
  const user = mk("user", { id: "u-img", text: "看看这两张截图", status: "replied" });
  const child = (automatic: boolean) => mk("user", {
    id: "u-img-r1", text: "RECOVERY_CONTROL_ROW", _recoveryOfClientMessageId: user.id,
    _automaticRecovery: automatic, ...(automatic ? { _isAutoRetry: true } : { _recoveryMode: "checkpoint" as const }),
  });
  const attempt1 = [
    mk("assistant", { id: "a1-pre-tool", text: "我先看一下截图。", _clientMessageId: user.id, ts: 2000 }),
    mk("tool", { id: "a1-read", toolName: "Read", inputJson: { file_path: "a.png" }, _completed: true, output: "ok",
      _clientMessageId: user.id, ts: 2001 }),
    mk("assistant", { id: "a1-error", _clientMessageId: user.id, _errorCode: "engine_error", ts: 2002 }),
  ];
  const attempt2 = (ending: "answer" | "error") => [
    mk("assistant", { id: "a2-pre-tool", text: "我看一下手机亮色这张。", _clientMessageId: "u-img-r1", ts: 3000 }),
    mk("tool", { id: "a2-read", toolName: "Read", inputJson: { file_path: "b.png" }, _completed: true, output: "ok",
      _clientMessageId: "u-img-r1", ts: 3001 }),
    ending === "answer"
      ? mk("assistant", { id: "a2-final", text: "两张截图都看完了：布局一致。", _clientMessageId: "u-img-r1", ts: 3002 })
      : mk("assistant", { id: "a2-error", _clientMessageId: "u-img-r1", _errorCode: "engine_error", ts: 3002 }),
  ];
  const renderTurn = (messages: ChatMessage[]) => render(
    <MessageList messages={messages} sending={false} cb={{ onRetrySend: vi.fn() }} onRespondPermission={() => {}} />);

  for (const automatic of [true, false]) {
    test(`${automatic ? "automatic retry" : "从断点继续"}: exactly one copy / more row, under the final answer only`, () => {
      renderTurn([user, ...attempt1, child(automatic), ...attempt2("answer")]);
      expect(screen.queryByText("RECOVERY_CONTROL_ROW")).toBeNull();
      // the user bubble keeps its own copy button; the assistant rows of the turn get one row in total
      const copies = screen.getAllByRole("button", { name: "复制" })
        .filter((b) => b.closest("[data-testid=user-row]") === null);
      expect(copies).toHaveLength(1);
      expect(screen.getAllByRole("button", { name: "更多操作" })
        .filter((b) => b.closest("[data-testid=user-row]") === null)).toHaveLength(1);
      const footer = copies[0]!.closest("[data-testid=assistant-footer]");
      expect(footer?.parentElement?.textContent ?? "").toContain("两张截图都看完了");
    });
  }

  test("a turn that ended on a dispatch-terminal status record: no copy / more row on its text", () => {
    renderTurn([user,
      mk("assistant", { id: "a-check", text: "我先检查。", _clientMessageId: user.id, ts: 2000 }),
      mk("system", { id: "turn-status:u-img", text: "", _turnStatusRecord: true, _dispatchTerminal: true,
        _errorCode: "dispatch_lost", _clientMessageId: user.id, ts: 2001 })]);
    expect(screen.queryAllByRole("button", { name: "复制" })
      .filter((b) => b.closest("[data-testid=assistant-footer]") !== null)).toHaveLength(0);
  });

  test("a 从断点继续 control row whose client message id differs from its row id still joins the turn (Codex r2)", () => {
    renderTurn([user,
      mk("assistant", { id: "a-look", text: "我先看截图", _clientMessageId: user.id, ts: 2000 }),
      mk("user", { id: "row-r", text: "CONTROL_ROW", _clientMessageId: "u-r", _recoveryOfClientMessageId: user.id,
        _recoveryMode: "checkpoint", _automaticRecovery: false, ts: 2001 }),
      mk("assistant", { id: "a-final", text: "最终答案", _clientMessageId: "u-r", ts: 2002 })]);
    expect(screen.queryAllByRole("button", { name: "复制" })
      .filter((b) => b.closest("[data-testid=assistant-footer]") !== null)).toHaveLength(1);
  });

  test("a turn whose retries end on an error: no copy / more row on any text before it", () => {
    renderTurn([user, ...attempt1, child(true), ...attempt2("error")]);
    expect(screen.queryAllByRole("button", { name: "复制" })
      .filter((b) => b.closest("[data-testid=user-row]") === null)).toHaveLength(0);
    expect(screen.queryAllByRole("button", { name: "更多操作" })
      .filter((b) => b.closest("[data-testid=user-row]") === null)).toHaveLength(0);
  });
});

describe('system action authority in actual message history', () => {
  // Like MarkdownImpl above, the first UI fence loads a separate chunk (including
  // StudioWorkflowBlocks). Test the read-only DOM, not Vite's cold transform time.
  loadBeforeAll(() => import('./iui/IuiBlock'))
  const id = 'b5be0795-e604-45ee-bd8b-a519324b5cf4'
  const text = ['```ui', JSON.stringify({ type: 'system_action', proposalId: id }), '```'].join('\n')
  function actionFixture() {
    const detail = { id, operationId: 'preferences.update', title: '更改通知', state: 'prepared' as const, executor: 'master' as const,
      createdAt: Date.now(), updatedAt: Date.now(), expiresAt: Date.now() + 60000, result: null, previewHash: 'a'.repeat(64),
      preview: { title: '更改通知', description: '后续通知', scope: '当前账号', before: [], after: [], consequences: [], price: { kind: 'none' as const, label: '无费用' }, destructive: false } }
    return { identityKey: 'fixture-history-person', getDetail: vi.fn(async () => detail),
      getConfirmation: vi.fn(async () => ({ detail, nonce: 'n'.repeat(43) })),
      confirm: vi.fn(async () => detail), deny: vi.fn(async () => detail) }
  }
  test('read-only MessageList cannot inherit global approval actions', async () => {
    const actions = actionFixture()
    render(<ToolCardActionsContext.Provider value={{ systemActions: actions }}>
      <MessageList messages={[mk('assistant', { text })]} sending={false} cb={{}} onRespondPermission={() => {}} readOnly />
    </ToolCardActionsContext.Provider>)
    await screen.findByText('只读记录')
    expect(actions.getDetail).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: '查看并确认' })).not.toBeInTheDocument()
  })
  test('changing an already interactive message to read-only revokes its open sheet', async () => {
    const actions = actionFixture()
    const tree = (readOnly: boolean) => <ToolCardActionsContext.Provider value={{ systemActions: actions }}>
      <MessageRenderer message={mk('assistant', { text })} sig='stable-history-row' isLast sending={false} inActiveTurn={false}
        cb={{}} onRespondPermission={() => {}} readOnly={readOnly} />
    </ToolCardActionsContext.Provider>
    const view = render(tree(false))
    fireEvent.click(await screen.findByRole('button', { name: '查看并确认' }))
    await screen.findByRole('dialog')
    view.rerender(tree(true))
    await screen.findByText('只读记录')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(actions.confirm).not.toHaveBeenCalled()
  })
})

// 「已送达」= 容器已确认接单、回复还没开始。sent 同时也是停止 / 服务重启中断 / 重复受理 / 自动恢复源轮的
// 落定态,REST 对账、自动重试软状态、停止收尾都会把一条早已出过回复的用户行写回 sent;标签若只看
// status,就会在已回复或已结束的消息下反复冒出来又消失。
describe("「已送达」只属于在飞且还没有回复的那一轮", () => {
  const list = (messages: ChatMessage[], sending: boolean) => (
    <MessageList messages={messages} sending={sending} cb={{}} onRespondPermission={() => {}} />
  );

  test("回复开始后用户行被写回 sent(自动重试软状态 / 停止收尾):不再冒出「已送达」", () => {
    const user = mk("user", { id: "u1", text: "长任务", status: "sent", _deliveryState: "accepted" });
    const view = render(list([user], true));
    expect(screen.getByText("已送达")).toBeInTheDocument();
    const reply = mk("assistant", { id: "a1", text: "开始处理", _clientMessageId: "u1" });
    view.rerender(list([{ ...user, status: "read" }, reply], true));
    expect(screen.queryByText("已送达")).not.toBeInTheDocument();
    view.rerender(list([{ ...user, status: "sent" }, reply], true));
    expect(screen.queryByText("已送达")).not.toBeInTheDocument();
    view.rerender(list([{ ...user, status: "sent" }, reply], false));
    expect(screen.queryByText("已送达")).not.toBeInTheDocument();
  });

  test("已结束的轮落定为 sent(服务重启中断 / 回复前就停止):历史消息下不显示「已送达」", () => {
    render(list([
      mk("user", { id: "u1", text: "第一问", status: "sent" }),
      mk("assistant", { id: "a1", text: "部分回答", _clientMessageId: "u1" }),
      mk("user", { id: "u2", text: "第二问", status: "sent" }),
    ], false));
    expect(screen.getByText("第二问")).toBeInTheDocument();
    expect(screen.queryByText("已送达")).not.toBeInTheDocument();
  });
});


test("real MessageList keeps one Continue on a terminal error before trailing transport rows", () => {
  const user = mk("user", { id: "continue-source", text: "原目标", status: "error" });
  const terminal = mk("assistant", { id: "continue-terminal", text: "已完成前半段",
    _clientMessageId: user.id, _errorCode: "MODEL_AUTHORITY_EXPIRED", usage: { costCredits: "12" } });
  const messages = [user, terminal,
    mk("assistant", { id: "continue-locator", text: "", _clientMessageId: user.id, _payloadDeferred: true }),
    mk("assistant", { id: "continue-status", text: "本轮结束", _clientMessageId: user.id, _turnStatusRecord: true })];
  const onContinueInterrupted = vi.fn();
  const onRegenerate = vi.fn();
  render(<MessageList messages={messages} sending={false}
    cb={{ onContinueInterrupted, onRegenerate, resolveInterruptedContinuation: (error) => manualTaskContinuationSource(messages, error) }}
    onRespondPermission={() => {}} />);
  const buttons = screen.getAllByRole("button", { name: "继续" });
  expect(buttons).toHaveLength(1);
  fireEvent.click(buttons[0]);
  expect(onContinueInterrupted).toHaveBeenCalledWith(terminal);
  expect(onRegenerate).not.toHaveBeenCalled();
  expect(screen.getByText("已完成前半段")).toBeInTheDocument();
});

describe("OCV5-1697: unstarted system callbacks", () => {
  const compact = "SESSION_COMPACT_IN_PROGRESS";
  const cb = { onContinueInterrupted: vi.fn(), resolveInterruptedContinuation: () => mk("user"), onOpenModelPicker: vi.fn() };

  test.each([
    ["lsc-release", compact, "当时对话正在整理，本次发布跟进未启动"],
    ["dlgcb-delegate", "dispatch_not_accepted", "后台跟进未完成"],
    ["cron-origin-daily", "DISPATCH_LOST", "后台跟进未完成"],
    ["lsc-restart", "admission_restart_unexecuted", "当时服务正在重启，本次发布跟进未启动"],
    ["lsc-idle", "IDLE_RECOVERY_PENDING:7", "当时对话正在整理，本次发布跟进未启动"],
    ["lsc-alert", "DISPATCH_NOT_ACCEPTED", "会话当时未能接手，本次发布跟进未启动"],
    ["lsc-lost", "dispatch_lost", "本次发布跟进未启动"],
  ])("%s: one quiet status for the live card and its durable replacement", (id, code, expected) => {
    const user = mk("user", { id, text: "已上线", status: "error", _systemCallback: true });
    const live = mk("assistant", {
      id: "live", _clientMessageId: id, _errorCode: code, usage: { traceId: "internal-trace" },
      _errorCardSnapshot: { disposition: "card", tone: "yellow", title: "旧提示", message: "请稍后继续" },
    });
    const status = mk("system", {
      id: "turn-status:durable", _clientMessageId: id, _source: "server", _turnStatusRecord: true,
      _dispatchTerminal: true, _errorCode: code, _errorDetail: "internal-detail",
    });
    const list = (rows: ChatMessage[]) => (
      <MessageList messages={[user, ...rows]} sending={false} cb={cb} onRespondPermission={() => {}} />
    );
    const view = render(list([live]));
    for (const rows of [[live], [live, status], [status], [status, mk("user", { id: "next", text: "下一条" })]]) {
      view.rerender(list(rows));
      expect(screen.getAllByText(expected)).toHaveLength(1);
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.queryByRole("button", { name: /继续|重试|技术详情|切换模型/ })).toBeNull();
      expect(document.body.textContent).not.toMatch(/internal-|旧提示|请稍后|未计费|发送失败|重试|DISPATCH_/);
    }
    expect(live._errorCardSnapshot).toMatchObject({ title: "旧提示" });
  });

  test.each(["assistant", "system"] as const)("%s: keep the user's current action, not an alert or diagnostic", (role) => {
    const onContinueInterrupted = vi.fn();
    const msg = mk(role, {
      _clientMessageId: "human", _turnStatusRecord: role === "system", _errorCode: compact,
      text: "[系统通知 · 自进化租约列车结果]",
    });
    renderMsg(msg, { cb: { ...cb, onContinueInterrupted } });
    expect(screen.getByRole("status")).toHaveTextContent("本条消息尚未处理");
    expect(screen.getAllByText(/正在整理长对话/)).toHaveLength(1);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(/后台跟进未完成|本次发布跟进未启动/)).toBeNull();
    expect(screen.queryByText("技术详情")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "继续" }));
    expect(onContinueInterrupted).toHaveBeenCalledWith(msg);
  });

  test.each(["assistant", "system"] as const)("%s: respect the idle wait and do not suggest an immediate retry", (role) => {
    renderMsg(mk(role, { _clientMessageId: "human", _turnStatusRecord: role === "system", _errorCode: "IDLE_RECOVERY_PENDING:7" }), { cb });
    expect(screen.getByRole("status")).toHaveTextContent("约 7 分钟后可继续");
    expect(screen.queryByRole("button")).toBeNull();
  });

  test.each([
    ["lsc-crash", "ENGINE_ERROR", "crashed"],
    ["dlgcb-unknown", "SESSION_COMPACT_IN_PROGRESS_OTHER", undefined],
    ["lsc-contradiction", compact, "executed_error"],
  ] as const)("%s: keep real errors and unknown execution states", (id, code, outcome) => {
    renderMsg(mk("assistant", {
      _clientMessageId: id, _errorCode: code, _dispatchOutcome: outcome,
      text: "[系统通知 · 自进化租约列车结果]",
      _errorCardSnapshot: { disposition: "card", tone: "red", title: "原始错误", message: "操作未完成" },
    }), { cb });
    expect(screen.getByRole("alert")).toHaveTextContent("原始错误");
    expect(screen.queryByText(/后台跟进未完成|本次发布跟进未启动/)).toBeNull();
    expect(screen.getByRole("button", { name: "继续" })).toBeInTheDocument();
  });
});

test("system callback user turn renders as lightweight divider without exposing raw prompt by default", () => {
  const rawCallbackText = [
    "[系统通知 · 自进化租约列车结果]",
    "租约: ls-20261104T194918Z-7edb9cb07a72",
    "终态: failed",
    "期望 SHA: 702f5ca064b76bd37a01dae8ff9cbfac3437c3b8",
  ].join("\n");
  const callbackMsg = mk("user", {
    id: "lsc-eaf9a356aaec2f3a56552236",
    text: rawCallbackText,
    status: "sent",
  });
  const { rerender } = render(
    <MessageList
      messages={[callbackMsg]}
      sending={true}
      cb={{ onQuote: vi.fn(), onEditResend: vi.fn() }}
      onRespondPermission={() => {}}
    />,
  );
  expect(screen.getByTestId("system-callback-row")).toBeInTheDocument();
  expect(screen.queryByTestId("user-row")).not.toBeInTheDocument();
  const summaryEl = screen.getByTestId("system-callback-summary");
  expect(summaryEl.textContent ?? "").not.toContain("系统回调");
  expect(screen.queryByText(/ls-20261104T194918Z-7edb9cb07a72/)).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "引用" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "编辑" })).not.toBeInTheDocument();
  // 普通对话流下点击分割线不展开原始系统注入 prompt
  fireEvent.click(summaryEl);
  expect(screen.queryByText(/ls-20261104T194918Z-7edb9cb07a72/)).not.toBeInTheDocument();

  // readOnly 审计视图仍可展开查看
  rerender(
    <MessageList
      messages={[callbackMsg]}
      sending={false}
      readOnly
      cb={{}}
      onRespondPermission={() => {}}
    />,
  );
  fireEvent.click(screen.getByTestId("system-callback-summary"));
  expect(screen.getByText(/ls-20261104T194918Z-7edb9cb07a72/)).toBeInTheDocument();
});

test("OCV5-940: webmx01t0vlaqnqkp 同用户轮先有 t18 无绑定空轮提示、后有 visible-fallback 中断卡时隐藏蓝框并渲染中文中断卡，单独空轮仍显示蓝框", () => {
  const { rerender } = render(
    <ResponseRatingProvider
      value={{
        ratings: new Map(),
        submit: vi.fn(),
        nudgeId: null,
        sessionId: "webmx01t0vlaqnqkp",
        getToken: () => "tok",
      }}
    >
      <MessageList
        sessionId="webmx01t0vlaqnqkp"
        messages={[
          mk("user", {
            id: "m-mx0lwp28-39-6gxp",
            text: "要宣传这个网站，请制作文案和介绍图片，将内容通过微博插件发布到微博上。",
            ts: 1795882290737,
            _source: "server",
            _seq: 61,
            _orderSeq: 35,
          }),
          mk("assistant", {
            id: "srv-webmx01t0vlaqnqkp-main-t18",
            text: "本轮未能产出可见回复，已结束，可重试或继续",
            ts: 1795882301405,
            _source: "server",
            _turnTapeId: "7f022bcc4620984adba3b526114290356a3689c472400b40e909326c43344308",
            _turnTapeComplete: true,
            _seq: 63,
            _orderSeq: 36,
          }),
          mk("assistant", {
            id: "visible-fallback:c5bc6b8b-8de6-495b-a8fe-219bb68eb083",
            text: "turn interrupted (visible fallback)",
            ts: 1795903903961,
            _source: "server",
            _clientMessageId: "m-mx0lwp28-39-6gxp",
          }),
        ]}
        sending={false}
        cb={{}}
        onRespondPermission={() => {}}
      />
    </ResponseRatingProvider>,
  );

  expect(screen.queryByTestId("empty-turn-notice")).toBeNull();
  expect(screen.queryByText(/没有产生新内容/)).toBeNull();
  expect(screen.queryByText(/turn interrupted \(visible fallback\)/i)).toBeNull();
  const alert = screen.getByRole("alert");
  expect(alert).toHaveTextContent("任务暂时中断");
  expect(alert).toHaveTextContent("已有进度已保留。可以从断点继续；已完成的调用按实际用量计费。");
  expect(screen.queryByTestId("assistant-actions")).toBeNull();

  // 单独空轮提示（含同轮有工具调用）仍顶层展示蓝框，且 _emptyTurn 带 text 不重复渲染上方正文
  rerender(
    <ResponseRatingProvider
      value={{
        ratings: new Map(),
        submit: vi.fn(),
        nudgeId: null,
        sessionId: "sess-standalone-empty",
        getToken: () => "tok",
      }}
    >
      <MessageList
        sessionId="sess-standalone-empty"
        messages={[
          mk("user", { id: "u-empty", text: "跑个工具", status: "replied" }),
          mk("tool", { id: "t-1", toolName: "Bash", _completed: true, _clientMessageId: "u-empty" }),
          mk("assistant", {
            id: "a-empty",
            text: "这行空轮占位文案不应单独渲染",
            _emptyTurn: true,
            _clientMessageId: "u-empty",
          }),
        ]}
        sending={false}
        cb={{}}
        onRespondPermission={() => {}}
      />
    </ResponseRatingProvider>,
  );

  expect(screen.getByTestId("empty-turn-notice")).toHaveTextContent("模型本轮没有产生新内容，可直接继续对话。");
  expect(screen.queryByText("这行空轮占位文案不应单独渲染")).toBeNull();
  expect(screen.queryByTestId("assistant-actions")).toBeNull();
});
