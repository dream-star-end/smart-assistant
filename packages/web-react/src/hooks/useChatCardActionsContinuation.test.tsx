import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { createMemoryAuthSession } from "../lib/authSession";
import { reconstructDispatchOnlySession } from "../lib/chat/dispatchClaimPolicy";
import type { ChatMessage } from "../lib/chat/model";
import { clearSessionSwarmMode, writeSessionSwarmMode } from "../lib/sessionSwarmMode";
import { splitStoppedNarration } from "../lib/chat/turnSegment";
import { captureIdentityAttempt, resolveIdentity } from "../lib/resolvedIdentity";
import { useChatCardActions, type ChatCardActionsInput } from "./useChatCardActions";

const user = { id: "u1", role: "user", text: "完成原目标", ts: 1, status: "error" } as ChatMessage;
const error = { id: "e1", role: "assistant", text: "", ts: 2, _errorCode: "insufficient_credits", _clientMessageId: "u1" } as ChatMessage;
function setup(rows = [user, error]) {
  const auth = createMemoryAuthSession(() => {}, "token");
  const sock = { getMessages: vi.fn((sessionId: string) => sessionId === "s1" ? rows : []), continueInterruptedTurn: vi.fn(), send: vi.fn(async () => true) };
  const input = {
    activeId: "s1", agent: { id: "main" }, authRef: { current: auth },
    identity: resolveIdentity(captureIdentityAttempt(auth, "token"), "alice"),
    demo: false, communityBlogEnabled: false, chat: {}, sockRef: { current: sock },
    loadExactUserMessage: vi.fn(async (message: ChatMessage) => message), send: vi.fn(async () => true), toast: vi.fn(),
  } as unknown as ChatCardActionsInput;
  return { auth, input, sock };
}
afterEach(() => {
  clearSessionSwarmMode("s1");
  cleanup();
});

test("stopping or leaving a running local chat stops the local desktop driver, not a remote desktop", () => {
  const ua = vi.spyOn(navigator, "userAgent", "get").mockReturnValue("ClarvyDesktop/0.7.0 (win32; x64) ClarvyLocal/1");
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  const { input } = setup();
  const stop = vi.fn();
  Object.assign(input, {
    sending: true, stoppedTurnRef: { current: false }, setChatError: vi.fn(),
    chat: {
      stop, isSending: () => true, getMessages: () => [],
      execution: { sessionId: "s1", deviceId: "pc", nativeLocal: { device_id: "pc" } },
    },
  });
  try {
    const { result, rerender } = renderHook(useChatCardActions, { initialProps: input });
    result.current.stopTurn();
    expect(open).toHaveBeenCalledWith("/__desktop/computer-stop", "_blank");
    expect(stop).toHaveBeenCalledWith("s1", undefined);
    rerender({ ...input, sending: false });
    rerender(input);
    rerender({ ...input, activeId: "s2" });
    expect(open).toHaveBeenCalledTimes(2);
    expect(stop).toHaveBeenCalledOnce();
    Object.assign(input.chat.execution!, { deviceId: "other" });
    rerender(input);
    result.current.stopTurn();
    expect(open).toHaveBeenCalledTimes(2);
    expect(stop).toHaveBeenCalledTimes(2);
  } finally {
    open.mockRestore();
    ua.mockRestore();
  }
});

test("manual Continue retains original goal and media in the same session, without replay", async () => {
  const original = { ...user, _media: [{ kind: "image", url: "https://example.test/original.png" }] } as ChatMessage;
  const { input, sock } = setup([original, error]);
  const { result } = renderHook(() => useChatCardActions(input));
  await result.current.cardCallbacks.onContinueInterrupted!(error);
  expect(input.send).toHaveBeenCalledWith(expect.stringContaining("不要重新执行已经完成的步骤"), original._media,
    undefined, "继续", undefined, { sessionId: "s1" });
  expect(vi.mocked(input.send).mock.calls[0]![0]).toContain(original.text);
  expect(vi.mocked(input.send).mock.calls[0]![0]).not.toBe(original.text);
  expect(sock.continueInterruptedTurn).not.toHaveBeenCalled();
  expect(sock.getMessages("s1")).toEqual([original, error]);
});

test("double clicks hydrate and submit only once; late hydration cannot cross sessions", async () => {
  const { input } = setup();
  let finish!: (value: ChatMessage) => void;
  vi.mocked(input.loadExactUserMessage).mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  const { result, rerender } = renderHook(({ value }) => useChatCardActions(value), { initialProps: { value: input } });
  const old = result.current.cardCallbacks.onContinueInterrupted!;
  const first = old(error);
  const second = old(error);
  await waitFor(() => expect(input.loadExactUserMessage).toHaveBeenCalledTimes(1));
  rerender({ value: { ...input, activeId: "s2" } });
  finish(user);
  await Promise.all([first, second]);
  expect(input.send).not.toHaveBeenCalled();
  await old(error);
  expect(input.loadExactUserMessage).toHaveBeenCalledTimes(1);
});

test("identity changes and a newer user revoke a pending Continue", async () => {
  for (const change of ["identity", "new-user"] as const) {
    const rows = [user, error];
    const { input, auth } = setup(rows);
    let finish!: (value: ChatMessage) => void;
    vi.mocked(input.loadExactUserMessage).mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const { result, unmount } = renderHook(() => useChatCardActions(input));
    const pending = result.current.cardCallbacks.onContinueInterrupted!(error);
    await waitFor(() => expect(input.loadExactUserMessage).toHaveBeenCalledTimes(1));
    if (change === "identity") auth.commitToken(auth.beginIdentity(), "bob");
    else rows.push({ ...user, id: "u2", text: "新任务" });
    finish(user);
    await pending;
    expect(input.send).not.toHaveBeenCalled();
    unmount();
  }
});


test("zero-output Continue freezes original advisor routing after a later team preference", async () => {
  const routing = { model: "claude-original", teamMode: false, effortLevel: "high" as const,
    collabMode: "advisor" as const, advisorModel: "advisor-original", collabConfigVersion: "original-config" };
  const original = { ...user, _routing: routing };
  const { input, sock } = setup([original, error]);
  const { result } = renderHook(() => useChatCardActions(input));
  await result.current.cardCallbacks.onContinueInterrupted!(error);
  expect(sock.send).toHaveBeenCalledWith(expect.objectContaining({ sessId: "s1", agentId: "main",
    displayText: "继续", ...routing, text: expect.stringContaining("原任务目标") }));
  expect(input.send).not.toHaveBeenCalled();
  expect(sock.getMessages("s1")).toEqual([original, error]);
});


test("a split stopped view hydrates its canonical human source and retains same-session media/routing", async () => {
  const original = { ...user, _media: [{ kind: "image", url: "https://example.test/context.png" }],
    _routing: { model: "glm-5.2", teamMode: false, effortLevel: "high" } } as ChatMessage;
  const stopped = { ...error, _errorCode: "USER_CANCELLED", text: "已经完成前半段" };
  const tool = { id: "completed-tool", role: "tool", text: "", ts: 3, _completed: true,
    _clientMessageId: original.id } as ChatMessage;
  const rows = [original, stopped, tool];
  const view = splitStoppedNarration(rows).at(-1)!;
  const { input, sock } = setup(rows);
  const { result } = renderHook(() => useChatCardActions(input));
  expect(result.current.cardCallbacks.resolveInterruptedContinuation!(view)).toBe(original);
  await result.current.cardCallbacks.onContinueInterrupted!(view);
  expect(input.loadExactUserMessage).toHaveBeenCalledWith(original);
  expect(sock.send).toHaveBeenCalledWith(expect.objectContaining({ sessId: "s1", agentId: "main",
    ...original._routing, displayText: "继续", media: original._media, text: expect.stringContaining(original.text) }));
  expect(sock.continueInterruptedTurn).not.toHaveBeenCalled();
  expect(sock.getMessages("s1")).toEqual(rows);
});

test("checkpoint continuation receives the canonical raw error instead of a presentation clone", async () => {
  const original = { ...user, _routing: { model: "glm-5.2", teamMode: false, effortLevel: "high" } } as ChatMessage;
  const tool = { id: "durable-read", role: "tool", text: "", ts: 2, toolName: "Read", output: "saved",
    _completed: true, _source: "server", _turnTapeId: "tape", _clientMessageId: original.id,
    _toolEffect: { authority: "gateway-v1", registryEntrySha256: "a".repeat(64), safety: "read_only", outcome: "completed" } } as ChatMessage;
  const canonical = { ...error, _source: "server", _errorCode: "MODEL_AUTHORITY_EXPIRED", _turnTapeComplete: true } as ChatMessage;
  const { input, sock } = setup([original, tool, canonical]);
  const { result } = renderHook(() => useChatCardActions(input));
  await result.current.cardCallbacks.onContinueInterrupted!({ ...canonical });
  expect(sock.continueInterruptedTurn).toHaveBeenCalledWith({ sessId: "s1", agentId: "main", errorMessageId: canonical.id });
  expect(sock.send).not.toHaveBeenCalled();
  expect(input.send).not.toHaveBeenCalled();
});


test("OCV5-718: switching model in session picker before clicking Continue uses the newly selected model", async () => {
  const original = { ...user, _routing: { model: "claude-original", teamMode: false, effortLevel: "high" as const } } as ChatMessage;
  const { input, sock } = setup([original, error]);
  (sock as unknown as { getSession: (id: string) => { _selectedModelId?: string } }).getSession =
    vi.fn(() => ({ _selectedModelId: "deepseek-v4-flash" }));
  const { result } = renderHook(() => useChatCardActions(input));
  await result.current.cardCallbacks.onContinueInterrupted!(error);
  expect(sock.send).toHaveBeenCalledWith(expect.objectContaining({
    sessId: "s1",
    agentId: "main",
    displayText: "继续",
    model: "deepseek-v4-flash",
    text: expect.stringContaining(original.text),
  }));
});

test("OCV5-988: zero-output Continue preserves swarmMode from original routing (even when localStorage has no session override)", async () => {
  const original = {
    ...user,
    _routing: {
      model: "antigravity-gemini-4-neon-remote",
      teamMode: false,
      swarmMode: true,
      effortLevel: "high" as const,
    },
  } as ChatMessage;
  const sealError = { ...error, _errorCode: "authority_seal_rejected" } as ChatMessage;
  const { input, sock } = setup([original, sealError]);
  input.swarmMode = false;
  const { result } = renderHook(() => useChatCardActions(input));
  await result.current.cardCallbacks.onContinueInterrupted!(sealError);
  expect(sock.send).toHaveBeenCalledWith(expect.objectContaining({
    sessId: "s1",
    agentId: "main",
    displayText: "继续",
    model: "antigravity-gemini-4-neon-remote",
    swarmMode: true,
    text: expect.stringContaining(original.text),
  }));
});

test("OCV5-988: zero-output Continue honors explicit session swarmMode toggle before clicking Continue", async () => {
  const originalOff = {
    ...user,
    _routing: {
      model: "antigravity-gemini-4-neon-remote",
      teamMode: false,
      swarmMode: false,
      effortLevel: "high" as const,
    },
  } as ChatMessage;
  writeSessionSwarmMode("s1", true);
  const enabledSetup = setup([originalOff, error]);
  enabledSetup.input.swarmMode = true;
  const enabledHook = renderHook(() => useChatCardActions(enabledSetup.input));
  await enabledHook.result.current.cardCallbacks.onContinueInterrupted!(error);
  expect(enabledSetup.sock.send).toHaveBeenCalledWith(expect.objectContaining({
    model: "antigravity-gemini-4-neon-remote",
    swarmMode: true,
  }));
  enabledHook.unmount();

  const originalOn = {
    ...user,
    _routing: {
      model: "antigravity-gemini-4-neon-remote",
      teamMode: false,
      swarmMode: true,
      effortLevel: "high" as const,
    },
  } as ChatMessage;
  writeSessionSwarmMode("s1", false);
  const disabledSetup = setup([originalOn, error]);
  disabledSetup.input.swarmMode = false;
  const disabledHook = renderHook(() => useChatCardActions(disabledSetup.input));
  await disabledHook.result.current.cardCallbacks.onContinueInterrupted!(error);
  const sent = (vi.mocked(disabledSetup.sock.send).mock.calls[0] as unknown[] | undefined)?.[0] as Record<string, unknown>;
  expect(sent.swarmMode).toBeUndefined();
});

test("OCV5-988: switching to a non-Antigravity model before Continue clears swarmMode", async () => {
  const original = {
    ...user,
    _routing: {
      model: "antigravity-gemini-4-neon-remote",
      teamMode: false,
      swarmMode: true,
      effortLevel: "high" as const,
    },
  } as ChatMessage;
  const { input, sock } = setup([original, error]);
  input.swarmMode = false;
  (sock as unknown as { getSession: (id: string) => { _selectedModelId?: string } }).getSession =
    vi.fn(() => ({ _selectedModelId: "deepseek-v4-flash" }));
  const { result } = renderHook(() => useChatCardActions(input));
  await result.current.cardCallbacks.onContinueInterrupted!(error);
  const sent = (vi.mocked(sock.send).mock.calls[0] as unknown[] | undefined)?.[0] as Record<string, unknown>;
  expect(sent.model).toBe("deepseek-v4-flash");
  expect(sent.swarmMode).toBeUndefined();
});

test("OCV5-988: journal session reconstruction preserves swarmMode in _routing and _lastRouting", () => {
  const rebuilt = reconstructDispatchOnlySession("s-swarm-journal", [
    {
      msgId: "u-swarm-1",
      enqueuedAt: 1000,
      payload: {
        type: "inbound.message",
        idempotencyKey: "web:u-swarm-1:0",
        channel: "webchat",
        peer: { id: "s-swarm-journal", kind: "dm" },
        agentId: "main",
        content: { text: "启动蜂群分析" },
        model: "antigravity-gemini-4-neon-remote",
        teamMode: false,
        swarmMode: true,
        effortLevel: "high",
        ts: 1000,
      },
    },
  ]);
  expect(rebuilt.messages[0]?._routing?.swarmMode).toBe(true);
  expect(rebuilt._lastRouting?.swarmMode).toBe(true);
});
