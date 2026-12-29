import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { ChatMessage } from "../../lib/chat/model";
import { ChatInteractionContext } from "../tool/context";
import { resetSubscribeUiState } from "../settings/SubscriptionDialog";
import { BRAND } from "../../lib/brand";
import { ToastProvider } from "../ui";
import { ResponseRatingProvider } from "./ResponseRating";
import {
  AssistantCard,
  type CardCallbacks,
  COPY_FAILED_TOAST,
  DelegateProgressCard,
  GoalCard,
  RecoveredStepContext,
  type RenderCtx,
  ThinkingCard,
  UserCard,
  parseUserContextChips,
} from "./cards";
import { prefetchMarkdownImpl } from "../Markdown";
import { subscribeAppDevicePreviewOpen } from "../composer/appDeviceRequests";
import { loadBeforeAll } from "../../test/moduleLoad";
import { preloadToolBody } from "../tool/lazyToolBody";

// 渲染工具卡展开体的断言要等懒加载的 tool bodies;先在用例窗口外取好(src/test/moduleLoad.ts)。
loadBeforeAll(preloadToolBody);

// 断言渲染后的 Markdown 正文要等懒加载的 MarkdownImpl;先在用例窗口外取好(src/test/moduleLoad.ts)。
loadBeforeAll(prefetchMarkdownImpl);

const friction = vi.hoisted(() => ({
  reportClientFriction: vi.fn(() => "eid"),
  reportClientFrictionOnce: vi.fn(() => "eid"),
  resetClientFrictionOnceForTests: vi.fn(),
}));
vi.mock("../../lib/clientFriction", () => friction);

afterEach(() => {
  cleanup();
  resetSubscribeUiState();
  friction.reportClientFriction.mockClear();
  friction.reportClientFrictionOnce.mockClear();
});

function userMsg(over: Partial<ChatMessage> = {}): ChatMessage {
  return { id: "u1", role: "user", text: "你好", ts: 1, ...over } as ChatMessage;
}

// 终态错误助手行(非流式:isLast+!sending → isLive=false → 渲染红卡)。
function errMsg(over: Partial<ChatMessage> = {}): ChatMessage {
  return { id: "a1", role: "assistant", text: "", ts: 1, _errorCode: "upstream_failed", ...over } as ChatMessage;
}
// 末轮错误卡(inActiveTurn:true = 位于最后一条 user 之后)。重发按钮的末轮门控(R5)据此放行。
const ERR_CTX: RenderCtx = { isLast: true, sending: false, inActiveTurn: true };
const retryableUser: ChatMessage = {
  id: "u1",
  role: "user",
  text: "原始问题",
  ts: 0,
  status: "error",
} as ChatMessage;

function renderErr(msg: ChatMessage, cb: CardCallbacks, tokenUsage?: { totalTokens: number }) {
  render(<AssistantCard msg={msg} ctx={ERR_CTX} cb={cb} tokenUsage={tokenUsage} />);
}

/** 打开助手动作条的「更多」菜单(Radix:pointerdown 左键打开),返回菜单节点。 */
function openMoreMenu(): HTMLElement {
  fireEvent.pointerDown(screen.getByRole("button", { name: "更多操作" }), {
    button: 0,
    ctrlKey: false,
    pointerType: "mouse",
  });
  return screen.getByRole("menu");
}

describe("F3 UserCard 发送失败继续命中区", () => {
  test("仅有 transport error 时保留发送失败与 44px 继续出口，不重放原请求", () => {
    const onContinueInterrupted = vi.fn();
    const onRetrySend = vi.fn();
    const message = userMsg({ status: "error" });
    render(<UserCard msg={message} cb={{ onContinueInterrupted, onRetrySend }} />);
    expect(screen.getByText("发送失败")).toBeInTheDocument();
    const btn = screen.getByRole("button", { name: "继续" });
    // 对齐同批其它命中区写法（MessageRenderer 续轮按钮）：粗指针下 ≥44px。
    expect(btn).toHaveClass("[@media(hover:none)]:min-h-11");
    fireEvent.click(btn);
    expect(onContinueInterrupted).toHaveBeenCalledTimes(1);
    expect(onContinueInterrupted).toHaveBeenCalledWith(message);
    expect(onRetrySend).not.toHaveBeenCalled();
  });

  test("同一轮已有可见错误卡时隐藏重复的发送失败与继续", () => {
    render(
      <UserCard
        msg={userMsg({ status: "error" })}
        cb={{ onRetrySend: vi.fn(), onContinueInterrupted: vi.fn() }}
        failurePresentedBelow
      />,
    );
    expect(screen.getByTestId("message-text")).toHaveTextContent("你好");
    expect(screen.queryByText("发送失败")).toBeNull();
    expect(screen.queryByRole("button", { name: /重试/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "继续" })).toBeNull();
  });

  test("非 error 态不渲染失败继续按钮", () => {
    render(<UserCard msg={userMsg({ status: "sent" })} cb={{ onContinueInterrupted: vi.fn() }} />);
    expect(screen.queryByRole("button", { name: /重试/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "继续" })).toBeNull();
  });
});

describe("UserCard 复制", () => {
  test("status=replied 时复制按钮写入消息文本", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(<UserCard msg={userMsg({ status: "replied", text: "请把这段复制走" })} cb={{ onQuote: () => {} }} />);
    const copy = screen.getByRole("button", { name: "复制" });
    expect(copy).toHaveClass("[@media(hover:none)]:size-11");
    fireEvent.click(copy);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("请把这段复制走"));
  });

  test("error 态仍显示复制，sending 不显示", () => {
    const { rerender } = render(
      <UserCard msg={userMsg({ status: "error", text: "失败内容" })} cb={{ onQuote: () => {} }} />,
    );
    expect(screen.getByRole("button", { name: "复制" })).toBeInTheDocument();
    rerender(<UserCard msg={userMsg({ status: "sending", text: "发送中" })} cb={{ onQuote: () => {} }} />);
    expect(screen.queryByRole("button", { name: "复制" })).toBeNull();
  });
});

describe("AssistantCard 预期错误视觉语义", () => {
  // W3:错误卡统一用 Notice(attention 语气);正文是错误目录的人话,原始码只在收起的技术详情里。
  test("route unavailable 使用 attention 提示,无 trace 时技术详情只有码和消息 ID", () => {
    renderErr(errMsg({
      _errorCode: "codex_route_unavailable",
      _clientMessageId: "u1",
      _errorDetail: "",
    }), {});

    const alert = screen.getByRole("alert");
    expect(alert).toHaveAttribute("data-notice-tone", "attention");
    expect(alert).toHaveTextContent("模型连接暂时不可用，请稍后重试。");
    expect(alert).not.toHaveTextContent("GPT");
    const details = screen.getByTestId("error-tech-details");
    expect(details).not.toBeVisible();
    expect(details).toHaveTextContent("错误码：codex_route_unavailable");
    expect(details).not.toHaveTextContent("请求 ID");
  });
});

describe("OCV5-645 等自动恢复时只藏错误卡", () => {
  test("挂起且无冻结快照:已有部分回答照常渲染,不出错误卡与重发按钮", () => {
    renderErr(errMsg({
      _errorCode: "engine_error",
      _clientMessageId: "u1",
      _errorHeldForRecovery: true,
      text: '长任务已完成，返回示例：\n```json\n{ "status": "ok" }\n```\n\n[turn failed: BOX_REPLAY_PENDING]',
    }), { onRegenerate: vi.fn() });
    expect(screen.getByText("长任务已完成，返回示例：")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("结果正在收尾")).toBeNull();
    expect(screen.queryByRole("button", { name: /重试|重新尝试/ })).toBeNull();
  });

  test("挂起且没有部分回答:整行不渲染(回归)", () => {
    renderErr(errMsg({ _errorCode: "engine_error", _errorHeldForRecovery: true,
      text: "[turn failed: BOX_REPLAY_PENDING]" }), {});
    expect(screen.queryByTestId("assistant-row")).toBeNull();
  });
});

describe("消息引用动作与已发送引用块", () => {
  test("助手消息提供 44px 触控引用动作并回传原消息", () => {
    const onQuote = vi.fn();
    const message = { id: "a-quote", role: "assistant", text: "完整回答", ts: 1 } as ChatMessage;
    render(
      <AssistantCard
        msg={message}
        ctx={{ isLast: true, sending: false, inActiveTurn: true }}
        cb={{ onQuote }}
      />,
    );
    // OCV5-359:引用收进「更多」菜单;触发按钮本身是 44px 触控靶,菜单项触屏也是 44px。
    expect(screen.getByRole("button", { name: "更多操作" })).toHaveClass("[@media(hover:none)]:size-11");
    openMoreMenu();
    const item = screen.getByRole("menuitem", { name: "引用" });
    expect(item).toHaveClass("[@media(hover:none)]:min-h-11");
    fireEvent.click(item);
    expect(onQuote).toHaveBeenCalledWith(message);
  });

  test("OCV5-459: a stop row copies and quotes the turn's text, not the stop line", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const onQuote = vi.fn();
    const stop = errMsg({ id: "s4:stopped", text: "本轮已取消。", _errorCode: "user_cancelled",
      _stopCopyText: "原始提示还在临时文件里，我直接看结尾。", usage: { traceId: "trace-stop" } });
    renderErr(stop, { onQuote });
    expect(screen.getByRole("status", { name: "已停止生成" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "复制" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("原始提示还在临时文件里，我直接看结尾。"));
    openMoreMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "引用" }));
    expect(onQuote).toHaveBeenCalledWith(expect.objectContaining({ id: "s4:stopped", text: "原始提示还在临时文件里，我直接看结尾。" }));
  });

  test("OCV5-459: a stop with nothing to copy keeps the standing meta row", () => {
    renderErr(errMsg({ text: "本轮已取消。", _errorCode: "user_cancelled", usage: { traceId: "trace-stop" } }), {});
    expect(screen.getByRole("status", { name: "已停止生成" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "复制" })).toBeNull();
    expect(screen.getByTestId("assistant-meta")).toBeInTheDocument();
  });

  test("用户气泡展示完整引用快照的两行视觉块，并可继续被引用", () => {
    const onQuote = vi.fn();
    const message = userMsg({
      status: "sent",
      text: "请解释这一段",
      _replyTo: {
        messageId: "a-old",
        role: "assistant",
        text: "不会在数据层截断的完整历史回答",
      },
    });
    render(<UserCard msg={message} cb={{ onQuote }} />);
    // 引用块里的助手名走 lib/brand,不再硬编码品牌字面量(白标/换品牌不漏改)。
    expect(screen.getByText(BRAND.name)).toBeInTheDocument();
    const quoteText = screen.getByText("不会在数据层截断的完整历史回答");
    expect(quoteText).toHaveClass("line-clamp-2");
    fireEvent.click(screen.getByRole("button", { name: "引用" }));
    expect(onQuote).toHaveBeenCalledWith(message);
  });
});

describe("UserCard 编辑重发", () => {
  test("status=replied 时有编辑按钮，点击回传该消息", () => {
    const onEditResend = vi.fn();
    const msg = userMsg({ status: "replied", text: "请把这段再改一改" });
    render(<UserCard msg={msg} cb={{ onEditResend }} />);
    const btn = screen.getByRole("button", { name: "编辑" });
    expect(btn).toHaveClass("[@media(hover:none)]:size-11");
    fireEvent.click(btn);
    expect(onEditResend).toHaveBeenCalledWith(msg);
  });

  // M-01:只读面(教程回放 / 后台会话查看器)此前每条用户消息仍渲染一个点了没反应的「编辑」。
  test("没有 onEditResend 回调时不渲染「编辑」(cb={} 的只读挂载点不再出现死按钮)", () => {
    render(<UserCard msg={userMsg({ status: "replied" })} cb={{}} />);
    expect(screen.queryByRole("button", { name: "编辑" })).toBeNull();
    expect(screen.getByRole("button", { name: "复制" })).toBeInTheDocument();
  });

  test("readOnly 下即使给了回调也不出「编辑」「引用」,只留「复制」", () => {
    const onEditResend = vi.fn();
    const onQuote = vi.fn();
    render(<UserCard msg={userMsg({ status: "replied" })} cb={{ onEditResend, onQuote }} readOnly />);
    expect(screen.queryByRole("button", { name: "编辑" })).toBeNull();
    expect(screen.queryByRole("button", { name: "引用" })).toBeNull();
    expect(screen.getByRole("button", { name: "复制" })).toBeInTheDocument();
  });
});

describe("AssistantCard readOnly(M-01)", () => {
  test("只读面动作行只留复制/纯文本/朗读,不出引用、重新生成、反馈、存到项目", () => {
    render(
      <AssistantCard
        msg={{ id: "a-ro", role: "assistant", text: "回答正文", ts: 1 } as ChatMessage}
        ctx={{ isLast: true, sending: false, inActiveTurn: true, turnFinalAssistant: true }}
        cb={{ onQuote: vi.fn(), onRegenerate: vi.fn(), onFeedback: vi.fn(), onSaveToProject: vi.fn() }}
        readOnly
      />,
    );
    expect(screen.getByRole("button", { name: "复制" })).toBeInTheDocument();
    const menu = openMoreMenu();
    expect(within(menu).getByRole("menuitem", { name: "复制纯文本" })).toBeInTheDocument();
    for (const name of ["引用", "重新生成", "反馈", "记住这条", "存为项目技能"]) {
      expect(within(menu).queryByRole("menuitem", { name })).toBeNull();
    }
  });
});

// OCV5-359:助手回复底下只剩一条安静的图标行(复制 · 👍 · 👎 · 更多);其余动作、存到项目、
// 时间 · 积分 · 请求ID 全收进「更多」菜单。jsdom 无 CSS:显隐断言落在决定显隐的 class 上。
describe("助手动作条(OCV5-359)", () => {
  const LATEST: RenderCtx = { isLast: true, sending: false, inActiveTurn: true, turnFinalAssistant: true };
  const OLDER: RenderCtx = { isLast: false, sending: false, inActiveTurn: false, turnFinalAssistant: true };
  const costly = {
    id: "a-cost",
    role: "assistant",
    text: "带费用的回答",
    ts: Date.now() - 5_000,
    usage: { traceId: "trace-cost-1234", costCredits: "109" },
  } as ChatMessage;

  function renderBar(ctx: RenderCtx, cb: CardCallbacks = {}, submit = vi.fn()) {
    render(
      <ResponseRatingProvider value={{ ratings: new Map(), submit }}>
        <AssistantCard msg={costly} ctx={ctx} cb={cb} />
      </ResponseRatingProvider>,
    );
    return screen.getByTestId("assistant-actions");
  }

  test("最新回复直露 复制 · 引用 · 重新生成 · 点赞 · 点踩 · 更多;没有引导语、没有常显药丸", () => {
    const onQuote = vi.fn();
    const onRegenerate = vi.fn();
    const bar = renderBar(LATEST, { onQuote, onRegenerate, onSaveToProject: vi.fn() });
    const names = within(bar)
      .getAllByRole("button")
      .map((b) => b.getAttribute("aria-label"))
      .filter((n) => !n?.startsWith("复制请求ID"));
    expect(names).toEqual(["复制", "引用", "重新生成", "点赞", "点踩", "更多操作"]);
    expect(screen.queryByText("这条回复怎么样?")).toBeNull();
    expect(screen.queryByRole("button", { name: "记住这条" })).toBeNull();
    expect(screen.queryByRole("button", { name: "存为项目技能" })).toBeNull();
    expect(screen.queryByTestId("project-save-chips")).toBeNull();
    // 每个图标的触屏命中区都是 44px。
    for (const name of ["复制", "引用", "重新生成", "点赞", "点踩", "更多操作"]) {
      expect(screen.getByRole("button", { name })).toHaveClass("[@media(hover:none)]:size-11");
    }
    fireEvent.click(screen.getByRole("button", { name: "引用" }));
    expect(onQuote).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "重新生成" }));
    expect(onRegenerate).toHaveBeenCalledTimes(1);
  });

  test("更早的助手回复不平铺引用/重新生成，保持精简单行", () => {
    const bar = renderBar(OLDER, { onQuote: vi.fn(), onRegenerate: vi.fn() });
    const names = within(bar)
      .getAllByRole("button")
      .map((b) => b.getAttribute("aria-label"))
      .filter((n) => !n?.startsWith("复制请求ID"));
    expect(names).toEqual(["复制", "点赞", "点踩", "更多操作"]);
  });

  test("时间 · 积分 · 请求ID 默认不显:触屏 display:none,桌面 opacity-0 待 hover / 焦点", () => {
    renderBar(LATEST);
    const meta = screen.getByTestId("assistant-meta");
    const holder = meta.parentElement!;
    expect(holder).toHaveClass("hidden", "[@media(hover:hover)]:flex", "opacity-0");
    expect(holder).toHaveClass("group-hover:opacity-100", "focus-within:opacity-100");
    expect(meta).toContainElement(screen.getByLabelText("消耗 109 积分"));
  });

  test("最新回答常显;更早的回答桌面透明待 hover / 焦点,触屏恒显,不改 display(不跳)", () => {
    const latest = renderBar(LATEST);
    expect(latest).toHaveAttribute("data-latest", "true");
    expect(latest).not.toHaveClass("opacity-0");
    cleanup();

    const older = renderBar(OLDER);
    expect(older).toHaveAttribute("data-latest", "false");
    expect(older).toHaveClass(
      "opacity-0",
      "group-hover:opacity-100",
      "focus-within:opacity-100",
      "[@media(hover:none)]:opacity-100",
      "has-[[data-rating-panel]]:opacity-100",
    );
    expect(older).not.toHaveClass("hidden");
    // 菜单打开时强制可见(焦点进了 portal,鼠标移开也不淡出)。
    openMoreMenu();
    expect(older).not.toHaveClass("opacity-0");
  });

  test("「更多」菜单承接全部次要动作、存到项目与本条明细", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const onRegenerate = vi.fn();
    const onFeedback = vi.fn();
    renderBar(LATEST, { onRegenerate, onQuote: vi.fn(), onFeedback, onSaveToProject: vi.fn() });
    const menu = openMoreMenu();
    const items = within(menu).getAllByRole("menuitem").map((i) => i.textContent);
    expect(items.slice(0, 2)).toEqual(["复制纯文本", expect.stringMatching(/朗读|引用/)]);
    for (const name of ["复制纯文本", "引用", "重新生成", "反馈", "记住这条", "存为项目技能"]) {
      expect(within(menu).getByRole("menuitem", { name })).toBeInTheDocument();
    }
    const details = within(menu).getByTestId("assistant-meta-menu");
    expect(details.querySelector("time")).not.toBeNull();
    expect(within(details).getByLabelText("消耗 109 积分")).toHaveTextContent("109 积分");
    const copyId = within(menu).getByRole("menuitem", { name: "复制请求ID trace-cost-1234" });
    expect(copyId).toHaveTextContent("trace-co");
    fireEvent.click(copyId);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("trace-cost-1234"));

    openMoreMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "重新生成" }));
    expect(onRegenerate).toHaveBeenCalledTimes(1);
    openMoreMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "反馈" }));
    expect(onFeedback).toHaveBeenCalledWith(expect.objectContaining({ messageId: "a-cost", traceId: "trace-cost-1234" }));
  });

  test("菜单可键盘打开,Esc 关闭并把焦点还给触发按钮", async () => {
    renderBar(LATEST, { onQuote: vi.fn() });
    const trigger = screen.getByRole("button", { name: "更多操作" });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "Enter" });
    const menu = await screen.findByRole("menu");
    expect(within(menu).getAllByRole("menuitem").length).toBeGreaterThan(0);
    fireEvent.keyDown(menu, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(trigger).toHaveAttribute("aria-expanded", "false");
  });

  test("复制一击可用;点赞点踩照常提交", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const submit = vi.fn();
    renderBar(OLDER, {}, submit);
    fireEvent.click(screen.getByRole("button", { name: "复制" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("带费用的回答"));
    fireEvent.click(screen.getByRole("button", { name: "点赞" }));
    expect(submit).toHaveBeenCalledWith({ messageId: "a-cost", rating: "up", traceId: "trace-cost-1234" });
    fireEvent.click(screen.getByRole("button", { name: "点踩" }));
    expect(submit).toHaveBeenLastCalledWith({ messageId: "a-cost", rating: "down", traceId: "trace-cost-1234" });
  });

  test("停止/失败精简行:复制常显,纯文本 / 引用 / 明细在菜单里,不出完整回答的动作", () => {
    renderErr(
      errMsg({ _errorCode: "stopped", text: "停止前写出的半截答案", usage: { traceId: "trace-stop", costCredits: "12" } }),
      { onRegenerate: vi.fn(), onQuote: vi.fn(), onFeedback: vi.fn(), onSaveToProject: vi.fn() },
    );
    expect(screen.getByRole("button", { name: "复制" })).toBeInTheDocument();
    expect(screen.getByTestId("assistant-actions")).toHaveAttribute("data-latest", "true");
    const menu = openMoreMenu();
    expect(within(menu).getByRole("menuitem", { name: "复制纯文本" })).toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: "引用" })).toBeInTheDocument();
    for (const name of ["朗读", "重新生成", "反馈", "记住这条", "存为项目技能"]) {
      expect(within(menu).queryByRole("menuitem", { name })).toBeNull();
    }
    expect(within(menu).getByLabelText("消耗 12 积分")).toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: "复制请求ID trace-stop" })).toBeInTheDocument();
  });
});

describe("用户行触屏动作折叠(TouchActionRow)", () => {
  test("用户行同样默认折叠,开关为 44px 触控靶", () => {
    render(<UserCard msg={userMsg({ status: "replied" })} cb={{ onEditResend: vi.fn() }} />);
    const toggle = screen.getByRole("button", { name: "更多操作" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveClass("[@media(hover:none)]:size-11");
    expect(screen.getByRole("button", { name: "编辑" }).parentElement).toHaveClass("[@media(hover:none)]:hidden");
  });
});

describe("UserCard 状态标签(M-09)", () => {
  test("终态 replied / read 不再显示「已回复」「已读」;过渡态与失败照常", () => {
    const { rerender } = render(<UserCard msg={userMsg({ status: "replied" })} cb={{}} />);
    expect(screen.queryByText("已回复")).toBeNull();
    rerender(<UserCard msg={userMsg({ status: "read" })} cb={{}} />);
    expect(screen.queryByText("已读")).toBeNull();
    rerender(<UserCard msg={userMsg({ status: "sent" })} cb={{}} awaitingReply />);
    expect(screen.getByText("已受理")).toBeInTheDocument();
    expect(screen.queryByText("已送达")).toBeNull();
    rerender(<UserCard msg={userMsg({ status: "sent", _deliveryState: "accepted" })} cb={{}} awaitingReply />);
    expect(screen.getByText("已送达")).toBeInTheDocument();
    // sent 也是停止 / 中断 / 恢复源轮的落定态:不在等回复时不标「已送达」。
    rerender(<UserCard msg={userMsg({ status: "sent" })} cb={{}} />);
    expect(screen.queryByText("已送达")).toBeNull();
    rerender(<UserCard msg={userMsg({ status: "sending" })} cb={{}} />);
    expect(screen.getByText("发送中")).toBeInTheDocument();
    rerender(<UserCard msg={userMsg({ status: "queued", text: "等一下再发" })} cb={{}} />);
    expect(screen.getByText("还在等上一项")).toBeInTheDocument();
    expect(screen.getByText("等一下再发")).toBeInTheDocument();
  });

  test("直接渲染排队用户卡时仍提供修改和立即发送", () => {
    const onEditQueued = vi.fn();
    const onSendQueuedNow = vi.fn();
    render(
      <UserCard
        msg={userMsg({ status: "queued", text: "先记下来" })}
        cb={{ onEditQueued, onSendQueuedNow }}
      />,
    );
    expect(screen.getByText("先记下来")).toBeInTheDocument();
    screen.getByRole("button", { name: "修改" }).click();
    screen.getByRole("button", { name: "立即发送" }).click();
    expect(onEditQueued).toHaveBeenCalledTimes(1);
    expect(onSendQueuedNow).toHaveBeenCalledTimes(1);
  });
});

describe("AssistantCard 部分回答的精简动作行(M-18)", () => {
  test("失败但已产出合法部分回答:正文可见并带复制/纯文本,不出朗读/重新生成/反馈", () => {
    renderErr(
      errMsg({
        _errorCode: "engine_error",
        text: "这是模型已经写出的前半段回答\n\n[turn failed: upstream closed]",
        _clientMessageId: "u1",
      }),
      { onRegenerate: vi.fn(), onFeedback: vi.fn(), onQuote: vi.fn() },
    );
    expect(screen.getByText("这是模型已经写出的前半段回答")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "复制" })).toBeInTheDocument();
    const menu = openMoreMenu();
    expect(within(menu).getByRole("menuitem", { name: "复制纯文本" })).toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: "引用" })).toBeInTheDocument();
    expect(within(menu).queryByRole("menuitem", { name: "朗读" })).toBeNull();
    expect(within(menu).queryByRole("menuitem", { name: "重新生成" })).toBeNull();
    expect(within(menu).queryByRole("menuitem", { name: "反馈" })).toBeNull();
  });

  test("用户主动停止且有部分回答:同样可复制", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    renderErr(errMsg({ _errorCode: "stopped", text: "停止前写出的半截答案" }), { onRegenerate: vi.fn() });
    expect(screen.getByRole("status", { name: "已停止生成" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "复制" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("停止前写出的半截答案"));
  });

  test("错误正文只是终止器/内部串(无合法部分回答)时不出动作行", () => {
    renderErr(errMsg({ _errorCode: "engine_error", text: "[turn failed: boom]" }), {});
    expect(screen.queryByRole("button", { name: "复制" })).toBeNull();
  });
});

describe("token 用量并入 MetaRow(M-08)", () => {
  test("终态助手行底部不显示 token，时间和积分、请求ID仍在同一行", () => {
    render(
      <AssistantCard
        msg={{
          id: "a-tok",
          role: "assistant",
          text: "回答",
          ts: Date.now() - 5_000,
          usage: { traceId: "trace-tok", costCredits: "1280" },
        } as ChatMessage}
        ctx={{ isLast: true, sending: false, inActiveTurn: false }}
        cb={{}}
        tokenUsage={{ totalTokens: 5_980, estimated: true }}
      />,
    );
    const metaRow = screen.getByTestId("assistant-meta");
    expect(metaRow).not.toHaveTextContent(/token/i);
    expect(screen.queryByLabelText(/token/i)).not.toBeInTheDocument();
    expect(metaRow.querySelector("time")).not.toBeNull();
    expect(metaRow).toContainElement(screen.getByLabelText("消耗 1280 积分"));
    expect(metaRow).toContainElement(screen.getByRole("button", { name: "复制请求ID trace-tok" }));
  });

  test("流式中不另起孤立 token 行，终态时间行也不出现", () => {
    render(
      <AssistantCard
        msg={{ id: "a-live", role: "assistant", text: "生成中的正文", ts: 1 } as ChatMessage}
        ctx={{ isLast: true, sending: true, inActiveTurn: true }}
        cb={{}}
        tokenUsage={{ totalTokens: 27_500 }}
      />,
    );
    expect(screen.queryByLabelText(/token/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/token/i)).not.toBeInTheDocument();
    expect(document.querySelector("time")).toBeNull();
  });
});

describe("消息卡复制反馈", () => {
  const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    if (original) Object.defineProperty(navigator, "clipboard", original);
    else Reflect.deleteProperty(navigator, "clipboard");
  });

  function setup() {
    vi.useFakeTimers();
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const view = render(
      <AssistantCard
        msg={{ id: "a-copy", role: "assistant", ts: 0, text: "完整回答", usage: { traceId: "trace-copy" } }}
        ctx={ERR_CTX}
        cb={{}}
      />,
    );
    return { writeText, unmount: view.unmount };
  }

  for (const [name, text] of [["复制", "完整回答"], ["复制请求ID trace-copy", "trace-copy"]] as const) {
    test(`${name}：快速重复点击从最后一次复制成功续期，卸载清掉尚未触发的计时器`, async () => {
      const { writeText, unmount } = setup();
      const button = screen.getByRole("button", { name });
      const click = () => act(async () => { fireEvent.click(button); });
      await click();
      expect(writeText).toHaveBeenCalledExactlyOnceWith(text);
      expect(button).toHaveClass("text-success");
      act(() => { vi.advanceTimersByTime(1_000); });
      await click();
      expect(writeText).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(1);
      act(() => { vi.advanceTimersByTime(1_499); });
      expect(button).toHaveClass("text-success");
      act(() => { vi.advanceTimersByTime(1); });
      expect(button).not.toHaveClass("text-success");
      await click();
      expect(vi.getTimerCount()).toBe(1);
      unmount();
      expect(vi.getTimerCount()).toBe(0);
    });

    test(`${name}：卸载后才完成剪贴板写入，不能重新启动计时器`, async () => {
      const { writeText, unmount } = setup();
      let release!: () => void;
      const pending = new Promise<void>((resolve) => { release = resolve; });
      writeText.mockReturnValueOnce(pending);
      fireEvent.click(screen.getByRole("button", { name }));
      expect(writeText).toHaveBeenCalledExactlyOnceWith(text);
      unmount();
      await act(async () => { release(); await pending; });
      expect(vi.getTimerCount()).toBe(0);
    });
  }
});

describe("剪贴板失败提示(M-20)", () => {
  test("clipboard.writeText 拒绝时弹 toast,不再静默", async () => {
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
      configurable: true,
    });
    render(
      <ToastProvider>
        <UserCard msg={userMsg({ status: "replied", text: "复制我" })} cb={{}} />
      </ToastProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "复制" }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(COPY_FAILED_TOAST));
  });
});

describe("GoalCard 用时文案(M-17)", () => {
  test("1260s → 21 分钟;短时长仍显示秒", () => {
    const { rerender } = render(
      <GoalCard
        msg={{ id: "g1", role: "goal", text: "目标", ts: 1, tokensUsed: 10, timeUsedSeconds: 1260 } as ChatMessage}
      />,
    );
    expect(screen.getByText("Token 10 · 21 分钟")).toBeInTheDocument();
    rerender(
      <GoalCard
        msg={{ id: "g1", role: "goal", text: "目标", ts: 1, tokensUsed: 10, timeUsedSeconds: 45 } as ChatMessage}
      />,
    );
    expect(screen.getByText("Token 10 · 45s")).toBeInTheDocument();
  });
});

describe("DelegateProgressCard 折叠摘要图标(M-07)", () => {
  test("失败终态折叠摘要用红 X,成功用绿勾", () => {
    const base = {
      id: "d1",
      role: "delegate-progress",
      text: "子任务",
      ts: 1,
      _completed: true,
      summary: "修复失败:依赖缺失",
    } as ChatMessage;
    const { rerender } = render(<DelegateProgressCard msg={{ ...base, _isError: true } as ChatMessage} />);
    expect(screen.getByText("失败")).toBeInTheDocument();
    expect(screen.getByTestId("delegate-summary-icon")).toHaveClass("text-danger");
    rerender(<DelegateProgressCard msg={{ ...base, _isError: false } as ChatMessage} />);
    expect(screen.getByTestId("delegate-summary-icon")).toHaveClass("text-success");
  });
});

describe("ThinkingCard 折叠开关可访问性(M-10)", () => {
  test("头部按钮暴露 aria-expanded / aria-controls,触屏加高 44px", () => {
    const msgs = [{ id: "t1", role: "thinking", text: "**先看现状**\n再定方案", ts: 1 } as ChatMessage];
    render(<ThinkingCard msgs={msgs} sig="s1" ctx={{ isLast: false, sending: false }} />);
    const header = screen.getByRole("button", { name: /已思考/ });
    expect(header).toHaveAttribute("aria-expanded", "false");
    expect(header).not.toHaveAttribute("aria-controls");
    expect(header).toHaveClass("[@media(hover:none)]:min-h-11");
    fireEvent.click(header);
    expect(header).toHaveAttribute("aria-expanded", "true");
    const controls = header.getAttribute("aria-controls");
    expect(controls).toBeTruthy();
    expect(document.getElementById(controls!)).toHaveTextContent("再定方案");
  });
});

describe("AssistantCard 空正文静默免单不挂底栏", () => {
  const quietCtx: RenderCtx = { isLast: true, sending: false, inActiveTurn: false };

  test("空正文且静默错误卡隐藏且免单时不渲染 assistant-meta", () => {
    render(
      <AssistantCard
        msg={{
          id: "a-silent",
          role: "assistant",
          text: "",
          ts: Date.now() - 60_000,
          _errorCode: "service_restart",
          usage: { waived: true, traceId: "trace-silent", costCredits: "0" },
        }}
        ctx={quietCtx}
        cb={{}}
      />,
    );
    expect(screen.queryByTestId("assistant-meta")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByLabelText("本轮已免单")).toBeNull();
  });

  test("有正文的免单轮仍显示已免单", () => {
    render(
      <AssistantCard
        msg={{
          id: "a-waived-body",
          role: "assistant",
          text: "这是已经交付的回答",
          ts: Date.now() - 60_000,
          usage: { waived: true, traceId: "trace-body", costCredits: "0" },
        }}
        ctx={quietCtx}
        cb={{}}
      />,
    );
    expect(screen.getByTestId("assistant-meta")).toBeInTheDocument();
    expect(screen.getByLabelText("本轮已免单")).toBeInTheDocument();
  });

  test("空正文静默错误但有正向积分时仍显示积分", () => {
    render(
      <AssistantCard
        msg={{
          id: "a-silent-pay",
          role: "assistant",
          text: "",
          ts: Date.now() - 60_000,
          _errorCode: "service_restart",
          usage: { traceId: "trace-silent-pay", costCredits: "6" },
        }}
        ctx={quietCtx}
        cb={{}}
      />,
    );
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByTestId("assistant-meta")).toBeInTheDocument();
    expect(screen.getByLabelText("消耗 6 积分")).toBeInTheDocument();
  });

  test("正向积分显示积分", () => {
    render(
      <AssistantCard
        msg={{
          id: "a-credits",
          role: "assistant",
          text: "扣了费的回答",
          ts: Date.now() - 60_000,
          usage: { traceId: "trace-pay", costCredits: "6" },
        }}
        ctx={quietCtx}
        cb={{}}
      />,
    );
    expect(screen.getByTestId("assistant-meta")).toBeInTheDocument();
    expect(screen.getByLabelText("消耗 6 积分")).toBeInTheDocument();
    expect(screen.queryByLabelText("本轮已免单")).toBeNull();
  });
});

describe("AssistantCard MetaRow 时间", () => {
  test("助手卡 MetaRow 有 time 元素", () => {
    const ts = Date.now() - 60_000;
    render(
      <AssistantCard
        msg={{ id: "a-time", role: "assistant", text: "回答正文", ts }}
        ctx={{ isLast: true, sending: false, inActiveTurn: false }}
        cb={{}}
      />,
    );
    const time = document.querySelector("time");
    expect(time).toBeTruthy();
    expect(time).toHaveAttribute("datetime", new Date(ts).toISOString());
  });
});

test("普通首字、增量和完成不查找失败请求，转错误卡才按原轮次查找", () => {
  const resolveRetryTarget = vi.fn(() => retryableUser);
  const cb = { resolveRetryTarget, onRetrySend: vi.fn() };
  const body = (text: string, sending: boolean) => (
    <AssistantCard msg={{ id: "a1", role: "assistant", text, ts: 1, _clientMessageId: "u1" }}
      ctx={{ ...ERR_CTX, sending }} cb={cb} />
  );
  const card = render(body("答", true));
  card.rerender(body("答案", true));
  card.rerender(body("答案完成", false));
  expect(resolveRetryTarget).not.toHaveBeenCalled();
  card.rerender(<AssistantCard msg={errMsg({ _clientMessageId: "u1" })} ctx={ERR_CTX} cb={cb} />);
  expect(resolveRetryTarget).toHaveBeenCalledWith("u1");
});

describe("AssistantCard 切换模型按钮", () => {
  test("retry_or_switch 末轮错误卡在有 onOpenModelPicker 时渲染按钮并调用", () => {
    const onOpenModelPicker = vi.fn();
    renderErr(errMsg({ _errorCode: "model_capacity", _clientMessageId: "u1" }), {
      onRetrySend: vi.fn(),
      resolveRetryTarget: () => retryableUser,
      onOpenModelPicker,
    });
    const btn = screen.getByRole("button", { name: "切换模型" });
    fireEvent.click(btn);
    expect(onOpenModelPicker).toHaveBeenCalledTimes(1);
  });
});

describe("AssistantCard 红卡重试 CTA 硬门(任务④)", () => {
  test.each([
    ["stopped", "本轮生成已停止。"],
    ["user_cancelled", "本轮已取消。"],
  ] as const)(
    "%s 是用户主动终止：中性状态，不显示红卡、详情或重试，但费用与 requestId 仍可见",
    (code, friendly) => {
      renderErr(errMsg({
        _errorCode: code,
        text: friendly,
        _errorDetail: friendly,
        usage: { traceId: "trace-stop", costCredits: "4096" },
      }), {
        onRegenerate: vi.fn(),
      }, { totalTokens: 42 });

      expect(screen.getByRole("status", { name: "已停止生成" })).toBeInTheDocument();
      expect(screen.queryByText(friendly)).toBeNull();
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.queryByRole("button", { name: /重试|重新尝试/ })).toBeNull();
      expect(screen.getByRole("button", { name: "复制请求ID trace-stop" })).toBeInTheDocument();
      expect(screen.getByLabelText("消耗 4096 积分")).toBeInTheDocument();
      expect(screen.queryByLabelText(/token/i)).not.toBeInTheDocument();
    },
  );

  test("已有来源的错误优先继续，不重放原始请求", () => {
    const onRetrySend = vi.fn();
    const onRegenerate = vi.fn();
    const onContinueInterrupted = vi.fn();
    renderErr(errMsg({ _clientMessageId: "u1" }), {
      onRetrySend,
      onRegenerate,
      onContinueInterrupted,
      resolveInterruptedContinuation: () => retryableUser,
      resolveRetryTarget: () => retryableUser,
    });
    const btn = screen.getByRole("button", { name: "继续" });
    expect(screen.queryByRole("button", { name: "重新尝试" })).toBeNull();
    fireEvent.click(btn);
    expect(onContinueInterrupted).toHaveBeenCalledTimes(1);
    expect(onRetrySend).not.toHaveBeenCalled();
    expect(onRegenerate).not.toHaveBeenCalled();
  });

  test("找不到原 user 行时不提供继续，也不退回重新生成", () => {
    const onRegenerate = vi.fn();
    renderErr(errMsg({ _clientMessageId: "u1" }), {
      onRetrySend: vi.fn(),
      onRegenerate,
      resolveRetryTarget: () => undefined,
    });
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
    expect(screen.queryByRole("button", { name: "继续" })).toBeNull();
    expect(onRegenerate).not.toHaveBeenCalled();
  });

  test("无来源身份时不把旧重发 resolver 当作继续依据", () => {
    renderErr(errMsg({}), {
      onRetrySend: vi.fn(),
      onRegenerate: vi.fn(),
      resolveRetryTarget: () => retryableUser,
    });
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
    expect(screen.queryByRole("button", { name: "继续" })).toBeNull();
  });

  // W3:按错误目录给动作;没有入口的建议不再写成引导文案(以前是「或在上方切换模型后重试」)。
  test("cta=retry_or_switch(model_capacity)→「继续」+「切换模型」", () => {
    renderErr(errMsg({ _errorCode: "model_capacity", _clientMessageId: "u1" }), {
      onRetrySend: vi.fn(),
      onOpenModelPicker: vi.fn(),
      onContinueInterrupted: vi.fn(),
      resolveInterruptedContinuation: () => retryableUser,
      resolveRetryTarget: () => retryableUser,
    });
    expect(screen.getByRole("button", { name: "继续" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "切换模型" })).toBeInTheDocument();
  });

  test("insufficient_credits 免费用户 → 「开通 Lite」无重试/重新尝试", () => {
    const onTopUp = vi.fn();
    renderErr(errMsg({ _errorCode: "insufficient_credits", _clientMessageId: "u1" }), {
      onTopUp,
      subscriptionPaid: false,
      onRetrySend: vi.fn(),
      onRegenerate: vi.fn(),
      resolveRetryTarget: () => retryableUser,
    });
    expect(
      screen.getByText("免费额度已用完，开通任意订阅套餐（Lite 及以上任一档）即可继续"),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "开通 Lite" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
    expect(screen.queryByRole("button", { name: "重新尝试" })).toBeNull();
  });

  test("insufficient_credits 付费用户 → 「购买加量包」并触发 exhausted_cta", () => {
    const onTopUp = vi.fn();
    const getToken = vi.fn(() => "tok");
    renderErr(errMsg({ _errorCode: "insufficient_credits", _clientMessageId: "u1" }), {
      onTopUp,
      subscriptionPaid: true,
      getToken,
    });
    expect(screen.getByText("本期积分已用完，可购买加量包或升级套餐")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "购买加量包" }));
    expect(onTopUp).toHaveBeenCalledTimes(1);
    expect(friction.reportClientFriction).toHaveBeenCalledWith(
      {
        surface: "chat",
        stage: "exhausted_cta",
        code: "EXHAUSTED_CTA",
        outcome: "succeeded",
      },
      "tok",
    );
  });

  test("insufficient_credits 曝光与点击各触发一次漏斗埋点", () => {
    const onTopUp = vi.fn();
    const getToken = vi.fn(() => "tok");
    renderErr(errMsg({ id: "a-exhausted", _errorCode: "insufficient_credits", _clientMessageId: "u1" }), {
      onTopUp,
      subscriptionPaid: false,
      getToken,
      onRetrySend: vi.fn(),
      onRegenerate: vi.fn(),
      resolveRetryTarget: () => retryableUser,
    });
    expect(friction.reportClientFrictionOnce).toHaveBeenCalledTimes(1);
    expect(friction.reportClientFrictionOnce).toHaveBeenCalledWith(
      "chat:exhausted_card:a-exhausted",
      {
        surface: "chat",
        stage: "exhausted_card",
        code: "EXHAUSTED_CARD",
        outcome: "succeeded",
      },
      "tok",
    );
    fireEvent.click(screen.getByRole("button", { name: "开通 Lite" }));
    expect(onTopUp).toHaveBeenCalledTimes(1);
    expect(friction.reportClientFriction).toHaveBeenCalledTimes(1);
    expect(friction.reportClientFriction).toHaveBeenCalledWith(
      {
        surface: "chat",
        stage: "exhausted_cta",
        code: "EXHAUSTED_CTA",
        outcome: "succeeded",
      },
      "tok",
    );
  });

  test("a deleted session never defaults to creating another conversation or replaying", () => {
    const onStartNewSession = vi.fn();
    renderErr(errMsg({ _errorCode: "session_deleted", _clientMessageId: "u1" }), {
      onStartNewSession,
      onRetrySend: vi.fn(),
      onRegenerate: vi.fn(),
      resolveRetryTarget: () => retryableUser,
    });
    expect(screen.queryByRole("button", { name: "新建会话继续" })).toBeNull();
    expect(onStartNewSession).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
    expect(screen.queryByRole("button", { name: "重新尝试" })).toBeNull();
  });

  // W3(#1206 错误目录) / OCV5-841:上下文超限在未提供 onStartNewSession 时回落「修改消息」+「切换模型」,无重试类按钮。
  test("context_too_long →「修改消息」+「切换模型」,无重试类按钮", () => {
    const onEditResend = vi.fn();
    const onOpenModelPicker = vi.fn();
    renderErr(errMsg({ _errorCode: "context_too_long", _clientMessageId: "u1" }), {
      onEditResend,
      onOpenModelPicker,
      onRetrySend: vi.fn(),
      onRegenerate: vi.fn(),
      resolveRetryTarget: () => retryableUser,
    });
    fireEvent.click(screen.getByRole("button", { name: "修改消息" }));
    expect(onEditResend).toHaveBeenCalledWith(retryableUser);
    fireEvent.click(screen.getByRole("button", { name: "切换模型" }));
    expect(onOpenModelPicker).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "新建会话继续" })).toBeNull();
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
    expect(screen.queryByRole("button", { name: "重新尝试" })).toBeNull();
  });

  test("context_too_long 未接 onStartNewSession 时不渲染孤立按钮", () => {
    renderErr(errMsg({ _errorCode: "context_too_long" }), { onRegenerate: vi.fn() });
    expect(screen.queryByRole("button", { name: "新建会话继续" })).toBeNull();
  });

  test("new_session_required 渲染「需要新开对话」与「开启新会话」/「切换模型」，不出同会话重试按钮", () => {
    const onStartNewSession = vi.fn();
    const onOpenModelPicker = vi.fn();
    const onContinueInterrupted = vi.fn();
    renderErr(
      errMsg({
        _errorCode: "new_session_required",
        _clientMessageId: "u1",
        text: "这个对话的历史没法接到当前模型上继续。这一轮还没有开始，也不会计费。请新开一个对话再发送，或换回原来的模型。",
      }),
      {
        onStartNewSession,
        onOpenModelPicker,
        onContinueInterrupted,
        resolveInterruptedContinuation: () => retryableUser,
        onRetrySend: vi.fn(),
        onRegenerate: vi.fn(),
        resolveRetryTarget: () => retryableUser,
      },
    );
    expect(screen.getByText("需要新开对话")).toBeInTheDocument();
    expect(screen.getByText(/新开一个对话/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "开启新会话" }));
    expect(onStartNewSession).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "切换模型" }));
    expect(onOpenModelPicker).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "继续" })).toBeNull();
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
    expect(screen.queryByRole("button", { name: "重新尝试" })).toBeNull();
    expect(onContinueInterrupted).not.toHaveBeenCalled();
  });

  test("免单码(no_response)有来源时仍显示继续，不借重新生成重放任务", () => {
    // 已免单与否不改变显式继续；来源与上下文必须保留。
    renderErr(errMsg({ _errorCode: "no_response", _clientMessageId: "u1", usage: { waived: true } }), {
      onRegenerate: vi.fn(),
      onContinueInterrupted: vi.fn(),
      resolveInterruptedContinuation: () => retryableUser,
      resolveRetryTarget: () => retryableUser,
    });
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
    // 错误卡不能借 onRegenerate 重放最新任务。
    expect(screen.getByRole("button", { name: "继续" })).toBeInTheDocument();
  });

  test("cta=none 的非重试错误找不到精确目标时也不显示「重新尝试」", () => {
    renderErr(errMsg({ _errorCode: "bad_request" }), { onRegenerate: vi.fn() });
    expect(screen.queryByRole("button", { name: "重新尝试" })).toBeNull();
  });

  test("末轮 idle timeout 且有 durable 断点 → 显示「继续」", () => {
    const onContinueInterrupted = vi.fn();
    const error = errMsg({
      _errorCode: "LIVENESS_TIMEOUT",
      _clientMessageId: "u1",
      usage: { waived: true },
    });
    renderErr(error, {
      onRegenerate: vi.fn(),
      onContinueInterrupted,
      resolveInterruptedContinuation: () => retryableUser,
    });
    fireEvent.click(screen.getByRole("button", { name: "继续" }));
    expect(onContinueInterrupted).toHaveBeenCalledWith(error);
    expect(screen.queryByRole("button", { name: "重新尝试" })).toBeNull();
  });

  test("计划内重启本身不出错误卡；自动续跑被拒时提示未能自动继续", () => {
    renderErr(errMsg({
      _errorCode: "SERVICE_RESTART",
      _clientMessageId: "u1",
      usage: { waived: true },
    }), {
      onContinueInterrupted: vi.fn(),
      resolveInterruptedContinuation: () => retryableUser,
    });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "从断点继续" })).toBeNull();

    renderErr(errMsg({
      _errorCode: "SERVICE_RESTART",
      _clientMessageId: "u1",
      usage: { waived: true },
      _recoverySkippedNotice: "没法从保存的进度继续。任务内容还在，请刷新后再试。",
    }), {
      onContinueInterrupted: vi.fn(),
      onRegenerate: vi.fn(),
      resolveInterruptedContinuation: () => retryableUser,
    });
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.getByText("未能自动继续")).toBeInTheDocument();
    expect(screen.getByText("没法从保存的进度继续。任务内容还在，请刷新后再试。")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "继续" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "从断点继续" })).toBeNull();
  });

  test("OCV5-646 重启中断轮换端打开:折回的部分回答照常显示，仍不出错误卡", () => {
    renderErr(errMsg({
      _errorCode: "SERVICE_RESTART",
      _errorDetail: "任务因服务重启中断，此前已生成的过程已完整保留",
      text: "要根治，不能只加一次重试。",
      _clientMessageId: "u1",
      usage: { waived: true },
    }), {
      onContinueInterrupted: vi.fn(),
      resolveInterruptedContinuation: () => retryableUser,
    });
    expect(screen.getByText("要根治，不能只加一次重试。")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  test("early terminal 后还有同轮过程（非页面尾行）→ marker 不取得续跑 CTA", () => {
    render(
      <AssistantCard
        msg={errMsg({ _errorCode: "idle_timeout", _clientMessageId: "u1" })}
        ctx={{ isLast: false, sending: false, inActiveTurn: true }}
        cb={{
          onRegenerate: vi.fn(),
          onContinueInterrupted: vi.fn(),
          resolveInterruptedContinuation: () => retryableUser,
        }}
      />,
    );
    expect(screen.queryByRole("button", { name: "从断点继续" })).toBeNull();
  });
});

describe("AssistantCard 继续按钮末轮门控(Codex 审计 R5)", () => {
  // 历史中间错误卡:inActiveTurn=false(不在最后一条 user 之后)。
  const HIST_CTX: RenderCtx = { isLast: false, sending: false, inActiveTurn: false };

  test("历史中间错误卡即便有来源与回调，也不提供继续或旧重发", () => {
    render(
      <AssistantCard
        msg={errMsg({ _clientMessageId: "u1" })}
        ctx={HIST_CTX}
        cb={{ onRetrySend: vi.fn(), onRegenerate: vi.fn(), resolveRetryTarget: () => retryableUser,
          onContinueInterrupted: vi.fn(), resolveInterruptedContinuation: () => retryableUser }}
      />,
    );
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
    expect(screen.queryByRole("button", { name: "重新尝试" })).toBeNull();
    expect(screen.queryByRole("button", { name: "继续" })).toBeNull();
  });

  test("历史中间错误卡没有旧重发目标时，也不借重新生成处理最新任务", () => {
    render(
      <AssistantCard
        msg={errMsg({ _clientMessageId: "u1" })}
        ctx={HIST_CTX}
        cb={{ onRetrySend: vi.fn(), onRegenerate: vi.fn(), resolveRetryTarget: () => undefined,
          onContinueInterrupted: vi.fn(), resolveInterruptedContinuation: () => retryableUser }}
      />,
    );
    expect(screen.queryByRole("button", { name: "重新尝试" })).toBeNull();
    expect(screen.queryByRole("button", { name: "继续" })).toBeNull();
    // 标题/正文照旧:红卡仍在(标题可见),仅无重发按钮。
    expect(screen.getByText("模型服务暂时中断")).toBeInTheDocument();
  });

  test("历史中间错误卡的 model_capacity 不提供切换模型或继续动作", () => {
    render(
      <AssistantCard
        msg={errMsg({ _errorCode: "model_capacity", _clientMessageId: "u1" })}
        ctx={HIST_CTX}
        cb={{ onRetrySend: vi.fn(), onRegenerate: vi.fn(), resolveRetryTarget: () => retryableUser,
          onContinueInterrupted: vi.fn(), resolveInterruptedContinuation: () => retryableUser }}
      />,
    );
    expect(screen.queryByText(/切换模型/)).toBeNull();
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
    expect(screen.queryByRole("button", { name: "继续" })).toBeNull();
  });

  test("历史 insufficient_credits 错误卡 → 「开通 Lite」仍显(导航非重发,不受门控)", () => {
    render(
      <AssistantCard
        msg={errMsg({ _errorCode: "insufficient_credits", _clientMessageId: "u1" })}
        ctx={HIST_CTX}
        cb={{ onTopUp: vi.fn(), subscriptionPaid: false }}
      />,
    );
    expect(screen.getByRole("button", { name: "开通 Lite" })).toBeInTheDocument();
  });
});

describe("AssistantCard 失败轮部分正文(Codex 审计 R6)", () => {
  test("legacy tape 水合行:合法部分回答 + 尾部终止器 → 正文可见 + 红卡在下方,detail 无 JSON", () => {
    const raw =
      "第一步已经完成,以下是初步结果。\n\n[turn failed: Selected model is at capacity. Please try a different model.]\n";
    render(
      <AssistantCard
        msg={errMsg({
          _source: "server",
          _errorCode: "ENGINE_ERROR",
          text: raw,
        } as Partial<ChatMessage>)}
        ctx={ERR_CTX}
        cb={{ onRegenerate: vi.fn(), resolveRetryTarget: () => undefined }}
      />,
    );
    // R6:部分回答正文可见(Markdown 渲染)。
    expect(screen.getByText(/第一步已经完成/)).toBeInTheDocument();
    // 红卡标题非「出错了」(ENGINE_ERROR → 任务执行失败)。
    expect(screen.getByText("任务执行失败")).toBeInTheDocument();
    expect(screen.queryByText("出错了")).toBeNull();
    // detail 无 JSON 泄漏。
    expect(document.body.textContent ?? "").not.toMatch(/\{"|"error":|"status":/);
  });

  test("NO_RESPONSE(免单)水合行 → 免单文案,不误当部分正文渲染(waived 回归)", () => {
    render(
      <AssistantCard
        msg={errMsg({
          _source: "server",
          _errorCode: "NO_RESPONSE",
          text: "",
          usage: { waived: true },
        } as Partial<ChatMessage>)}
        ctx={ERR_CTX}
        cb={{ onRegenerate: vi.fn(), onContinueInterrupted: vi.fn(), resolveInterruptedContinuation: () => retryableUser }}
      />,
    );
    expect(screen.getByText("这轮没有回复")).toBeInTheDocument();
    expect(screen.getByText("模型没有生成新回复。可以在当前会话继续，已完成的调用按实际用量计费。")).toBeInTheDocument();
    // 免单与零产出也只提供同会话继续，不能默认重放整个任务。
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
    expect(screen.queryByRole("button", { name: "重新尝试" })).toBeNull();
    expect(screen.getByRole("button", { name: "继续" })).toBeInTheDocument();
  });
});


describe("AssistantCard options 多题聚合", () => {
  const idleCtx: RenderCtx = { isLast: true, sending: false, inActiveTurn: true };

  function fence(payload: object): string {
    return "```options\n" + JSON.stringify(payload) + "\n```";
  }

  test("流式正文尚无 options 块时不渲染空页脚", async () => {
    const sendUserText = vi.fn();
    render(
      <ChatInteractionContext.Provider value={{ sendUserText, busy: true }}>
        <AssistantCard
          msg={{ id: "a-opt-empty-live", role: "assistant", text: "正在分析部署顺序…", ts: 1 } as ChatMessage}
          ctx={{ isLast: true, sending: true, inActiveTurn: true }}
          cb={{}}
        />
      </ChatInteractionContext.Provider>,
    );
    expect(await screen.findByText("正在分析部署顺序…")).toBeTruthy();
    expect(screen.queryByText("发送选择")).toBeNull();
    expect(screen.queryByText(/已作答/)).toBeNull();
    expect(sendUserText).not.toHaveBeenCalled();
  });

  test("单块保持点击即发,不出现组页脚", async () => {
    const sendUserText = vi.fn();
    const text = fence({
      question: "选一个部署方式?",
      options: [
        { label: "灰度发布", desc: "先小流量" },
        { label: "全量发布" },
      ],
    });
    render(
      <ChatInteractionContext.Provider value={{ sendUserText }}>
        <AssistantCard
          msg={{ id: "a-opt-1", role: "assistant", text, ts: 1 } as ChatMessage}
          ctx={idleCtx}
          cb={{}}
        />
      </ChatInteractionContext.Provider>,
    );
    fireEvent.click(await screen.findByText("灰度发布"));
    expect(sendUserText).toHaveBeenCalledWith("我选择:灰度发布");
    expect(sendUserText).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("发送选择")).toBeNull();
    expect(screen.queryByText(/已作答/)).toBeNull();
  });

  test("多块点第一题不发送,答完后由页脚聚合成一条消息", async () => {
    const sendUserText = vi.fn();
    const text = [
      fence({ question: "风格?", options: [{ label: "正式" }, { label: "轻松" }] }),
      fence({
        question: "输出?",
        multi: true,
        options: [{ label: "要点" }, { label: "全文" }],
      }),
    ].join("\n\n");
    const card = (ctx: RenderCtx) => (
      <ChatInteractionContext.Provider value={{ sendUserText }}>
        <AssistantCard
          msg={{ id: "a-opt-2", role: "assistant", text, ts: 1 } as ChatMessage}
          ctx={ctx}
          cb={{}}
        />
      </ChatInteractionContext.Provider>
    );
    const { rerender } = render(card(idleCtx));
    fireEvent.click(await screen.findByText("正式"));
    expect(sendUserText).not.toHaveBeenCalled();
    const sendBtn = await screen.findByRole("button", { name: "发送选择" });
    expect(sendBtn).toBeEnabled();
    // A late final-assistant marker updates the action bar without losing the first answer.
    rerender(card({ ...idleCtx, turnFinalAssistant: true }));
    expect(screen.getByRole("button", { name: "发送选择" })).toBe(sendBtn);
    fireEvent.click(screen.getByText("要点"));
    expect(sendBtn).toBeEnabled();
    fireEvent.click(sendBtn);
    expect(sendUserText).toHaveBeenCalledTimes(1);
    const sent = sendUserText.mock.calls[0][0] as string;
    expect(sent).toContain("我的选择:");
    expect(sent).toContain("风格?:正式");
    expect(sent).toContain("输出?:要点");
  });

  test("流式单块可点但不隐式发送,页脚聚合提交后锁定", async () => {
    const sendUserText = vi.fn();
    const text = fence({
      question: "选一个部署方式?",
      options: [
        { label: "灰度发布", desc: "先小流量" },
        { label: "全量发布" },
      ],
    });
    const msg = { id: "a-opt-live", role: "assistant", text, ts: 1 } as ChatMessage;
    render(
      <ChatInteractionContext.Provider value={{ sendUserText, busy: true }}>
        <AssistantCard
          msg={msg}
          ctx={{ isLast: true, sending: true, inActiveTurn: true }}
          cb={{}}
        />
      </ChatInteractionContext.Provider>,
    );
    const liveBtn = (await screen.findByText("灰度发布")).closest("button") as HTMLButtonElement;
    expect(liveBtn.disabled).toBe(false);
    expect(liveBtn.getAttribute("title")).toBeNull();
    expect(screen.queryByText("生成中")).toBeNull();
    fireEvent.click(liveBtn);
    expect(sendUserText).not.toHaveBeenCalled();
    expect(liveBtn.className).toContain("bg-accent-soft");
    const sendBtn = await screen.findByRole("button", { name: "发送选择" });
    expect(sendBtn).toBeEnabled();
    fireEvent.click(sendBtn);
    expect(sendUserText).toHaveBeenCalledTimes(1);
    const sent = sendUserText.mock.calls[0][0] as string;
    expect(sent).toContain("我的选择:");
    expect(sent).toContain("选一个部署方式?:灰度发布");
    expect(screen.getByText(/已发送全部选择/)).toBeTruthy();
    fireEvent.click(screen.getByText("全量发布"));
    expect(sendUserText).toHaveBeenCalledTimes(1);
  });

  test("流式多块至少答 1 题可提交,未答标 (未答)", async () => {
    const sendUserText = vi.fn();
    const text = [
      fence({ question: "风格?", options: [{ label: "正式" }, { label: "轻松" }] }),
      fence({
        question: "输出?",
        multi: true,
        options: [{ label: "要点" }, { label: "全文" }],
      }),
    ].join("\n\n");
    render(
      <ChatInteractionContext.Provider value={{ sendUserText, busy: true }}>
        <AssistantCard
          msg={{ id: "a-opt-live-multi", role: "assistant", text, ts: 1 } as ChatMessage}
          ctx={{ isLast: true, sending: true, inActiveTurn: true }}
          cb={{}}
        />
      </ChatInteractionContext.Provider>,
    );
    const liveBtn = (await screen.findByText("正式")).closest("button") as HTMLButtonElement;
    expect(liveBtn.disabled).toBe(false);
    fireEvent.click(liveBtn);
    expect(sendUserText).not.toHaveBeenCalled();
    const answered = (await screen.findByText(/已作答/)).textContent ?? "";
    expect(answered).toContain("1");
    expect(answered).toContain("2");
    const sendBtn = await screen.findByRole("button", { name: "发送选择" });
    expect(sendBtn).toBeEnabled();
    fireEvent.click(sendBtn);
    expect(sendUserText).toHaveBeenCalledTimes(1);
    const sent = sendUserText.mock.calls[0][0] as string;
    expect(sent).toContain("我的选择:");
    expect(sent).toContain("风格?:正式");
    expect(sent).toContain("输出?:(未答)");
    expect(screen.getByText(/已发送全部选择/)).toBeTruthy();
    fireEvent.click(screen.getByText("轻松"));
    fireEvent.click(screen.getByText("要点"));
    expect(sendUserText).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "发送选择" })).toBeNull();
  });

  test("多块部分作答可提交,聚合含未答,提交后锁定", async () => {
    const sendUserText = vi.fn();
    const text = [
      fence({ question: "风格?", options: [{ label: "正式" }, { label: "轻松" }] }),
      fence({
        question: "输出?",
        multi: true,
        options: [{ label: "要点" }, { label: "全文" }],
      }),
    ].join("\n\n");
    render(
      <ChatInteractionContext.Provider value={{ sendUserText }}>
        <AssistantCard
          msg={{ id: "a-opt-partial", role: "assistant", text, ts: 1 } as ChatMessage}
          ctx={idleCtx}
          cb={{}}
        />
      </ChatInteractionContext.Provider>,
    );
    fireEvent.click(await screen.findByText("正式"));
    expect(sendUserText).not.toHaveBeenCalled();
    const answered = (await screen.findByText(/已作答/)).textContent ?? "";
    expect(answered).toContain("1");
    expect(answered).toContain("2");
    const sendBtn = await screen.findByRole("button", { name: "发送选择" });
    expect(sendBtn).toBeEnabled();
    fireEvent.click(sendBtn);
    expect(sendUserText).toHaveBeenCalledTimes(1);
    const sent = sendUserText.mock.calls[0][0] as string;
    expect(sent).toContain("我的选择:");
    expect(sent).toContain("风格?:正式");
    expect(sent).toContain("输出?:(未答)");
    expect(screen.getByText(/已发送全部选择/)).toBeTruthy();
    fireEvent.click(screen.getByText("轻松"));
    fireEvent.click(screen.getByText("要点"));
    expect(sendUserText).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "发送选择" })).toBeNull();
  });
});

describe("AssistantCard 中断轮展示（requestId / 正文 / 空窗占位）", () => {
  test("已产生的部分回答在 stopped 时仍渲染，友好取消文案不进正文", () => {
    renderErr(errMsg({
      _errorCode: "USER_CANCELLED",
      text: "已经写出的部分回答。",
      usage: { traceId: "req-partial", costCredits: "88" },
    }), {});
    expect(screen.getByText("已经写出的部分回答。")).toBeInTheDocument();
    expect(screen.getByRole("status", { name: "已停止生成" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "复制请求ID req-partial" })).toBeInTheDocument();
    expect(screen.getByLabelText("消耗 88 积分")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  test("records_unpublished 静默补齐，不在错误/中断卡旁叠显「过程记录整理中…」", () => {
    renderErr(errMsg({
      _errorCode: "USER_CANCELLED",
      text: "",
      _displayDegradeReason: "records_unpublished",
      _displayDegraded: true,
    }), {});
    expect(screen.getByRole("status", { name: "已停止生成" })).toBeInTheDocument();
    expect(screen.queryByRole("status", { name: "过程记录整理中" })).toBeNull();
    expect(screen.queryByText("过程记录整理中…")).toBeNull();
  });

  test("records_unpublished 但已有正文时不插整理占位", () => {
    renderErr(errMsg({
      _errorCode: "USER_CANCELLED",
      text: "终稿可见的一段话。",
      _displayDegradeReason: "records_unpublished",
      _displayDegraded: true,
    }), {});
    expect(screen.getByText("终稿可见的一段话。")).toBeInTheDocument();
    expect(screen.queryByRole("status", { name: "过程记录整理中" })).toBeNull();
  });

  test("物化完成后没有 degrade 字段则保持正常终态与用量显示", () => {
    renderErr(errMsg({
      _errorCode: "USER_CANCELLED",
      text: "",
      _source: "server",
      usage: { traceId: "req-after-mat", costCredits: "12" },
    }), {});
    expect(screen.getByRole("status", { name: "已停止生成" })).toBeInTheDocument();
    expect(screen.queryByRole("status", { name: "过程记录整理中" })).toBeNull();
    expect(screen.getByRole("button", { name: "复制请求ID req-after-mat" })).toBeInTheDocument();
    expect(screen.getByLabelText("消耗 12 积分")).toBeInTheDocument();
  });

  test("空窗 fallback 有 usage 时静默补齐过程记录且保留 requestId/积分", () => {
    renderErr(errMsg({
      _errorCode: "USER_CANCELLED",
      text: "",
      _displayDegradeReason: "records_unpublished",
      _displayDegraded: true,
      usage: { traceId: "req-gap-window", costCredits: "256" },
    }), {});
    expect(screen.queryByRole("status", { name: "过程记录整理中" })).toBeNull();
    expect(screen.queryByText("过程记录整理中…")).toBeNull();
    expect(screen.getByRole("button", { name: "复制请求ID req-gap-window" })).toBeInTheDocument();
    expect(screen.getByLabelText("消耗 256 积分")).toBeInTheDocument();
    const row = screen.getByTestId("assistant-row");
    expect(row.querySelector("[data-testid=message-text]")).toBeNull();
  });

  test("合并空回复兜底：存量 _emptyTurnTimeout 非末轮隐藏，末轮不提示「刷新或同步后可见」", () => {
    const { rerender } = render(
      <AssistantCard
        msg={errMsg({ _errorCode: undefined, _isError: false, text: "", _emptyTurn: true, _emptyTurnTimeout: true })}
        ctx={{ isLast: false, sending: false, inActiveTurn: false }}
        cb={{}}
      />,
    );
    expect(screen.queryByTestId("empty-turn-notice")).toBeNull();

    rerender(
      <AssistantCard
        msg={errMsg({ _errorCode: undefined, _isError: false, text: "", _emptyTurn: true, _emptyTurnTimeout: true })}
        ctx={{ isLast: true, sending: false, inActiveTurn: true }}
        cb={{}}
      />,
    );
    const notice = screen.getByTestId("empty-turn-notice");
    expect(notice).toBeInTheDocument();
    expect(notice.textContent ?? "").not.toContain("刷新或同步后可见");
  });
});

describe("普通回答不再占头像列", () => {
  test("最终回答没有头像占位；别的 agent 只用名称", () => {
    const { rerender } = render(
      <AssistantCard
        msg={{ id: "a", role: "assistant", text: "这是最终回答", ts: 1 } as ChatMessage}
        ctx={{ isLast: true, sending: false, inActiveTurn: false }}
        cb={{}}
      />,
    );
    const row = screen.getByTestId("assistant-row");
    expect(row).toHaveTextContent("这是最终回答");
    expect(row.querySelector(".bg-grad-cta")).toBeNull();
    expect(row.className).not.toMatch(/gap-4/);
    expect(screen.queryByTestId("assistant-speaker")).not.toBeInTheDocument();
    rerender(
      <AssistantCard
        msg={{ id: "a", role: "assistant", text: "队员回复", ts: 1, agentId: "coding-assistant" } as ChatMessage}
        ctx={{ isLast: true, sending: false, inActiveTurn: false }}
        cb={{}}
      />,
    );
    expect(screen.getByTestId("assistant-speaker")).toHaveTextContent("coding-assistant");
    expect(screen.getByTestId("assistant-row").querySelector(".bg-grad-cta")).toBeNull();
  });
});

// P5b:「记住这条 / 存为项目技能」只在 App 给了入口(OC_P5_CHIPS 开)、回答已完成、所在轮末条、
// 非只读时出现 —— OCV5-359 起只在「更多」菜单里,不再是每条回答底下常显的药丸。
describe("AssistantCard 存到项目入口(P5b)", () => {
  const done = { id: "a-p5", role: "assistant", text: "## 发版约定\n每周五发版", ts: 1 } as ChatMessage;
  const DONE_CTX: RenderCtx = { isLast: true, sending: false, inActiveTurn: true, turnFinalAssistant: true };

  test("完成态末条回答:两个入口在「更多」菜单里(不常显),点了按种类回调", () => {
    const onSaveToProject = vi.fn();
    render(<AssistantCard msg={done} ctx={DONE_CTX} cb={{ onSaveToProject }} />);
    expect(screen.queryByText("记住这条")).toBeNull();
    expect(screen.queryByText("存为项目技能")).toBeNull();
    openMoreMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "记住这条" }));
    openMoreMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "存为项目技能" }));
    expect(onSaveToProject).toHaveBeenNthCalledWith(1, done, "memory");
    expect(onSaveToProject).toHaveBeenNthCalledWith(2, done, "skill");
  });

  test("没有入口回调(开关关 / 不在项目 / demo)时菜单里也不出", () => {
    render(<AssistantCard msg={done} ctx={DONE_CTX} cb={{}} />);
    const menu = openMoreMenu();
    expect(within(menu).queryByRole("menuitem", { name: "记住这条" })).toBeNull();
    expect(within(menu).queryByRole("menuitem", { name: "存为项目技能" })).toBeNull();
  });

  test("流式中、本轮未收笔、只读、非末条、错误卡都不出", () => {
    const onSaveToProject = vi.fn();
    const cases: Array<{ msg: ChatMessage; ctx: RenderCtx; readOnly?: boolean }> = [
      { msg: done, ctx: { ...DONE_CTX, sending: true } },
      { msg: done, ctx: { isLast: false, sending: true, inActiveTurn: true, turnFinalAssistant: true } },
      { msg: done, ctx: DONE_CTX, readOnly: true },
      { msg: done, ctx: { ...DONE_CTX, turnFinalAssistant: false } },
      { msg: { ...done, _errorCode: "upstream_failed" } as ChatMessage, ctx: DONE_CTX },
      { msg: { ...done, text: "" } as ChatMessage, ctx: DONE_CTX },
    ];
    for (const c of cases) {
      render(<AssistantCard msg={c.msg} ctx={c.ctx} cb={{ onSaveToProject }} readOnly={c.readOnly} />);
      expect(screen.queryByText("记住这条")).toBeNull();
      if (screen.queryByRole("button", { name: "更多操作" })) {
        const menu = openMoreMenu();
        expect(within(menu).queryByRole("menuitem", { name: "记住这条" })).toBeNull();
        expect(within(menu).queryByRole("menuitem", { name: "存为项目技能" })).toBeNull();
      }
      cleanup();
    }
  });
});

// OCV5-421: 需要用户动手的错误卡必须给出动作按钮(以前只有文案「请在上方切换模型」)。
describe("AssistantCard 需用户处理的错误卡给动作(OCV5-421)", () => {
  test("model_not_available(cta=switch_model)末轮 → 主按钮「切换模型」", () => {
    const onOpenModelPicker = vi.fn();
    renderErr(errMsg({ _errorCode: "model_not_available", _clientMessageId: "u1" }), { onOpenModelPicker });
    fireEvent.click(screen.getByRole("button", { name: "切换模型" }));
    expect(onOpenModelPicker).toHaveBeenCalledTimes(1);
  });

  test.each(["auth_error", "container_outdated"])("%s(cta=relogin/refresh)末轮 → 「刷新页面」", (code) => {
    renderErr(errMsg({ _errorCode: code, _clientMessageId: "u1" }), {});
    expect(screen.getByRole("button", { name: "刷新页面" })).toBeInTheDocument();
  });
});

describe("UserCard 用户自己停止的待发消息(OCV5-421)", () => {
  test("显示中性「发送已取消」与「继续」，保留原消息且不重发", () => {
    const onRetrySend = vi.fn();
    const onContinueInterrupted = vi.fn();
    const message = userMsg({ status: "error", _sendCancelled: true, _errorDetail: "发送已取消" });
    const original = structuredClone(message);
    render(
      <UserCard
        msg={message}
        cb={{ onRetrySend, onContinueInterrupted }}
      />,
    );
    expect(screen.queryByText("发送失败")).toBeNull();
    const label = screen.getByText("发送已取消");
    expect(label.parentElement!.className).toContain("text-faint");
    fireEvent.click(screen.getByRole("button", { name: "继续" }));
    expect(onContinueInterrupted).toHaveBeenCalledTimes(1);
    expect(onContinueInterrupted).toHaveBeenCalledWith(message);
    expect(onRetrySend).not.toHaveBeenCalled();
    expect(message).toEqual(original);
  });
});

describe("sealed crashed tape does not keep 结果正在收尾", () => {
  const detail =
    'API Error: 409 {"error":{"code":"BOX_REPLAY_PENDING","message":"previous Box call still resolving"}}';
  const partial = "博客大纲已写完，正在排版。\n\n[turn failed: BOX_REPLAY_PENDING]";
  const soft = {
    disposition: "card" as const,
    tone: "yellow" as const,
    title: "结果正在收尾",
    message: "远端结果仍在确认中。已生成的内容已保留；稍后刷新即可看到完整结果，不会重复扣费。",
  };

  test("a frozen soft snapshot on a sealed crash rerenders as the engine_error card and keeps the partial answer", () => {
    renderErr(errMsg({
      _errorCode: "ENGINE_ERROR",
      text: partial,
      _errorDetail: detail,
      _turnTapeComplete: true,
      _dispatchOutcome: "crashed",
      _errorCardSnapshot: soft,
    }), {});
    expect(screen.getByRole("alert")).toHaveTextContent("任务执行失败");
    expect(screen.getByRole("alert")).toHaveTextContent("本轮执行遇到问题，请重试；如果再次失败，可以换模型或联系管理员。");
    expect(screen.getByText("博客大纲已写完，正在排版。")).toBeInTheDocument();
    expect(screen.queryByText("结果正在收尾")).toBeNull();
    expect(screen.queryByText(/仍在确认|稍后刷新|不会重复扣费/)).toBeNull();
  });

  test("a sealed crash with no snapshot and an empty body shows only the failure card", () => {
    renderErr(errMsg({
      _errorCode: "ENGINE_ERROR",
      text: "",
      _errorDetail: detail,
      _turnTapeComplete: true,
      _dispatchOutcome: "crashed",
    }), {});
    expect(screen.getByRole("alert")).toHaveTextContent("任务执行失败");
    expect(screen.queryByText("结果正在收尾")).toBeNull();
    expect(screen.queryByText(/仍在确认|稍后刷新|不会重复扣费|完整结果/)).toBeNull();
    expect(screen.queryByText("博客大纲已写完，正在排版。")).toBeNull();
  });

  test("an unsealed frozen soft card and an unrelated sealed snapshot stay as first painted", () => {
    const { unmount } = render(
      <AssistantCard
        msg={errMsg({
          _errorCode: "ENGINE_ERROR",
          text: partial,
          _errorDetail: detail,
          _errorCardSnapshot: soft,
        })}
        ctx={ERR_CTX}
        cb={{}}
      />,
    );
    expect(screen.getByText("结果正在收尾")).toBeInTheDocument();
    expect(screen.getByText(/不会重复扣费/)).toBeInTheDocument();
    unmount();

    renderErr(errMsg({
      _errorCode: "ENGINE_ERROR",
      text: partial,
      _errorDetail: detail,
      _turnTapeComplete: true,
      _dispatchOutcome: "crashed",
      _errorCardSnapshot: {
        disposition: "card",
        tone: "red",
        title: "任务执行失败",
        message: "第一次看到的失败说明，不可改写。",
      },
    }), {});
    expect(screen.getByText("第一次看到的失败说明，不可改写。")).toBeInTheDocument();
    expect(screen.queryByText(/不会重复扣费/)).toBeNull();
  });

  test("a completed tape with no error code does not become a failure card or a success conclusion", () => {
    renderErr(errMsg({
      _errorCode: undefined,
      text: "正文里出现 BOX_REPLAY_PENDING 只是记录，不是结论。",
      _turnTapeComplete: true,
      _dispatchOutcome: "completed",
    }), {});
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("结果正在收尾")).toBeNull();
    expect(screen.queryByText("任务执行失败")).toBeNull();
    expect(screen.getByText("正文里出现 BOX_REPLAY_PENDING 只是记录，不是结论。")).toBeInTheDocument();
  });
});


describe("t1360u current interruption keeps a single Continue", () => {
  for (const code of ["model_authority_expired", "engine_error", "user_cancelled"]) {
    test(`${code} remains actionable before a trailing runtime batch`, async () => {
      const msg = errMsg({ _errorCode: code, text: "已完成写入A", usage: { costCredits: "12" } });
      const onContinueInterrupted = vi.fn();
      const onRegenerate = vi.fn();
      render(<AssistantCard msg={msg} ctx={{ isLast: false, sending: false, inActiveTurn: true, turnFinalAssistant: false }}
        cb={{ resolveInterruptedContinuation: () => userMsg({}), onContinueInterrupted, onRegenerate }} />);
      const action = await screen.findByRole("button", { name: "继续" });
      fireEvent.click(action);
      expect(onContinueInterrupted).toHaveBeenCalledWith(msg);
      expect(onRegenerate).not.toHaveBeenCalled();
      expect(screen.getByText("已完成写入A")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "重新尝试" })).toBeNull();
    });
  }
});


test("UserCard retires a rejected old source while retaining a genuinely current failed send", () => {
  const msg = userMsg({ status: "error" });
  const go = vi.fn();
  const resolve = vi.fn((): ChatMessage | undefined => undefined);
  const cb = { onContinueInterrupted: go, resolveInterruptedContinuation: resolve };
  const view = render(<UserCard msg={msg} cb={cb} />);
  expect(screen.queryByRole("button", { name: "继续" })).toBeNull();
  expect(go).not.toHaveBeenCalled();
  resolve.mockReturnValue(msg);
  view.rerender(<UserCard msg={msg} cb={cb} />);
  fireEvent.click(screen.getByRole("button", { name: "继续" }));
  expect(go).toHaveBeenCalledTimes(1);
  expect(go).toHaveBeenCalledWith(msg);
});

describe("OCV5-940 存量 visible-fallback 归一化与 _emptyTurn 正文抑制", () => {
  test("存量 visible-fallback 中断占位渲染为中文「任务暂时中断」卡片，无裸英文且不挂评价栏", () => {
    render(
      <ResponseRatingProvider
        value={{
          ratings: new Map(),
          submit: vi.fn(),
          nudgeId: null,
          sessionId: "webmx01t0vlaqnqkp",
          getToken: () => "tok",
        }}
      >
        <AssistantCard
          msg={{
            id: "visible-fallback:c5bc6b8b-8de6-495b-a8fe-219bb68eb083",
            role: "assistant",
            text: "turn interrupted (visible fallback)",
            ts: 1795903903961,
            _source: "server",
            _clientMessageId: "m-mx0lwp28-39-6gxp",
          }}
          ctx={{ isLast: true, sending: false, inActiveTurn: true, turnFinalAssistant: true }}
          cb={{}}
        />
      </ResponseRatingProvider>,
    );
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("任务暂时中断");
    expect(alert).toHaveTextContent("已有进度已保留。可以从断点继续；已完成的调用按实际用量计费。");
    expect(screen.queryByText(/turn interrupted \(visible fallback\)/i)).toBeNull();
    expect(screen.queryByTestId("assistant-actions")).toBeNull();
    expect(screen.queryByRole("button", { name: /有帮助|满意|点赞/ })).toBeNull();
  });

  test("存量 visible-fallback 完成占位归一化为蓝色空轮提示，且 _emptyTurn 携带 text 时不重复渲染上方正文", () => {
    const { rerender } = render(
      <AssistantCard
        msg={{
          id: "visible-fallback:completed-1",
          role: "assistant",
          text: "turn completed (visible fallback)",
          ts: 100,
        }}
        ctx={{ isLast: true, sending: false, inActiveTurn: true, turnFinalAssistant: false }}
        cb={{}}
      />,
    );
    expect(screen.getByTestId("empty-turn-notice")).toHaveTextContent("模型本轮没有产生新内容，可直接继续对话。");
    expect(screen.queryByText(/turn completed \(visible fallback\)/i)).toBeNull();

    rerender(
      <AssistantCard
        msg={{
          id: "empty-with-text",
          role: "assistant",
          text: "这段空轮内部文案不应在蓝框上方重复渲染",
          ts: 200,
          _emptyTurn: true,
        }}
        ctx={{ isLast: true, sending: false, inActiveTurn: true, turnFinalAssistant: false }}
        cb={{}}
      />,
    );
    expect(screen.getByTestId("empty-turn-notice")).toHaveTextContent("模型本轮没有产生新内容，可直接继续对话。");
    expect(screen.queryByText("这段空轮内部文案不应在蓝框上方重复渲染")).toBeNull();
    expect(screen.queryByTestId("assistant-actions")).toBeNull();
  });
});

describe("OCV5-997 parseUserContextChips & UserCard 上下文胶囊渲染", () => {
  test("parseUserContextChips 解析四类上下文前缀并剥离内部 id 与容器路径，保留多行正文", () => {
    const raw = [
      "[网站构建模式] 请以可预览、可发布的现代 Web 站点方式设计与实现以下需求。",
      "[使用技能] /web-design、/seo-audit — 请按对应技能规范执行。",
      "[引用最近任务] 《竞品分析报告》(id:sess-1)、《A、B 方案对比》(id:sess-2)",
      "[引用资料库文件] Q4-report.pdf (/api/media/q4.pdf)、design (v2).png (/home/agent/.openclaude/workspace/uploads/design (v2).png)、readme.md",
      "",
      "请帮我做一个产品官网。",
      "",
      "第二段补充需求。",
    ].join("\n");

    const parsed = parseUserContextChips(raw);
    expect(parsed.chips).toEqual([
      { kind: "website", label: "网站构建模式" },
      { kind: "skill", label: "/web-design" },
      { kind: "skill", label: "/seo-audit" },
      { kind: "session", label: "竞品分析报告" },
      { kind: "session", label: "A、B 方案对比" },
      { kind: "library", label: "Q4-report.pdf" },
      { kind: "library", label: "design (v2).png" },
      { kind: "library", label: "readme.md" },
    ]);
    expect(parsed.body).toBe("请帮我做一个产品官网。\n\n第二段补充需求。");
  });

  test("parseUserContextChips 支持仅发上下文无正文、CRLF 换行、新旧会话前缀与普通消息透传", () => {
    const contextOnly =
      "[引用最近会话] 《移动端改版》(id:sess-9)\r\n[使用技能] /ui-polish — 请按对应技能规范执行。";
    expect(parseUserContextChips(contextOnly)).toEqual({
      chips: [
        { kind: "session", label: "移动端改版" },
        { kind: "skill", label: "/ui-polish" },
      ],
      body: "",
    });

    const normal = "普通问题\n[使用技能] /not-a-prefix 不应被剥离";
    expect(parseUserContextChips(normal)).toEqual({
      chips: [],
      body: normal,
    });

    // 非路径括号（如版本号）保留在文件名内
    expect(parseUserContextChips("[引用资料库文件] spec (final).pdf")).toEqual({
      chips: [{ kind: "library", label: "spec (final).pdf" }],
      body: "",
    });
  });

  test("UserCard 将上下文前缀渲染为只读引用 Chip 胶囊并隐藏 id 与容器路径", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const raw = [
      "[网站构建模式] 请以可预览、可发布的现代 Web 站点方式设计与实现以下需求。",
      "[使用技能] /web-design — 请按对应技能规范执行。",
      "[引用最近任务] 《竞品分析报告》(id:sess-42)",
      "[引用资料库文件] Q4-report.pdf (/var/lib/docker/volumes/oc/_data/q4.pdf)",
      "",
      "生成一个现代科技落地页",
    ].join("\n");

    render(<UserCard msg={userMsg({ status: "replied", text: raw })} cb={{}} />);
    const bubble = screen.getByTestId("message-text");
    const chips = screen.getAllByTestId("user-context-chip");
    expect(chips).toHaveLength(4);
    expect(chips.map((el) => [el.getAttribute("data-chip-kind"), el.textContent])).toEqual([
      ["website", "网站构建模式"],
      ["skill", "/web-design"],
      ["session", "竞品分析报告"],
      ["library", "Q4-report.pdf"],
    ]);
    expect(screen.getByTestId("user-message-body")).toHaveTextContent("生成一个现代科技落地页");
    // 不暴露内部 id 与容器路径
    expect(bubble.textContent).not.toContain("id:sess-42");
    expect(bubble.textContent).not.toContain("/var/lib/docker");
    expect(bubble.textContent).not.toContain("[引用最近任务]");

    // 复制按钮复制纯净正文而非内部前缀
    fireEvent.click(screen.getByRole("button", { name: "复制" }));
    expect(writeText).toHaveBeenCalledWith("生成一个现代科技落地页");
  });

  test("UserCard 仅发上下文无正文时只渲染引用 Chip 行不留空正文块", () => {
    render(
      <UserCard
        msg={userMsg({
          status: "replied",
          text: "[引用资料库文件] brief.md (/workspace/brief.md)",
        })}
        cb={{}}
      />,
    );
    expect(screen.getByTestId("user-context-chips")).toBeInTheDocument();
    expect(screen.getByTestId("user-context-chip")).toHaveTextContent("brief.md");
    expect(screen.queryByTestId("user-message-body")).toBeNull();
  });
});

describe("OCV5-1015 精简动作条在活跃进行中轮与已恢复过程步骤内隐藏", () => {
  test("活跃进行中轮（sending=true, inActiveTurn=true）带部分正文的错误行不提前露出复制/引用/更多", () => {
    const partial = errMsg({
      id: "a-active-held",
      text: "已完成第四步，正在继续核验。",
      _errorCode: "upstream_failed",
      _errorHeldForRecovery: true,
      usage: { costCredits: "12", traceId: "trace-active-held" },
    });
    const { rerender } = render(
      <ToastProvider>
        <AssistantCard
          msg={partial}
          ctx={{ isLast: false, sending: true, inActiveTurn: true }}
          cb={{ onQuote: vi.fn(), onRegenerate: vi.fn() }}
        />
      </ToastProvider>,
    );
    expect(screen.getByText("已完成第四步，正在继续核验。")).toBeInTheDocument();
    expect(screen.queryByTestId("assistant-actions")).toBeNull();
    expect(screen.queryByTestId("assistant-meta")).toBeNull();

    // 对照：本轮收口后（sending=false）恢复显示精简动作条
    rerender(
      <ToastProvider>
        <AssistantCard
          msg={partial}
          ctx={{ isLast: true, sending: false, inActiveTurn: true }}
          cb={{ onQuote: vi.fn(), onRegenerate: vi.fn() }}
        />
      </ToastProvider>,
    );
    expect(screen.getByTestId("assistant-actions")).toBeInTheDocument();
  });

  test("折叠过程内的已恢复步骤（RecoveredStepContext）不显示精简动作条与元数据行", () => {
    const recovered = errMsg({
      id: "a-recovered-step",
      text: "已完成第四步，正在继续核验。",
      _errorCode: "upstream_failed",
      _errorHeldForRecovery: true,
      usage: { costCredits: "12", traceId: "trace-recovered-step" },
    });
    render(
      <ToastProvider>
        <RecoveredStepContext.Provider value>
          <AssistantCard
            msg={recovered}
            ctx={{ isLast: false, sending: false, inActiveTurn: false }}
            cb={{ onQuote: vi.fn(), onRegenerate: vi.fn() }}
          />
        </RecoveredStepContext.Provider>
      </ToastProvider>,
    );
    expect(screen.getByText("已完成第四步，正在继续核验。")).toBeInTheDocument();
    expect(screen.queryByTestId("assistant-actions")).toBeNull();
    expect(screen.queryByTestId("assistant-meta")).toBeNull();
  });
});

describe("OCV5-1101 运行中活跃轮的中间正文不提前显示主动作条", () => {
  const deliverableMsg = {
    id: "a-live-deliverable",
    role: "assistant",
    text: "先给你一个预览卡片：\n\n```htmlpreview\n<div>preview</div>\n```",
    ts: 1_700_000_000_000,
    usage: { costCredits: "18", traceId: "trace-live-deliverable" },
  } as ChatMessage;

  test("活跃轮运行中（sending=true, inActiveTurn=true）即使非末行且暂为 turnFinalAssistant，也不提前渲染主动作条；收口后恢复", () => {
    const { rerender } = render(
      <ToastProvider>
        <AssistantCard
          msg={deliverableMsg}
          ctx={{ isLast: false, sending: true, inActiveTurn: true, turnFinalAssistant: true }}
          cb={{ onQuote: vi.fn(), onRegenerate: vi.fn(), onSaveToProject: vi.fn() }}
        />
      </ToastProvider>,
    );
    expect(screen.queryByTestId("assistant-actions")).toBeNull();
    expect(screen.queryByTestId("assistant-meta")).toBeNull();

    // 对照：同一条回复在本轮收口后（sending=false）正常露出完整动作条
    rerender(
      <ToastProvider>
        <AssistantCard
          msg={deliverableMsg}
          ctx={{ isLast: false, sending: false, inActiveTurn: true, turnFinalAssistant: true }}
          cb={{ onQuote: vi.fn(), onRegenerate: vi.fn(), onSaveToProject: vi.fn() }}
        />
      </ToastProvider>,
    );
    expect(screen.getByTestId("assistant-actions")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "复制" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重新生成" })).toBeInTheDocument();
  });

  test("新轮运行中（sending=true）时，历史轮次（inActiveTurn=false）的动作条保持可见", () => {
    render(
      <ToastProvider>
        <AssistantCard
          msg={deliverableMsg}
          ctx={{ isLast: false, sending: true, inActiveTurn: false, turnFinalAssistant: true }}
          cb={{ onQuote: vi.fn(), onRegenerate: vi.fn() }}
        />
      </ToastProvider>,
    );
    expect(screen.getByTestId("assistant-actions")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "复制" })).toBeInTheDocument();
  });

  test("折叠过程内的已恢复普通步骤（RecoveredStepContext）不显示主动作条", () => {
    render(
      <ToastProvider>
        <RecoveredStepContext.Provider value>
          <AssistantCard
            msg={deliverableMsg}
            ctx={{ isLast: false, sending: false, inActiveTurn: false, turnFinalAssistant: true }}
            cb={{ onQuote: vi.fn(), onRegenerate: vi.fn() }}
          />
        </RecoveredStepContext.Provider>
      </ToastProvider>,
    );
    expect(screen.queryByTestId("assistant-actions")).toBeNull();
    expect(screen.queryByTestId("assistant-meta")).toBeNull();
  });
});

describe("OCV5-1515 设备预览聊天回执一键重开入口", () => {
  test("把【设备预览：鸿蒙#<sha>】渲染为可点击重开按钮并隐藏原始回执文本", async () => {
    const digest = "a".repeat(64);
    const opened: Array<{ platform: string; projectDigest?: string }> = [];
    const unsub = subscribeAppDevicePreviewOpen((req) => {
      opened.push({ platform: req.platform, projectDigest: req.projectDigest });
    });
    try {
      const msg = {
        id: "a-preview-1",
        role: "assistant",
        ts: 100,
        text: `构建完成，可立即体验。\n\n【设备预览：鸿蒙#${digest}】`,
      } as ChatMessage;
      render(
        <ToastProvider>
          <AssistantCard
            msg={msg}
            ctx={{ isLast: true, sending: false, inActiveTurn: true }}
            cb={{}}
          />
        </ToastProvider>,
      );

      await waitFor(() => {
        expect(screen.getByText("构建完成，可立即体验。")).toBeInTheDocument();
      });
      expect(screen.queryByText(new RegExp(`设备预览：鸿蒙#${digest.slice(0, 8)}`))).toBeNull();

      const reopenBtn = screen.getByRole("button", { name: /打开鸿蒙预览/ });
      expect(reopenBtn).not.toHaveTextContent(digest.slice(0, 8));
      expect(reopenBtn).toHaveAttribute("title", expect.stringContaining(digest.slice(0, 8)));
      fireEvent.click(reopenBtn);
      expect(opened).toEqual([{ platform: "harmony", projectDigest: digest }]);
    } finally {
      unsub();
    }
  });

  test("只读模式下不渲染可交互设备预览重开按钮，代码块内回执不误触发", async () => {
    const digest = "b".repeat(64);
    const msg = {
      id: "a-preview-2",
      role: "assistant",
      ts: 101,
      text: `说明示例：\n\`\`\`text\n【设备预览：鸿蒙#${digest}】\n\`\`\``,
    } as ChatMessage;
    render(
      <ToastProvider>
        <AssistantCard
          msg={msg}
          ctx={{ isLast: true, sending: false, inActiveTurn: true }}
          cb={{}}
          readOnly
        />
      </ToastProvider>,
    );
    await waitFor(() => {
      expect(screen.getByText("说明示例：")).toBeInTheDocument();
    });
    expect(screen.queryByRole("button", { name: /打开鸿蒙预览/ })).toBeNull();
  });
});
