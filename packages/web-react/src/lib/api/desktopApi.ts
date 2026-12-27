import type { AuthSession } from "../types";
import { bearerHeaders, callWithRefresh, fetchWithExecutionGuard, jsonOrThrow } from "./http";

export type DesktopRoutingMode = "desktop" | "cloud";

/** A project bound to a local folder on one desktop device (reported by the desktop app). */
export interface DesktopProjectRoot {
  project_id: string;
  folder_name: string;
  path: string;
}

export interface DesktopDeviceSummary {
  id: string;
  public_name: string;
  platform: string;
  online: boolean;
  local_only?: boolean;
  routing_mode: DesktopRoutingMode;
  cert_expires_at: string | null;
  last_enrolled_at: string | null;
  last_seen_at: string | null;
  project_roots: DesktopProjectRoot[];
}

export interface NativeLocalView {
  version: 1;
  account: string;
  state: "starting" | "ready" | "failed" | "paused" | "folder" | "revoked" | "limit" | "unavailable";
  device_id: string | null;
}

export interface DesktopDevicesResponse {
  native_local?: NativeLocalView;
  local_mode_available: boolean;
  device_limit?: number;
  kill_switch: boolean;
  active_routing_mode: DesktopRoutingMode;
  devices: DesktopDeviceSummary[];
}

export interface DesktopRevokeResponse {
  revoked: boolean;
  device_id?: string | null;
}

export interface DesktopRoutingModeResponse {
  ok: boolean;
  mode: DesktopRoutingMode;
  has_device: boolean;
  device_id?: string | null;
}

export interface DesktopReleasePlatformAsset {
  url: string | null;
  fileName: string;
  sha256: string | null;
  size: number | null;
  signed: boolean;
}

export interface DesktopReleaseLatest {
  edition?: "personal" | "commercial";
  installOrigin?: string | null;
  downloadOrigin?: string;
  version: string;
  configured: boolean;
  releasePageUrl: string;
  publishedAt: string | null;
  notes: string;
  platforms: {
    "win32-x64": DesktopReleasePlatformAsset;
    "darwin-arm64"?: DesktopReleasePlatformAsset;
    "darwin-x64"?: DesktopReleasePlatformAsset;
  };
}

export interface NativeAuthorizeRequest {
  code_challenge: string;
  code_challenge_method: "S256";
  redirect_uri: string;
  state: string;
}

export interface NativeAuthorizeResponse {
  callback_url: string;
  deep_link_url: string;
  code: string;
  state: string;
  profile_hint: string;
  expires_in: number;
}

export interface ClientBootstrapResponse {
  protocolVersion: number;
  minSupportedProtocol: number;
  minClientVersion: string;
  upgradePolicy: "none" | "recommended" | "required";
  deployEnv: string;
  instanceName: string;
  features: Record<string, unknown>;
  capabilities: {
    billingEnabled: boolean;
    oauthProviders: string[];
    nativePkceEnabled: boolean;
    desktopLocalModeEnabled: boolean;
    mobilePushEnabled: boolean;
  };
  desktop?: {
    registerOrigin: string;
    egressOrigin: string;
    spkiPin: string;
    deviceCaPem: string;
    keyringFp: string;
  };
}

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

export const desktopApi = {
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
        ? { device_limit: b.device_limit } : {}),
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
