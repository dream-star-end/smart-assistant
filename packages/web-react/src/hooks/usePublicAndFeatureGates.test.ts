import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { AuthSession } from "../lib/types";
import { api } from "../lib/api";
import * as studioMod from "./useStudioProviders";
import { useFeatureCapabilityProbes } from "./usePublicAndFeatureGates";

function makeAuth(): AuthSession {
  return {
    snapshot: () => ({ token: "tok", epoch: 1 }),
    getAccessGeneration: () => 1,
    subscribeAccessGeneration: () => () => {},
    beginIdentity: () => 2,
    commitToken: () => true,
    expire: () => true,
  };
}

beforeEach(() => {
  vi.spyOn(api, "getMediaCapabilities").mockResolvedValue({ available: false } as never);
  vi.spyOn(api, "getChatGptProxyAccess").mockResolvedValue({ enabled: false });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("useFeatureCapabilityProbes studio 404 suppression (OCV5-997)", () => {
  test("studioAvailableHint=false 跳过 probeStudio，发出 0 次 /api/studio/providers 请求", async () => {
    const probeSpy = vi.spyOn(studioMod, "probeStudio").mockResolvedValue(null);
    const auth = makeAuth();
    const authRef = { current: auth };
    const toast = vi.fn();
    const onDisableChatGptProxy = vi.fn();
    const onOpenContainerPreview = vi.fn();
    const { result } = renderHook(() =>
      useFeatureCapabilityProbes({
        demo: false,
        userId: "u-no-studio",
        signedIn: true,
        auth,
        authRef,
        authed: true,
        studioAvailableHint: false,
        toast,
        onDisableChatGptProxy,
        onOpenContainerPreview,
      }),
    );

    await new Promise((r) => setTimeout(r, 30));
    expect(probeSpy).not.toHaveBeenCalled();
    expect(result.current.studioAvailable).toBe(false);
  });

  test("studioAvailableHint=true 正常调用 probeStudio 并反映可用状态", async () => {
    const probeSpy = vi
      .spyOn(studioMod, "probeStudio")
      .mockResolvedValue({ providers: [] } as never);
    const auth = makeAuth();
    const authRef = { current: auth };
    const toast = vi.fn();
    const onDisableChatGptProxy = vi.fn();
    const onOpenContainerPreview = vi.fn();
    const { result } = renderHook(() =>
      useFeatureCapabilityProbes({
        demo: false,
        userId: "u-has-studio",
        signedIn: true,
        auth,
        authRef,
        authed: true,
        studioAvailableHint: true,
        toast,
        onDisableChatGptProxy,
        onOpenContainerPreview,
      }),
    );

    await waitFor(() => expect(result.current.studioAvailable).toBe(true));
    expect(probeSpy).toHaveBeenCalledTimes(1);
  });

  test("旧后端缺省 studioAvailableHint 且无缓存时保持兼容 probeStudio", async () => {
    const probeSpy = vi.spyOn(studioMod, "probeStudio").mockResolvedValue(null);
    const auth = makeAuth();
    const authRef = { current: auth };
    const toast = vi.fn();
    const onDisableChatGptProxy = vi.fn();
    const onOpenContainerPreview = vi.fn();
    renderHook(() =>
      useFeatureCapabilityProbes({
        demo: false,
        userId: "u-legacy-backend",
        signedIn: true,
        auth,
        authRef,
        authed: true,
        toast,
        onDisableChatGptProxy,
        onOpenContainerPreview,
      }),
    );

    await waitFor(() => expect(probeSpy).toHaveBeenCalledTimes(1));
  });

  test("通过 /api/me 返回 studio_available=false 时即使未显式传 studioAvailableHint 也跳过 probeStudio", async () => {
    const probeSpy = vi.spyOn(studioMod, "probeStudio").mockResolvedValue(null);
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "/api/me") {
        return new Response(
          JSON.stringify({
            user: {
              id: "u-cached-false",
              email: "a@b.c",
              role: "user",
              studio_available: false,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;

    try {
      const auth = makeAuth();
      const authRef = { current: auth };
      const toast = vi.fn();
      const onDisableChatGptProxy = vi.fn();
      const onOpenContainerPreview = vi.fn();
      const user = await api.getMe(auth);
      expect(user.studioAvailable).toBe(false);

      const { result } = renderHook(() =>
        useFeatureCapabilityProbes({
          demo: false,
          userId: user.id,
          signedIn: true,
          auth,
          authRef,
          authed: true,
          toast,
          onDisableChatGptProxy,
          onOpenContainerPreview,
        }),
      );

      await new Promise((r) => setTimeout(r, 30));
      expect(probeSpy).not.toHaveBeenCalled();
      expect(result.current.studioAvailable).toBe(false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
