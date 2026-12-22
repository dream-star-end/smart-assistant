import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { RawData, WebSocket } from "ws";
import { JwtError, verifyAccess, type AccessClaims } from "../../auth/jwt.js";
import { getContainerLinkHandle } from "../containerLink.js";
import { CHAT_RENEW_PATH, transferChatSocket } from "./selfhostChatIngress.js";
import { attachContainerTransport } from "../containerLinkTransport.js";
import { parseClientTelemetryFromUserAgent, type ClientTelemetryContext } from "../turnPerformance.js";
import type { ModelCheckerHandle } from "../userChatBridgeTypes.js";
import { sendErrorFrame } from "../userErrorFrames.js";
import { BRIDGE_WS_PATH, CLOSE_BRIDGE, ContainerUnreadyError } from "./constants.js";
import type {
  AgentModelResolverHandle,
  BridgeSharedState,
  EarlyMessage,
  ResolveContainerEndpoint,
} from "./types.js";
import {
  closeWsSafely,
  encode4503Reason,
  parseWsUrl,
  rejectHttp,
  sendJsonSafely,
  terminateWsSafely,
  uidFromClaims,
} from "./wireHelpers.js";

function parseSecWebSocketBearer(header: string | string[] | undefined): string {
  if (typeof header !== "string") return "";
  const parts = header.split(",").map((part) => part.trim());
  return parts.length >= 2 && parts.includes("bearer") ? (parts[parts.length - 1] ?? "") : "";
}

function extractUpgradeBearerToken(req: IncomingMessage): string {
  const fromProtocol = parseSecWebSocketBearer(req.headers["sec-websocket-protocol"]);
  if (fromProtocol) return fromProtocol;
  const auth = req.headers.authorization;
  return typeof auth === "string" ? auth.replace(/^Bearer\s+/i, "").trim() : "";
}

async function authenticateUpgrade(
  ws: WebSocket,
  req: IncomingMessage,
  shared: BridgeSharedState,
): Promise<{ claims: AccessClaims; uid: bigint } | null> {
  const token = extractUpgradeBearerToken(req);
  if (!token) {
    sendErrorFrame(ws, "UNAUTHORIZED", "missing token (bearer protocol or Authorization header)");
    closeWsSafely(ws, CLOSE_BRIDGE.POLICY, "unauthorized");
    return null;
  }
  let claims: AccessClaims;
  try {
    claims = await verifyAccess(token, shared.deps.jwtSecret);
  } catch (err) {
    if (err instanceof JwtError) {
      sendErrorFrame(ws, "UNAUTHORIZED", "invalid or expired token");
    } else {
      sendErrorFrame(ws, "ERR_INTERNAL", "auth failure");
      shared.log?.error("user-chat-bridge: verifyAccess threw", { err });
    }
    closeWsSafely(ws, CLOSE_BRIDGE.POLICY, "unauthorized");
    return null;
  }
  try {
    return { claims, uid: uidFromClaims(claims) };
  } catch (err) {
    shared.log?.error("user-chat-bridge: bad sub claim", { err });
    sendErrorFrame(ws, "UNAUTHORIZED", "bad uid in token");
    closeWsSafely(ws, CLOSE_BRIDGE.POLICY, "unauthorized");
    return null;
  }
}

async function verifyUpgradeUserStatusAndMaintenance(
  ws: WebSocket,
  uid: bigint,
  claims: Pick<AccessClaims,"role">,
  shared: BridgeSharedState,
  handoff = false,
): Promise<{ ok: true; modelCheckerHandle: ModelCheckerHandle | null } | { ok: false }> {
  if (shared.deps.pgPool) {
    try {
      const st = await shared.deps.pgPool.query<{ status: string }>(
        "SELECT status FROM users WHERE id = $1",
        [uid.toString()],
      );
      const status = st.rows[0]?.status;
      if ((handoff || status !== undefined) && status !== "active") {
        shared.log?.info("user-chat-bridge: rejected non-active user", {
          uid: uid.toString(),
          status,
        });
        sendErrorFrame(ws, "FORBIDDEN", "account is not active");
        closeWsSafely(ws, CLOSE_BRIDGE.POLICY, "account inactive");
        return { ok: false };
      }
    } catch (err) {
      if (handoff) {
        closeWsSafely(ws, CLOSE_BRIDGE.SERVER_RESTART, "server_restart");
        return { ok: false };
      }
      shared.log?.warn("user-chat-bridge: user status check failed (fail-open)", {
        uid: uid.toString(),
        err: (err as Error).message,
      });
    }
  }
  let modelCheckerHandle: ModelCheckerHandle | null = null;
  try {
    modelCheckerHandle = await shared.loadBridgeModelChecker(uid);
  } catch (err) {
    shared.log?.error("user-chat-bridge: loadAllowedModelChecker threw", {
      uid: uid.toString(),
      err,
    });
    sendErrorFrame(ws, "ERR_INTERNAL", "authorization unavailable");
    closeWsSafely(ws, CLOSE_BRIDGE.INTERNAL, "authorization unavailable");
    return { ok: false };
  }
  if (claims.role !== "admin" && (await shared.adapters.isInMaintenance())) {
    shared.log?.info("user-chat-bridge: maintenance block", { uid: uid.toString() });
    sendErrorFrame(ws, "MAINTENANCE", "服务正在维护中,请稍后再试");
    closeWsSafely(
      ws,
      CLOSE_BRIDGE.MAINTENANCE,
      JSON.stringify({ retryAfterSec: 60, reason: "maintenance" }),
    );
    return { ok: false };
  }
  return { ok: true, modelCheckerHandle };
}

async function resolveUpgradeEndpointAndAgentResolver(
  ws: WebSocket,
  uid: bigint,
  shared: BridgeSharedState,
  surface: "desktop" | "web",
  target?: { deviceId: string; role: string },
): Promise<{
  endpoint: Awaited<ReturnType<ResolveContainerEndpoint>>;
  agentModelResolverHandle: AgentModelResolverHandle | null;
} | null> {
  let endpoint: Awaited<ReturnType<ResolveContainerEndpoint>>;
  try {
    endpoint = await shared.deps.resolveContainerEndpoint(uid, surface, target);
    if (target && endpoint.desktop?.deviceId !== target.deviceId) {
      endpoint.tunnel?.nodeAgent.psk?.fill(0);
      throw new ContainerUnreadyError(5, "desktop_offline");
    }
  } catch (err) {
    if (err instanceof ContainerUnreadyError) {
      shared.log?.info("user-chat-bridge: container not ready", {
        uid: uid.toString(),
        reason: err.reason,
        retryAfterSec: err.retryAfterSec,
      });
      closeWsSafely(
        ws,
        CLOSE_BRIDGE.CONTAINER_UNREADY,
        encode4503Reason(err.retryAfterSec, err.reason),
      );
      return null;
    }
    shared.log?.error("user-chat-bridge: resolveContainerEndpoint threw", {
      uid: uid.toString(),
      err,
    });
    sendErrorFrame(ws, "ERR_INTERNAL", "agent unavailable");
    closeWsSafely(ws, CLOSE_BRIDGE.INTERNAL, "agent unavailable");
    return null;
  }
  try {
    const agentModelResolverHandle = await shared.loadBridgeAgentModelResolver(
      uid,
      endpoint.bundleRev,
    );
    return { endpoint, agentModelResolverHandle };
  } catch (err) {
    shared.log?.error("user-chat-bridge: loadAgentModelResolver threw", {
      uid: uid.toString(),
      bundleRev: endpoint.bundleRev ?? null,
      err,
    });
    sendErrorFrame(ws, "ERR_INTERNAL", "authorization unavailable");
    closeWsSafely(ws, CLOSE_BRIDGE.INTERNAL, "authorization unavailable");
    return null;
  }
}

async function runUpgradePipeline(
  ws: WebSocket,
  req: IncomingMessage,
  shared: BridgeSharedState,
  pendingMessages: EarlyMessage[],
  earlyState: { closed: { code: number; reason: Buffer } | null },
  detachEarlyHandlers: () => void,
  connId: string,
  clientTelemetry: ClientTelemetryContext,
): Promise<void> {
  const auth = await authenticateUpgrade(ws, req, shared);
  if (!auth) return;
  // The marker selects the resolver, never an identity or device. The user,
  // routing preference, feature flags and tunnel still come from the server.
  const params = parseWsUrl(req)?.searchParams;
  const surfaces = params?.getAll("surface");
  const pins = params?.getAll("device") ?? [];
  const deviceId = pins[0];
  if (pins.length && (pins.length !== 1 || surfaces?.length ||
      !deviceId || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(deviceId))) {
    closeWsSafely(ws, CLOSE_BRIDGE.CONTAINER_UNREADY, encode4503Reason(5, "desktop_offline"));
    return;
  }
  // The native main process adds this ephemeral capability only on the pinned
  // product socket. Never put it in URLs, telemetry, frames or retained claims.
  const localProof = req.headers["x-clarvy-local-proof"];
  const proofHash = typeof localProof === "string" && /^[a-f0-9]{64}$/.test(localProof)
    ? createHash("sha256").update(localProof).digest("hex") : undefined;
  const desktop = surfaces?.length === 1 && surfaces[0] === "desktop";
  return attachAuthenticatedPeer(ws, shared, auth.uid, auth.claims, pendingMessages, earlyState,
    detachEarlyHandlers, connId, clientTelemetry, desktop || deviceId ? "desktop" : "browser",
    auth.uid === 3n && auth.claims.role === "admin" && shared.deps.chatIngress
      ? req.url === "/ws/user-chat-bridge?via=chat-v1" ? shared.deps.chatIngress.slot
        : req.url === "/ws/user-chat-bridge" ? "offer" : undefined
      : undefined, deviceId, proofHash);
}

function sendFrontendBuildFrame(ws: WebSocket, shared: BridgeSharedState): void {
  try {
    const feBuild = shared.deps.getFrontendBuildId?.();
    if (feBuild) sendJsonSafely(ws, { type: "sys.frontend_build", build: feBuild });
  } catch (err) {
    void err;
  }
}

function browserReattach(
  ws: WebSocket, shared: BridgeSharedState, uid: bigint,
  role: AccessClaims["role"], telemetry: ClientTelemetryContext, previousContainerId: number,
): import("./imagePeer.js").ReattachBrowser {
  return (messages, closed, detach) =>
    attachAuthenticatedPeer(ws, shared, uid, { role }, messages, closed, detach,
      randomUUID(), telemetry, { previousContainerId });
}

// Internal transports must establish a live binding before calling. Browser
// upgrades always enter above through authenticateUpgrade; no wire shortcut.
export async function attachAuthenticatedPeer(
  ws: WebSocket,
  shared: BridgeSharedState,
  uid: bigint,
  claims: Pick<AccessClaims,"role">,
  pendingMessages: EarlyMessage[],
  earlyState: { closed: { code: number; reason: Buffer } | null },
  detachEarlyHandlers: () => void,
  connId: string,
  clientTelemetry: ClientTelemetryContext,
  source?: "browser" | "desktop" | { previousContainerId: number },
  ingressSlot?: "A" | "B" | "offer",
  deviceId?: string,
  proofHash?: string,
): Promise<void> {
  const handoff = typeof source === "object";
  if (handoff && (shared.shuttingDown || ws.readyState !== 1)) {
    closeWsSafely(ws, CLOSE_BRIDGE.SERVER_RESTART, "server_restart");
    return;
  }
  const gate = await verifyUpgradeUserStatusAndMaintenance(ws, uid, claims, shared,
    handoff || ingressSlot === "A" || ingressSlot === "B");
  if (!gate.ok) return;
  const resolved = await resolveUpgradeEndpointAndAgentResolver(ws, uid, shared, source === "desktop" ? "desktop" : "web",
    deviceId ? { deviceId, role: claims.role } : undefined);
  if (!resolved) return;
  const { endpoint, agentModelResolverHandle } = resolved;
  // A workspace change or an ambiguous old-generation lookup must never
  // redirect held user input. Let the client reconnect through normal auth.
  if (handoff && (!endpoint.containerId || endpoint.containerId === source.previousContainerId
      || endpoint.tunnel || endpoint.desktop || earlyState.closed || shared.shuttingDown || ws.readyState !== 1)) {
    endpoint.tunnel?.nodeAgent.psk?.fill(0);
    closeWsSafely(ws, CLOSE_BRIDGE.SERVER_RESTART, "server_restart");
    return;
  }
  const connectAbort = new AbortController();
  let containerWs: WebSocket;
  try {
    containerWs = await attachContainerTransport({
      proofHash,
      uid,
      endpoint,
      links: shared.links,
      deps: shared.deps,
      maxFrameBytes: shared.config.maxFrameBytes,
      signal: connectAbort.signal,
      connId,
    });
  } catch (err) {
    shared.log?.error("user-chat-bridge: container socket factory failed", {
      uid: uid.toString(),
      tunnel: !!endpoint.tunnel,
      hostId: endpoint.tunnel?.hostId,
      err,
    });
    sendErrorFrame(ws, "ERR_CONTAINER", "cannot connect");
    closeWsSafely(ws, CLOSE_BRIDGE.INTERNAL, "agent unavailable");
    return;
  }
  const onEarlyContainerWsError = (err: Error): void => {
    shared.log?.warn("user-chat-bridge: container ws error during connect", {
      uid: uid.toString(),
      tunnel: !!endpoint.tunnel,
      host: endpoint.host,
      port: endpoint.port,
      err: String((err as { message?: string })?.message ?? err),
    });
  };
  containerWs.on("error", onEarlyContainerWsError);
  detachEarlyHandlers();
  if (earlyState.closed !== null || (handoff && (shared.shuttingDown || ws.readyState !== 1))) {
    if (shared.shuttingDown) closeWsSafely(ws, CLOSE_BRIDGE.SERVER_RESTART, "server_restart");
    shared.log?.info("user-chat-bridge: client closed during ensure", { uid: uid.toString() });
    terminateWsSafely(containerWs);
    try {
      connectAbort.abort();
    } catch (err) {
      void err;
    }
    return;
  }
  containerWs.off("error", onEarlyContainerWsError);
  // Positive acknowledgement before accepting any scoped chat from the new UI.
  // An older gateway that ignores the query string cannot produce this frame.
  if (deviceId) {
    sendJsonSafely(ws, { type: "sys.desktop_bound", deviceId });
    sendFrontendBuildFrame(ws, shared);
  }
  shared.startBridge({
    userWs: ws,
    uid,
    endpoint: handoff ? { ...endpoint, coldStart: false } : endpoint,
    ...(source && shared.deps.imageHandoffEnabled && endpoint.containerId && !endpoint.tunnel && !endpoint.desktop
      ? { reattachBrowser: browserReattach(ws, shared, uid, claims.role, clientTelemetry, endpoint.containerId) } : {}),
    earlyMessages: pendingMessages,
    containerId: endpoint.containerId,
    containerWs,
    connectAbort,
    modelCheckerHandle: gate.modelCheckerHandle,
    agentModelResolverHandle,
    connId,
    userRole: claims.role === "admin" ? "admin" : "user",
    originAuthzReady: true,
    clientTelemetry,
  });
  getContainerLinkHandle(containerWs)?.activate();
  if (ingressSlot && !shared.shuttingDown && ws.readyState === 1) {
    sendJsonSafely(ws, ingressSlot === "offer"
      ? { type: "sys.chat_offer", version: 1 }
      : { type: "sys.chat_attached", slot: ingressSlot });
  }
}

export function createHandleUpgrade(
  shared: BridgeSharedState,
): (req: IncomingMessage, socket: Duplex, head: Buffer) => boolean {
  return function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const url = parseWsUrl(req);
    if (!url) {
      rejectHttp(
        socket,
        400,
        JSON.stringify({ error: { code: "BAD_URL", message: "cannot parse URL" } }),
      );
      return true;
    }
    const ingress = shared.deps.chatIngress;
    if (url.pathname === CHAT_RENEW_PATH) {
      // Proof of renewal only. Even malformed, expired or unclaimed requests
      // must never enter the chat pipeline or replace a session.
      socket.pause();
      if (!ingress || shared.shuttingDown) socket.destroy();
      else void transferChatSocket(ingress, req, socket, head, shared.deps.jwtSecret)
        .then(transferred => { if (!transferred) socket.destroy(); })
        .catch(() => socket.destroy());
      return true;
    }
    if (url.pathname !== BRIDGE_WS_PATH) return false;
    const deferFrontendBuild = url.searchParams.has("device");
    const direct = () => shared.wss.handleUpgrade(req, socket, head, (ws) => {
      if (!deferFrontendBuild) sendFrontendBuildFrame(ws, shared);
      const pendingMessages: EarlyMessage[] = [];
      const earlyState: { closed: { code: number; reason: Buffer } | null } = { closed: null };
      const onEarlyMessage = (data: RawData, isBinary: boolean): void => {
        pendingMessages.push({ data, isBinary, receivedAtMs: Date.now() });
      };
      const onEarlyClose = (code: number, reason: Buffer): void => {
        earlyState.closed = { code, reason };
      };
      ws.on("message", onEarlyMessage);
      ws.on("close", onEarlyClose);
      ws.on("error", (err) => {
        shared.log?.warn("user-chat-bridge: early user ws error", { err });
      });
      const detachEarlyHandlers = (): void => {
        ws.off("message", onEarlyMessage);
        ws.off("close", onEarlyClose);
      };
      const connId = randomUUID();
      const clientTelemetry = parseClientTelemetryFromUserAgent(req.headers["user-agent"]);
      void runUpgradePipeline(
        ws,
        req,
        shared,
        pendingMessages,
        earlyState,
        detachEarlyHandlers,
        connId,
        clientTelemetry,
      ).catch((err: unknown) => {
        shared.log?.error("user-chat-bridge: upgrade pipeline threw", { err });
        closeWsSafely(ws, CLOSE_BRIDGE.INTERNAL, "internal error");
      });
    });
    if (!ingress || req.url !== "/ws/user-chat-bridge?ingress=1") {
      direct();
      return true;
    }
    socket.pause();
    const fallback = () => {
      if (socket.destroyed) return;
      if (shared.shuttingDown) return socket.destroy();
      direct();
      socket.resume();
    };
    void transferChatSocket(ingress, req, socket, head, shared.deps.jwtSecret)
      .then(transferred => { if (!transferred) fallback(); }, fallback)
      .catch(() => socket.destroy());
    return true;
  };
}
