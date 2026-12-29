import { withUserError } from "@openclaude/protocol";
import { WebSocket } from "ws";
import type { Logger } from "../../logging/logger.js";
import type { BridgeSharedState } from "./types.js";

function sessionFanoutKey(userId: string, sessionId: string): string {
  return `${userId}\0${sessionId}`;
}

export function registerUserWsSession(
  shared: BridgeSharedState,
  ws: WebSocket,
  userId: string,
  sessionId: string,
): void {
  if (sessionId.length < 1 || sessionId.length > 512) return;
  const key = sessionFanoutKey(userId, sessionId);
  let subscribers = shared.sessionToUserWs.get(key);
  if (!subscribers) {
    subscribers = new Set();
    shared.sessionToUserWs.set(key, subscribers);
  }
  subscribers.add(ws);
  let owned = shared.userWsToSessionKeys.get(ws);
  if (!owned) {
    owned = new Set();
    shared.userWsToSessionKeys.set(ws, owned);
  }
  owned.add(key);
}

export function unregisterUserWsSessions(shared: BridgeSharedState, ws: WebSocket): void {
  const owned = shared.userWsToSessionKeys.get(ws);
  if (!owned) return;
  shared.userWsToSessionKeys.delete(ws);
  for (const key of owned) {
    const subscribers = shared.sessionToUserWs.get(key);
    if (!subscribers) continue;
    subscribers.delete(ws);
    if (subscribers.size === 0) shared.sessionToUserWs.delete(key);
  }
}

export function openUserWsForSession(
  shared: BridgeSharedState,
  userId: string,
  sessionId: string | null,
): WebSocket[] {
  if (sessionId === null || sessionId.length < 1) return [];
  const subscribers = shared.sessionToUserWs.get(sessionFanoutKey(userId, sessionId));
  if (!subscribers || subscribers.size === 0) return [];
  const open: WebSocket[] = [];
  for (const candidate of subscribers) {
    if (candidate.readyState === WebSocket.OPEN) open.push(candidate);
  }
  return open;
}

function sendTextToSockets(
  sockets: Iterable<WebSocket>,
  text: string,
  log: Logger | undefined,
  label: string,
  meta: Record<string, unknown>,
): number {
  let sent = 0;
  for (const ws of sockets) {
    if (ws.readyState !== WebSocket.OPEN) continue;
    try {
      ws.send(text, { binary: false }, (err) => {
        if (err) log?.warn(`user-chat-bridge: ${label} send error`, { ...meta, err });
      });
      sent += 1;
    } catch (err) {
      log?.warn(`user-chat-bridge: ${label} send threw`, { ...meta, err });
    }
  }
  return sent;
}

export function broadcastToUser(
  shared: BridgeSharedState,
  uid: bigint,
  payload: unknown,
): number {
  const uidStr = uid.toString();
  const set = shared.uidToUserWs.get(uidStr);
  if ((payload as { type?: string } | null)?.type === "outbound.cost_charged") {
    shared.log?.info("user-chat-bridge: cost_charged broadcast", {
      uid: uidStr,
      recipients: set ? set.size : 0,
      registeredUids: shared.uidToUserWs.size,
    });
  }
  if (!set || set.size === 0) return 0;
  let text: string;
  try {
    text = JSON.stringify(withUserError(payload));
  } catch (err) {
    shared.log?.warn("user-chat-bridge: broadcastToUser stringify failed", { uid: uidStr, err });
    return 0;
  }
  return sendTextToSockets(set, text, shared.log, "broadcastToUser", { uid: uidStr });
}

export function syncGoalToContainers(
  shared: BridgeSharedState,
  uid: bigint,
  goal: unknown,
): number {
  const uidStr = uid.toString();
  const set = shared.uidToContainerWs.get(uidStr);
  if (!set || set.size === 0) return 0;
  let text: string;
  try {
    text = JSON.stringify({ type: "inbound.goal_sync", goal });
  } catch (err) {
    shared.log?.warn("user-chat-bridge: syncGoalToContainers stringify failed", { uid: uidStr, err });
    return 0;
  }
  return sendTextToSockets(set, text, shared.log, "syncGoalToContainers", { uid: uidStr });
}

export function broadcastAll(shared: BridgeSharedState, payload: unknown): number {
  let text: string;
  try {
    text = JSON.stringify(payload);
  } catch (err) {
    shared.log?.warn("user-chat-bridge: broadcastAll stringify failed", { err });
    return 0;
  }
  let sent = 0;
  for (const set of shared.uidToUserWs.values()) {
    sent += sendTextToSockets(set, text, shared.log, "broadcastAll", {});
  }
  return sent;
}

export function broadcastToUsers(
  shared: BridgeSharedState,
  uids: string[],
  payload: unknown,
): number {
  let text: string;
  try {
    text = JSON.stringify(payload);
  } catch (err) {
    shared.log?.warn("user-chat-bridge: broadcastToUsers stringify failed", { err });
    return 0;
  }
  let sent = 0;
  for (const uid of uids) {
    const set = shared.uidToUserWs.get(uid);
    if (!set || set.size === 0) continue;
    sent += sendTextToSockets(set, text, shared.log, "broadcastToUsers", { uid });
  }
  return sent;
}

export function onlineUserSubset(shared: BridgeSharedState, uids: string[]): string[] {
  const out: string[] = [];
  for (const uid of new Set(uids)) {
    const set = shared.uidToUserWs.get(uid);
    if (set && [...set].some((ws) => ws.readyState === WebSocket.OPEN)) out.push(uid);
  }
  return out;
}

function readFrontendBuild(shared: BridgeSharedState): string | null {
  try {
    return shared.deps.getFrontendBuildId?.() ?? null;
  } catch (err) {
    // A missing build normally returns null. Keep unexpected probe errors
    // observable without warning on every best-effort timer tick.
    shared.log?.debug("user-chat-bridge: frontend build probe failed", { err });
    return shared.announcedFrontendBuild;
  }
}

export function startFrontendBuildReannounceTimer(
  shared: BridgeSharedState,
): NodeJS.Timeout | null {
  shared.announcedFrontendBuild = readFrontendBuild(shared);
  if (!shared.deps.getFrontendBuildId) return null;
  const timer = setInterval(() => {
    const build = readFrontendBuild(shared);
    if (!build || build === shared.announcedFrontendBuild) return;
    shared.announcedFrontendBuild = build;
    const frame = JSON.stringify({ type: "sys.frontend_build", build });
    sendTextToSockets(shared.wss.clients, frame, shared.log, "frontend_build", { build });
  }, shared.deps.frontendBuildReannounceMs ?? 15_000);
  timer.unref?.();
  return timer;
}
