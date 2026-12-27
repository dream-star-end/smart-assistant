import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createMemoryAuthSession } from "../lib/authSession";
import { accountDraftKey, clearDraft, NEW_COMPOSER_DRAFT_KEY, stageDraft } from "../lib/composerDraft";
import { clearExecutionHandoff, peekExecutionHandoff, selectSessionDevice } from "../lib/sessionExecution";
import { type DesktopComputerOwner, useDesktopComputerInput } from "./useDesktopComputerInput";
import type { SessionExecution } from "./useSessionExecution";

const id = "local-a";
const account = "user-a";
const deviceId = "pc-a";
const draftKey = accountDraftKey(NEW_COMPOSER_DRAFT_KEY, account);
const receipts: { requestId: string; status: string; message: string }[] = [];
function captureReceipt(event: Event) {
  receipts.push((event as CustomEvent).detail);
}
let seq = 0;
function input(overrides = {}) {
  const detail = { account, deviceId, requestId: `r-${++seq}`, intent: "act", text: "打开记事本", ...overrides };
  window.dispatchEvent(new CustomEvent("clarvy:computer-input", { detail }));
  return detail;
}

beforeEach(() => {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("ClarvyDesktop/0.7.0 (win32; x64) ClarvyLocal/1");
  window.addEventListener("clarvy:computer-receipt", captureReceipt);
});
afterEach(() => {
  cleanup();
  clearExecutionHandoff();
  clearDraft(draftKey);
  localStorage.clear();
  window.removeEventListener("clarvy:computer-receipt", captureReceipt);
  receipts.length = 0;
  vi.restoreAllMocks();
});

function fixture(changes: Partial<SessionExecution> = {}) {
  const current = vi.fn(() => true);
  const send = vi.fn(async (_text: string) => true);
  const stage = vi.fn();
  const newChat = vi.fn();
  const route = {
    sessionId: id, deviceId, draft: false, executionEnv: "desktop",
    nativeLocal: { account, device_id: deviceId, state: "ready" },
    devices: [{ id: deviceId }], deviceUsable: vi.fn(() => true), canChange: () => true,
    switchExecutionEnv: vi.fn(async () => ({ ok: true })), ...changes,
  } as unknown as SessionExecution;
  selectSessionDevice(account, id, route.deviceId);
  const owner: DesktopComputerOwner = {
    route, auth: createMemoryAuthSession(() => {}, "logged-in"), current,
    userId: account, inProject: false, newChat,
    chat: { matchesExecution: () => true, localReady: () => true },
  };
  const state = { owner, occupied: false, busy: false, disabled: false, stage, send };
  const hook = renderHook(useDesktopComputerInput, { initialProps: state });
  return { state, hook, current, send, stage, newChat, route };
}

test("only relay a request once, via the same chat send function without privileged options", async () => {
  const { send, stage } = fixture();
  await act(async () => { const first = input(); input(first); });
  expect(send.mock.calls).toEqual([["打开记事本"]]);
  expect(receipts.map(r => r.status)).toEqual(["sent"]);
  expect(stage).not.toHaveBeenCalled();
  await act(async () => { input({ intent: "guide", text: "查找在哪里" }); });
  expect(send).toHaveBeenLastCalledWith("只指引，不要代我操作：查找在哪里");
});

test("handoff a cloud session into a fresh pinned desktop draft, never implicitly send", async () => {
  const { state, hook, route, send, stage, newChat } = fixture({ deviceId: null, executionEnv: "cloud" });
  await act(async () => { input(); });
  expect(newChat).toHaveBeenCalledOnce();
  expect(peekExecutionHandoff(account)?.deviceId).toBe(deviceId);
  const draft = { ...route, sessionId: "new-pc", draft: true };
  hook.rerender({ ...state, owner: { ...state.owner, route: draft } });
  expect(stage).not.toHaveBeenCalled();
  selectSessionDevice(account, draft.sessionId, deviceId);
  hook.rerender({ ...state, owner: { ...state.owner, route: { ...draft, deviceId, executionEnv: "desktop" } } });
  expect(stage).toHaveBeenCalledWith("打开记事本");
  expect(send).not.toHaveBeenCalled();
  expect(receipts.map(r => r.status)).toEqual(["staged"]);
  expect(peekExecutionHandoff(account)).toBeNull();
});

test("an existing blank cloud draft switches only after explicit local bar input", async () => {
  const { state, hook, route, send, stage } = fixture({ deviceId: null, draft: true, executionEnv: "cloud" });
  await act(async () => { input(); });
  expect(route.switchExecutionEnv).toHaveBeenCalledWith("desktop", deviceId);
  expect(stage).not.toHaveBeenCalled();
  selectSessionDevice(account, id, deviceId);
  hook.rerender({ ...state, owner: { ...state.owner, route: { ...route, deviceId, executionEnv: "desktop" } } });
  expect(stage).toHaveBeenCalledWith("打开记事本");
  expect(send).not.toHaveBeenCalled();
});

test("never overwrite an existing draft, race a concurrent send, or mix unrelated project and user context", async () => {
  const { state, hook, current, send, stage, newChat } = fixture({ deviceId: null, executionEnv: "cloud" });
  stageDraft(draftKey, "保留旧草稿");
  await act(async () => { input(); });
  expect(newChat).not.toHaveBeenCalled();
  clearDraft(draftKey);
  hook.rerender({ ...state, occupied: true });
  await act(async () => { input(); });
  hook.rerender(state);
  await act(async () => { input(); input(); });
  expect(newChat).toHaveBeenCalledOnce();
  current.mockReturnValue(false);
  hook.rerender({ ...state });
  expect(peekExecutionHandoff(account)).toBeNull();
  expect(receipts.map(r => r.status)).toEqual(["rejected", "rejected", "rejected", "rejected"]);
  expect(send).not.toHaveBeenCalled();
  expect(stage).not.toHaveBeenCalled();
});

test("stale account, wrong device, malformed input, future mode or route mismatch cannot reach send", async () => {
  const { current, send, stage } = fixture();
  await act(async () => {
    input({ account: "other" });
    input({ deviceId: "other" });
    input({ text: " " });
    input({ text: "a".repeat(4097) });
    input({ intent: "force" });
    current.mockReturnValue(false);
    input();
    current.mockReturnValue(true);
    selectSessionDevice(account, id, null);
    input();
  });
  expect(receipts.map(r => r.status)).toEqual(Array(7).fill("rejected"));
  expect(send).not.toHaveBeenCalled();
  expect(stage).not.toHaveBeenCalled();
});

test("a pending send or unknown outcome never retries, including duplicate request ids", async () => {
  const { send, stage } = fixture();
  let fail!: () => void;
  send.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = () => reject(new Error("lost")); }));
  const first = input();
  input();
  expect(send).toHaveBeenCalledOnce();
  await act(async () => { fail(); });
  input(first);
  expect(send).toHaveBeenCalledOnce();
  expect(stage).not.toHaveBeenCalled();
  expect(receipts.map(r => r.status)).toEqual(["rejected", "rejected"]);
});

test.each(["busy", "offline", "slash"])("%s: preserve text as a draft without sending", async (kind) => {
  const { state, hook, send, stage } = fixture();
  hook.rerender({ ...state, busy: kind === "busy",
    owner: { ...state.owner, chat: { matchesExecution: () => true, localReady: () => kind !== "offline" } } });
  await act(async () => { input(kind === "slash" ? { text: "/swarm" } : {}); });
  expect(send).not.toHaveBeenCalled();
  expect(stage).toHaveBeenCalledOnce();
  expect(receipts.map(r => r.status)).toEqual(["staged"]);
});

test.each(["Mozilla/5.0", "ClarvyDesktop/0.6.2 (win32; x64) ClarvyLocal/1"])(
  "no synthetic handoff in a browser or legacy app: %s", async (ua) => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(ua);
    const { send } = fixture();
    await act(async () => { input(); });
    expect(send).not.toHaveBeenCalled();
    expect(receipts).toHaveLength(0);
  },
);
