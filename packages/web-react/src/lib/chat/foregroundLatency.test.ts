import { afterEach, expect, test, vi } from "vitest";
import { createTextReplayProbe } from "@openclaude/client-core/chat/socket/pureHelpers";
import type { ChatMessage } from "./model";
import { ChatSocket } from "./socket";

function setup() {
  vi.useFakeTimers({ now: 1_000_000 });
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 16));
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
  const socket = new ChatSocket({
    getToken: () => "token",
    getAuthEpoch: () => 0,
    silentRefresh: async (epoch) => ({ kind: "transient", epoch, retryAfterMs: 500 }),
    onAuthExpired: () => {},
    defaultAgentId: "main",
  });
  const active = socket.ensureSession("focus", "main");
  socket.setActiveSession(active.id);
  socket.beginTurn(socket.ensureSession("background", "main"), "parallel", "main");
  socket.scheduleNotify({ immediate: true });
  socket.streamRenderCostMs = 200; // A background turn is in a 600 ms window.
  const notify = vi.fn();
  socket.subscribe(notify);
  socket.scheduleNotify();
  return { socket, active, notify };
}

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const input = { sessId: "focus", agentId: "main", text: "新的追问" };
const delta = {
  type: "outbound.message", channel: "webchat", sessionKey: "agent:main:webchat:dm:focus",
  peer: { id: "focus", kind: "dm" }, clientMessageId: "current",
  blocks: [{ kind: "text", text: "答案", messageId: "answer" }],
  isFinal: false, ts: 1_000_000, frameSeq: 1,
} as const;

test("a local echo uses the next paint even with another session streaming; it remains queued offline", async () => {
  const { socket, active, notify } = setup();
  expect(await socket.sendMessage(input)).toBe(true);
  expect(notify).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(16);
  expect(notify).toHaveBeenCalledTimes(1);
  expect(socket.getSnapshot().sessions.get(active.id)?.messages).toMatchObject([{ text: input.text, status: "queued" }]);
  expect(socket.offlineQueue).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(700);
  expect(notify).toHaveBeenCalledTimes(1);
  socket.stop();
});

test("the foreground final does not wait for the unrelated stream, ordinary deltas still batch", async () => {
  const { socket, active, notify } = setup();
  socket.beginTurn(active, "current", "main");
  socket.dispatch({ ...delta, blocks: [...delta.blocks] });
  socket.scheduleNotify({ immediate: true }); // first text
  socket.streamRenderCostMs = 200;
  notify.mockClear();
  socket.dispatch({ ...delta, frameSeq: 2, blocks: [{ ...delta.blocks[0], text: "完成" }] });
  socket.scheduleNotify();
  await vi.advanceTimersByTimeAsync(35);
  expect(notify).not.toHaveBeenCalled();
  socket.dispatch({ ...delta, frameSeq: 3, blocks: [], isFinal: true });
  socket.scheduleNotify();
  expect(active._sendingInFlight).toBeFalsy();
  await vi.advanceTimersByTimeAsync(16);
  expect(notify).toHaveBeenCalledTimes(1);
  const snap = socket.getSnapshot().sessions;
  expect(snap.get("focus")?._sendingInFlight).toBeFalsy();
  expect(snap.get("focus")?.messages.at(-1)?.text).toBe("答案完成");
  expect(snap.get("background")?._sendingInFlight).toBe(true);
  socket.stop();
});

test.each(["published", "switched", "stopped"])("discard obsolete paint after %s", async (mode) => {
  const { socket, notify } = setup();
  await socket.sendMessage(input);
  if (mode === "published") socket.scheduleNotify({ immediate: true });
  if (mode === "switched") socket.setActiveSession("background");
  if (mode === "stopped") socket.stop();
  notify.mockClear();
  await vi.advanceTimersByTimeAsync(20);
  expect(notify).not.toHaveBeenCalled();
  socket.stop();
});

test("a live frame checks the current tail, not the bodies of older turns; skip cron and other turns", () => {
  const { socket, active } = setup();
  socket.beginTurn(active, "current", "main");
  let read = 0;
  const old: ChatMessage[] = Array.from({ length: 500 }, (_, i) => ({
    id: "old-" + i, role: "assistant", ts: i, _clientMessageId: "prev-" + i,
    get text() { read++; return "不相关历史"; },
  }));
  const answer: ChatMessage = { id: "answer", role: "assistant", ts: 510, _clientMessageId: "current", text: "首个字" };
  active.messages = [...old, answer, { ...answer, id: "other", _clientMessageId: "other" }];
  socket.effects().onLiveFrame?.(active);
  expect(read).toBe(0);
  expect(active._turnPhase?.kind).toBe("streaming");
  socket.stop();
});

test("changed message slices skip the second replay scan; in-place updates still invalidate", () => {
  const { socket, active } = setup();
  let reads = 0;
  const row: ChatMessage = {
    id: "old", role: "assistant", ts: 1, get text() { reads++; return "历史"; },
  };
  const user: ChatMessage = { id: "u", role: "user", text: "请求", status: "sent", ts: 2 };
  active.messages = [row, user];
  const probe = () => createTextReplayProbe(socket.sessions, () => 0, { ...delta, blocks: [...delta.blocks] });
  const changed = probe();
  const before = reads;
  active.messages = [...active.messages];
  expect(changed?.unchanged()).toBe(false);
  expect(reads).toBe(before);
  expect(probe()?.unchanged()).toBe(true);
  const pending = probe();
  user.status = "replied";
  expect(pending?.unchanged()).toBe(false);
  socket.stop();
});
