import { WebSocket, type RawData } from "ws";
import {
  BROWSER_HOLD_MS, BROWSER_YIELD_MS, registerImagePeer, reserveImageBoundary, signalImageBoundary,
} from "../../dispatch/imageHandoffGate.js";
import { hasOpenDispatchStreams, hasPendingDispatchWork } from "./connectionDispatch.js";
import { CLOSE_BRIDGE } from "./constants.js";
import type { BridgeConnectionCtx, EarlyMessage } from "./types.js";
import { closeWsSafely, sendJsonSafely } from "./wireHelpers.js";

export type ReattachBrowser = (
  messages: EarlyMessage[],
  closed: { closed: { code: number; reason: Buffer } | null },
  detach: () => void,
) => Promise<void>;

function canHold(ctx: BridgeConnectionCtx): boolean {
  return !ctx.cleaned && !ctx.userDetached && !ctx.shared.shuttingDown &&
    ctx.userWs.readyState === WebSocket.OPEN && ctx.containerWs.readyState === WebSocket.OPEN &&
    !hasPendingDispatchWork(ctx) && !hasOpenDispatchStreams(ctx) && !ctx.linkHandle?.pendingPing &&
    ctx.attestState === "ok" &&
    !ctx.identityPreparations.size && !ctx.pendingJournalSettles.size && !ctx.inflightCodexTurns.size &&
    !ctx.activeCodexTurnsByPeer.size && !ctx.pendingAntigravityRelays.size && !ctx.pendingGrokLeaseReleases.size &&
    !ctx.pendingZcodeRequestIds.size && !ctx.promptQueueDispatchCancellations.size &&
    !ctx.cronOriginClaimWaiters.size && !ctx.preopenQueue.length && !ctx.attestQueue.length;
}

function bytes(data: RawData): number {
  return Array.isArray(data) ? data.reduce((n, chunk) => n + chunk.byteLength, 0) : data.byteLength;
}

// Visibility probes time out in 1.5 s. Reply for the browser transport
// only, never fake an agent response or acknowledge a queued user message.
function transportPing(ws: WebSocket, data: RawData): boolean {
  if (!Buffer.isBuffer(data) || data.byteLength > 128) return false;
  try {
    const frame = JSON.parse(data.toString("utf8"));
    if (frame?.type !== "ping" || !Number.isSafeInteger(frame.id)) return false;
    sendJsonSafely(ws, { type: "pong", id: frame.id });
    return true;
  } catch { return false; }
}

// Only browser transport frames which have NOT entered admission are held.
// Never copy an admitted dispatch, a prepared turn, a tool result, or an ACK.
export function installImagePeer(ctx: BridgeConnectionCtx, reattach: ReattachBrowser, unlisten: () => void) {
  const ws = ctx.userWs;
  const messages: EarlyMessage[] = [];
  const closed = { closed: null as { code: number; reason: Buffer } | null };
  let holding = false;
  let size = 0;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  const receive = (data: RawData, isBinary: boolean) => {
    if (!holding && !isBinary && !ctx.cleaned && ctx.containerId) {
      reserveImageBoundary(ctx.containerId, () => {
        if (!Buffer.isBuffer(data) || data.byteLength > ctx.shared.config.maxFrameBytes) return false;
        try { return JSON.parse(data.toString("utf8"))?.type === "inbound.message"; }
        catch { return false; }
      });
    }
    if (!holding) return false;
    if (!isBinary && transportPing(ws, data)) return true;
    size += bytes(data);
    if (messages.length >= 128 || size > ctx.shared.config.maxBufferedBytes) {
      closeWsSafely(ws, CLOSE_BRIDGE.SERVER_RESTART, "server_restart");
      return true;
    }
    messages.push({ data, isBinary, receivedAtMs: Date.now() });
    return true;
  };
  const onClose = (code: number, reason: Buffer) => { closed.closed = { code, reason }; };
  const replace = () => {
    if (ctx.cleaned || ws.readyState !== WebSocket.OPEN) return;
    unlisten();
    ws.on("message", receive);
    ws.on("close", onClose);
    // Release all old model authority, transport and subscription state, not
    // the authenticated browser socket. The new endpoint rechecks access.
    ctx.transferringBrowser = true;
    ctx.cleanup("client_close", true);
    if (ctx.imageHello?.size) {
      const peers = [...ctx.imageHello.values()];
      const data = Buffer.from(JSON.stringify({ type: "inbound.hello", peers }));
      messages.unshift({ data, isBinary: false, receivedAtMs: Date.now() });
    }
    const detach = () => {
      clearTimeout(watchdog);
      ws.off("message", receive);
      ws.off("close", onClose);
    };
    void reattach(messages, closed, detach).catch(() => {
      closeWsSafely(ws, CLOSE_BRIDGE.SERVER_RESTART, "server_restart");
    }).finally(detach);
  };
  const unregister = registerImagePeer(ctx.containerId!, {
    idle: () => canHold(ctx),
    yieldTurns: (waitMs) => {
      if (!ctx.cleaned && ws.readyState === WebSocket.OPEN && !ctx.transferringBrowser) {
        sendJsonSafely(ws, { type: "sys.runtime_yield", containerId: ctx.containerId, waitMs });
      }
    },
    hold: () => {
      holding = true;
      watchdog = setTimeout(() => closeWsSafely(ws, CLOSE_BRIDGE.SERVER_RESTART, "server_restart"), BROWSER_HOLD_MS);
      watchdog.unref();
      // From here until release/reattach, even a healthy connection cannot
      // get an admission ACK. This is NOT an ACK for any buffered message.
      sendJsonSafely(ws, {
        type: "sys.runtime_yield", containerId: ctx.containerId,
        waitMs: BROWSER_YIELD_MS, holdMs: BROWSER_HOLD_MS,
      });
    },
    release: () => {
      clearTimeout(watchdog);
      holding = false;
      size = 0;
      for (const m of messages.splice(0)) {
        if (ctx.cleaned || ws.readyState !== WebSocket.OPEN) break;
        ctx.executeAdmittedTurn(m.data, m.isBinary, "browser", undefined, undefined, m.receivedAtMs);
      }
    },
    replace,
  });
  if (!unregister) {
    closeWsSafely(ws, CLOSE_BRIDGE.SERVER_RESTART, "server_restart");
    ctx.cleanup("client_close", true);
  } else {
    const registeredId = ctx.containerId!;
    ctx.unregisterImagePeer = () => {
      if (!ctx.transferringBrowser) clearTimeout(watchdog);
      unregister();
      // A departing busy tab may leave other *idle* tabs behind. The peer
      // registry only observes the last disconnect. Recheck without charging
      // another yield; the PG and gateway fences still include headless work.
      if (!holding && !ctx.transferringBrowser) signalImageBoundary(registeredId);
    };
    ctx.imageHello = new Map();
  }
  return receive;
}
