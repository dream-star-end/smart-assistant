import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import type { ChatMessage } from "../../../lib/chat/model";
import { commitErrorCardSnapshot, freezeErrorCardSnapshots } from "../../../lib/chat/render";
import { applyServerIncremental, mergeFullServerWins } from "../../../lib/persist";
import { loadBeforeAll } from "../../../test/moduleLoad";
import { prefetchMarkdownImpl } from "../../Markdown";
import { MessageList } from "../../MessageRenderer";
import { projectTimelineMessages, timelineMessagesFingerprint } from "../timelineProjection";

loadBeforeAll(prefetchMarkdownImpl);
afterEach(cleanup);

const trace = "aaaaaaaa11111111bbbbbbbb22222222";
const user: ChatMessage = { id: "u", role: "user", text: "整理资料", status: "error", ts: 1 };
const terminal: ChatMessage = {
  id: "srv-test-main-t2", role: "assistant", text: "", ts: 4,
  _clientMessageId: user.id, _source: "server", _timelineRecord: true,
  _turnTapeId: "tape", _turnKey: "turn", _turnTapeComplete: true,
  _dispatchOutcome: "interrupted", _isError: true, _errorCode: "LIVENESS_TIMEOUT",
  _errorDetail: "任务约 15 分钟无输出，已中断。", usage: { waived: true },
};
const anchor: ChatMessage = {
  id: `${terminal.id}-s2`, role: "assistant", text: "资料已整理，等待构建。", ts: 2,
  _clientMessageId: user.id, _source: "server", _timelineRecord: true,
  _turnTapeId: "tape", _turnKey: "turn", _turnTapeComplete: true,
  _dispatchOutcome: "interrupted", usage: { waived: true, costCredits: "1150", traceId: trace },
};
const tool: ChatMessage = {
  id: `${terminal.id}-tool-sleep`, role: "tool", text: "", ts: 3,
  _source: "server", _clientMessageId: user.id, _turnTapeId: "tape", _turnTapeComplete: true,
  _timelineRecord: true, _dispatchOutcome: "interrupted", toolName: "codex:sleep",
};

// Phase A uses the last segment id, not the id of the eventual detached error.
function pending() {
  const fallback = {
    ...terminal, id: anchor.id, text: anchor.text, usage: undefined,
    _displayDegradeReason: "records_unpublished",
  };
  commitErrorCardSnapshot(fallback);
  return fallback;
}

test.each(["full", "incremental", "cold"])("OCV5-1644: %s, one terminal outlet after trailing work", (mode) => {
  const fallback = pending();
  const server = [user, anchor, tool, terminal].map((m) => ({ ...m }));
  const local = [user, fallback];
  const rows = mode === "full" ? mergeFullServerWins(server, local)
    : mode === "incremental" ? applyServerIncremental(local, server) : server;
  freezeErrorCardSnapshots(rows);
  const before = structuredClone(rows);
  const onContinueInterrupted = vi.fn();
  const list = (messages: ChatMessage[]) => (
    <MessageList
      messages={messages} sending={false} sessionId={mode} processDisclosure
      cb={{ onContinueInterrupted, resolveInterruptedContinuation: () => user }}
      onRespondPermission={() => {}}
    />
  );
  const view = render(list(mode === "cold" ? rows : local));
  if (mode !== "cold") {
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    view.rerender(list(rows));
  }
  expect(screen.getAllByRole("alert")).toHaveLength(1);
  const card = screen.getByRole("alert");
  expect(card).toHaveAttribute("data-notice-tone", mode === "cold" ? "attention" : "failed");
  expect(screen.getAllByLabelText("本轮已免单")).toHaveLength(1);
  expect(screen.queryByLabelText("消耗 1150 积分")).toBeNull();
  expect(screen.getByText(anchor.text)).toBeVisible();
  expect(screen.getByTestId("process-disclosure")).toBeInTheDocument();
  fireEvent.click(within(card).getByRole("button", { name: /技术详情/ }));
  const details = within(card).getByTestId("error-tech-details");
  expect(details).toHaveTextContent("LIVENESS_TIMEOUT");
  expect(details).toHaveTextContent(trace);
  fireEvent.click(screen.getByRole("button", { name: "继续" }));
  expect(onContinueInterrupted).toHaveBeenCalledWith(expect.objectContaining({ id: terminal.id }));
  const projected = projectTimelineMessages(rows, mode).renderableMessages;
  expect(projected.map((m) => m.id)).toEqual(server.map((m) => m.id));
  expect(projected.flatMap((m) => m.usage?.costCredits ?? [])).toEqual(["1150"]);
  expect(rows).toEqual(before);
});

test("lone frozen card stays visible until its own terminal row is present", () => {
  const progress = { ...anchor, _errorCardSnapshot: pending()._errorCardSnapshot };
  const differentTurn = { ...terminal, _clientMessageId: "other", _turnKey: "second", _turnTapeId: "other" };
  const rows = [user, progress, { ...user, id: "other" }, differentTurn];
  const result = projectTimelineMessages(rows, "distinct");
  expect(result.renderableMessages).toEqual(rows);
  render(<MessageList messages={rows} sessionId="distinct" sending={false} cb={{}} onRespondPermission={() => {}} />);
  expect(screen.getAllByRole("alert")).toHaveLength(2);
  expect(screen.getAllByLabelText("本轮已免单")).toHaveLength(2);
});

test("held and manually superseded terminals cannot leak a stale error via a segment", () => {
  const progress = { ...anchor, _errorCardSnapshot: pending()._errorCardSnapshot };
  const held = { ...terminal, _errorHeldForRecovery: true as const };
  const continued: ChatMessage = {
    id: "continue", role: "user", text: "继续", ts: 5,
    _recoveryOfClientMessageId: user.id, status: "replied",
  };
  const done: ChatMessage = { id: "done", role: "assistant", text: "完成", ts: 6, _clientMessageId: continued.id };
  for (const rows of [
    [user, progress, held],
    [user, progress, terminal, { ...continued, _automaticRecovery: true }, done],
    [user, progress, terminal, continued, done],
  ]) {
    const projection = projectTimelineMessages(rows, "held");
    expect(projection.renderableMessages.find((m) => m.id === progress.id)?.text).toBe(anchor.text);
    expect(projection.renderableMessages.filter((m) => m._errorCardSnapshot?.disposition === "card")).toHaveLength(0);
    expect(projection.renderableMessages.find((m) => m.id === progress.id)?.usage).toEqual(anchor.usage);
    expect(projection.renderableMessages.some((m) => m.id === terminal.id)).toBe(false);
  }
});

test("a paid failure keeps its charge and a silent snapshot never hides the real error", () => {
  const paid = { ...anchor, usage: { costCredits: "73", traceId: trace } };
  const failed = { ...terminal, usage: undefined };
  const merged = mergeFullServerWins([user, paid, tool, failed], [user, pending()]);
  const projected = projectTimelineMessages(merged, "paid").renderableMessages;
  expect(projected[1]?.usage?.costCredits).toBe("73");
  expect(projected[3]?.usage?.costCredits).toBeUndefined();
  expect(projected[3]?.usage?.traceId).toBe(trace);
  render(<MessageList messages={merged} sessionId="paid" sending={false} cb={{}} onRespondPermission={() => {}} />);
  expect(screen.getAllByRole("alert")).toHaveLength(1);
  expect(screen.getAllByLabelText("消耗 73 积分")).toHaveLength(1);
  expect(screen.queryByLabelText("本轮已免单")).toBeNull();
  const silent = { ...anchor, _errorCardSnapshot: { disposition: "silent" as const } };
  const rows = projectTimelineMessages([user, silent, terminal], "silent").renderableMessages;
  expect(rows.at(-1)?._errorCardSnapshot).toBeUndefined();
});

test("user stops, distinct tapes, and an unsealed failure do not reassign receipts", () => {
  const rows = [user, anchor, { ...terminal, _errorCode: "USER_CANCELLED" }];
  expect(projectTimelineMessages(rows, "stopped").renderableMessages[1]?.usage).toEqual(anchor.usage);
  const progress = { ...anchor, _errorCardSnapshot: pending()._errorCardSnapshot };
  const exact = timelineMessagesFingerprint([progress, terminal]);
  for (const change of [{ _turnKey: "different" }, { _turnTapeId: "different" }, { _turnTapeComplete: false }]) {
    const pair = [progress, { ...terminal, ...change }];
    expect(timelineMessagesFingerprint(pair)).not.toEqual(exact);
    expect(projectTimelineMessages(pair, "boundary").renderableMessages).toEqual(pair);
  }
});
