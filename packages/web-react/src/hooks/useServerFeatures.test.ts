import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createMemoryAuthSession } from "../lib/authSession";
import { fileCardSniffEnabled } from "../lib/chat/download";
import { clearServerFeaturesSnapshot } from "../lib/serverFeaturesSnapshot";
import {
  isConnectorsFeatureEnabled,
  isOrgFeatureEnabled,
  isSitesFeatureEnabled,
  isTaskboardEnabled,
  getTaskboardBuildDefault,
} from "../lib/taskboardFeature";
import {
  SERVER_FEATURES_OFF,
  SERVER_FEATURES_POLL_INTERVAL_MS,
  SERVER_FEATURES_VISIBILITY_MIN_INTERVAL_MS,
  getServerFeaturesSnapshot,
  loadServerFeatures,
  useServerFeatures,
} from "./useServerFeatures";

const originalVisibilityDescriptor =
  typeof document !== "undefined"
    ? Object.getOwnPropertyDescriptor(document, "visibilityState")
    : undefined;

function setVisibilityState(state: DocumentVisibilityState): void {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => state,
  });
}

afterEach(() => {
  cleanup();
  clearServerFeaturesSnapshot();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  if (originalVisibilityDescriptor) {
    Object.defineProperty(document, "visibilityState", originalVisibilityDescriptor);
  } else {
    setVisibilityState("visible");
  }
});

function json(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...extraHeaders },
  });
}

function getRequestHeader(call: unknown[], name: string): string | null {
  const init = call[1] as RequestInit | undefined;
  const headers = new Headers(init?.headers);
  return headers.get(name);
}

describe("useServerFeatures", () => {
  test("reads /api/features once per identity and caches it", async () => {
    const fetchMock = vi.fn(async () =>
      json({ features: { chips: true, recipeSchedule: false, unfiledSuggest: true } }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const auth = createMemoryAuthSession(() => {}, "tok");
    const a = renderHook(() => useServerFeatures(auth, false));
    expect(a.result.current).toEqual(SERVER_FEATURES_OFF);
    await waitFor(() => expect(a.result.current.chips).toBe(true));
    // OCV5-630 added timelineShadow; absent from the body, so it parses as off.
    expect(a.result.current).toEqual({
      chips: true,
      recipeSchedule: false,
      unfiledSuggest: true,
      timelineShadow: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toBe("/api/features");

    // A second consumer starts with the cached value and does not fetch again.
    const b = renderHook(() => useServerFeatures(auth, false));
    expect(b.result.current.chips).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("fails closed on network error, non-2xx and malformed bodies; a failure is not cached", async () => {
    for (const make of [
      () => Promise.reject(new TypeError("Failed to fetch")),
      async () => json({ error: "boom" }, 500),
      async () => json({ features: { chips: "true" } }),
      async () => new Response("not json", { status: 200 }),
    ]) {
      vi.stubGlobal("fetch", vi.fn(make));
      const auth = createMemoryAuthSession(() => {}, "tok");
      await expect(loadServerFeatures(auth)).resolves.toEqual(SERVER_FEATURES_OFF);
    }
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("offline"))
      .mockResolvedValueOnce(json({ features: { chips: true } }));
    vi.stubGlobal("fetch", fetchMock);
    const auth = createMemoryAuthSession(() => {}, "tok");
    expect((await loadServerFeatures(auth)).chips).toBe(false);
    expect((await loadServerFeatures(auth)).chips).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test("demo and signed-out read nothing and stay off", async () => {
    const fetchMock = vi.fn(async () => json({ features: { chips: true } }));
    vi.stubGlobal("fetch", fetchMock);
    const auth = createMemoryAuthSession(() => {}, "tok");
    const demo = renderHook(() => useServerFeatures(auth, true));
    const out = renderHook(() => useServerFeatures(null, false));
    await new Promise((r) => setTimeout(r, 0));
    expect(demo.result.current).toEqual(SERVER_FEATURES_OFF);
    expect(out.result.current).toEqual(SERVER_FEATURES_OFF);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("an identity switch drops the old flags, clears ETag, and reads again", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ features: { chips: true } }, 200, { ETag: '"feat-v1"' }))
      .mockResolvedValueOnce(
        json({ features: { chips: false, recipeSchedule: true } }, 200, { ETag: '"feat-v2"' }),
      );
    vi.stubGlobal("fetch", fetchMock);
    const auth = createMemoryAuthSession(() => {}, "tok");
    const h = renderHook(() => useServerFeatures(auth, false));
    await waitFor(() => expect(h.result.current.chips).toBe(true));
    const epoch = auth.beginIdentity();
    auth.commitToken(epoch, "tok-b");
    h.rerender();
    expect(h.result.current).toEqual(SERVER_FEATURES_OFF);
    await waitFor(() => expect(h.result.current.recipeSchedule).toBe(true));
    expect(h.result.current.chips).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // New identity must NOT carry stale ETag from previous account.
    expect(getRequestHeader(fetchMock.mock.calls[1] as unknown[], "if-none-match")).toBeNull();
  });

  test("sends If-None-Match ETag and causes zero re-renders & zero JSON parse on 304", async () => {
    vi.useFakeTimers();
    setVisibilityState("visible");

    const notModifiedRes = new Response(null, { status: 304, headers: { ETag: '"rc-1"' } });
    const jsonSpy = vi.spyOn(notModifiedRes, "json");

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ features: { chips: true } }, 200, { ETag: '"rc-1"' }))
      .mockResolvedValueOnce(notModifiedRes);
    vi.stubGlobal("fetch", fetchMock);

    const auth = createMemoryAuthSession(() => {}, "tok");
    let renders = 0;
    const h = renderHook(() => {
      renders += 1;
      return useServerFeatures(auth, false);
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(h.result.current.chips).toBe(true);
    const rendersAfterHydrate = renders;
    const snapshotBefore304 = h.result.current;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(SERVER_FEATURES_POLL_INTERVAL_MS);
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(getRequestHeader(fetchMock.mock.calls[1] as unknown[], "if-none-match")).toBe('"rc-1"');
    expect(jsonSpy).not.toHaveBeenCalled();
    expect(renders).toBe(rendersAfterHydrate);
    expect(h.result.current).toBe(snapshotBefore304);
  });

  test("25s foreground polling applies dynamic updates without reload and stops on unmount", async () => {
    vi.useFakeTimers();
    setVisibilityState("visible");

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        json({ features: { chips: false, taskboard: true, filecardSniff: false } }, 200, {
          ETag: '"rc-10"',
        }),
      )
      .mockResolvedValueOnce(
        json({ features: { chips: true, taskboard: false, filecardSniff: true } }, 200, {
          ETag: '"rc-11"',
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const auth = createMemoryAuthSession(() => {}, "tok");
    const h = renderHook(() => useServerFeatures(auth, false));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(h.result.current.chips).toBe(false);
    expect(h.result.current.taskboard).toBe(true);
    expect(h.result.current.filecardSniff).toBe(false);
    expect(isTaskboardEnabled()).toBe(true);
    expect(fileCardSniffEnabled()).toBe(false);

    // Advance 25s -> conditional poll receives updated flags without full page reload.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SERVER_FEATURES_POLL_INTERVAL_MS);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(getRequestHeader(fetchMock.mock.calls[1] as unknown[], "if-none-match")).toBe('"rc-10"');
    expect(h.result.current.chips).toBe(true);
    expect(h.result.current.taskboard).toBe(false);
    expect(h.result.current.filecardSniff).toBe(true);
    expect(isTaskboardEnabled()).toBe(false);
    expect(fileCardSniffEnabled()).toBe(true);

    // Unmount -> timer stops cleanly (zero background polling when no subscribers remain).
    h.unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SERVER_FEATURES_POLL_INTERVAL_MS * 3);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test("visibilitychange pauses polling while hidden and refreshes immediately when returning after >5s", async () => {
    vi.useFakeTimers();
    setVisibilityState("visible");

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ features: { chips: false } }, 200, { ETag: '"vis-1"' }))
      .mockResolvedValueOnce(json({ features: { chips: true } }, 200, { ETag: '"vis-2"' }));
    vi.stubGlobal("fetch", fetchMock);

    const auth = createMemoryAuthSession(() => {}, "tok");
    const h = renderHook(() => useServerFeatures(auth, false));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(h.result.current.chips).toBe(false);

    // Hide page at t=0 -> polling must pause even past multiple 25s intervals.
    setVisibilityState("hidden");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });

    // Return within <= 5s -> throttled, should NOT immediately fetch.
    setVisibilityState("visible");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Hide again and wait > 5s (even 60s hidden -> 0 background fetches).
    setVisibilityState("hidden");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SERVER_FEATURES_POLL_INTERVAL_MS * 2);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Return to visible after > 5s -> immediately sends conditional refresh with ETag!
    expect(SERVER_FEATURES_POLL_INTERVAL_MS * 2).toBeGreaterThan(
      SERVER_FEATURES_VISIBILITY_MIN_INTERVAL_MS,
    );
    setVisibilityState("visible");
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(getRequestHeader(fetchMock.mock.calls[1] as unknown[], "if-none-match")).toBe('"vis-1"');
    expect(h.result.current.chips).toBe(true);
  });

  test("logout immediately resets state, ETag, and dynamic snapshot fallback to VITE_*", async () => {
    vi.useFakeTimers();
    setVisibilityState("visible");

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        json({ features: { chips: true, taskboard: false, filecardSniff: true } }, 200, {
          ETag: '"auth-1"',
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const auth = createMemoryAuthSession(() => {}, "tok");
    const h = renderHook(
      ({ session }: { session: typeof auth | null }) => useServerFeatures(session, false),
      { initialProps: { session: auth as typeof auth | null } },
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(h.result.current.chips).toBe(true);
    expect(getServerFeaturesSnapshot()?.taskboard).toBe(false);
    expect(isTaskboardEnabled()).toBe(false);
    expect(fileCardSniffEnabled()).toBe(true);

    // Case A: session expires in place
    act(() => {
      auth.expire(auth.snapshot().epoch);
    });
    expect(h.result.current).toEqual(SERVER_FEATURES_OFF);
    expect(getServerFeaturesSnapshot()).toBeNull();
    // Unhydrated fallback returns build-time VITE_* defaults.
    expect(isTaskboardEnabled()).toBe(getTaskboardBuildDefault());
    expect(fileCardSniffEnabled()).toBe(false);

    // No fetches should happen while logged out.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SERVER_FEATURES_POLL_INTERVAL_MS * 2);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Case B: re-login then sign out by passing null auth prop
    fetchMock.mockResolvedValueOnce(
      json({ features: { chips: true, taskboard: false, filecardSniff: true } }, 200, {
        ETag: '"auth-2"',
      }),
    );
    act(() => {
      const nextEpoch = auth.beginIdentity();
      auth.commitToken(nextEpoch, "tok-2");
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(getRequestHeader(fetchMock.mock.calls[1] as unknown[], "if-none-match")).toBeNull();
    expect(fileCardSniffEnabled()).toBe(true);

    h.rerender({ session: null });
    expect(h.result.current).toEqual(SERVER_FEATURES_OFF);
    expect(getServerFeaturesSnapshot()).toBeNull();
    expect(fileCardSniffEnabled()).toBe(false);
  });

  test("hydrates optional runtime capability gates (sites, connectors/plugins, org) for standalone Gateway", async () => {
    const fetchMock = vi.fn(async () =>
      json({
        features: {
          chips: false,
          taskboard: false,
          sites: false,
          connectors: false,
          org: false,
        },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const auth = createMemoryAuthSession(() => {}, "tok");
    const h = renderHook(() => useServerFeatures(auth, false));
    await waitFor(() => expect(isSitesFeatureEnabled(h.result.current)).toBe(false));
    expect(isTaskboardEnabled(h.result.current)).toBe(false);
    expect(isConnectorsFeatureEnabled(h.result.current)).toBe(false);
    expect(isOrgFeatureEnabled(h.result.current)).toBe(false);
    // Snapshot readers with no argument also observe the hydrated runtime flags
    expect(isSitesFeatureEnabled()).toBe(false);
    expect(isConnectorsFeatureEnabled()).toBe(false);
    expect(isOrgFeatureEnabled()).toBe(false);
  });
});
