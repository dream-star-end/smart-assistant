import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import type { ChatMessage } from "../../lib/chat/model";
import { UserCard, parseUserContextChips } from "./cards";
import { appEditContent } from "./userContextChips";

afterEach(cleanup);

test("应用模式与已有技能、会话引用共存，不改变多行正文", () => {
  const body = "做一个记账 App\r\n\r\n首页显示本周支出";
  const raw = "[应用开发模式]\r\n[使用技能] /design — 请按对应技能规范执行。\r\n[引用最近任务] 《旧设计》(id:s-1)\r\n\r\n" + body;
  expect(parseUserContextChips(raw)).toEqual({
    chips: [
      { kind: "app", label: "应用开发" },
      { kind: "skill", label: "/design" },
      { kind: "session", label: "旧设计" },
    ],
    body,
  });
  expect(parseUserContextChips("[应用开发模式]")).toEqual({ chips: [{ kind: "app", label: "应用开发" }], body: "" });
  expect(parseUserContextChips("[网站构建模式] 请以可预览、可发布的现代 Web 站点方式设计与实现以下需求。\n\n官网")).toEqual({
    chips: [{ kind: "website", label: "网站构建模式" }], body: "官网",
  });
});

test("标记必须独占首行，不吞用户的普通文字或历史手动草稿", () => {
  for (const text of [
    "做一个应用", "[应用开发模式] 这个词是什么意思？", "  [应用开发模式]\n\n保留缩进",
    "说明\n[应用开发模式]", "[应用开发 · 新建应用] 目标：Android。\n旧草稿",
    "[网站构建模式] 这个词是什么意思？\n\n官网", " [网站构建模式]\n\n保留缩进", "说明\n[网站构建模式]",
  ]) {
    expect(parseUserContextChips(text)).toEqual({ chips: [], body: text });
    expect(appEditContent(text)).toEqual({ text });
  }
});

test.each([
  ["[应用开发模式]", "app", "应用开发"],
  ["[网站构建模式]", "website", "网站构建模式"],
  ["[网站构建模式] 请以可预览、可发布的现代 Web 站点方式设计与实现以下需求。", "website", "网站构建模式"],
])("用户气泡、复制和引用仅展示需求；不改写原消息 %s", (marker, kind, label) => {
  const previous = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  try {
    const onQuote = vi.fn();
    const body = "帮我做一个读书打卡 App\n可以保存摘录";
    const raw = marker + "\n\n" + body;
    const msg = { id: "u1", role: "user", text: raw, ts: 1, status: "replied" } as ChatMessage;
    render(<UserCard msg={msg} cb={{ onQuote }} />);
    expect(screen.getByTestId("user-context-chip")).toHaveAttribute("data-chip-kind", kind);
    expect(screen.getByTestId("user-context-chip")).toHaveTextContent(label);
    expect(screen.getByTestId("user-message-body").textContent).toBe(body);
    expect(screen.getByTestId("message-text").textContent).not.toContain(marker);
    fireEvent.click(screen.getByRole("button", { name: "复制" }));
    expect(writeText).toHaveBeenCalledWith(body);
    fireEvent.click(screen.getByRole("button", { name: "引用" }));
    expect(onQuote).toHaveBeenCalledWith({ ...msg, text: body });
    expect(msg.text).toBe(raw);
  } finally {
    if (previous) Object.defineProperty(navigator, "clipboard", previous);
    else Reflect.deleteProperty(navigator, "clipboard");
  }
});

test("同时挂载插件不在需求正文暴露平台指令", () => {
  const line = "[使用插件] 资料库 (MCP) — 请优先使用上述插件工具完成本轮任务。";
  expect(parseUserContextChips("[应用开发模式]\n" + line + "\n\n加个搜索框")).toEqual({
    chips: [{kind:"app", label:"应用开发"}, {kind:"plugin", label:"资料库 (MCP)"}],
    body:"加个搜索框",
  });
  expect(parseUserContextChips("[使用插件] 普通文字").body).toBe("[使用插件] 普通文字");
});

test("网站编辑只移除首行，保留引用和 CRLF，正文里的模式不是第二个上下文", () => {
  const rest = "[使用技能] /design\r\n\r\n[应用开发模式]\r\n内容";
  const raw = "[网站构建模式]\r\n" + rest;
  expect(appEditContent(raw)).toEqual({ websiteMode: true, text: rest });
  expect(parseUserContextChips(raw)).toEqual({
    chips: [{ kind: "website", label: "网站构建模式" }, { kind: "skill", label: "/design" }],
    body: "[应用开发模式]\r\n内容",
  });
});
