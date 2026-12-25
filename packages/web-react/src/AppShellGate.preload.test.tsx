import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { AppShellGate } from "./AppShellGate";
import { api } from "./lib/api";
import { clearAuthHint, setAuthHint } from "./lib/authHint";

const workspace = vi.hoisted(() => ({ loaded: vi.fn(), mounted: vi.fn() }));
vi.mock("./AuthenticatedWorkspace", () => {
  workspace.loaded();
  return { AuthenticatedWorkspace: () => { workspace.mounted(); return null; } };
});

const navigation = Object.getOwnPropertyDescriptor(performance, "getEntriesByType");

afterEach(() => {
  if (navigation) Object.defineProperty(performance, "getEntriesByType", navigation);
  else Reflect.deleteProperty(performance, "getEntriesByType");
  cleanup();
  clearAuthHint();
  vi.restoreAllMocks();
  window.history.replaceState({}, "", "/");
});

test("only a returning session loads workspace code before identity verification; it cannot mount", async () => {
  const refresh = vi.spyOn(api, "refresh").mockImplementation(() => new Promise<never>(() => {}));
  const me = vi.spyOn(api, "getMe");
  setAuthHint();
  const entries = vi.fn(() => [{ workerStart: 0 }]);
  Object.defineProperty(performance, "getEntriesByType", { configurable: true, value: entries });
  for (const path of ["/s/cold", "/", "/s/invalid/path", "/studio"]) {
    entries.mockReturnValue([{ workerStart: path === "/s/cold" ? 0 : 1 }]);
    window.history.replaceState({}, "", path);
    const view = render(<AppShellGate />);
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    await new Promise((resolve) => window.setTimeout(resolve, 0));
    expect(workspace.loaded).not.toHaveBeenCalled();
    view.unmount();
    refresh.mockClear();
  }
  entries.mockReturnValue([{ workerStart: 1 }]);
  window.history.replaceState({}, "", "/s/reopen-123");
  render(<AppShellGate />);
  await waitFor(() => expect(workspace.loaded).toHaveBeenCalledTimes(1));
  expect(refresh).toHaveBeenCalled();
  expect(me).not.toHaveBeenCalled();
  expect(workspace.mounted).not.toHaveBeenCalled();
});
