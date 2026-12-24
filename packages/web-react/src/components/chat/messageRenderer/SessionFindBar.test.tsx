import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import type { ChatMessage } from "../../../lib/chat/model";
import { loadBeforeAll } from "../../../test/moduleLoad";
import { MessageList } from "../../MessageRenderer";
import { prefetchMarkdownImpl } from "../../Markdown";
import { preloadProcessStages } from "../lazyProcessStages";

loadBeforeAll(prefetchMarkdownImpl);
loadBeforeAll(preloadProcessStages);
afterEach(cleanup);

function row(id: string, role: ChatMessage["role"], text: string, extra?: Partial<ChatMessage>): ChatMessage {
  return { id, role, text, ts: 1_700_000_000_000, ...extra };
}

const input = () => screen.getByRole("textbox", { name: "在会话中查找" });
const filter = (name: string) => screen.getByRole("radio", { name });
const count = () => screen.getByTestId("find-count");
const current = () => document.querySelector("[data-find-current]");
const list = () => screen.getByTestId("timeline-short-list");
const search = (value: string) => fireEvent.change(input(), { target: { value } });

function renderFind(messages: ChatMessage[], processDisclosure = false) {
  const scroller = document.body.appendChild(document.createElement("div"));
  Object.defineProperty(scroller, "clientHeight", { value: 600 });
  const followBottomRef = { current: true, correctTo: vi.fn() };
  const props = {
    sessionId: "one", messages, sending: false, processDisclosure, cb: {}, onRespondPermission: () => {},
    scrollParent: scroller, followBottomRef, find: { onClose: vi.fn() },
  };
  const view = render(<MessageList {...props} />, { container: scroller });
  return { ...view, followBottomRef, props };
}

test("同词问答：筛选同步计数、非当前高亮和环形步进，切角色取消旧定位", () => {
  renderFind([
    row("u1", "user", "库存一"), row("a1", "assistant", "库存答一"),
    row("u2", "user", "库存二"), row("a2", "assistant", "库存答二"),
    row("aux", "assistant", "库存隐藏行", { _timelineAuxiliary: "bash-tail" }),
  ]);
  expect(filter("全部")).toBeChecked();
  search("库存");
  expect(count()).toHaveTextContent("1/4");
  fireEvent.click(filter("我的提问"));
  expect(count()).toHaveTextContent("1/2");
  expect(current()).toHaveAttribute("data-chat-virtual-key", "u1");
  expect(document.querySelector('[data-chat-virtual-key="u2"]')).toHaveClass("bg-accent-soft/30");
  expect(document.querySelector('[data-chat-virtual-key="a1"]')).not.toHaveClass("bg-accent-soft/30");
  fireEvent.keyDown(input(), { key: "Enter", shiftKey: true });
  expect(count()).toHaveTextContent("2/2");
  expect(list()).toHaveAttribute("data-find-pin", "u2");
  fireEvent.keyDown(filter("我的提问"), { key: "ArrowRight" });
  expect(filter("助手回答")).toBeChecked();
  expect(list()).toHaveAttribute("data-find-pin", "");
  expect(count()).toHaveTextContent("1/2");
  expect(current()).toHaveAttribute("data-chat-virtual-key", "a1");
  fireEvent.click(screen.getByRole("button", { name: "下一处" }));
  expect(current()).toHaveAttribute("data-chat-virtual-key", "a2");
  fireEvent.click(screen.getByRole("button", { name: "上一处" }));
  expect(current()).toHaveAttribute("data-chat-virtual-key", "a1");
});

test("折叠阶段只因匹配的助手正文展开，切回提问不残留自动展开", () => {
  renderFind([
    row("u", "user", "查库存", { status: "replied" }),
    row("mid", "assistant", "核对库存口径", { _clientMessageId: "u", _timelineUnitKey: "unit:mid" }),
    row("think", "thinking", "库存口径", { _clientMessageId: "u" }),
    row("answer", "assistant", "已经核对", { _clientMessageId: "u" }),
  ], true);
  fireEvent.click(filter("我的提问"));
  search("库存");
  expect(count()).toHaveTextContent("1/1");
  expect(screen.queryByTestId("process-stage")).toBeNull();
  fireEvent.click(filter("助手回答"));
  expect(screen.getByTestId("process-stage")).toHaveAttribute("data-find-member", "unit:mid");
  expect(current()).toHaveTextContent("核对库存口径");
  fireEvent.click(filter("我的提问"));
  expect(screen.queryByTestId("process-stage")).toBeNull();
  search("库存口径");
  expect(count()).toHaveTextContent("无匹配");
  expect(current()).toBeNull();
  expect(screen.getByRole("button", { name: "下一处" })).toBeDisabled();
});

test("虚拟列表按角色跳到未挂载的早期行，换会话或关闭后不沿用查询、角色或定位", () => {
  const rows = Array.from({ length: 240 }, (_, i) =>
    row(`u${i}`, "user", i === 1 || i === 238 ? "命中" : "普通记录"),
  );
  rows[2] = row("a2", "assistant", "命中");
  const { props, rerender } = renderFind(rows);
  search("命中");
  fireEvent.click(filter("助手回答"));
  expect(count()).toHaveTextContent("1/1");
  expect(current()).toBeNull();
  fireEvent.keyDown(input(), { key: "Enter" });
  expect(current()).toHaveAttribute("data-chat-virtual-key", "a2");
  expect(list()).toHaveAttribute("data-find-pin", "a2");
  expect(Number(list().dataset.timelinePaintCount)).toBeLessThan(80);
  rerender(<MessageList {...props} sessionId="two" />);
  expect(list()).toHaveAttribute("data-find-pin", "");
  expect(input()).toHaveValue("");
  expect(filter("全部")).toBeChecked();
  expect(current()).toBeNull();
  fireEvent.click(filter("我的提问"));
  search("普通");
  rerender(<MessageList {...props} sessionId="two" find={undefined} />);
  rerender(<MessageList {...props} sessionId="two" />);
  expect(input()).toHaveValue("");
  expect(filter("全部")).toBeChecked();
});

test("生成中允许筛选但禁用按键与按钮跳转，生成结束仍按所选角色导航", () => {
  const { props, rerender, followBottomRef } = renderFind([
    row("u", "user", "库存"), row("a1", "assistant", "库存一"), row("a2", "assistant", "库存二"),
  ]);
  rerender(<MessageList {...props} sending />);
  search("库存");
  fireEvent.click(filter("助手回答"));
  expect(count()).toHaveTextContent("1/2");
  expect(screen.getByRole("button", { name: "下一处" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "上一处" })).toBeDisabled();
  followBottomRef.correctTo.mockClear();
  fireEvent.keyDown(input(), { key: "Enter" });
  expect(followBottomRef.correctTo).not.toHaveBeenCalled();
  expect(count()).toHaveTextContent("1/2");
  rerender(<MessageList {...props} />);
  fireEvent.keyDown(input(), { key: "Enter" });
  expect(current()).toHaveAttribute("data-chat-virtual-key", "a2");
  expect(followBottomRef.correctTo).toHaveBeenCalled();
});

test("A4 & A5: IME 组词期 Enter/Esc 不误触发跳转或关闭；焦点移出查找栏后按 Esc 仍优先关闭且不抢占上层 Dialog", () => {
  const { props } = renderFind([
    row("u1", "user", "库存一"),
    row("a1", "assistant", "库存二"),
  ]);
  search("库存");
  expect(count()).toHaveTextContent("1/2");
  expect(current()).toHaveAttribute("data-chat-virtual-key", "u1");

  // IME 组词期 Enter 不跳转、Esc 不关闭
  fireEvent.keyDown(input(), { key: "Enter", isComposing: true });
  fireEvent.keyDown(input(), { key: "Enter", keyCode: 229 });
  expect(current()).toHaveAttribute("data-chat-virtual-key", "u1");

  fireEvent.keyDown(input(), { key: "Escape", isComposing: true });
  fireEvent.keyDown(input(), { key: "Escape", keyCode: 229 });
  expect(props.find.onClose).not.toHaveBeenCalled();

  // 上层存在 Dialog 时，全局 Esc 不抢占关闭查找栏
  const dialog = document.createElement("div");
  dialog.setAttribute("role", "dialog");
  document.body.appendChild(dialog);
  try {
    fireEvent.keyDown(window, { key: "Escape" });
    expect(props.find.onClose).not.toHaveBeenCalled();
  } finally {
    dialog.remove();
  }

  // 无弹层且焦点在查找栏外部时，按 Esc 关闭查找栏
  const ev = new KeyboardEvent("keydown", { key: "Escape", cancelable: true, bubbles: true });
  window.dispatchEvent(ev);
  expect(ev.defaultPrevented).toBe(true);
  expect(props.find.onClose).toHaveBeenCalledTimes(1);
});
