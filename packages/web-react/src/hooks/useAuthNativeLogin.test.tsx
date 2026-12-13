import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hasNativeLoginParam, stripNativeLoginParam, useAuth } from "./useAuth";

const reply = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });

beforeEach(() => {
  localStorage.clear();
  window.history.replaceState({}, "", "/");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  window.history.replaceState({}, "", "/");
});

describe("useAuth native_login=1 接力", () => {
  it("helper 仅识别 native_login=1 并在剥除时保留其余 query 与 hash", () => {
    expect(hasNativeLoginParam("?native_login=1")).toBe(true);
    expect(hasNativeLoginParam("?foo=bar&native_login=1")).toBe(true);
    expect(hasNativeLoginParam("?native_login=0")).toBe(false);
    expect(hasNativeLoginParam("")).toBe(false);

    window.history.replaceState({ keep: true }, "", "/workspace?tab=chat&native_login=1#top");
    expect(stripNativeLoginParam()).toBe(true);
    expect(window.location.pathname).toBe("/workspace");
    expect(window.location.search).toBe("?tab=chat");
    expect(window.location.hash).toBe("#top");
    expect(stripNativeLoginParam()).toBe(false);
  });

  it("无 oc_auth_hint 时凭 ?native_login=1 自动静默续期进工作区并清理地址栏（含 StrictMode）", async () => {
    window.history.replaceState({}, "", "/?native_login=1&from=desktop");
    const fetcher = vi.fn<typeof fetch>(async (url) => {
      if (String(url) === "/api/auth/refresh") {
        return reply({ access_token: "native-tok-1", access_exp: 9999999999, remember: true });
      }
      if (String(url) === "/api/me") {
        return reply({ user: { id: "u-desktop", role: "user", display_name: "Desktop User" } });
      }
      return reply({ accepted: true });
    });
    vi.stubGlobal("fetch", fetcher);

    const onBootAuthed = vi.fn();
    const onClearAuth = vi.fn();
    const view = renderHook(
      () =>
        useAuth({
          demo: false,
          initialUser: null,
          onClearAuth,
          onBootAuthed,
        }),
      { wrapper: StrictMode },
    );

    await waitFor(() => expect(view.result.current.authed).toBe(true));
    expect(view.result.current.booting).toBe(false);
    expect(view.result.current.user?.id).toBe("u-desktop");
    expect(window.location.search).toBe("?from=desktop");
    expect(localStorage.getItem("oc_auth_hint")).toBe("1");
    expect(onBootAuthed).toHaveBeenCalledTimes(1);
    expect(onClearAuth).not.toHaveBeenCalled();
  });

  it("demo 或 resetToken 场景不被 native_login=1 劫持", () => {
    window.history.replaceState({}, "", "/?native_login=1");
    const fetcher = vi.fn<typeof fetch>(async () => reply({ ok: true }));
    vi.stubGlobal("fetch", fetcher);

    const resetView = renderHook(() =>
      useAuth({
        demo: false,
        resetToken: "reset-abc",
        initialUser: null,
        onClearAuth: vi.fn(),
      }),
    );
    expect(resetView.result.current.booting).toBe(false);
    expect(fetcher).not.toHaveBeenCalled();
    resetView.unmount();

    const demoView = renderHook(() =>
      useAuth({
        demo: true,
        initialUser: { id: "demo", displayName: "Demo", role: "user", roles: ["user"] },
        onClearAuth: vi.fn(),
      }),
    );
    expect(demoView.result.current.booting).toBe(false);
    expect(fetcher).not.toHaveBeenCalled();
  });
});
