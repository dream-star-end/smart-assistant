/**
 * Shared L1 cutover in-flight tracker and admission fence primitive (OCV5-854).
 *
 * Lives in commercial-logging (L1, scope master+egress) so provider/proxy/hub
 * modules can record in-flight non-survivable work and honor cutover fencing
 * without importing upward into admin-ops (deploy/).
 */
import type { ServerResponse } from "node:http";

export type NonSurvivableKind = "externalApi" | "cursorExternal" | "chatgptProxy" | "muse";

export const DEFAULT_CUTOVER_FENCE_TTL_MS = 900_000;
export const MIN_CUTOVER_FENCE_TTL_MS = 1_000;
export const MAX_CUTOVER_FENCE_TTL_MS = 3_600_000;

export interface CutoverFenceOptions {
  ownerId?: string | null;
  ttlMs?: number | null;
  force?: boolean;
}

export interface CutoverFenceState {
  fencing: boolean;
  ownerId: string | null;
  expiresAtMs: number | null;
}

export interface CutoverFenceResult extends CutoverFenceState {
  ok: boolean;
  error?: "FENCE_OWNER_CONFLICT" | "FENCE_OWNER_MISMATCH";
}

export interface CutoverInFlightTrackerOptions {
  now?: () => number;
  defaultFenceTtlMs?: number;
  onFenceExpired?: (event: { ownerId: string | null; expiredAtMs: number }) => void;
}

export interface CutoverInFlightSnapshot {
  activeExternalApi: number;
  activeCursorExternal: number;
  activeChatgptProxy: number;
  activeMuse: number;
  nonSurvivableInFlight: number;
  fencing: boolean;
}

export interface CutoverInFlightTracker {
  /** Increment in-flight count; returned release() is strictly idempotent. */
  begin(kind: NonSurvivableKind, res?: Pick<ServerResponse, "once">): () => void;
  /** Optional live tunnel count provider for ChatGPT CONNECT proxy. */
  setChatgptProxyTunnelsGetter(getter: (() => number) | null): void;
  /** Authoritative provider for open non-durable Muse jobs (replaces HTTP polling count). */
  setMuseJobsGetter(getter: (() => number) | null): void;
  /** Toggle cutover admission fence with optional ownerId + bounded TTL auto-expiry. */
  setFencing(enabled: boolean, options?: CutoverFenceOptions): CutoverFenceResult;
  getFenceState(): CutoverFenceState;
  isFencing(): boolean;
  snapshot(): CutoverInFlightSnapshot;
  reset(): void;
}

export function createCutoverInFlightTracker(
  trackerOptions: CutoverInFlightTrackerOptions = {},
): CutoverInFlightTracker {
  const now = trackerOptions.now ?? (() => Date.now());
  const defaultTtlMs =
    typeof trackerOptions.defaultFenceTtlMs === "number" &&
    Number.isFinite(trackerOptions.defaultFenceTtlMs) &&
    trackerOptions.defaultFenceTtlMs >= MIN_CUTOVER_FENCE_TTL_MS &&
    trackerOptions.defaultFenceTtlMs <= MAX_CUTOVER_FENCE_TTL_MS
      ? Math.floor(trackerOptions.defaultFenceTtlMs)
      : DEFAULT_CUTOVER_FENCE_TTL_MS;
  const onFenceExpired =
    trackerOptions.onFenceExpired ??
    ((ev: { ownerId: string | null; expiredAtMs: number }) => {
      console.warn(
        `[cutover-fence] auto-expired admission fence ownerId=${ev.ownerId ?? "<none>"} expiredAtMs=${ev.expiredAtMs}`,
      );
    });

  const counts: Record<NonSurvivableKind, number> = {
    externalApi: 0,
    cursorExternal: 0,
    chatgptProxy: 0,
    muse: 0,
  };
  let chatgptTunnelsGetter: (() => number) | null = null;
  let museJobsGetter: (() => number) | null = null;
  let fencing = false;
  let fenceOwnerId: string | null = null;
  let fenceExpiresAtMs: number | null = null;
  let fenceExpiryTimer: ReturnType<typeof setTimeout> | null = null;

  const clearExpiryTimer = (): void => {
    if (fenceExpiryTimer !== null) {
      clearTimeout(fenceExpiryTimer);
      fenceExpiryTimer = null;
    }
  };

  const expireFenceIfNeeded = (): void => {
    if (!fencing || fenceExpiresAtMs === null) return;
    const currentMs = now();
    if (currentMs < fenceExpiresAtMs) return;
    const prevOwner = fenceOwnerId;
    const expiredAtMs = fenceExpiresAtMs;
    fencing = false;
    fenceOwnerId = null;
    fenceExpiresAtMs = null;
    clearExpiryTimer();
    onFenceExpired({ ownerId: prevOwner, expiredAtMs });
  };

  const armExpiryTimer = (ttlMs: number): void => {
    clearExpiryTimer();
    const timer = setTimeout(() => {
      expireFenceIfNeeded();
    }, ttlMs);
    timer.unref?.();
    fenceExpiryTimer = timer;
  };

  return {
    begin(kind, res) {
      counts[kind] += 1;
      let released = false;
      const release = (): void => {
        if (released) return;
        released = true;
        counts[kind] = Math.max(0, counts[kind] - 1);
      };
      if (res) {
        res.once("finish", release);
        res.once("close", release);
      }
      return release;
    },
    setChatgptProxyTunnelsGetter(getter) {
      chatgptTunnelsGetter = getter;
    },
    setMuseJobsGetter(getter) {
      museJobsGetter = getter;
    },
    setFencing(enabled, options) {
      expireFenceIfNeeded();
      const wantEnabled = Boolean(enabled);
      const reqOwner =
        typeof options?.ownerId === "string" && options.ownerId.trim().length > 0
          ? options.ownerId.trim()
          : null;
      const force = options?.force === true;

      if (wantEnabled) {
        if (
          fencing &&
          fenceOwnerId !== null &&
          reqOwner !== null &&
          fenceOwnerId !== reqOwner &&
          !force
        ) {
          return {
            ok: false,
            error: "FENCE_OWNER_CONFLICT",
            fencing: true,
            ownerId: fenceOwnerId,
            expiresAtMs: fenceExpiresAtMs,
          };
        }
        const ttlMs =
          typeof options?.ttlMs === "number" &&
          Number.isFinite(options.ttlMs) &&
          options.ttlMs >= MIN_CUTOVER_FENCE_TTL_MS &&
          options.ttlMs <= MAX_CUTOVER_FENCE_TTL_MS
            ? Math.floor(options.ttlMs)
            : defaultTtlMs;
        fencing = true;
        fenceOwnerId = reqOwner;
        fenceExpiresAtMs = now() + ttlMs;
        armExpiryTimer(ttlMs);
        return {
          ok: true,
          fencing: true,
          ownerId: fenceOwnerId,
          expiresAtMs: fenceExpiresAtMs,
        };
      }

      if (
        fencing &&
        fenceOwnerId !== null &&
        reqOwner !== null &&
        fenceOwnerId !== reqOwner &&
        !force
      ) {
        return {
          ok: false,
          error: "FENCE_OWNER_MISMATCH",
          fencing: true,
          ownerId: fenceOwnerId,
          expiresAtMs: fenceExpiresAtMs,
        };
      }
      if (fencing && fenceOwnerId !== null && reqOwner === null && !force) {
        // Legacy unowned release against an owned active fence is refused unless force=true.
        return {
          ok: false,
          error: "FENCE_OWNER_MISMATCH",
          fencing: true,
          ownerId: fenceOwnerId,
          expiresAtMs: fenceExpiresAtMs,
        };
      }
      fencing = false;
      fenceOwnerId = null;
      fenceExpiresAtMs = null;
      clearExpiryTimer();
      return {
        ok: true,
        fencing: false,
        ownerId: null,
        expiresAtMs: null,
      };
    },
    getFenceState() {
      expireFenceIfNeeded();
      return {
        fencing,
        ownerId: fenceOwnerId,
        expiresAtMs: fenceExpiresAtMs,
      };
    },
    isFencing() {
      expireFenceIfNeeded();
      return fencing;
    },
    snapshot() {
      expireFenceIfNeeded();
      const tunnelCount = chatgptTunnelsGetter ? Math.max(0, chatgptTunnelsGetter()) : 0;
      const museJobCount = museJobsGetter ? Math.max(0, museJobsGetter()) : 0;
      const activeExternalApi = counts.externalApi;
      const activeCursorExternal = counts.cursorExternal;
      const activeChatgptProxy = counts.chatgptProxy + tunnelCount;
      const activeMuse = counts.muse + museJobCount;
      return {
        activeExternalApi,
        activeCursorExternal,
        activeChatgptProxy,
        activeMuse,
        nonSurvivableInFlight:
          activeExternalApi + activeCursorExternal + activeChatgptProxy + activeMuse,
        fencing,
      };
    },
    reset() {
      counts.externalApi = 0;
      counts.cursorExternal = 0;
      counts.chatgptProxy = 0;
      counts.muse = 0;
      chatgptTunnelsGetter = null;
      museJobsGetter = null;
      fencing = false;
      fenceOwnerId = null;
      fenceExpiresAtMs = null;
      clearExpiryTimer();
    },
  };
}

/** Process-wide default tracker shared across Master in-process non-survivable listeners. */
export const defaultCutoverInFlightTracker = createCutoverInFlightTracker();

export const CUTOVER_FENCING_ERROR_CODE = "CUTOVER_FENCING_RETRY_LATER";

/**
 * Reject a new non-survivable HTTP request when cutover fencing is active.
 * Returns true if the request was rejected with 503 + Retry-After: 1.
 */
export function rejectIfCutoverFencing(
  res: ServerResponse,
  tracker: Pick<CutoverInFlightTracker, "isFencing"> = defaultCutoverInFlightTracker,
): boolean {
  if (!tracker.isFencing()) return false;
  if (!res.headersSent && !res.destroyed) {
    res.statusCode = 503;
    res.setHeader("Retry-After", "1");
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(JSON.stringify({ ok: false, error: CUTOVER_FENCING_ERROR_CODE }));
  }
  return true;
}
