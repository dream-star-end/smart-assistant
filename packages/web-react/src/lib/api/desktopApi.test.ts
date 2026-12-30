import { afterEach, describe, expect, test, vi } from "vitest";
import { api } from "../api";
import { createMemoryAuthSession } from "../authSession";

function ok(body: unknown) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => body,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("desktopApi", () => {
  test("getDesktopDevices calls GET /api/desktop/devices with Bearer header and normalizes fields", async () => {
    const fetchMock = vi.fn(async () =>
      ok({
        local_mode_available: true,
        device_limit: 5,
        kill_switch: false,
        active_routing_mode: "desktop",
        devices: [
          {
            id: "dev-1",
            public_name: "WORKSTATION-01",
            platform: "windows",
            online: true,
            routing_mode: "desktop",
            cert_expires_at: "2027-12-13T00:00:00.000Z",
            last_enrolled_at: "2026-12-13T18:00:00.000Z",
            last_seen_at: "2026-12-13T19:00:00.000Z",
          },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);
    const auth = createMemoryAuthSession(() => {}, "tok-desktop");

    const res = await api.getDesktopDevices(auth);
    expect(res.local_mode_available).toBe(true);
    expect(res.device_limit).toBe(5);
    expect(res.active_routing_mode).toBe("desktop");
    expect(res.devices).toHaveLength(1);
    expect(res.devices[0]?.public_name).toBe("WORKSTATION-01");
    expect(res.devices[0]?.project_roots).toEqual([]);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/desktop/devices",
      expect.objectContaining({
        credentials: "include",
        headers: expect.objectContaining({ Authorization: "Bearer tok-desktop" }),
      }),
    );
  });

  test("getDesktopDevices keeps well-formed project folder bindings and drops malformed ones", async () => {
    const device = { id: "dev-1", public_name: "MacBook", platform: "macos", online: true, routing_mode: "desktop" };
    vi.stubGlobal("fetch", vi.fn(async () =>
      ok({
        local_mode_available: true,
        kill_switch: false,
        active_routing_mode: "desktop",
        devices: [
          {
            ...device,
            project_roots: [
              { project_id: "proj-a", folder_name: "site", path: "/Users/me/site", extra: "ignored" },
              { project_id: "proj-b", folder_name: "notes" },
              { project_id: 7, folder_name: "x", path: "/x" },
              null,
              "proj-c",
            ],
          },
          { ...device, id: "dev-2", project_roots: { "proj-a": "/Users/me/site" } },
        ],
      }),
    ) as unknown as typeof fetch);

    const res = await api.getDesktopDevices(createMemoryAuthSession(() => {}, "tok-desktop"));
    expect(res.devices.map((d) => d.project_roots)).toEqual([
      [{ project_id: "proj-a", folder_name: "site", path: "/Users/me/site" }],
      [],
    ]);
  });

  test("renameDesktopDevice sends only the selected UUID and public name with authentication", async () => {
    const body = { device_id: "9b118bd2-97d0-4988-91c8-fd725e387d02", public_name: "书房的电脑" };
    const fetchMock = vi.fn(async () => ok(body));
    vi.stubGlobal("fetch", fetchMock);
    const auth = createMemoryAuthSession(() => {}, "tok-rename");
    expect(await api.renameDesktopDevice(auth, body.device_id, body.public_name)).toEqual(body);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith("/api/desktop/rename", expect.objectContaining({
      method: "POST",
      credentials: "include",
      headers: expect.objectContaining({ Authorization: "Bearer tok-rename" }),
      body: JSON.stringify(body),
    }));
  });

  test("revokeDesktopDevice sends device_id when provided and empty object otherwise", async () => {
    const fetchMock = vi.fn(async () => ok({ revoked: true, device_id: "dev-1" }));
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);
    const auth = createMemoryAuthSession(() => {}, "tok-revoke");

    await api.revokeDesktopDevice(auth, "dev-1");
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/desktop/revoke",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ device_id: "dev-1" }),
      }),
    );

    await api.revokeDesktopDevice(auth);
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/desktop/revoke",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({}),
      }),
    );
  });

  test("setDesktopRoutingMode sends POST /api/desktop/routing-mode", async () => {
    const fetchMock = vi.fn(async () =>
      ok({ ok: true, mode: "cloud", has_device: true, device_id: "dev-1" }),
    );
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);
    const auth = createMemoryAuthSession(() => {}, "tok-mode");

    const res = await api.setDesktopRoutingMode(auth, "cloud");
    expect(res).toEqual({ ok: true, mode: "cloud", has_device: true, device_id: "dev-1" });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/desktop/routing-mode",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ mode: "cloud" }),
      }),
    );
  });

  test("targeted device change includes its id, not the account default", async () => {
    const fetchMock = vi.fn(async () => ok({ ok: true, mode: "cloud", has_device: true, device_id: "dev-2" }));
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);
    await api.setDesktopRoutingMode(createMemoryAuthSession(() => {}, "tok-mode"), "cloud", "dev-2");
    expect(fetchMock).toHaveBeenCalledWith("/api/desktop/routing-mode", expect.objectContaining({
      method: "POST", body: JSON.stringify({ mode: "cloud", device_id: "dev-2" }),
    }));
  });

  test("getDesktopReleaseLatest and getClientBootstrap hit anonymous public endpoints", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === "/api/desktop/releases/latest") {
        return ok({
          version: "0.5.0",
          configured: true,
          releasePageUrl: "https://github.com/dream-star-end/openclaude/releases/latest",
          publishedAt: null,
          notes: "",
          platforms: {
            "win32-x64": {
              url: "https://cdn.example.com/Clarvy-Setup-0.5.0-x64.exe",
              fileName: "Clarvy-Setup-0.5.0-x64.exe",
              sha256: "a".repeat(64),
              size: 88_000_000,
              signed: true,
            },
          },
        });
      }
      return ok({
        protocolVersion: 1,
        minSupportedProtocol: 1,
        minClientVersion: "0.5.0",
        upgradePolicy: "none",
        deployEnv: "dogfood",
        instanceName: "Clarvy Dogfood",
        features: {},
        capabilities: {
          billingEnabled: false,
          oauthProviders: ["linuxdo"],
          nativePkceEnabled: true,
          desktopLocalModeEnabled: true,
          mobilePushEnabled: false,
        },
      });
    });
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);

    const release = await api.getDesktopReleaseLatest();
    expect(fetchMock).toHaveBeenCalledWith("/api/desktop/releases/latest", expect.objectContaining({ cache: "no-cache" }));
    expect(release.version).toBe("0.5.0");
    expect(release.platforms["win32-x64"].fileName).toBe("Clarvy-Setup-0.5.0-x64.exe");

    const boot = await api.getClientBootstrap();
    expect(boot.deployEnv).toBe("dogfood");
    expect(boot.capabilities.desktopLocalModeEnabled).toBe(true);
  });

  test("authorizeNative posts PKCE payload to /api/auth/native/authorize with Bearer header", async () => {
    const responsePayload = {
      callback_url: "http://127.0.0.1:41234/auth/callback?code=abc&state=nat_123&profile_hint=https%3A%2F%2Fclaudeai.chat",
      deep_link_url: "openclaude://auth/callback?code=abc&state=nat_123&profile_hint=https%3A%2F%2Fclaudeai.chat",
      code: "c".repeat(43),
      state: `nat_${"a".repeat(32)}`,
      profile_hint: "https://claudeai.chat",
      expires_in: 60,
    };
    const fetchMock = vi.fn(async () => ok(responsePayload));
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);
    const auth = createMemoryAuthSession(() => {}, "tok-native-auth");

    const input = {
      code_challenge: "b".repeat(43),
      code_challenge_method: "S256" as const,
      redirect_uri: "http://127.0.0.1:41234/auth/callback",
      state: `nat_${"a".repeat(32)}`,
    };
    const res = await api.authorizeNative(auth, input);
    expect(res).toEqual(responsePayload);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/auth/native/authorize",
      expect.objectContaining({
        method: "POST",
        credentials: "include",
        headers: expect.objectContaining({
          Authorization: "Bearer tok-native-auth",
          "content-type": "application/json",
        }),
        body: JSON.stringify(input),
      }),
    );
  });
});
