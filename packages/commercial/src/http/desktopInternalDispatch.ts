/**
 * 18445 pathname whitelist (design v2 §6.3). Unlisted → 404.
 * Non-CCB relay prefixes are 404 on this TLS face; ENGINE_NOT_ENABLED 403 is
 * reserved for the user-turn admission gate (W-01).
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import {
  DELEGATE_REMOTE_LANE_ENSURE_PATH,
  DELEGATE_REMOTE_LANE_RELEASE_PATH,
  MODEL_CATALOG_EPOCH_PATH,
  MODEL_CATALOG_PATH,
  PLATFORM_PROMPT_SLOTS_PATH,
  SERVER_AUTHORED_PATH,
  TURN_LEASE_RENEW_PATH,
  TURN_TAPE_STATE_PATH,
} from "@openclaude/protocol";
import { MARKETPLACE_SYNC_PATH } from "./internalMarketplaceSync.js";
import { HttpError, sendJson } from "./util.js";

export const DESKTOP_ENGINE_NOT_ENABLED = "ENGINE_NOT_ENABLED";

export const DESKTOP_TOKEN_MINT_PATH = "/api/desktop/token";
export const DESKTOP_TOKEN_REFRESH_PATH = "/api/desktop/token/refresh";
export const DESKTOP_RUNTIME_MANIFEST_PATH = "/api/desktop/runtime-manifest";
export const DESKTOP_REMOTE_RELAY_LANES_PREFIX = "/internal/v3/remote-relay/lanes/";

/**
 * Exact allowlist of per-lane `relay.sock` POST routes (verified against
 * `packages/gateway/src/remotePool/relay.ts`: `serveHttp` + `handleControl`).
 */
export const DESKTOP_REMOTE_RELAY_ALLOWED_POST_PATHS = Object.freeze([
  "admit",
  "command",
  "poll",
  "stream",
  "baseline",
  "tool/next",
  "tool/result",
  "tool/ack",
  "tool/stopped",
  "renew",
  "abandon",
  "recycle",
  "stop",
] as const);

export type DesktopRemoteRelayPostPath = (typeof DESKTOP_REMOTE_RELAY_ALLOWED_POST_PATHS)[number];

const DESKTOP_REMOTE_RELAY_ALLOWED_POST_SET: ReadonlySet<string> = new Set(
  DESKTOP_REMOTE_RELAY_ALLOWED_POST_PATHS,
);

const LANE_OPERATION_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type DesktopRemoteRelayRoute =
  | { readonly kind: "remoteRelayBinding"; readonly operationId: string }
  | {
      readonly kind: "remoteRelayRpc";
      readonly operationId: string;
      readonly subPath: DesktopRemoteRelayPostPath;
    };

export function parseDesktopRemoteRelayPath(
  method: string,
  pathname: string,
): DesktopRemoteRelayRoute | null {
  if (!pathname.startsWith(DESKTOP_REMOTE_RELAY_LANES_PREFIX)) return null;
  const rest = pathname.slice(DESKTOP_REMOTE_RELAY_LANES_PREFIX.length);
  const slashIdx = rest.indexOf("/");
  if (slashIdx <= 0) return null;
  const operationId = rest.slice(0, slashIdx);
  if (!LANE_OPERATION_UUID_RE.test(operationId)) return null;
  const subPath = rest.slice(slashIdx + 1);
  if (!subPath || subPath.includes("..") || subPath.includes("\\")) return null;
  const m = method.toUpperCase();
  if (m === "GET" && subPath === "binding") {
    return { kind: "remoteRelayBinding", operationId: operationId.toLowerCase() };
  }
  if (m === "POST" && DESKTOP_REMOTE_RELAY_ALLOWED_POST_SET.has(subPath)) {
    return {
      kind: "remoteRelayRpc",
      operationId: operationId.toLowerCase(),
      subPath: subPath as DesktopRemoteRelayPostPath,
    };
  }
  return null;
}

export const DESKTOP_ALLOWED_PATHS = {
  messages: { method: "POST", path: "/v1/messages" },
  serverAuthored: { method: "POST", path: SERVER_AUTHORED_PATH },
  turnTape: { method: "GET", path: TURN_TAPE_STATE_PATH },
  turnLease: { method: "POST", path: TURN_LEASE_RENEW_PATH },
  catalog: { method: "GET", path: MODEL_CATALOG_PATH },
  catalogEpoch: { method: "GET", path: MODEL_CATALOG_EPOCH_PATH },
  marketplaceSync: { method: "GET", path: MARKETPLACE_SYNC_PATH },
  platformPromptSlots: { method: "GET", path: PLATFORM_PROMPT_SLOTS_PATH },
  delegateRemoteLaneEnsure: { method: "POST", path: DELEGATE_REMOTE_LANE_ENSURE_PATH },
  delegateRemoteLaneRelease: { method: "POST", path: DELEGATE_REMOTE_LANE_RELEASE_PATH },
  tokenMint: { method: "POST", path: DESKTOP_TOKEN_MINT_PATH },
  tokenRefresh: { method: "POST", path: DESKTOP_TOKEN_REFRESH_PATH },
  runtimeManifest: { method: "GET", path: DESKTOP_RUNTIME_MANIFEST_PATH },
  remoteRelayBinding: {
    method: "GET",
    path: `${DESKTOP_REMOTE_RELAY_LANES_PREFIX}:operationId/binding`,
  },
  remoteRelayRpc: {
    method: "POST",
    path: `${DESKTOP_REMOTE_RELAY_LANES_PREFIX}:operationId/<allowlisted>`,
  },
} as const;

export type DesktopDispatchTarget =
  | "messages"
  | "serverAuthored"
  | "turnTape"
  | "turnLease"
  | "catalog"
  | "catalogEpoch"
  | "marketplaceSync"
  | "platformPromptSlots"
  | "delegateRemoteLaneEnsure"
  | "delegateRemoteLaneRelease"
  | "tokenMint"
  | "tokenRefresh"
  | "runtimeManifest"
  | "remoteRelayBinding"
  | "remoteRelayRpc";

export function classifyDesktopPath(method: string, pathname: string): DesktopDispatchTarget | "engine_disabled" | "not_found" {
  const m = method.toUpperCase();
  if (m === "POST" && pathname === "/v1/messages") return "messages";
  if (m === "POST" && pathname === SERVER_AUTHORED_PATH) return "serverAuthored";
  if (m === "GET" && pathname === TURN_TAPE_STATE_PATH) return "turnTape";
  if (m === "POST" && pathname === TURN_LEASE_RENEW_PATH) return "turnLease";
  if (m === "GET" && pathname === MODEL_CATALOG_PATH) return "catalog";
  if (m === "GET" && pathname === MODEL_CATALOG_EPOCH_PATH) return "catalogEpoch";
  if (m === "GET" && pathname === MARKETPLACE_SYNC_PATH) return "marketplaceSync";
  if (m === "GET" && pathname === PLATFORM_PROMPT_SLOTS_PATH) return "platformPromptSlots";
  if (m === "POST" && pathname === DELEGATE_REMOTE_LANE_ENSURE_PATH) return "delegateRemoteLaneEnsure";
  if (m === "POST" && pathname === DELEGATE_REMOTE_LANE_RELEASE_PATH) return "delegateRemoteLaneRelease";
  if (m === "POST" && pathname === DESKTOP_TOKEN_MINT_PATH) return "tokenMint";
  if (m === "POST" && pathname === DESKTOP_TOKEN_REFRESH_PATH) return "tokenRefresh";
  if (m === "GET" && pathname === DESKTOP_RUNTIME_MANIFEST_PATH) return "runtimeManifest";
  const remoteRelay = parseDesktopRemoteRelayPath(m, pathname);
  if (remoteRelay) return remoteRelay.kind;
  return "not_found";
}

export function sendDesktopEngineDisabled(res: ServerResponse): void {
  sendJson(res, 403, { error: { code: DESKTOP_ENGINE_NOT_ENABLED, message: "engine not enabled on desktop" } });
}

export function sendDesktopNotFound(res: ServerResponse): void {
  sendJson(res, 404, { error: { code: "NOT_FOUND", message: "not found" } });
}

export function assertDesktopWhitelisted(method: string, pathname: string): DesktopDispatchTarget {
  const c = classifyDesktopPath(method, pathname);
  if (c === "engine_disabled") throw new HttpError(403, DESKTOP_ENGINE_NOT_ENABLED, "engine not enabled on desktop");
  if (c === "not_found") throw new HttpError(404, "NOT_FOUND", "not found");
  return c;
}

export function pathnameOf(req: IncomingMessage): string {
  try {
    return new URL(req.url ?? "/", "http://desktop.invalid").pathname;
  } catch {
    return "/";
  }
}

/** Token mint/refresh belong on master 18445 (same process as register). Egress 404s them. */
export function desktopTokenAction(role: "master" | "egress", kind: DesktopDispatchTarget | "engine_disabled" | "not_found"): "handle" | "not_found" {
  if (kind !== "tokenMint" && kind !== "tokenRefresh") return "not_found";
  return role === "egress" ? "not_found" : "handle";
}

/** Runtime manifest is master 18445 only. Egress 404s it. Public 443 uses the commercial router JWT path. */
export function desktopRuntimeManifestAction(role: "master" | "egress", kind: DesktopDispatchTarget | "engine_disabled" | "not_found"): "handle" | "not_found" {
  if (kind !== "runtimeManifest") return "not_found";
  return role === "egress" ? "not_found" : "handle";
}

/** Remote-relay lane binding & RPC/SSE proxy are master 18445 only. Egress 18446 strictly 404s them. */
export function desktopRemoteRelayAction(
  role: "master" | "egress",
  kind: DesktopDispatchTarget | "engine_disabled" | "not_found",
): "handle" | "not_found" {
  if (kind !== "remoteRelayBinding" && kind !== "remoteRelayRpc") return "not_found";
  return role === "egress" ? "not_found" : "handle";
}

/**
 * Marketplace sync (identityCompat), platform prompt slots, and delegate remote-lane control
 * are master 18445 only. Egress 18446 strictly 404s them.
 */
export function desktopMasterInternalAction(
  role: "master" | "egress",
  kind: DesktopDispatchTarget | "engine_disabled" | "not_found",
): "handle" | "not_found" {
  if (
    kind !== "marketplaceSync" &&
    kind !== "platformPromptSlots" &&
    kind !== "delegateRemoteLaneEnsure" &&
    kind !== "delegateRemoteLaneRelease"
  ) {
    return "not_found";
  }
  return role === "egress" ? "not_found" : "handle";
}
