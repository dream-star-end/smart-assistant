import type {
  ListPendingDecisionsResponse,
  PendingDecisionAction,
  PendingDecisionItem,
  PendingDecisionSource,
  PendingDecisionWarning,
  ResolvePendingDecisionRequest,
  ResolvePendingDecisionResponse,
} from "@openclaude/protocol/browser";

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
