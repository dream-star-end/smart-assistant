import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { api } from "../lib/api";
import { createMemoryAuthSession } from "../lib/authSession";
import type { SessionEngineOptions } from "../lib/modelPreferences";
import { readSwarmFamily, swarmFamilyDefaultKey } from "../lib/sessionSwarmMode";
import type { UseChatSocket } from "./useChatSocket";
import { useSessionPickerOptions } from "./useSessionPickerOptions";

afterEach(() => { cleanup(); localStorage.clear(); vi.restoreAllMocks(); });

function mount(id?: string) {
  const auth = createMemoryAuthSession(() => {}, "test");
  const toast = vi.fn();
  const ensure = vi.fn(async () => true);
  const sockRef = { current: { ensureServerSession: ensure } as unknown as UseChatSocket };
  const hook = renderHook((activeId: string | undefined) => useSessionPickerOptions({
    activeId, auth, userId: "me", draftSessionId: "draft", model: { id: "gpt-6.3-astra" },
    agentId: "main", toast, sockRef,
  }), { initialProps: id });
  return { ...hook, toast, auth, ensure };
}

test("cloud hydrate does not publish new intent, reuse a previous opt-in, or change future defaults", () => {
  const put = vi.spyOn(api, "putSessionEngineOptions");
  const f = mount("one");
  const late = f.result.current.beginOptionsRead()!;
  const read = f.result.current.beginOptionsRead()!;
  act(() => read({ effort: "high", contextTier: "1m", serviceTier: "fast", swarmAllowCrossFamily: true }));
  expect(f.result.current.sessionEffort).toBe("high");
  expect(f.result.current.contextTier).toBe("1m");
  expect(f.result.current.serviceTier).toBe("fast");
  expect(f.result.current.swarmFamily.allowed).toBe(true);
  expect(readSwarmFamily(swarmFamilyDefaultKey("me"))).toBe(false);
  act(() => late({ effort: "low" }));
  expect(f.result.current.sessionEffort).toBe("high");
  const oldSession = f.result.current.beginOptionsRead()!;
  f.rerender("two");
  act(() => oldSession({ serviceTier: "ultrafast" }));
  expect(f.result.current.sessionEffort).toBeUndefined();
  expect(f.result.current.serviceTier).toBeNull();
  expect(f.result.current.contextTier).toBe("300k");
  expect(f.result.current.swarmFamily.allowed).toBe(false);
  f.rerender("one");
  const reset = f.result.current.beginOptionsRead()!;
  act(() => reset({ effort: null, serviceTier: null, swarmAllowCrossFamily: false }));
  expect(f.result.current.sessionEffort).toBeNull();
  expect(f.result.current.serviceTier).toBeNull();
  expect(f.result.current.swarmFamily.allowed).toBe(false);
  expect(put).not.toHaveBeenCalled();
});

test("rapid clicks serialize only touched fields; a late GET may hydrate unrelated fields", async () => {
  let release!: () => void;
  const put = vi.spyOn(api, "putSessionEngineOptions").mockImplementation(async (_, __, engineOptions) => ({ engineOptions }))
    .mockImplementationOnce((_, __, engineOptions) => new Promise(resolve => { release = () => resolve({ engineOptions }); }));
  const f = mount("one");
  const read = f.result.current.beginOptionsRead()!;
  act(() => {
    f.result.current.setSessionEffort("low");
    f.result.current.setSessionEffort("xhigh");
    f.result.current.setServiceTier("fast");
    f.result.current.setServiceTier(null);
    read({ effort: "high", serviceTier: "ultrafast", contextTier: "1m" });
  });
  expect(f.result.current.sessionEffort).toBe("xhigh");
  expect(f.result.current.contextTier).toBe("1m");
  expect(f.result.current.serviceTier).toBeNull();
  expect(put).toHaveBeenCalledTimes(1);
  const duringSave = f.result.current.beginOptionsRead()!;
  await act(async () => release());
  expect(put.mock.calls.map(([, , patch]) => patch)).toEqual([{ effort: "low" }, { effort: "xhigh", serviceTier: null }]);
  act(() => duringSave({ effort: "low", serviceTier: "fast" }));
  expect(f.result.current.sessionEffort).toBe("xhigh");
  expect(f.result.current.serviceTier).toBeNull();
});

test("draft stays local until promoted, then freezes the accepted choices including explicit null", async () => {
  const put = vi.spyOn(api, "putSessionEngineOptions").mockImplementation(async (_, __, engineOptions) => ({ engineOptions }));
  const f = mount();
  act(() => {
    f.result.current.setSessionEffort(null);
    f.result.current.setServiceTier("fast");
    f.result.current.setContextTier("1m");
    f.result.current.swarmFamily.setAllowed(true);
  });
  act(() => f.result.current.swarmFamily.promoteDraft("other"));
  expect(put).not.toHaveBeenCalled();
  act(() => f.result.current.swarmFamily.promoteDraft("draft"));
  await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
  expect(f.ensure).toHaveBeenCalledWith("draft", "main");
  expect(put).toHaveBeenCalledWith(f.auth, "draft", {
    effort: null, contextTier: "1m", serviceTier: "fast", swarmAllowCrossFamily: true,
  });
});

test("logout invalidates delayed reads and queued writes; failed saves are visible", async () => {
  const put = vi.spyOn(api, "putSessionEngineOptions").mockRejectedValue(new Error("offline"));
  const f = mount("one");
  await act(async () => f.result.current.setSessionEffort("max"));
  expect(f.toast).toHaveBeenCalledWith(expect.stringContaining("未能同步"), "info");
  expect(f.result.current.sessionEffort).toBe("max");
  let release!: () => void;
  put.mockImplementationOnce((_, __, engineOptions: SessionEngineOptions) => new Promise(resolve => {
    release = () => resolve({ engineOptions });
  }));
  const late = f.result.current.beginOptionsRead()!;
  act(() => {
    f.result.current.setSessionEffort("low");
    f.result.current.setSessionEffort("high");
    f.auth.beginIdentity();
  });
  await act(async () => { late({ serviceTier: "fast" }); release(); });
  expect(put).toHaveBeenCalledTimes(2);
  expect(f.result.current.serviceTier).toBeNull();
});
