import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { AppShellGate, PUBLIC_CONFIG_RETRY_DELAYS_MS } from "./AppShellGate";
import { ApiError, api } from "./lib/api";

beforeAll(async () => {
  await import("./components/AuthGate");
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  window.history.replaceState({}, "", "/");
});

describe("AppShellGate — getPublicConfig 指数退避与错误兜底(UX-1)", () => {
  test("连续失败按 1s -> 2s -> 3s 最多重试 3 次后向 AuthGate 传递 publicCfgError，点击重新加载可恢复", async () => {
    vi.useFakeTimers();
    window.history.replaceState({}, "", "/?siteInvite=inv_test_1");
    vi.spyOn(api, "refresh").mockRejectedValue(
      new ApiError({ status: 401, code: "INVALID_REFRESH", message: "no refresh cookie" }),
    );
    const getCfg = vi
      .spyOn(api, "getPublicConfig")
      .mockRejectedValue(new Error("gateway 502"));

    render(<AppShellGate />);

    // Flush lazy boundary + initial boot refresh + initial getPublicConfig attempt (#1)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(PUBLIC_CONFIG_RETRY_DELAYS_MS).toEqual([1000, 2000, 3000]);
    expect(getCfg).toHaveBeenCalledTimes(1);

    // Retry #1 after 1000ms
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(getCfg).toHaveBeenCalledTimes(2);

    // Retry #2 after 2000ms
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(getCfg).toHaveBeenCalledTimes(3);

    // Retry #3 after 3000ms -> exhausts max 3 retries and surfaces error alert in AuthGate
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(getCfg).toHaveBeenCalledTimes(4);
    expect(screen.getByText("安全配置加载失败，请检查网络后重试")).toBeInTheDocument();

    // No infinite 5th retry even after another 10s
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(getCfg).toHaveBeenCalledTimes(4);

    // Clicking 「重新加载」 triggers a fresh request and recovers when network is back
    getCfg.mockResolvedValueOnce({
      turnstileBypass: true,
      allowRegistration: true,
      requireEmailVerified: false,
    } as never);
    vi.useRealTimers();
    fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
    await waitFor(() =>
      expect(screen.queryByText("安全配置加载失败，请检查网络后重试")).toBeNull(),
    );
    expect(getCfg).toHaveBeenCalledTimes(5);
  });
});
