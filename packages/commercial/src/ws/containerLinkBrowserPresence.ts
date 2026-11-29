import { WebSocket, type RawData } from "ws";
import type { PreparedHelloPeer } from "./containerLinkHello.js";

export interface BrowserSubscribedConsumerLike {
  readonly active: boolean;
  readonly detached: boolean;
  readonly disposed: boolean;
  readonly recoveryOnly: boolean;
  readonly subscribedPeers: Set<string>;
}

export function hasLiveBrowserConsumerForPeer(
  consumers: Iterable<BrowserSubscribedConsumerLike>,
  peerId: string,
): boolean {
  for (const h of consumers) {
    if (h.active && !h.detached && !h.disposed && !h.recoveryOnly && h.subscribedPeers.has(peerId)) {
      return true;
    }
  }
  return false;
}

export function registerContainerLinkHelloSessions<THandle extends BrowserSubscribedConsumerLike>(
  handle: THandle,
  sessions: Map<string, THandle>,
  frame: Record<string, unknown>,
): void {
  const peers = Array.isArray(frame.peers) ? frame.peers : [];
  for (const peer of peers) {
    const peerId = (peer as { peerId?: unknown } | null)?.peerId;
    if (typeof peerId !== "string" || !peerId) continue;
    if (!sessions.has(peerId)) sessions.set(peerId, handle);
  }
}

export function serializePreparedHelloFrame(
  handle: BrowserSubscribedConsumerLike,
  prepared: { type: "inbound.hello"; peers: PreparedHelloPeer[] } | null,
  fallbackData: RawData,
  consumers: Iterable<BrowserSubscribedConsumerLike>,
): Buffer | RawData {
  if (!prepared) return fallbackData;
  if (handle.active && !handle.recoveryOnly && !handle.detached && !handle.disposed) {
    for (const peer of prepared.peers) {
      handle.subscribedPeers.add(peer.peerId);
    }
  }
  const peers: PreparedHelloPeer[] = prepared.peers.map((peer): PreparedHelloPeer => {
    const recoveryOnly = !hasLiveBrowserConsumerForPeer(consumers, peer.peerId);
    if (recoveryOnly) return peer.recoveryOnly === true ? peer : { ...peer, recoveryOnly: true };
    if (peer.recoveryOnly === undefined) return peer;
    const { recoveryOnly: _dropped, ...livePeer } = peer;
    return livePeer;
  });
  const allRecoveryOnly = peers.length > 0 && peers.every((p) => p.recoveryOnly === true);
  return Buffer.from(
    JSON.stringify({
      type: "inbound.hello",
      ...(allRecoveryOnly ? { recoveryOnly: true } : {}),
      peers,
    }),
  );
}

export function notifyDetachedContainerLinkPeers(
  ws: WebSocket | null,
  stopping: boolean,
  consumers: Iterable<BrowserSubscribedConsumerLike>,
  peers: ReadonlySet<string>,
): void {
  if (stopping || ws?.readyState !== WebSocket.OPEN || peers.size === 0) return;
  for (const peerId of peers) {
    if (hasLiveBrowserConsumerForPeer(consumers, peerId)) continue;
    ws.send(
      JSON.stringify({
        type: "inbound.bridge_browser_presence",
        peerId,
        browserConnected: false,
      }),
      (err) => {
        if (err) return;
      },
    );
  }
}

export function notifyLegacyBridgeBrowserDisconnected(
  linkHandle: unknown,
  containerWs: WebSocket,
  helloPeers?: ReadonlySet<string> | null,
): void {
  if (
    linkHandle ||
    !helloPeers ||
    helloPeers.size === 0 ||
    containerWs.readyState !== WebSocket.OPEN
  ) {
    return;
  }
  containerWs.send(
    JSON.stringify({ type: "inbound.bridge_browser_presence", browserConnected: false }),
    (err) => {
      if (err) return;
    },
  );
}
