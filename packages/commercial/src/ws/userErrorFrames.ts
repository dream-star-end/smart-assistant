import { WebSocket } from 'ws';
import { withUserError } from '@openclaude/protocol';

/**
 * OCV5-996: Coalesce duplicate `REMOTE_NATIVE_UNAVAILABLE` error frames emitted
 * for the same session / recovery lineage during a single crash-recovery window
 * so automatic retries never spam multiple red cards into the user's chat.
 */
export const REMOTE_NATIVE_ERROR_DEBOUNCE_WINDOW_MS = 10 * 60 * 1000;
const MAX_REMOTE_NATIVE_DEBOUNCE_ENTRIES = 4_096;

interface RemoteNativeDebounceEntry {
  firstAtMs: number;
  lastAtMs: number;
  attempts: number;
  suppressedCount: number;
}

const remoteNativeErrorDebounce = new Map<string, RemoteNativeDebounceEntry>();

function remoteNativeDebounceKey(sessionId: string, rootClientMessageId?: string | null): string {
  return rootClientMessageId ? `${sessionId}:${rootClientMessageId}` : sessionId;
}

function pruneOrInsertDebounceEntry(key: string, entry: RemoteNativeDebounceEntry): void {
  if (remoteNativeErrorDebounce.has(key)) {
    remoteNativeErrorDebounce.delete(key);
  } else if (remoteNativeErrorDebounce.size >= MAX_REMOTE_NATIVE_DEBOUNCE_ENTRIES) {
    const oldest = remoteNativeErrorDebounce.keys().next().value;
    if (oldest !== undefined) remoteNativeErrorDebounce.delete(oldest);
  }
  remoteNativeErrorDebounce.set(key, entry);
}

export function recordOrDebounceRemoteNativeErrorFrame(input: {
  sessionId: string;
  rootClientMessageId?: string | null;
  isAutomaticRecovery?: boolean;
  nowMs?: number;
  windowMs?: number;
}): { emit: boolean; attempts: number; suppressedCount: number } {
  const nowMs = input.nowMs ?? Date.now();
  const windowMs = input.windowMs ?? REMOTE_NATIVE_ERROR_DEBOUNCE_WINDOW_MS;
  const sessionKey = input.sessionId;
  const rootKey = input.rootClientMessageId
    ? remoteNativeDebounceKey(input.sessionId, input.rootClientMessageId)
    : null;
  const existing =
    (rootKey ? remoteNativeErrorDebounce.get(rootKey) : undefined) ??
    remoteNativeErrorDebounce.get(sessionKey);
  if (existing && nowMs - existing.lastAtMs <= windowMs) {
    const emit = input.isAutomaticRecovery !== true;
    const updated: RemoteNativeDebounceEntry = {
      firstAtMs: existing.firstAtMs,
      lastAtMs: nowMs,
      attempts: Math.min(32, existing.attempts + 1),
      suppressedCount: existing.suppressedCount + (emit ? 0 : 1),
    };
    pruneOrInsertDebounceEntry(sessionKey, updated);
    if (rootKey) pruneOrInsertDebounceEntry(rootKey, updated);
    return { emit, attempts: updated.attempts, suppressedCount: updated.suppressedCount };
  }
  const fresh: RemoteNativeDebounceEntry = {
    firstAtMs: nowMs,
    lastAtMs: nowMs,
    attempts: 1,
    suppressedCount: 0,
  };
  pruneOrInsertDebounceEntry(sessionKey, fresh);
  if (rootKey) pruneOrInsertDebounceEntry(rootKey, fresh);
  return { emit: true, attempts: 1, suppressedCount: 0 };
}

export function clearRemoteNativeErrorFrameDebounce(sessionId: string | null | undefined): void {
  if (!sessionId) return;
  const prefix = `${sessionId}:`;
  for (const key of [...remoteNativeErrorDebounce.keys()]) {
    if (key === sessionId || key.startsWith(prefix)) {
      remoteNativeErrorDebounce.delete(key);
    }
  }
}

export function _resetRemoteNativeErrorFrameDebounceForTest(): void {
  remoteNativeErrorDebounce.clear();
}

export function sendErrorFrame(
  ws: WebSocket,
  code: string,
  message: string,
  turn?: {
    peerId?: string | null;
    clientMessageId?: string | null;
    retryable?: boolean;
    action?: string;
    isAutomaticRecovery?: boolean;
    recoveryRootClientMessageId?: string | null;
  },
): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  if (code.toUpperCase() === "REMOTE_NATIVE_UNAVAILABLE" && turn?.peerId) {
    const decision = recordOrDebounceRemoteNativeErrorFrame({
      sessionId: turn.peerId,
      rootClientMessageId: turn.recoveryRootClientMessageId ?? null,
      isAutomaticRecovery: turn.isAutomaticRecovery === true,
    });
    if (!decision.emit) return;
  }
  try {
    ws.send(JSON.stringify(withUserError({
      type: "error",
      code,
      message,
      ...(turn?.peerId ? { peer: { id: turn.peerId, kind: "dm" } } : {}),
      ...(turn?.clientMessageId ? { clientMessageId: turn.clientMessageId } : {}),
      ...(turn?.retryable === false || turn?.retryable === true ? { retryable: turn.retryable } : {}),
      ...(turn?.action ? { action: turn.action } : {}),
    })));
  }
  catch { /* client gone */ }
}
