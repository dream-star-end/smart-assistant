import { act, renderHook } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { createMemoryAuthSession } from "../lib/authSession";
import { EMPTY_COLLAB_UI } from "../lib/collaborationConfig";
import { selectSessionDevice } from "../lib/sessionExecution";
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
  ["gpt-6.3-astra", "solo"], ["gpt-6.3-astra", "swarm"],
] as const) {
  test("real chat sends Ultra once then reverts: " + model + "/" + mode, async () => {
    const id = "web1342";
    const noop = () => {};
    const auth = createMemoryAuthSession(noop, "fixture");
    const toast = vi.fn();
    const send = vi.fn(async () => true);
    const fixture = {
      activeId: id, draftSessionId: id, user: { id: "u" }, auth, authRef: { current: auth },
      agent: { id: "main" }, demo: false, modelId: model, models: [{ id: model, engine: "codex", supported_efforts: ["max"] }],
      sessionEffort: "max", collabUi: { ...EMPTY_COLLAB_UI, mode },
      sessions: [{ id, ownerUserId: "u", messageCount: 1, modelId: model }],
      collabEpochRef: { current: 0 }, selectedSessionIdRef: { current: id },
      draftProjectRef: { current: null }, stopRef: { current: false }, sendImplicitRatingRef: { current: null },
      sockRef: { current: {
        execution: { sessionId: id, deviceId: null, executionEnv: "cloud" },
        getMessages: () => [], getSession: () => ({ id }), ensureSession: noop, send,
      } },
      setSessions: noop, setChatError: noop, setCollabUi: noop, setCollabSaveError: noop, toast,
    } as unknown as ComposerSendInput;
    const hook = renderHook(() => useComposerSend(fixture));
    try {
      const fresh = "not pre-staged " + crypto.randomUUID();
      await act(async () => {
        expect(await hook.result.current.send(fresh, undefined, undefined, undefined,
          undefined, undefined, undefined, "ultra")).toBe(true);
        expect(await hook.result.current.send("ordinary")).toBe(true);
      });
      expect(send).toHaveBeenCalledTimes(2);
      expect(send).toHaveBeenNthCalledWith(1, expect.objectContaining({
        model, text: fresh, collabMode: mode === "swarm" ? "solo" : mode, effortLevel: "ultra", sessId: id,
      }));
      expect(send).toHaveBeenNthCalledWith(2, expect.objectContaining({
        model, text: "ordinary", effortLevel: "max",
      }));
    } finally {
      hook.unmount();
    }
  });
}
