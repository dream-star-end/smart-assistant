import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMemoryAuthSession } from "../lib/authSession";
import { type AppDeepLinksInput, useAppDeepLinks } from "./useAppDeepLinks";

vi.mock("./useInbox", () => ({
  useInbox: () => ({ unreadCount: 0, refreshUnread: vi.fn(), setUnreadCount: vi.fn() }),
}));

vi.mock("./useIdentityModelCatalog", () => ({
  useIdentityModelCatalog: () => {},
}));

function makeInput(over: Partial<AppDeepLinksInput> = {}): AppDeepLinksInput {
  const auth = createMemoryAuthSession(() => {}, "tok");
  return {
    auth: null,
    resolvedIdentity: null,
    setCatalogOwner: vi.fn(),
    authRef: { current: auth },
    authed: false,
    confirmDialog: vi.fn(),
    demo: false,
    handleNew: vi.fn(),
    inWorkspace: false,
    publicCfgRetryNonce: 0,
    refreshMe: vi.fn(async () => {}),
    routingEnabled: true,
    setComposerPrefill: vi.fn(),
    setLockedModels: vi.fn(),
    openPluginsSkills: vi.fn(),
    setManageAutoAuthorizePluginSlug: vi.fn(),
    setModelPrefs: vi.fn(),
    setModels: vi.fn(),
    setModelsLoading: vi.fn(),
    setMyAgents: vi.fn(),
    setPreferenceEffort: vi.fn(),
    setPublicCfg: vi.fn(),
    setPublicCfgRetryNonce: vi.fn(),
    toast: vi.fn(),
    user: null,
    view: "home",
    ...over,
  };
}

describe("useAppDeepLinks OAuth 回跳（插件 P0-4）", () => {
  afterEach(() => {
    window.history.replaceState({}, "", "/");
    vi.restoreAllMocks();
  });

  it("github_linked 与 github_error 均回跳 /plugins 并定位 github", () => {
    window.history.replaceState({}, "", "/?github_linked=1&keep=1");
    const input1 = makeInput();
    renderHook(() => useAppDeepLinks(input1));
    expect(input1.toast).toHaveBeenCalledWith("GitHub 账号已连接", "success");
    expect(input1.openPluginsSkills).toHaveBeenCalledWith("plugins");
    expect(input1.setManageAutoAuthorizePluginSlug).toHaveBeenCalledWith("github");
    expect(window.location.search).toBe("?keep=1");

    window.history.replaceState({}, "", "/?github_error=access_denied");
    const input2 = makeInput();
    renderHook(() => useAppDeepLinks(input2));
    expect(input2.toast).toHaveBeenCalledWith(expect.stringContaining("GitHub 连接失败"), "error");
    expect(input2.openPluginsSkills).toHaveBeenCalledWith("plugins");
    expect(input2.setManageAutoAuthorizePluginSlug).toHaveBeenCalledWith("github");
    expect(window.location.search).toBe("");
  });

  it("connector_linked=<slug> 回跳 /plugins 并定位对应插件", () => {
    window.history.replaceState({}, "", "/?connector_linked=feishu");
    const input = makeInput();
    renderHook(() => useAppDeepLinks(input));
    expect(input.toast).toHaveBeenCalledWith("插件已连接", "success");
    expect(input.openPluginsSkills).toHaveBeenCalledWith("plugins");
    expect(input.setManageAutoAuthorizePluginSlug).toHaveBeenCalledWith("feishu");
    expect(window.location.search).toBe("");
  });

  it("connector_error（含 OAUTH_CANCELLED 与 connector_slug）回跳 /plugins 并定位重试", async () => {
    window.history.replaceState({}, "", "/?connector_error=OAUTH_CANCELLED&connector_slug=feishu");
    const input1 = makeInput();
    renderHook(() => useAppDeepLinks(input1));
    expect(input1.openPluginsSkills).toHaveBeenCalledWith("plugins");
    expect(input1.setManageAutoAuthorizePluginSlug).toHaveBeenCalledWith("feishu");
    expect(window.location.search).toBe("");
    await waitFor(() => {
      expect(input1.toast).toHaveBeenCalledWith(expect.any(String), "info");
    });

    window.history.replaceState(
      {},
      "",
      "/?connector_error=TOKEN_EXCHANGE_FAILED&connector_slug=notion",
    );
    const input2 = makeInput();
    renderHook(() => useAppDeepLinks(input2));
    expect(input2.openPluginsSkills).toHaveBeenCalledWith("plugins");
    expect(input2.setManageAutoAuthorizePluginSlug).toHaveBeenCalledWith("notion");
    expect(window.location.search).toBe("");
    await waitFor(() => {
      expect(input2.toast).toHaveBeenCalledWith(expect.stringContaining("插件连接失败"), "error");
    });
  });
});
