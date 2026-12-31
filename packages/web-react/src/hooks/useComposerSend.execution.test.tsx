import { useState } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { api } from "../lib/api";
import { createMemoryAuthSession } from "../lib/authSession";
import { EMPTY_COLLAB_UI } from "../lib/collaborationConfig";
import { selectSessionDevice } from "../lib/sessionExecution";
import { useSessionEngineOptions } from "./useSessionEngineOptions";
import { readSessionEffort, clearSessionEffort } from "../lib/sessionEffort";
import { effortForModel, sessionEffortsFor } from "../lib/modelPreferences";
import { accountDraftKey, clearDraft, NEW_COMPOSER_DRAFT_KEY, readDraft } from "../lib/composerDraft";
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

test("persisted assistant model is used before switch authorization", async () => {
  const id = "web-assistant-abc123";
  const persistedModel = "gpt-6.3-astra";
  const renderModel = "gpt-6.3-astra-400k";
  const noop = () => {};
  const auth = createMemoryAuthSession(noop, "fixture");
  const send = vi.fn(async () => true);
  const authorizeSwitch = vi.fn(async () => ({ id: "unexpected" }));
  const fixture = {
    activeId: id, draftSessionId: id, user: { id: "u" }, auth, authRef: { current: auth },
    agent: { id: "main" }, modelId: renderModel,
    models: [
      { id: persistedModel, engine: "codex", supported_efforts: ["high"] },
      { id: renderModel, engine: "codex", supported_efforts: ["high"] },
    ],
    sessions: [{ id, ownerUserId: "u", messageCount: 1, modelId: persistedModel }],
    collabUi: { ...EMPTY_COLLAB_UI }, collabEpochRef: { current: 0 }, selectedSessionIdRef: { current: id },
    draftProjectRef: { current: null }, stopRef: { current: false }, sendImplicitRatingRef: { current: null },
    sockRef: { current: {
      execution: { sessionId: id, deviceId: null, executionEnv: "cloud" },
      getMessages: () => [],
      getSession: () => ({
        id,
        agentId: "main",
        messages: [{ role: "user", id: "prior", status: "sent", _routing: { model: persistedModel } }],
        _lastRouting: { model: persistedModel },
      }),
      ensureSession: noop, setSessionModel: noop, send,
    } },
    authorizeSwitch, setSessions: noop, setChatError: noop, setCollabUi: noop,
    setCollabSaveError: noop, toast: vi.fn(), queueModelPatch: vi.fn(),
  } as unknown as ComposerSendInput;
  const hook = renderHook(() => useComposerSend(fixture));
  try {
    await act(async () => { expect(await hook.result.current.send("keep going")).toBe(true); });
    expect(authorizeSwitch).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ model: persistedModel }));
  } finally {
    hook.unmount();
  }
});

test("a stale degraded model is blocked before it reaches the bridge", async () => {
  const id = "web-antigravity-degraded";
  const model = "antigravity-gemini-4-neon";
  const noop = () => {};
  const auth = createMemoryAuthSession(noop, "fixture");
  const toast = vi.fn();
  const send = vi.fn(async () => true);
  const fixture = {
    activeId: id, draftSessionId: id, user: { id: "u" }, auth, authRef: { current: auth },
    agent: { id: "main" }, demo: false, modelId: model,
    models: [{ id: model, engine: "antigravity", degraded: true, supported_efforts: [] }],
    sessions: [{ id, ownerUserId: "u", messageCount: 1, modelId: model }],
    collabUi: { ...EMPTY_COLLAB_UI }, collabEpochRef: { current: 0 }, selectedSessionIdRef: { current: id },
    draftProjectRef: { current: null }, stopRef: { current: false }, sendImplicitRatingRef: { current: null },
    sockRef: {
      current: {
        execution: { sessionId: id, deviceId: null, executionEnv: "cloud" },
        getMessages: () => [], getSession: () => ({ id }), ensureSession: noop, send,
      },
    },
    setChatError: noop, setCollabUi: noop, setCollabSaveError: noop, toast,
  } as unknown as ComposerSendInput;
  const hook = renderHook(() => useComposerSend(fixture));
  try {
    await act(async () => { expect(await hook.result.current.send("继续上线")).toBe(false); });
    expect(send).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith("当前模型暂不可用，请切换其他模型后再发送。", "info");
  } finally {
    hook.unmount();
  }
});

const remoteAstra = {
  id: "gpt-6.3-astra-remote", engine: "codex", placement: "remote_pool",
  supported_efforts: ["max" as const],
  remote_codex_options: { ultra: true, persistent: true, service_tiers: ["fast"] as const },
} as const;

for (const [model, mode] of [
  ["gpt-6.3-astra", "team"], ["gpt-6.2-sol", "team"],
  ["gpt-6.3-astra-400k", "solo"], ["gpt-6.3-astra-1m", "swarm"],
  ["gpt-6.3-astra", "solo"], ["gpt-6.3-astra", "swarm"], [remoteAstra.id, "solo"],
] as const) {
  test(`chat keeps the selected Ultra across turns and a remount until changed: ${model}/${mode}`, async () => {
    const id = "web1342";
    const noop = () => {};
    const auth = createMemoryAuthSession(noop, "fixture");
    const toast = vi.fn();
    const send = vi.fn(async () => true);
    const fixture = {
      activeId: id, draftSessionId: id, user: { id: "u" }, auth, authRef: { current: auth },
      agent: { id: "main" }, demo: false, modelId: model,
      models: [model === remoteAstra.id ? remoteAstra : { id: model, engine: "codex", supported_efforts: ["max"] }],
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
      const fresh = `not pre-staged ${crypto.randomUUID()}`;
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

test.each(["gpt-6.3-astra", remoteAstra.id])("Persistent overrides a saved Ultra only for this submission: %s", async (model) => {
  const id = "web1368";
  const noop = () => {};
  const auth = createMemoryAuthSession(noop, "fixture");
  const send = vi.fn(async (_payload: Record<string, unknown>) => true);
  const toast = vi.fn();
  const fixture = {
    activeId: id, draftSessionId: id, user: { id: "u" }, auth, authRef: { current: auth },
    agent: { id: "main" }, demo: false, modelId: model,
    models: [model === remoteAstra.id ? remoteAstra : { id: model, engine: "codex", supported_efforts: ["max"] }],
    publicCfg: { featureCodexUltraOnce: true, featureCodexPersistent: true, featureSessionGoals: false }, sessionEffort: "ultra", collabUi: { ...EMPTY_COLLAB_UI, mode: "solo" },
    sessions: [{ id, ownerUserId: "u", messageCount: 1, modelId: model }],
    collabEpochRef: { current: 0 }, selectedSessionIdRef: { current: id },
    draftProjectRef: { current: null }, stopRef: { current: false }, sendImplicitRatingRef: { current: null },
    sockRef: { current: {
      execution: { sessionId: id, deviceId: null, executionEnv: "cloud" },
      getMessages: () => [], // An old local snapshot must not block a new personal persistent turn.
      getSession: () => ({ id, goalState: { status: "active" } }), ensureSession: noop, send,
    } },
    setSessions: noop, setChatError: noop, setCollabUi: noop, setCollabSaveError: noop, toast,
  } as unknown as ComposerSendInput;
  const hook = renderHook((p: ComposerSendInput) => useComposerSend(p), { initialProps: fixture });
  const execute = () =>
    hook.result.current.send("task", undefined, undefined, undefined, undefined, undefined, undefined, true);
  try {
    expect(await execute()).toBe(true);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ effortLevel: "persistent", model }));
    expect(send.mock.calls[0]?.[0]).not.toHaveProperty("persistentLimits");
    expect(await hook.result.current.send("follow-up")).toBe(true);
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ effortLevel: "ultra" }));
    expect(send).not.toHaveBeenLastCalledWith(expect.objectContaining({ persistentLimits: expect.anything() }));
    for (const extra of [
      { publicCfg: { ...fixture.publicCfg!, featureSessionGoals: true } },
      { publicCfg: null }, { publicCfg: { ...fixture.publicCfg!, featureCodexPersistent: false } },
      { serviceTier: "fast" as const }, { assistantMode: true }, { modelId: "gpt-6.2-sol" },
      { collabUi: { ...EMPTY_COLLAB_UI, mode: "advisor" as const } },
    ]) {
      hook.rerender({ ...fixture, ...extra });
      expect(await execute()).toBe(false);
    }
    expect(send).toHaveBeenCalledTimes(2);
    if (model === remoteAstra.id) {
      hook.rerender({ ...fixture, sessionEffort: "max", serviceTier: "fast" });
      expect(await hook.result.current.send("fast")).toBe(true);
      expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ model, effortLevel: "max", serviceTier: "fast" }));
      hook.rerender({ ...fixture, serviceTier: "fast", models: [{ ...remoteAstra, supported_efforts: ["max"], remote_codex_options: undefined }] });
      expect(await execute()).toBe(false);
      expect(await hook.result.current.send("ordinary")).toBe(true);
      expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ model, effortLevel: null }));
      expect(send.mock.calls.at(-1)?.[0]).not.toHaveProperty("serviceTier");
    }
  } finally { hook.unmount(); }
});

test("only eligible Astra variants are offered; replayEffort preserves persistent without limits", async () => {
  const { canRunPersistent, replayEffort } = await import("../lib/persistentTurn");
  const model = { id: "gpt-6.3-astra", engine: "codex" as const };
  for (const id of [model.id, `${model.id}-400k`, `${model.id}-1m`]) {
    for (const mode of ["solo", "team", "swarm"]) expect(canRunPersistent({ ...model, id }, mode)).toBe(true);
  }
  for (const other of [
    { id: `${model.id}-remote` }, { placement: "remote_pool" as const }, { degraded: true },
    { id: "gpt-6.2-sol" }, { engine: "ccb" as const },
  ]) expect(canRunPersistent({ ...model, ...other }, "solo")).toBe(false);
  expect(replayEffort({ effortLevel: "persistent" })).toEqual({ effortLevel: "persistent" });
  expect("persistentLimits" in replayEffort({ effortLevel: "persistent" })).toBe(false);
  expect(replayEffort({ effortLevel: "high" })).toEqual({ effortLevel: "high" });
});

test("本机对话开启持续模式给出精准白话提示", async () => {
  const id = "web-desktop-persistent";
  const model = "gpt-6.3-astra-remote";
  const noop = () => {};
  const auth = createMemoryAuthSession(noop, "fixture");
  const send = vi.fn(async () => true);
  const toast = vi.fn();
  selectSessionDevice("u", id, "pc-1");
  const fixture = {
    activeId: id, draftSessionId: id, user: { id: "u" }, auth, authRef: { current: auth },
    agent: { id: "main" }, demo: false, modelId: model,
    models: [{ id: model, engine: "codex", placement: "remote_pool", supported_efforts: ["max"] }],
    publicCfg: { featureCodexPersistent: true },
    collabUi: { ...EMPTY_COLLAB_UI, mode: "solo" },
    sessions: [{ id, ownerUserId: "u", messageCount: 1, modelId: model }],
    collabEpochRef: { current: 0 }, selectedSessionIdRef: { current: id },
    draftProjectRef: { current: null }, stopRef: { current: false }, sendImplicitRatingRef: { current: null },
    sockRef: { current: {
      execution: { sessionId: id, deviceId: "pc-1", executionEnv: "desktop", awaitingConfirmation: false },
      localReady: () => true,
      getMessages: () => [], getSession: () => ({ id }), ensureSession: noop, send,
    } },
    setSessions: noop, setChatError: noop, setCollabUi: noop, setCollabSaveError: noop, toast,
  } as unknown as ComposerSendInput;
  const hook = renderHook(() => useComposerSend(fixture));
  try {
    expect(
      await hook.result.current.send("run long", undefined, undefined, undefined, undefined, undefined, undefined, true),
    ).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith("本机对话暂不支持持续模式，切到云端后即可开启。", "info");
  } finally {
    selectSessionDevice("u", id, null);
    hook.unmount();
  }
});

test("startInProject 在发送被拦截时保留用户输入草稿不丢字，发送成功后清空草稿", async () => {
  const draftId = "draft-proj-1";
  const noop = () => {};
  const auth = createMemoryAuthSession(noop, "fixture");
  const sendMock = vi.fn(async () => true);
  const toast = vi.fn();
  const draftKey = accountDraftKey(NEW_COMPOSER_DRAFT_KEY, "u-draft");
  clearDraft(draftKey);
  selectSessionDevice("u-draft", draftId, "pc-offline");

  const sockRef = {
    current: {
      execution: {
        sessionId: draftId,
        deviceId: "pc-offline",
        executionEnv: "desktop",
        awaitingConfirmation: true,
        localMessage: "「my-pc」当前离线，消息不会自动发往云端。",
      },
      localReady: () => false,
      getMessages: () => [],
      getSession: () => undefined,
      ensureSession: noop,
      setSessionModel: noop,
      send: sendMock,
    },
  };

  const userObj = { id: "u-draft" };
  const authRef = { current: auth };
  const agentObj = { id: "main" };
  const modelsList = [
    { id: "gpt-6.3-astra-remote", engine: "codex", placement: "remote_pool", supported_efforts: ["high"] },
  ];
  const collabUiObj = { ...EMPTY_COLLAB_UI };
  const emptySessions: unknown[] = [];
  const collabEpochRef = { current: 0 };
  const selectedSessionIdRef = { current: undefined };
  const stopRef = { current: false };
  const sendImplicitRatingRef = { current: null };
  const draftProjectRef = { current: null as string | null };

  const hook = renderHook(() => {
    const [projectHome, setProjectHome] = useState<{ projectId: string; tab: "overview" } | null>({
      projectId: "proj-1",
      tab: "overview",
    });
    const [draftProjectId, setDraftProjectId] = useState<string | null>(null);
    draftProjectRef.current = draftProjectId;
    return useComposerSend({
      activeId: undefined,
      draftSessionId: draftId,
      user: userObj,
      auth,
      authRef,
      agent: agentObj,
      demo: false,
      boardOpen: false,
      projectHome,
      draftProjectId,
      draftProjectRef,
      modelId: "gpt-6.3-astra-remote",
      models: modelsList,
      collabUi: collabUiObj,
      sessions: emptySessions,
      collabEpochRef,
      selectedSessionIdRef,
      stopRef,
      sendImplicitRatingRef,
      stopPreparing: noop,
      setBoardOpen: noop,
      setActiveId: noop,
      setDraftProject: setDraftProjectId,
      promoteDraftCollab: noop,
      applyCollabDoc: noop,
      queueModelPatch: noop,
      newSessionInProject: (pid: string) => {
        setProjectHome(null);
        setDraftProjectId(pid);
      },
      sockRef,
      setSessions: noop,
      setChatError: noop,
      setCollabUi: noop,
      setCollabSaveError: noop,
      toast,
    } as unknown as ComposerSendInput);
  });

  try {
    act(() => {
      hook.result.current.startInProject("proj-1", "这是一段很长的项目需求，不能丢");
    });
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith("「my-pc」当前离线，消息不会自动发往云端。", "info"),
    );
    expect(sendMock).not.toHaveBeenCalled();
    // 拦截后草稿仍完整保留，不丢字！
    expect(readDraft(draftKey)).toBe("这是一段很长的项目需求，不能丢");
  } finally {
    clearDraft(draftKey);
    selectSessionDevice("u-draft", draftId, null);
    hook.unmount();
  }
});

test.each([false, true])("draft project travels with send; only the device patch retries within the same identity: %s", async (changeIdentity) => {
  const id = "web-first-send";
  const noop = () => {};
  const auth = createMemoryAuthSession(noop, "fixture");
  const authRef = { current: auth };
  const patch = vi.spyOn(api, "patchSessionMeta").mockRejectedValue(new Error("row pending"));
  const send = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const setActiveId = vi.fn();
  const setDraftProject = vi.fn();
  const persistCollab = vi.fn();
  const fixture = {
    draftSessionId: id, user: { id: "u" }, auth: null, authRef,
    agent: { id: "main" }, modelId: remoteAstra.id, models: [remoteAstra],
    sessions: [], collabUi: { ...EMPTY_COLLAB_UI }, collabEpochRef: { current: 0 },
    selectedSessionIdRef: { current: undefined }, draftProjectRef: { current: "proj" },
    sendImplicitRatingRef: { current: null }, persistCollab, stopPreparing: noop,
    sockRef: { current: {
      execution: { sessionId: id, deviceId: "pc", executionEnv: "desktop" },
      localReady: () => true, getMessages: () => [], ensureSession: noop, setSessionModel: noop, send,
    } },
    setSessions: noop, setChatError: noop, setActiveId, setDraftProject, promoteDraftCollab: noop, toast: noop,
  } as unknown as ComposerSendInput;
  selectSessionDevice("u", id, "pc");
  vi.useFakeTimers();
  const hook = renderHook(() => useComposerSend(fixture));
  try {
    const submit = hook.result.current.send;
    expect(await submit("/team")).toBe(true);
    expect(persistCollab).toHaveBeenCalledWith("team");
    expect(send).not.toHaveBeenCalled();
    expect(await submit("retry me")).toBe(false);
    expect(setActiveId).not.toHaveBeenCalled();
    expect(setDraftProject).not.toHaveBeenCalled();
    expect(patch).not.toHaveBeenCalled();
    expect(await submit("/solo retry me")).toBe(true);
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ text: "retry me", collabMode: "solo", draftChatProjectId: "proj" }));
    expect(setActiveId).toHaveBeenCalledWith(id);
    expect(setDraftProject).toHaveBeenCalledWith(null);
    expect(patch.mock.calls).toEqual([[auth, id, { executionDeviceId: "pc" }]]);
    patch.mockResolvedValue({ ok: true, updatedAt: 1 });
    if (changeIdentity) authRef.current = createMemoryAuthSession(noop, "other");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(patch).toHaveBeenCalledTimes(changeIdentity ? 1 : 2);
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    hook.unmount();
    patch.mockRestore();
    vi.useRealTimers();
    selectSessionDevice("u", id, null);
  }
});
