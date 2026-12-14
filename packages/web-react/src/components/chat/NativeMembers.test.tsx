import "@testing-library/jest-dom/vitest";
import { afterEach, expect, test } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { nativeSnapshot, type NativeState } from "@openclaude/protocol/teamCards";
import { applyOutboundContentBlocks, type OutboundBlockContext } from "@openclaude/client-core/chat/reducers/outboundBlockHandlers";
import { coalesceProcessIdentities } from "@openclaude/client-core/persist";
import { createSession, type ChatMessage } from "../../lib/chat/model";
import { messageSignature } from "../../lib/chat/render";
import { AgentGroupCard } from "./AgentGroupCard";
import { TeamPanel } from "./TeamPanel";

afterEach(cleanup);

function input(revision: number, states: NativeState[], engine = "codex") {
  return {
    description: "Codex 子任务",
    nativeDelegation: {
      engine, revision, version: 1, members: states.map((state, index) =>
        ({ state, actualModel: index ? "gpt-example" : "/secret/model", log_uri: "file:///secret" })),
    },
  };
}
function group(inputJson: unknown): ChatMessage {
  return { id: "g", ts: 1, text: "", role: "agent-group", blockId: "same", toolName: "Agent", inputJson, _turnOwnerId: "t" };
}

test("one card per turn: stale frames and duplicate terminal receipts do not double count or attach a platform job", () => {
  const session = createSession({ id: "s", agentId: "main" });
  const ctx = (owner: string) => ({ frame: {}, frameTurnOwnerId: owner, effects: {}, isCronPush: false } as OutboundBlockContext);
  const send = (owner: string, inputJson: unknown) => applyOutboundContentBlocks(session, [
    { kind: "tool_use", toolName: "Agent", blockId: "same", inputJson, partial: false },
  ], ctx(owner));
  const result = (owner: string) => applyOutboundContentBlocks(session, [
    { kind: "tool_result", toolUseBlockId: "same", toolName: "Agent", isError: false, output: '{"status":"running","jobId":"fake"}' },
  ], ctx(owner));
  send("one", input(1, ["running", "running"]));
  const first = session.messages[0]!;
  const sig = () => messageSignature(first, { isLast: true, sending: true });
  const old = sig();
  send("one", input(2, ["completed", "running"]));
  expect(sig()).not.toBe(old);
  send("one", input(1, ["running", "running"]));
  send("one", input(3, ["running", "running"]));
  expect(nativeSnapshot(first.inputJson)?.revision).toBe(2);
  send("one", input(4, ["completed", "completed"]));
  result("one");
  send("two", input(1, ["running"]));
  send("one", input(1, ["running"]));
  result("one");
  expect(session.messages).toHaveLength(2);
  expect(first._completed).toBe(true);
  expect(first._delegateJobId).toBeUndefined();
  expect(first._delegate).toBeUndefined();
  expect(nativeSnapshot(first.inputJson)?.revision).toBe(4);
  expect(session.messages[1]?._completed).not.toBe(true);
  expect(nativeSnapshot(session.messages[1]?.inputJson)?.members).toHaveLength(1);
});

test("live + tape/reload: newest snapshot wins without merging distinct turn owners", () => {
  const live = group(input(2, ["running"]));
  const tape: ChatMessage = { ...group(input(3, ["interrupted"])), id: "server", role: "tool", output: "中断", _completed: true, error: true };
  const merged = coalesceProcessIdentities([live, tape, { ...tape, id: "other", _turnOwnerId: "next" }]);
  expect(merged).toHaveLength(2);
  expect(nativeSnapshot(merged[0]?.inputJson)?.revision).toBe(3);
  const reloaded = coalesceProcessIdentities(JSON.parse(JSON.stringify([tape])))[0]!;
  expect(reloaded.role).toBe("agent-group");
  render(<AgentGroupCard msg={reloaded} />);
  expect(screen.getByText("已中断")).toBeVisible();
  fireEvent.click(screen.getByRole("button"));
  expect(screen.getAllByRole("listitem")).toHaveLength(1);
  expect(screen.queryByText("完成")).toBeNull();
});

test("personal group shows each reported member once, no ids/paths, provider charge or imaginary controls", () => {
  const msg = group(input(4, ["completed", "running"]));
  const view = render(<AgentGroupCard msg={msg} />);
  expect(screen.getAllByRole("listitem")).toHaveLength(2);
  expect(screen.getByText("Codex 并行任务 · 已完成 1/2")).toBeVisible();
  expect(screen.getByText("模型未回报")).toBeVisible();
  expect(screen.getByText("gpt-example")).toBeVisible();
  expect(screen.getAllByRole("button")).toHaveLength(1);
  expect(view.container.innerHTML).not.toMatch(/secret|积分|取消子任务/);
});

test("Antigravity DONE is only a launch receipt in both card and team panel", () => {
  const msg = { ...group(input(3, ["accepted", "accepted"], "antigravity")), _completed: true };
  const view = render(<AgentGroupCard msg={msg} />);
  expect(screen.getByText("结果待确认")).toBeVisible();
  view.unmount();
  render(<TeamPanel members={[msg, { ...group(input(2, ["running"])), id: "g2" }]} sig="a" />);
  expect(screen.getByText("1 未确认完成")).toBeVisible();
  expect(screen.queryByText("✓ 1 完成")).toBeNull();
  expect(screen.getByText("结果待确认")).toBeVisible();
  expect(screen.getByText("执行中")).toBeVisible();
});

test("version and size fences: unknown schema keeps legacy card behavior", () => {
  expect(nativeSnapshot({ nativeDelegation: { ...input(1, []).nativeDelegation, version: 2 } })).toBeUndefined();
  expect(nativeSnapshot(input(1, Array.from({ length: 65 }, () => "running")))).toBeUndefined();
  render(<AgentGroupCard msg={{ ...group({}), text: "旧版子任务", _completed: true }} />);
  expect(screen.getByText("完成")).toBeVisible();
  expect(screen.getByText("旧版子任务")).toBeVisible();
});
