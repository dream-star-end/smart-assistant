/**
 * Zero-DOM single-source controller for Unified Pending Decisions ("待拍板").
 *
 * Architectural invariants (OCP-06):
 *   - Strictly zero-DOM & zero external dependencies (shared by Web / Desktop / Mobile).
 *   - Guards the closed 4-source protocol contract (`turn_permission` | `connector_write` |
 *     `taskboard` | `browser_handoff`); never mixes `SystemActionBlock` / `system_proposal`.
 *   - React `useSyncExternalStore`-compatible `subscribe()` + referentially-stable `getSnapshot()`.
 *   - Single-flight list deduplication (multiple mounted consumers share one HTTP call & one timer).
 *   - Foreground/background adaptive pause & resume (`setVisible(bool)`).
 *   - `authEpoch` isolation fence: account switch / logout synchronously clears state and drops
 *     late responses from prior epochs.
 *   - Idempotent per-item `resolve(id, decision)` with optimistic removal and item-level rollback.
 */
import {
  PENDING_DECISION_SOURCES,
  PENDING_DECISION_SOURCE_LABELS,
  emptyPendingDecisionCounts,
  isPendingDecisionAction,
  isPendingDecisionSource,
  type ListPendingDecisionsResponse,
  type PendingDecisionAction,
  type PendingDecisionItem,
  type PendingDecisionRiskLevel,
  type PendingDecisionSource,
  type PendingDecisionWarning,
  type ResolvePendingDecisionRequest,
  type ResolvePendingDecisionResponse,
} from "@openclaude/protocol/browser";

export const DEFAULT_PENDING_DECISIONS_POLL_MS = 15_000;
export const DEFAULT_PENDING_DECISIONS_WS_POLL_MS = 60_000;
export const DEFAULT_PENDING_DECISIONS_THROTTLE_MS = 2_000;

const VALID_RISK_LEVELS: ReadonlySet<string> = new Set<PendingDecisionRiskLevel>([
  "low",
  "medium",
  "high",
  "critical",
]);

export interface PendingDecisionResolvingEntry {
  readonly id: string;
  readonly action: PendingDecisionAction;
  readonly startedAt: number;
}

export interface PendingDecisionsErrorInfo {
  readonly message: string;
  readonly status?: number;
  readonly code?: string;
}

export interface PendingDecisionsTransportError {
  readonly status?: number;
  readonly code?: string;
  readonly message?: string;
  readonly staleAuth?: boolean;
}

export interface PendingDecisionsSnapshot {
  readonly authEpoch: number;
  readonly items: readonly PendingDecisionItem[];
  readonly counts: {
    readonly total: number;
    readonly bySource: Readonly<Record<PendingDecisionSource, number>>;
  };
  readonly warnings: readonly PendingDecisionWarning[];
  readonly generatedAt: string | null;
  readonly loading: boolean;
  readonly fetching: boolean;
  readonly refreshing: boolean;
  readonly hasLoaded: boolean;
  readonly visible: boolean;
  readonly wsConnected: boolean;
  readonly pollIntervalMs: number;
  readonly resolvingById: Readonly<Record<string, PendingDecisionResolvingEntry>>;
  readonly activeResolve: PendingDecisionResolvingEntry | null;
  readonly lastFetchAt: number | null;
  readonly lastError: PendingDecisionsErrorInfo | null;
}

export interface PendingDecisionsListPayload {
  readonly items?: readonly unknown[];
  readonly warnings?: readonly unknown[];
  readonly generatedAt?: string;
}

export interface PendingDecisionResolvedEvent {
  readonly id: string;
  readonly decision: PendingDecisionAction;
  readonly conflict: boolean;
  readonly response?: ResolvePendingDecisionResponse;
}

export interface PendingDecisionsRefreshOptions {
  /** When false, marks `snapshot.refreshing = true` during the fetch (default true). */
  readonly silent?: boolean;
  /** When true, applies `throttleMs` throttling relative to last fetch start. */
  readonly throttle?: boolean;
  /** Override throttle interval in ms when `throttle` is true. */
  readonly throttleMs?: number;
  /** When throttled, schedule a trailing fetch after remaining wait (default true). */
  readonly trailing?: boolean;
  /**
   * When true and a fetch is already in flight, queues one follow-up fetch after the
   * in-flight request completes (used for WS push invalidation / 409 recovery).
   * When false (default), coalesces onto the in-flight request without issuing a second call.
   */
  readonly force?: boolean;
}

export interface PendingDecisionsRefreshResult {
  readonly status: "ok" | "coalesced" | "throttled" | "skipped" | "error";
  readonly staleAuth?: boolean;
}

export interface PendingDecisionResolveOptions {
  readonly reason?: string;
  readonly idempotencyKey?: string;
  readonly originChannel?: string;
  /** Trigger a reconciliation refresh after a non-409 failure (default true). */
  readonly refreshOnError?: boolean;
}

export interface PendingDecisionResolveOutcome {
  readonly ok: boolean;
  readonly response?: ResolvePendingDecisionResponse;
  readonly conflict?: boolean;
  readonly staleAuth?: boolean;
  readonly inFlight?: boolean;
  readonly deduplicated?: boolean;
  readonly error?: unknown;
}

export interface PendingDecisionsControllerDeps {
  getAuthEpoch: () => number;
  isAuthenticated?: () => boolean;
  fetchList: () => Promise<PendingDecisionsListPayload | ListPendingDecisionsResponse>;
  resolveItem: (
    id: string,
    request: ResolvePendingDecisionRequest,
  ) => Promise<ResolvePendingDecisionResponse>;
  classifyError?: (err: unknown) => PendingDecisionsTransportError;
  now?: () => number;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  initialVisible?: boolean;
  initialWsConnected?: boolean;
  initialActive?: boolean;
  fallbackPollMs?: number;
  wsFallbackPollMs?: number;
  throttleMs?: number;
  onResolved?: (event: PendingDecisionResolvedEvent) => void;
}

export interface PendingDecisionsController {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => PendingDecisionsSnapshot;
  refresh: (opts?: PendingDecisionsRefreshOptions) => Promise<PendingDecisionsRefreshResult>;
  resolve: (
    id: string,
    decision: PendingDecisionAction,
    opts?: PendingDecisionResolveOptions,
  ) => Promise<PendingDecisionResolveOutcome>;
  setVisible: (visible: boolean) => void;
  setWsConnected: (connected: boolean) => void;
  setPollIntervalMs: (ms: number | null) => void;
  setActive: (active: boolean) => void;
  syncAuthEpoch: (nextEpoch?: number) => boolean;
  dispose: () => void;
}

/**
 * Determine whether a pending decision requires interactive resolution instead of binary approve:
 *   - `browser_handoff`: requires live browser handoff viewport;
 *   - `metadata.requiresInteractiveAnswer === true`: requires structured chat answer (`ask_user`);
 *   - `allowedActions` does not include `approve`.
 */
export function isInteractiveOnlyPendingDecision(item: PendingDecisionItem): boolean {
  if (item.source === "browser_handoff") return true;
  if (item.metadata?.requiresInteractiveAnswer === true) return true;
  if (!item.allowedActions.includes("approve")) return true;
  return false;
}

export function computePendingDecisionCounts(items: readonly PendingDecisionItem[]): {
  readonly total: number;
  readonly bySource: Readonly<Record<PendingDecisionSource, number>>;
} {
  const bySource = emptyPendingDecisionCounts();
  for (const item of items) {
    if (isPendingDecisionSource(item.source)) {
      bySource[item.source] += 1;
    }
  }
  return { total: items.length, bySource };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Runtime contract guard enforcing the 4-source closed set (`PENDING_DECISION_SOURCES`).
 * Rejects malformed rows, non-pending rows, duplicate IDs, and any `SystemActionBlock` /
 * `system_proposal` payloads so they can never leak into Pending Decisions.
 */
export function sanitizePendingDecisionItems(rawItems: readonly unknown[]): PendingDecisionItem[] {
  const seen = new Set<string>();
  const out: PendingDecisionItem[] = [];
  for (const raw of rawItems) {
    if (!isPlainRecord(raw)) continue;
    // Explicitly reject SystemActionBlock / system_proposal shapes regardless of other fields.
    if (raw.type === "system_action" || raw.kind === "system_action" || typeof raw.previewHash === "string") {
      continue;
    }
    const id = typeof raw.id === "string" ? raw.id.trim() : "";
    if (!id || seen.has(id)) continue;
    if (!isPendingDecisionSource(raw.source)) continue;
    const status = typeof raw.status === "string" ? raw.status : "pending";
    if (status !== "pending") continue;
    const sourceId = typeof raw.sourceId === "string" ? raw.sourceId : "";
    const userId = typeof raw.userId === "string" ? raw.userId : "";
    const sessionId = typeof raw.sessionId === "string" ? raw.sessionId : null;
    const title = typeof raw.title === "string" ? raw.title : "";
    const summary = typeof raw.summary === "string" ? raw.summary : "";
    const riskLevel: PendingDecisionRiskLevel =
      typeof raw.riskLevel === "string" && VALID_RISK_LEVELS.has(raw.riskLevel)
        ? (raw.riskLevel as PendingDecisionRiskLevel)
        : "medium";
    const metadata = isPlainRecord(raw.metadata) ? raw.metadata : {};
    const createdAt = typeof raw.createdAt === "string" ? raw.createdAt : "";
    const expiresAt = typeof raw.expiresAt === "string" ? raw.expiresAt : null;
    const allowedActions = Array.isArray(raw.allowedActions)
      ? raw.allowedActions.filter(isPendingDecisionAction)
      : [];

    seen.add(id);
    out.push({
      id,
      source: raw.source,
      sourceId,
      userId,
      sessionId,
      title,
      summary,
      riskLevel,
      status: "pending",
      metadata,
      createdAt,
      expiresAt,
      allowedActions,
    });
  }
  return out;
}

function sanitizePendingDecisionWarnings(rawWarnings: readonly unknown[] | undefined): PendingDecisionWarning[] {
  if (!Array.isArray(rawWarnings) || rawWarnings.length === 0) return [];
  const out: PendingDecisionWarning[] = [];
  for (const raw of rawWarnings) {
    if (!isPlainRecord(raw)) continue;
    if (!isPendingDecisionSource(raw.source)) continue;
    if (typeof raw.code !== "string" || typeof raw.message !== "string") continue;
    out.push({ source: raw.source, code: raw.code, message: raw.message });
  }
  return out;
}

function defaultClassifyError(err: unknown): PendingDecisionsTransportError {
  if (err && typeof err === "object") {
    const rec = err as Record<string, unknown>;
    const name = typeof rec.name === "string" ? rec.name : "";
    const status = typeof rec.status === "number" ? rec.status : undefined;
    const code = typeof rec.code === "string" ? rec.code : undefined;
    const message = typeof rec.message === "string" ? rec.message : undefined;
    const staleAuth = rec.staleAuth === true || name === "AuthEpochStaleError";
    return { status, code, message, staleAuth };
  }
  return { message: String(err) };
}

export function createEmptyPendingDecisionsSnapshot(
  authEpoch = 0,
  overrides: Partial<Pick<PendingDecisionsSnapshot, "visible" | "wsConnected" | "pollIntervalMs">> = {},
): PendingDecisionsSnapshot {
  return {
    authEpoch,
    items: [],
    counts: { total: 0, bySource: emptyPendingDecisionCounts() },
    warnings: [],
    generatedAt: null,
    loading: false,
    fetching: false,
    refreshing: false,
    hasLoaded: false,
    visible: overrides.visible ?? true,
    wsConnected: overrides.wsConnected ?? false,
    pollIntervalMs: overrides.pollIntervalMs ?? DEFAULT_PENDING_DECISIONS_POLL_MS,
    resolvingById: {},
    activeResolve: null,
    lastFetchAt: null,
    lastError: null,
  };
}

interface InFlightResolveRecord {
  readonly epoch: number;
  readonly decision: PendingDecisionAction;
  promise: Promise<PendingDecisionResolveOutcome>;
}

export function createPendingDecisionsController(
  deps: PendingDecisionsControllerDeps,
): PendingDecisionsController {
  const now = deps.now ?? (() => Date.now());
  const scheduleTimer = deps.setTimeout ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const cancelTimer = deps.clearTimeout ?? ((handle: unknown) => clearTimeout(handle));
  const classifyError = deps.classifyError ?? defaultClassifyError;
  const fallbackPollMs = Math.max(0, deps.fallbackPollMs ?? DEFAULT_PENDING_DECISIONS_POLL_MS);
  const wsFallbackPollMs = Math.max(0, deps.wsFallbackPollMs ?? DEFAULT_PENDING_DECISIONS_WS_POLL_MS);
  const defaultThrottleMs = Math.max(0, deps.throttleMs ?? DEFAULT_PENDING_DECISIONS_THROTTLE_MS);

  const listeners = new Set<() => void>();
  let disposed = false;
  let active = deps.initialActive ?? true;
  let visible = deps.initialVisible ?? true;
  let wsConnected = deps.initialWsConnected ?? false;
  let pollIntervalOverrideMs: number | null = null;

  let authEpoch = deps.getAuthEpoch();
  let items: PendingDecisionItem[] = [];
  let warnings: PendingDecisionWarning[] = [];
  let generatedAt: string | null = null;
  let hasLoaded = false;
  let lastFetchAt: number | null = null;
  let lastFetchStartAt = 0;
  let lastError: PendingDecisionsErrorInfo | null = null;

  let inFlightFetch: {
    readonly epoch: number;
    readonly promise: Promise<PendingDecisionsRefreshResult>;
    silent: boolean;
  } | null = null;
  let pendingAgain = false;
  let pendingAgainSilent = true;
  let pendingAgainImmediate = false;
  let mutationVersion = 0;
  let authoritativeFetchSeq = 0;

  let pollTimer: unknown = undefined;
  let throttleTimer: unknown = undefined;

  const resolvingMap = new Map<string, PendingDecisionResolvingEntry>();
  const inFlightResolves = new Map<string, InFlightResolveRecord>();

  const computeEffectivePollMs = (): number => {
    if (pollIntervalOverrideMs !== null) return Math.max(0, pollIntervalOverrideMs);
    return wsConnected ? wsFallbackPollMs : fallbackPollMs;
  };

  const buildSnapshot = (): PendingDecisionsSnapshot => {
    const resolvingById: Record<string, PendingDecisionResolvingEntry> = {};
    let latestResolve: PendingDecisionResolvingEntry | null = null;
    for (const [id, entry] of resolvingMap.entries()) {
      resolvingById[id] = entry;
      if (!latestResolve || entry.startedAt >= latestResolve.startedAt) {
        latestResolve = entry;
      }
    }
    const fetching = inFlightFetch !== null;
    const refreshing = inFlightFetch !== null && !inFlightFetch.silent;
    return {
      authEpoch,
      items: [...items],
      counts: computePendingDecisionCounts(items),
      warnings: [...warnings],
      generatedAt,
      loading: fetching && !hasLoaded,
      fetching,
      refreshing,
      hasLoaded,
      visible,
      wsConnected,
      pollIntervalMs: computeEffectivePollMs(),
      resolvingById,
      activeResolve: latestResolve,
      lastFetchAt,
      lastError,
    };
  };

  let snapshot: PendingDecisionsSnapshot = buildSnapshot();

  const emit = (): void => {
    snapshot = buildSnapshot();
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // Subscriber failure must never break controller state transitions.
      }
    }
  };

  const isAuthenticated = (): boolean => (deps.isAuthenticated ? deps.isAuthenticated() : true);

  const isCurrentEpoch = (expectedEpoch: number): boolean =>
    !disposed &&
    expectedEpoch === authEpoch &&
    deps.getAuthEpoch() === expectedEpoch &&
    isAuthenticated();

  const clearPollTimer = (): void => {
    if (pollTimer !== undefined) {
      cancelTimer(pollTimer);
      pollTimer = undefined;
    }
  };

  const clearThrottleTimer = (): void => {
    if (throttleTimer !== undefined) {
      cancelTimer(throttleTimer);
      throttleTimer = undefined;
    }
  };

  const clearAllTimers = (): void => {
    clearPollTimer();
    clearThrottleTimer();
  };

  const scheduleNextPoll = (): void => {
    clearPollTimer();
    if (disposed || !active || !visible || !isAuthenticated()) return;
    if (inFlightFetch !== null || throttleTimer !== undefined) return;
    const delay = computeEffectivePollMs();
    if (delay <= 0) return;
    pollTimer = scheduleTimer(() => {
      pollTimer = undefined;
      void pull({ silent: true });
    }, delay);
  };

  const resetForEpochChange = (nextEpoch: number): void => {
    clearAllTimers();
    authEpoch = nextEpoch;
    items = [];
    warnings = [];
    generatedAt = null;
    hasLoaded = false;
    lastFetchAt = null;
    lastFetchStartAt = 0;
    lastError = null;
    inFlightFetch = null;
    pendingAgain = false;
    pendingAgainSilent = true;
    pendingAgainImmediate = false;
    mutationVersion += 1;
    authoritativeFetchSeq += 1;
    resolvingMap.clear();
    inFlightResolves.clear();
    emit();
  };

  const syncAuthEpoch = (explicitEpoch?: number): boolean => {
    if (disposed) return false;
    const nextEpoch = explicitEpoch ?? deps.getAuthEpoch();
    const authed = isAuthenticated();
    if (nextEpoch !== authEpoch) {
      resetForEpochChange(nextEpoch);
      return true;
    }
    if (!authed && (items.length > 0 || hasLoaded || inFlightFetch !== null || resolvingMap.size > 0)) {
      resetForEpochChange(nextEpoch);
      return true;
    }
    return false;
  };

  const pull = (opts: { silent: boolean }): Promise<PendingDecisionsRefreshResult> => {
    syncAuthEpoch();
    if (disposed || !isAuthenticated()) {
      return Promise.resolve({ status: "skipped", staleAuth: !isAuthenticated() });
    }
    if (inFlightFetch && inFlightFetch.epoch === authEpoch) {
      if (!opts.silent && inFlightFetch.silent) {
        inFlightFetch.silent = false;
        emit();
      }
      return inFlightFetch.promise.then((res) =>
        res.status === "ok" ? { status: "coalesced" } : res,
      );
    }

    clearAllTimers();
    const requestEpoch = authEpoch;
    const versionAtStart = mutationVersion;
    lastFetchStartAt = now();

    let settledResult: PendingDecisionsRefreshResult = { status: "ok" };

    const flightRecord = {
      epoch: requestEpoch,
      silent: opts.silent,
      promise: Promise.resolve<PendingDecisionsRefreshResult>({ status: "ok" }),
    };

    const run = (async (): Promise<PendingDecisionsRefreshResult> => {
      try {
        const rawPayload = await deps.fetchList();
        if (!isCurrentEpoch(requestEpoch)) {
          syncAuthEpoch();
          settledResult = { status: "skipped", staleAuth: true };
          return settledResult;
        }
        if (mutationVersion !== versionAtStart) {
          // A resolve mutation happened while this fetch was in flight; never resurrect
          // mutated items from a stale snapshot — queue one follow-up fetch instead.
          pendingAgain = true;
          settledResult = { status: "ok" };
          return settledResult;
        }
        const sanitized = sanitizePendingDecisionItems(
          Array.isArray(rawPayload?.items) ? rawPayload.items : [],
        );
        // Never resurrect items currently undergoing an optimistic resolve.
        items =
          inFlightResolves.size > 0
            ? sanitized.filter((item) => !inFlightResolves.has(item.id))
            : sanitized;
        warnings = sanitizePendingDecisionWarnings(rawPayload?.warnings);
        generatedAt = typeof rawPayload?.generatedAt === "string" ? rawPayload.generatedAt : null;
        hasLoaded = true;
        lastFetchAt = now();
        lastError = null;
        authoritativeFetchSeq += 1;
        settledResult = { status: "ok" };
        return settledResult;
      } catch (err: unknown) {
        const classified = classifyError(err);
        if (classified.staleAuth || !isCurrentEpoch(requestEpoch)) {
          syncAuthEpoch();
          settledResult = { status: "skipped", staleAuth: true };
          return settledResult;
        }
        // 404 / 503 degrade silently to empty list (feature disabled or service unmounted).
        if (classified.status === 404 || classified.status === 503) {
          items = [];
          warnings = [];
          generatedAt = null;
          hasLoaded = true;
          lastFetchAt = now();
          lastError = null;
          authoritativeFetchSeq += 1;
          settledResult = { status: "ok" };
          return settledResult;
        }
        lastError = {
          message: classified.message ?? "Failed to fetch pending decisions",
          status: classified.status,
          code: classified.code,
        };
        settledResult = { status: "error" };
        return settledResult;
      } finally {
        if (inFlightFetch === flightRecord) {
          inFlightFetch = null;
          if (isCurrentEpoch(requestEpoch)) {
            emit();
            if (pendingAgain) {
              const followUpSilent = pendingAgainSilent;
              const followUpImmediate = pendingAgainImmediate;
              pendingAgain = false;
              pendingAgainSilent = true;
              pendingAgainImmediate = false;
              void refresh({ silent: followUpSilent, throttle: !followUpImmediate });
            } else {
              scheduleNextPoll();
            }
          }
        }
      }
    })();

    flightRecord.promise = run;
    inFlightFetch = flightRecord;
    emit();
    return run;
  };

  const refresh = (
    opts: PendingDecisionsRefreshOptions = {},
  ): Promise<PendingDecisionsRefreshResult> => {
    syncAuthEpoch();
    if (disposed || !isAuthenticated()) {
      return Promise.resolve({ status: "skipped", staleAuth: !isAuthenticated() });
    }
    const silent = opts.silent ?? true;

    if (inFlightFetch && inFlightFetch.epoch === authEpoch) {
      if (opts.force) {
        pendingAgain = true;
        pendingAgainSilent = pendingAgainSilent && silent;
        pendingAgainImmediate = pendingAgainImmediate || !opts.throttle;
      }
      if (!silent && inFlightFetch.silent) {
        inFlightFetch.silent = false;
        emit();
      }
      return inFlightFetch.promise.then((res) =>
        res.status === "ok" ? { status: "coalesced" } : res,
      );
    }

    if (opts.throttle) {
      const windowMs = Math.max(0, opts.throttleMs ?? defaultThrottleMs);
      const wait = lastFetchStartAt > 0 ? lastFetchStartAt + windowMs - now() : 0;
      if (wait > 0) {
        const trailing = opts.trailing ?? true;
        if (!trailing) {
          return Promise.resolve({ status: "throttled" });
        }
        clearAllTimers();
        throttleTimer = scheduleTimer(() => {
          throttleTimer = undefined;
          void pull({ silent });
        }, wait);
        return Promise.resolve({ status: "throttled" });
      }
    }

    return pull({ silent });
  };

  const resolve = (
    id: string,
    decision: PendingDecisionAction,
    opts: PendingDecisionResolveOptions = {},
  ): Promise<PendingDecisionResolveOutcome> => {
    syncAuthEpoch();
    if (disposed || !isAuthenticated()) {
      return Promise.resolve({ ok: false, staleAuth: true });
    }
    const trimmedId = id.trim();
    if (!trimmedId || !isPendingDecisionAction(decision)) {
      return Promise.resolve({ ok: false });
    }

    const existing = inFlightResolves.get(trimmedId);
    if (existing && existing.epoch === authEpoch) {
      if (existing.decision === decision) {
        return existing.promise.then((res) => ({ ...res, deduplicated: true }));
      }
      return Promise.resolve({ ok: false, inFlight: true });
    }

    const requestEpoch = authEpoch;
    const existingIndex = items.findIndex((item) => item.id === trimmedId);
    const removedItem = existingIndex >= 0 ? items[existingIndex] : undefined;
    const fetchSeqAtStart = authoritativeFetchSeq;

    mutationVersion += 1;
    if (removedItem) {
      items = items.filter((item) => item.id !== trimmedId);
    }
    resolvingMap.set(trimmedId, { id: trimmedId, action: decision, startedAt: now() });

    const payload: ResolvePendingDecisionRequest = {
      decision,
      ...(opts.reason ? { reason: opts.reason } : {}),
      idempotencyKey: opts.idempotencyKey ?? `web-${trimmedId}-${decision}`,
      originChannel: opts.originChannel ?? "web",
    };

    const resolveRecord: InFlightResolveRecord = {
      epoch: requestEpoch,
      decision,
      promise: Promise.resolve({ ok: false }),
    };

    const run = (async (): Promise<PendingDecisionResolveOutcome> => {
      try {
        const response = await deps.resolveItem(trimmedId, payload);
        const isOwner = inFlightResolves.get(trimmedId) === resolveRecord;
        if (isOwner) {
          inFlightResolves.delete(trimmedId);
          resolvingMap.delete(trimmedId);
        }

        if (!isCurrentEpoch(requestEpoch)) {
          syncAuthEpoch();
          return { ok: false, staleAuth: true };
        }
        emit();
        deps.onResolved?.({ id: trimmedId, decision, conflict: false, response });
        return { ok: true, response };
      } catch (err: unknown) {
        const isOwner = inFlightResolves.get(trimmedId) === resolveRecord;
        if (isOwner) {
          inFlightResolves.delete(trimmedId);
          resolvingMap.delete(trimmedId);
        }

        const classified = classifyError(err);
        if (classified.staleAuth || !isCurrentEpoch(requestEpoch)) {
          syncAuthEpoch();
          return { ok: false, staleAuth: true };
        }

        if (classified.status === 409) {
          emit();
          void refresh({ silent: true, force: true });
          deps.onResolved?.({ id: trimmedId, decision, conflict: true });
          return { ok: false, conflict: true, error: err };
        }

        // Item-level optimistic rollback: restore only this item if no newer authoritative
        // server list has superseded it and it is not already present.
        if (
          removedItem &&
          authoritativeFetchSeq === fetchSeqAtStart &&
          !items.some((item) => item.id === trimmedId)
        ) {
          const insertAt = Math.min(existingIndex, items.length);
          const next = [...items];
          next.splice(insertAt, 0, removedItem);
          items = next;
        }
        emit();
        if (opts.refreshOnError !== false) {
          void refresh({ silent: true, force: true });
        }
        return { ok: false, error: err };
      }
    })();

    resolveRecord.promise = run;
    inFlightResolves.set(trimmedId, resolveRecord);
    emit();
    return run;
  };

  const setVisible = (nextVisible: boolean): void => {
    if (disposed || visible === nextVisible) return;
    visible = nextVisible;
    if (!visible) {
      clearPollTimer();
      emit();
      return;
    }
    emit();
    if (active && isAuthenticated()) {
      void refresh({ silent: true });
    }
  };

  const setWsConnected = (nextConnected: boolean): void => {
    if (disposed || wsConnected === nextConnected) return;
    wsConnected = nextConnected;
    emit();
    scheduleNextPoll();
  };

  const setPollIntervalMs = (ms: number | null): void => {
    if (disposed) return;
    const normalized = ms === null ? null : Math.max(0, ms);
    if (pollIntervalOverrideMs === normalized) return;
    pollIntervalOverrideMs = normalized;
    emit();
    if (computeEffectivePollMs() <= 0) {
      clearPollTimer();
    } else {
      scheduleNextPoll();
    }
  };

  const setActive = (nextActive: boolean): void => {
    if (disposed || active === nextActive) return;
    active = nextActive;
    if (!active) {
      clearAllTimers();
      return;
    }
    scheduleNextPoll();
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    active = false;
    clearAllTimers();
    listeners.clear();
    resolvingMap.clear();
    inFlightResolves.clear();
    inFlightFetch = null;
  };

  return {
    subscribe: (listener) => {
      if (disposed) return () => {};
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    refresh,
    resolve,
    setVisible,
    setWsConnected,
    setPollIntervalMs,
    setActive,
    syncAuthEpoch,
    dispose,
  };
}

export { PENDING_DECISION_SOURCES, PENDING_DECISION_SOURCE_LABELS };
