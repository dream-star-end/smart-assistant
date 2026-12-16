/**
 * Thin React hook adapter for the single-source zero-DOM PendingDecisionsController (OCP-06).
 *
 * Guarantees per-`AuthSession` controller sharing via a `WeakMap` so `PendingDecisionsDock`,
 * `useAssistantPendingDecisions`, and future views (e.g. `/actions`) share:
 *   - 1 single in-flight `/api/me/pending-decisions` request;
 *   - 1 single adaptive foreground/background polling timer;
 *   - Immediate `authEpoch` isolation when switching accounts or logging out;
 *   - Synchronized optimistic removal / rollback across all mounted surfaces.
 */
import {
  DEFAULT_PENDING_DECISIONS_POLL_MS,
  DEFAULT_PENDING_DECISIONS_THROTTLE_MS,
  DEFAULT_PENDING_DECISIONS_WS_POLL_MS,
  createEmptyPendingDecisionsSnapshot,
  createPendingDecisionsController,
  type PendingDecisionResolveOptions,
  type PendingDecisionResolveOutcome,
  type PendingDecisionsController,
  type PendingDecisionsRefreshOptions,
  type PendingDecisionsRefreshResult,
  type PendingDecisionsSnapshot,
} from "@openclaude/client-core/pendingDecisions/index";
import type { PendingDecisionAction, PendingDecisionItem } from "@openclaude/protocol/browser";
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import {
  classifyPendingDecisionError,
  fetchPendingDecisions,
  resolvePendingDecisionRequest,
} from "../lib/api/pendingDecisionsClient";
import type { AuthSession } from "../lib/types";

interface ConsumerRegistration {
  pollIntervalMs?: number | null;
  wsConnected?: boolean;
}

interface ManagedPendingDecisionsHub {
  readonly auth: AuthSession;
  readonly controller: PendingDecisionsController;
  readonly consumers: Map<symbol, ConsumerRegistration>;
  lastEpoch: number;
  awaitingTokenAfterEpochBump: boolean;
  emptySnapshotCache: PendingDecisionsSnapshot | null;
  unbindRuntimeListeners: (() => void) | null;
  recomputeSchedule: () => void;
  registerConsumer: (id: symbol, config: ConsumerRegistration) => () => void;
  updateConsumer: (id: symbol, config: ConsumerRegistration) => void;
}

const hubsByAuth = new WeakMap<AuthSession, ManagedPendingDecisionsHub>();

const NOOP_SUBSCRIBE = () => () => {};
const EMPTY_SNAPSHOT: PendingDecisionsSnapshot = Object.freeze(
  createEmptyPendingDecisionsSnapshot(0, { pollIntervalMs: 0 }),
);

function getStableEmptySnapshotForEpoch(
  hub: ManagedPendingDecisionsHub,
  epoch: number,
): PendingDecisionsSnapshot {
  if (hub.emptySnapshotCache && hub.emptySnapshotCache.authEpoch === epoch) {
    return hub.emptySnapshotCache;
  }
  const next = Object.freeze(
    createEmptyPendingDecisionsSnapshot(epoch, { pollIntervalMs: 0 }),
  );
  hub.emptySnapshotCache = next;
  return next;
}

function isDocumentVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState !== "hidden";
}

function createManagedHub(auth: AuthSession): ManagedPendingDecisionsHub {
  const initialEpoch = auth.snapshot().epoch;
  const consumers = new Map<symbol, ConsumerRegistration>();

  const controller = createPendingDecisionsController({
    getAuthEpoch: () => auth.snapshot().epoch,
    fetchList: () => fetchPendingDecisions(auth),
    resolveItem: (id, req) => resolvePendingDecisionRequest(auth, id, req),
    classifyError: classifyPendingDecisionError,
    initialVisible: isDocumentVisible(),
    initialActive: false,
    fallbackPollMs: DEFAULT_PENDING_DECISIONS_POLL_MS,
    wsFallbackPollMs: DEFAULT_PENDING_DECISIONS_WS_POLL_MS,
    throttleMs: DEFAULT_PENDING_DECISIONS_THROTTLE_MS,
  });

  const hub: ManagedPendingDecisionsHub = {
    auth,
    controller,
    consumers,
    lastEpoch: initialEpoch,
    awaitingTokenAfterEpochBump: false,
    emptySnapshotCache: null,
    unbindRuntimeListeners: null,
    recomputeSchedule: () => {
      let anyWsConnected = false;
      const positiveIntervals: number[] = [];
      for (const cfg of consumers.values()) {
        if (cfg.wsConnected) anyWsConnected = true;
        if (cfg.pollIntervalMs === 0) continue;
        if (typeof cfg.pollIntervalMs === "number" && cfg.pollIntervalMs > 0) {
          positiveIntervals.push(cfg.pollIntervalMs);
        } else {
          positiveIntervals.push(
            cfg.wsConnected
              ? DEFAULT_PENDING_DECISIONS_WS_POLL_MS
              : DEFAULT_PENDING_DECISIONS_POLL_MS,
          );
        }
      }
      controller.setWsConnected(anyWsConnected);
      if (positiveIntervals.length === 0) {
        controller.setPollIntervalMs(0);
      } else {
        controller.setPollIntervalMs(Math.min(...positiveIntervals));
      }
    },
    registerConsumer: (id, config) => {
      const wasIdle = consumers.size === 0;
      consumers.set(id, { ...config });

      if (wasIdle) {
        bindRuntimeListeners(hub);
        const snap = auth.snapshot();
        if (snap.epoch !== hub.lastEpoch) {
          hub.lastEpoch = snap.epoch;
          hub.awaitingTokenAfterEpochBump = !snap.token;
          controller.syncAuthEpoch(snap.epoch);
        } else {
          controller.syncAuthEpoch(snap.epoch);
          if (!snap.token) hub.awaitingTokenAfterEpochBump = true;
        }
        controller.setVisible(isDocumentVisible());
        hub.recomputeSchedule();
        controller.setActive(true);
        if (!hub.awaitingTokenAfterEpochBump && snap.token) {
          void controller.refresh({ silent: true });
        }
      } else {
        const snap = auth.snapshot();
        if (snap.epoch !== hub.lastEpoch) {
          hub.lastEpoch = snap.epoch;
          hub.awaitingTokenAfterEpochBump = !snap.token;
        }
        controller.syncAuthEpoch(snap.epoch);
        hub.recomputeSchedule();
        const ctrlSnap = controller.getSnapshot();
        const isStale =
          !ctrlSnap.hasLoaded ||
          (ctrlSnap.lastFetchAt !== null &&
            Date.now() - ctrlSnap.lastFetchAt >= DEFAULT_PENDING_DECISIONS_THROTTLE_MS);
        if (!ctrlSnap.fetching && isStale && !hub.awaitingTokenAfterEpochBump && snap.token) {
          void controller.refresh({ silent: true });
        }
      }

      return () => {
        consumers.delete(id);
        if (consumers.size === 0) {
          controller.setActive(false);
          hub.unbindRuntimeListeners?.();
          hub.unbindRuntimeListeners = null;
        } else {
          hub.recomputeSchedule();
        }
      };
    },
    updateConsumer: (id, config) => {
      if (!consumers.has(id)) return;
      consumers.set(id, { ...config });
      hub.recomputeSchedule();
    },
  };

  return hub;
}

function bindRuntimeListeners(hub: ManagedPendingDecisionsHub): void {
  if (hub.unbindRuntimeListeners) return;

  const onVisibilityChange = () => {
    hub.controller.setVisible(isDocumentVisible());
  };

  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }

  const offAuth = hub.auth.subscribeAccessGeneration(() => {
    const snap = hub.auth.snapshot();
    if (snap.epoch !== hub.lastEpoch) {
      hub.lastEpoch = snap.epoch;
      hub.controller.syncAuthEpoch(snap.epoch);
      if (snap.token) {
        hub.awaitingTokenAfterEpochBump = false;
        if (hub.consumers.size > 0) {
          void hub.controller.refresh({ silent: true });
        }
      } else {
        hub.awaitingTokenAfterEpochBump = true;
      }
      return;
    }
    if (hub.awaitingTokenAfterEpochBump && snap.token) {
      hub.awaitingTokenAfterEpochBump = false;
      if (hub.consumers.size > 0) {
        void hub.controller.refresh({ silent: true });
      }
    }
  });

  hub.unbindRuntimeListeners = () => {
    offAuth();
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
  };
}

export function getOrCreatePendingDecisionsHub(auth: AuthSession): ManagedPendingDecisionsHub {
  let hub = hubsByAuth.get(auth);
  if (!hub) {
    hub = createManagedHub(auth);
    hubsByAuth.set(auth, hub);
  }
  return hub;
}

export interface UsePendingDecisionsHubOptions {
  readonly auth: AuthSession | null | undefined;
  readonly enabled?: boolean;
  /** Consumer polling interval preference (ms). Pass `0` to disable polling for this consumer. */
  readonly pollIntervalMs?: number | null;
  readonly wsConnected?: boolean;
}

export interface PendingDecisionsHubHandle {
  readonly snapshot: PendingDecisionsSnapshot;
  readonly items: readonly PendingDecisionItem[];
  readonly refresh: (opts?: PendingDecisionsRefreshOptions) => Promise<PendingDecisionsRefreshResult>;
  readonly resolve: (
    id: string,
    decision: PendingDecisionAction,
    opts?: PendingDecisionResolveOptions,
  ) => Promise<PendingDecisionResolveOutcome>;
}

export function usePendingDecisionsHub({
  auth,
  enabled = true,
  pollIntervalMs,
  wsConnected,
}: UsePendingDecisionsHubOptions): PendingDecisionsHubHandle {
  const consumerIdRef = useRef<symbol | null>(null);
  if (consumerIdRef.current === null) {
    consumerIdRef.current = Symbol("pending-decisions-consumer");
  }

  const hub = useMemo(
    () => (enabled && auth ? getOrCreatePendingDecisionsHub(auth) : null),
    [auth, enabled],
  );

  const subscribe = useMemo(
    () => (hub ? hub.controller.subscribe : NOOP_SUBSCRIBE),
    [hub],
  );
  const getSnapshot = useMemo(() => {
    if (!hub) return () => EMPTY_SNAPSHOT;
    return () => {
      const currentEpoch = hub.auth.snapshot().epoch;
      const snap = hub.controller.getSnapshot();
      if (snap.authEpoch !== currentEpoch) {
        return getStableEmptySnapshotForEpoch(hub, currentEpoch);
      }
      return snap;
    };
  }, [hub]);

  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const renderedEpoch = snapshot.authEpoch;

  const initialConfigRef = useRef<ConsumerRegistration>({ pollIntervalMs, wsConnected });
  initialConfigRef.current = { pollIntervalMs, wsConnected };

  useEffect(() => {
    if (!hub) return;
    return hub.registerConsumer(consumerIdRef.current!, initialConfigRef.current);
  }, [hub]);

  useEffect(() => {
    if (!hub) return;
    hub.updateConsumer(consumerIdRef.current!, { pollIntervalMs, wsConnected });
  }, [hub, pollIntervalMs, wsConnected]);

  const refresh = useCallback(
    (opts?: PendingDecisionsRefreshOptions): Promise<PendingDecisionsRefreshResult> => {
      if (!hub) return Promise.resolve({ status: "skipped", staleAuth: true });
      return hub.controller.refresh(opts);
    },
    [hub],
  );

  const resolve = useCallback(
    (
      id: string,
      decision: PendingDecisionAction,
      opts?: PendingDecisionResolveOptions,
    ): Promise<PendingDecisionResolveOutcome> => {
      if (!hub) return Promise.resolve({ ok: false, staleAuth: true });
      const currentEpoch = hub.auth.snapshot().epoch;
      if (currentEpoch !== renderedEpoch) {
        hub.lastEpoch = currentEpoch;
        hub.awaitingTokenAfterEpochBump = !hub.auth.snapshot().token;
        hub.controller.syncAuthEpoch(currentEpoch);
        return Promise.resolve({ ok: false, staleAuth: true });
      }
      return hub.controller.resolve(id, decision, opts);
    },
    [hub, renderedEpoch],
  );

  return {
    snapshot,
    items: snapshot.items,
    refresh,
    resolve,
  };
}
