/**
 * api: desktop devices, local project folder bindings, release check, client bootstrap, native PKCE.
 *
 * All methods delegate through `createLazyApiDomain` to `desktopLazyImpl` so endpoint strings
 * and response normalizers stay out of the entry static closure while preserving `api.<method>`
 * identity and `AuthEpochStaleError` safety.
 */
import { createLazyApiDomain } from "./lazyDomain";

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

type DesktopLazyImpl = typeof import("./desktopLazyImpl").desktopLazyImpl;

const desktopLazyProxy = createLazyApiDomain<DesktopLazyImpl>(
  () => import("./desktopLazyImpl").then((m) => m.desktopLazyImpl),
  [
    "getDesktopDevices",
    "renameDesktopDevice",
    "revokeDesktopDevice",
    "setDesktopRoutingMode",
    "getDesktopReleaseLatest",
    "getClientBootstrap",
    "authorizeNative",
  ],
);

export const desktopApi = {
  ...desktopLazyProxy,
};
