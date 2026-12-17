import { act, renderHook } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { createMemoryAuthSession } from "../lib/authSession";
import { EMPTY_COLLAB_UI } from "../lib/collaborationConfig";
import { selectSessionDevice } from "../lib/sessionExecution";
import { useSessionEngineOptions } from "./useSessionEngineOptions";
import { readSessionEffort, clearSessionEffort } from "../lib/sessionEffort";
import { effortForModel, sessionEffortsFor } from "../lib/modelPreferences";
import { useComposerSend, type ComposerSendInput } from "./useComposerSend";

test("a destination changed during send preparation needs a fresh send", async () => {
  const id = "web1342";
  const noop = () => {};
  const auth = createMemoryAuthSession(noop, "fixture");
  const toast = vi.fn();
  const send = vi.fn(async () => true);
  const fixture = {
    activeId: id, draftSessionId: id, user: { id: "u" }, auth, authRef: { current: auth },
    agent: { id: "main" }, demo: false, models: [], collabUi: { ...EMPTY_COLLAB_UI },
    sessions: [{ id, ownerUserId: "u", messageCount: 1 }],
    collabEpochRef: { current: 0 }, selectedSessionIdRef: { current: id },
    draftProjectRef: { current: null }, stopRef: { current: false }, sendImplicitRatingRef: { current: null },
    sockRef: { current: {
      execution: { sessionId: id, deviceId: null, executionEnv: "cloud" },
      getMessages: () => [], getSession: () => ({ id }), ensureSession: noop, send,
    } },
    setChatError: noop, setCollabUi: noop, setCollabSaveError: noop, toast,
  } as unknown as ComposerSendInput;
  const hook = renderHook(() => useComposerSend(fixture));
  try {
    await act(async () => {
      const preparing = hook.result.current.send("cloud only");
      selectSessionDevice("u", id, "laptop");
      expect(await preparing).toBe(false);
    });
    expect(send).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith(expect.stringContaining("消息未发送"), "info");
  } finally {
    selectSessionDevice("u", id, null);
    hook.unmount();
  }
});

for (const [model, mode] of [
  ["gpt-6.3-astra", "team"], ["gpt-6.2-sol", "team"],
  ["gpt-6.3-astra-400k", "solo"], ["gpt-6.3-astra-1m", "swarm"],
  ["gpt-6.3-astra", "solo"], ["gpt-6.3-astra", "swarm"],
] as const) {
  test("chat keeps the selected Ultra across turns and a remount until changed: " + model + "/" + mode, async () => {
    const id = "web1342";
    const noop = () => {};
    const auth = createMemoryAuthSession(noop, "fixture");
    const toast = vi.fn();
    const send = vi.fn(async () => true);
    const fixture = {
      activeId: id, draftSessionId: id, user: { id: "u" }, auth, authRef: { current: auth },
      agent: { id: "main" }, demo: false, modelId: model, models: [{ id: model, engine: "codex", supported_efforts: ["max"] }],
      publicCfg: { featureCodexUltraOnce: true }, preferenceEffort: "high", collabUi: { ...EMPTY_COLLAB_UI, mode },
      sessions: [{ id, ownerUserId: "u", messageCount: 1, modelId: model }],
      collabEpochRef: { current: 0 }, selectedSessionIdRef: { current: id },
      draftProjectRef: { current: null }, stopRef: { current: false }, sendImplicitRatingRef: { current: null },
      sockRef: { current: {
        execution: { sessionId: id, deviceId: null, executionEnv: "cloud" },
        getMessages: () => [], getSession: () => ({ id }), ensureSession: noop, send,
      } },
      setSessions: noop, setChatError: noop, setCollabUi: noop, setCollabSaveError: noop, toast,
    } as unknown as ComposerSendInput;
    const mount = () => renderHook(() => {
      const { sessionEffort, setSessionEffort } = useSessionEngineOptions(id);
      const { send } = useComposerSend({ ...fixture, sessionEffort });
      return { setSessionEffort, send, sessionEffort };
    });
    let hook = mount();
    try {
      const fresh = "not pre-staged " + crypto.randomUUID();
      act(() => hook.result.current.setSessionEffort("ultra"));
      expect(send).not.toHaveBeenCalled();
      await act(async () => {
        expect(await hook.result.current.send(fresh)).toBe(true);
        expect(await hook.result.current.send("continue")).toBe(true);
      });
      hook.unmount();
      hook = mount();
      expect(hook.result.current.sessionEffort).toBe("ultra");
      await act(async () => { expect(await hook.result.current.send("after reload")).toBe(true); });
      act(() => hook.result.current.setSessionEffort("max"));
      await act(async () => { expect(await hook.result.current.send("ordinary")).toBe(true); });
      expect(send).toHaveBeenCalledTimes(4);
      [fresh, "continue", "after reload", "ordinary"].forEach((text, index) => {
        expect(send).toHaveBeenNthCalledWith(index + 1, expect.objectContaining({
          model, text, collabMode: mode === "swarm" ? "solo" : mode,
          effortLevel: index === 3 ? "max" : "ultra", sessId: id,
        }));
      });
      expect(readSessionEffort(id)).toBe("max");
    } finally {
      hook.unmount();
      clearSessionEffort(id);
    }
  });
}

test("Ultra selection stays local to eligible chat, never expands preheat, account or speed capabilities", () => {
  const astra = { id: "gpt-6.3-astra", display_name: "Astra", engine: "codex" as const, supported_efforts: ["max" as const] };
  const ctx = { enabled: true, mode: "solo" };
  expect(sessionEffortsFor(astra, ctx)).toEqual(["max", "ultra"]);
  expect(effortForModel([astra], astra.id, "ultra")).toBeNull();
  for (const other of [{ ...ctx, enabled: false }, { ...ctx, mode: "advisor" },
    { ...ctx, serviceTier: "ultrafast" }, { ...ctx, serviceTier: "fast" }]) {
    expect(sessionEffortsFor(astra, other)).toEqual(["max"]);
    expect(effortForModel([astra], astra.id, "ultra", other)).toBeNull();
  }
  for (const id of ["gpt-6.3-astra", "gpt-6.3-astra-400k", "gpt-6.3-astra-1m", "gpt-6.2-sol"]) {
    expect(sessionEffortsFor({ ...astra, id }, ctx)).toEqual(["max", "ultra"]);
  }
  for (const id of ["gpt-6.2-sol-1m", "gpt-6.2-sol-remote", "gpt-6-luna", "other"]) {
    expect(sessionEffortsFor({ ...astra, id }, ctx)).toEqual(["max"]);
  }
  expect(astra.supported_efforts).toEqual(["max"]);
});
