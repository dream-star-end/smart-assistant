import { afterEach, expect, test, vi } from "vitest";
import { clearAuthHint, setAuthHint } from "./lib/authHint";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  clearAuthHint();
  window.history.replaceState({}, "", "/");
});

async function boot(path = "/s/test-123", controlled = false, hint = true) {
  vi.resetModules();
  vi.useFakeTimers();
  vi.stubEnv("PROD", true);
  vi.stubGlobal("isSecureContext", true);
  const register = vi.fn().mockResolvedValue({});
  vi.stubGlobal("navigator", {
    userAgent: "Chromium",
    serviceWorker: { register, controller: controlled ? {} : null },
  });
  window.history.replaceState({}, "", path);
  if (hint) setAuthHint();
  vi.spyOn(document, "readyState", "get").mockReturnValue("interactive");
  const sw = await import("./registerSW");
  sw.registerServiceWorker();
  return { sw, register };
}

test("first install cannot take over a cold session's workspace requests", async () => {
  const { register } = await boot();
  window.dispatchEvent(new Event("load"));
  vi.advanceTimersByTime(1000);
  expect(register).not.toHaveBeenCalled();
  vi.advanceTimersByTime(5000);
  expect(register).toHaveBeenCalledExactlyOnceWith("/sw.js", { scope: "/", updateViaCache: "none" });
});

test.each([
  ["/s/read", true, true],
  ["/s/cold", false, false],
  ["/s/invalid/path", false, true],
  ["/", false, true],
  ["/studio", false, true],
] as const)("normal load remains immediate for %s (controlled=%s, hint=%s)", async (path, controlled, hint) => {
  const { register } = await boot(path, controlled, hint);
  expect(register).not.toHaveBeenCalled();
  window.dispatchEvent(new Event("load"));
  expect(register).toHaveBeenCalledExactlyOnceWith("/sw.js", { scope: "/", updateViaCache: "none" });
});

test.each([true, false])("workspace completion before load=%s releases installation exactly once", async (early) => {
  const { register, sw } = await boot();
  if (early) sw.workspaceImportSettled();
  expect(register).not.toHaveBeenCalled();
  window.dispatchEvent(new Event("load"));
  if (!early) {
    expect(register).not.toHaveBeenCalled();
    sw.workspaceImportSettled();
  }
  expect(register).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(5000);
  sw.workspaceImportSettled();
  expect(register).toHaveBeenCalledTimes(1);
});

test("a rejected registration cannot reject the lazy workspace import", async () => {
  const { register, sw } = await boot();
  window.dispatchEvent(new Event("load"));
  register.mockImplementation(() => { throw new Error("Storage disabled"); });
  await expect(Promise.resolve("workspace").finally(sw.workspaceImportSettled)).resolves.toBe("workspace");
  expect(register).toHaveBeenCalledTimes(1);
});
