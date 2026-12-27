import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { createSession, type ChatMessage } from "../../lib/chat/model";
import { setPermissionFullInputFetcher } from "../../lib/chat/permissionPopupCoordinator";
import { MessageList } from "../MessageRenderer";
import { AppChatLiveTimeline } from "./AppChatLiveTimeline";
import { DesktopApprovalSession } from "./desktopApprovalSession";
import { preloadTimelineCards } from "./lazyTimelineCards";
import { resetPermissionAutoOpenMemory } from "./permissionPromptState";
import { loadBeforeAll } from "../../test/moduleLoad";

loadBeforeAll(preloadTimelineCards);

afterEach(() => {
  cleanup();
  resetPermissionAutoOpenMemory();
  setPermissionFullInputFetcher(null);
});

function request(id: string, changes: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id, requestId: id, role: "permission", toolName: "Bash", ts: Date.now(), text: "权限请求",
    inputJson: { command: "npm run build" }, _resolved: false, ...changes,
  };
}

function timeline(messages: ChatMessage[], respond: () => void, {
  sessionId = "this-session", owner = sessionId, readOnly = false, cloud = false, sending = true,
}: { sessionId?: string; owner?: string; readOnly?: boolean; cloud?: boolean; sending?: boolean } = {}) {
  return (
    <>
      <DesktopApprovalSession.Provider value={cloud ? undefined : sessionId}>
        <MessageList messages={messages} sending={sending} cb={{}} readOnly={readOnly}
          onRespondPermission={respond} sessionId={sessionId} />
      </DesktopApprovalSession.Provider>
      <div id="pending-approval-bar-slot" data-session-id={owner} />
    </>
  );
}

test("桌面审批在输入框上方直接允许或拒绝，队列随真实回执推进，长命令可完整核对", async () => {
  const respond = vi.fn();
  const command = `npm run build ${"a".repeat(4100)} --dry-run`;
  const first = request("first", { inputJson: { command } });
  const second = request("second");
  const view = render(timeline([first, second], respond));
  const slot = within(document.getElementById("pending-approval-bar-slot")!);
  const dock = await slot.findByTestId("desktop-permission");
  expect(dock).toHaveAttribute("data-request-id", "first");
  expect(dock).toHaveTextContent(command);
  expect(dock).toHaveTextContent("2 项");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByRole("button", { name: "审批" })).toBeNull();
  expect(screen.getAllByRole("button", { name: "拒绝" })).toHaveLength(1);
  fireEvent.click(slot.getByRole("button", { name: "允许本次" }));
  expect(respond).toHaveBeenCalledWith({ requestId: "first", behavior: "allow" });
  view.rerender(timeline([{ ...first, _controlPending: true }, second], respond));
  expect(slot.getByTestId("desktop-permission")).toHaveAttribute("data-request-id", "second");
  fireEvent.click(slot.getByRole("button", { name: "拒绝" }));
  expect(respond).toHaveBeenLastCalledWith({ requestId: "second", behavior: "deny" });
  view.rerender(timeline([{ ...first, _resolved: true, _behavior: "allow" },
    { ...second, _resolved: true, _behavior: "deny" }], respond));
  expect(screen.queryByTestId("desktop-permission")).toBeNull();
  expect(screen.getByText("已允许")).toBeInTheDocument();
  expect(screen.getByText("已拒绝")).toBeInTheDocument();
  expect(respond).toHaveBeenCalledTimes(2);
});

test("跨端恢复时即使没有本地发送标志也可审批，失效、只读、别的会话都不能点", async () => {
  const respond = vi.fn();
  const current = request("live");
  const view = render(timeline([current], respond, { sending: false }));
  const allow = await screen.findByRole("button", { name: "允许本次" });
  const slot = document.getElementById("pending-approval-bar-slot")!;
  slot.dataset.sessionId = "other";
  fireEvent.click(allow);
  slot.dataset.sessionId = "this-session";
  current._askUserExpiresAt = Date.now() - 1;
  fireEvent.click(allow);
  view.rerender(timeline([request("old", { _askUserExpiresAt: Date.now() - 1 })], respond));
  expect(screen.queryByRole("button", { name: /允许本次|审批|拒绝/ })).toBeNull();
  view.rerender(timeline([request("readonly")], respond, { readOnly: true }));
  expect(screen.queryByRole("button", { name: /允许本次|审批|拒绝/ })).toBeNull();
  view.rerender(timeline([request("other")], respond, { sessionId: "other", owner: "this-session" }));
  expect(screen.queryByTestId("desktop-permission")).toBeNull();
  expect(respond).not.toHaveBeenCalled();
});

test.each([
  ["Computer", "computer-access", "授权仅限本次对话"],
  ["mcp__ocbridge__Computer", "computer-capture", "窗口的画面会发送给本次对话的模型"],
  ["computer", "computer-risk", "鼠标或键盘"],
  ["MCP__OCBRIDGE__COMPUTER", "computer-critical", "不可撤销"],
])("电脑操作 %s / %s 仅展示安全摘要，允许本次，历史不展开原始参数", async (toolName, computerReason, hint) => {
  const respond = vi.fn();
  const summary = "允许本次对话在「记事本」中查看界面和执行操作";
  const item = request("computer", { toolName, inputJson: { computerReason, summary }, inputPreview: "不要复述的内容" });
  const view = render(timeline([item], respond));
  const dock = await screen.findByTestId("desktop-permission");
  expect(dock).toHaveTextContent("操作电脑");
  expect(dock).toHaveTextContent(summary);
  expect(dock).toHaveTextContent(hint);
  expect(dock).not.toHaveTextContent(/查看完整参数|不要复述的内容|computer-|ocbridge/);
  expect(within(dock).getAllByRole("button")).toHaveLength(2);
  fireEvent.click(within(dock).getByRole("button", { name: "允许本次" }));
  expect(respond).toHaveBeenCalledWith({ requestId: "computer", behavior: "allow" });
  view.rerender(timeline([{ ...item, _resolved: true, _behavior: "allow" }], respond));
  expect(screen.getByText(summary)).toBeInTheDocument();
  expect(document.body).not.toHaveTextContent(/查看完整参数|不要复述的内容|computer-|ocbridge/);
});

test("电脑操作的跨端审批缺少有效摘要时只能拒绝，不透传输入内容", async () => {
  const respond = vi.fn();
  const item = request("invalid", {
    toolName: "Computer",
    inputJson: { computerReason: "computer-risk", summary: "输入文字", text: "不要复述的内容" },
  });
  render(timeline([item], respond));
  const dock = await screen.findByTestId("desktop-permission");
  expect(dock).toHaveTextContent("操作详情不完整");
  expect(document.body).not.toHaveTextContent("不要复述的内容");
  expect(screen.queryByRole("button", { name: "允许本次" })).toBeNull();
  fireEvent.click(within(dock).getByRole("button", { name: "拒绝" }));
  expect(respond).toHaveBeenCalledWith({ requestId: "invalid", behavior: "deny" });
});

test("截断内容取回前不可审批，切换会话后旧结果不串入新卡", async () => {
  let resolve!: (full: Record<string, unknown>) => void;
  const fetch = vi.fn(() => new Promise<Record<string, unknown>>(r => { resolve = r; }));
  setPermissionFullInputFetcher(fetch);
  const respond = vi.fn();
  const view = render(timeline([request("cut", { _inputTruncated: true })], respond));
  await screen.findByTestId("desktop-permission");
  expect(screen.queryByRole("button", { name: /允许本次|审批|拒绝/ })).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(1);
  const oldResolve = resolve;
  view.rerender(timeline([request("next", { _inputTruncated: true })], respond, { sessionId: "another" }));
  await act(async () => { oldResolve({ command: "old command" }); });
  expect(screen.queryByText(/old command/)).toBeNull();
  expect(screen.queryByRole("button", { name: "允许本次" })).toBeNull();
  await act(async () => { resolve({ command: "new command" }); });
  expect(await screen.findByTestId("desktop-permission")).toHaveTextContent("new command");
  fireEvent.click(screen.getByRole("button", { name: "允许本次" }));
  expect(respond).toHaveBeenCalledWith({ requestId: "next", behavior: "allow" });
});

test.each([
  ["AskUserQuestion", { questions: [{ question: "确认选项", options: [{ label: "甲" }, { label: "乙" }] }] }, "用户问答"],
  ["ExitPlanMode", { plan: "先检查环境" }, "退出计划模式"],
  ["Bash", { command: "echo hello" }, "工具权限请求"],
] as const)("保留 %s 专用流程或云端弹窗", async (toolName, inputJson, title) => {
  render(timeline([request("special", { toolName, inputJson })], vi.fn(), { cloud: toolName === "Bash" }));
  expect(await screen.findByRole("dialog", { name: title })).toBeInTheDocument();
  expect(screen.queryByTestId("desktop-permission")).toBeNull();
});

test("真实主时间线：本地会话的请求滚出虚拟窗口后仍可确认，切到云端仍用原审批", async () => {
  const session = createSession({ id: "pc", agentId: "main" });
  const parent = document.createElement("div");
  const respond = vi.fn();
  const messages: ChatMessage[] = [
    request("offscreen"),
    ...Array.from({ length: 85 }, (_, i): ChatMessage => ({
      id: `row-${i}`, text: "历史记录", ts: Date.now(), role: "system",
    })),
  ];
  const show = (executionEnv: "desktop" | "cloud") => (
    <>
      <AppChatLiveTimeline demo={false} activeId={session.id} activeSess={session}
        execution={{ sessionId: session.id, executionEnv }} teamLeaderActive={false}
        agentName="从简" chatVersion={1} dispatchStatus={() => null} transport="connected"
        ratingCtx={null} cachedHistoryBannerVisible={false} historyError={null}
        historyLoading={false} retryHistory={vi.fn()} wsMessages={messages} wsSending
        transientNotice={null} messageListArchive={undefined} cardCallbacks={{}}
        onRespondPermission={respond} chatScrollParent={parent}
        stickToBottomRef={undefined} messageListFind={undefined} />
      <div id="pending-approval-bar-slot" data-session-id={session.id} />
    </>
  );
  const view = render(show("desktop"));
  expect(await screen.findByTestId("desktop-permission")).toHaveAttribute("data-request-id", "offscreen");
  expect(screen.queryByText("电脑操作请求 · 终端")).toBeNull();
  view.rerender(show("cloud"));
  expect(screen.queryByTestId("desktop-permission")).toBeNull();
  expect(await screen.findByRole("dialog", { name: "工具权限请求" })).toBeInTheDocument();
  expect(respond).not.toHaveBeenCalled();
});
