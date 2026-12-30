/**
 * Non-first-screen desktop device / release / bootstrap / native PKCE REST implementations.
 * Loaded on demand via `desktopApi` lazy proxies so device normalization and desktop
 * endpoints stay out of the first-screen static closure.
 */
import type { AuthSession } from "../types";
import type {
  ClientBootstrapResponse,
  DesktopDeviceSummary,
  DesktopDevicesResponse,
  DesktopProjectRoot,
  DesktopReleaseLatest,
  DesktopRevokeResponse,
  DesktopRoutingMode,
  DesktopRoutingModeResponse,
  NativeAuthorizeRequest,
  NativeAuthorizeResponse,
} from "./desktopApi";
import { bearerHeaders, callWithRefresh, fetchWithExecutionGuard, jsonOrThrow } from "./http";

function normalizeRoutingMode(mode: unknown): DesktopRoutingMode {
  return mode === "desktop" ? "desktop" : "cloud";
}

function normalizeProjectRoots(raw: unknown): DesktopProjectRoot[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item: unknown) => {
    if (!item || typeof item !== "object") return [];
    const { project_id, folder_name, path } = item as Record<string, unknown>;
    return typeof project_id === "string" && typeof folder_name === "string" && typeof path === "string"
      ? [{ project_id, folder_name, path }]
      : [];
  });
}

function normalizeDeviceSummary(raw: Partial<DesktopDeviceSummary>): DesktopDeviceSummary {
  return {
    id: typeof raw.id === "string" ? raw.id : "",
    public_name: typeof raw.public_name === "string" ? raw.public_name : "",
    platform: typeof raw.platform === "string" ? raw.platform : "windows",
    online: raw.online === true,
    ...(raw.local_only === true ? { local_only: true } : {}),
    routing_mode: normalizeRoutingMode(raw.routing_mode),
    cert_expires_at: typeof raw.cert_expires_at === "string" ? raw.cert_expires_at : null,
    last_enrolled_at: typeof raw.last_enrolled_at === "string" ? raw.last_enrolled_at : null,
    last_seen_at: typeof raw.last_seen_at === "string" ? raw.last_seen_at : null,
    project_roots: normalizeProjectRoots(raw.project_roots),
  };
}

export const desktopLazyImpl = {
  getDesktopDevices: (a: AuthSession): Promise<DesktopDevicesResponse> =>
    jsonOrThrow<Partial<DesktopDevicesResponse>>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard("/api/desktop/devices", {
          credentials: "include",
          headers: bearerHeaders(t),
        }),
      ),
    ).then((b) => ({
      ...(b.native_local?.version === 1 ? { native_local: b.native_local } : {}),
      local_mode_available: b.local_mode_available === true,
      ...(typeof b.device_limit === "number" && Number.isSafeInteger(b.device_limit) && b.device_limit > 0
        ? { device_limit: b.device_limit }
        : {}),
      kill_switch: b.kill_switch === true,
      active_routing_mode: normalizeRoutingMode(b.active_routing_mode),
      devices: Array.isArray(b.devices) ? b.devices.map(normalizeDeviceSummary) : [],
    })),

  renameDesktopDevice: (a: AuthSession, deviceId: string, publicName: string) =>
    jsonOrThrow<{ device_id: string; public_name: string }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard("/api/desktop/rename", {
          method: "POST",
          credentials: "include",
          headers: bearerHeaders(t, true),
          body: JSON.stringify({ device_id: deviceId, public_name: publicName }),
        }),
      ),
    ),

  revokeDesktopDevice: (
    a: AuthSession,
    deviceId?: string,
  ): Promise<DesktopRevokeResponse> =>
    jsonOrThrow<DesktopRevokeResponse>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard("/api/desktop/revoke", {
          method: "POST",
          credentials: "include",
          headers: bearerHeaders(t, true),
          body: JSON.stringify(deviceId ? { device_id: deviceId } : {}),
        }),
      ),
    ),

  setDesktopRoutingMode: (
    a: AuthSession,
    mode: DesktopRoutingMode,
    deviceId?: string,
  ): Promise<DesktopRoutingModeResponse> =>
    jsonOrThrow<DesktopRoutingModeResponse>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard("/api/desktop/routing-mode", {
          method: "POST",
          credentials: "include",
          headers: bearerHeaders(t, true),
          body: JSON.stringify({ mode, ...(deviceId ? { device_id: deviceId } : {}) }),
        }),
      ),
    ).then((b) => ({
      ok: b.ok !== false,
      mode: normalizeRoutingMode(b.mode),
      has_device: b.has_device === true,
      ...(b.device_id !== undefined ? { device_id: b.device_id } : {}),
    })),

  getDesktopReleaseLatest: (): Promise<DesktopReleaseLatest> =>
    jsonOrThrow<DesktopReleaseLatest>(
      fetchWithExecutionGuard("/api/desktop/releases/latest", {
        // useDesktopRelease already caches successful requests. A user retry
        // must revalidate instead of replaying a cached, unconfigured manifest.
        cache: "no-cache",
        headers: { Accept: "application/json" },
      }),
    ),

  getClientBootstrap: (): Promise<ClientBootstrapResponse> =>
    jsonOrThrow<ClientBootstrapResponse>(
      fetchWithExecutionGuard("/api/client/bootstrap", {
        headers: { Accept: "application/json" },
      }),
    ),

  authorizeNative: (
    a: AuthSession,
    input: NativeAuthorizeRequest,
  ): Promise<NativeAuthorizeResponse> =>
    jsonOrThrow<NativeAuthorizeResponse>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard("/api/auth/native/authorize", {
          method: "POST",
          credentials: "include",
          headers: bearerHeaders(t, true),
          body: JSON.stringify(input),
        }),
      ),
    ),
};
