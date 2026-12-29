/**
 * Wire payload for GET /api/admin/trace/:traceId. Never infer missing timings:
 * a missing or out-of-order measurement has a null duration and "missing" status.
 * Database rows, query options and client request state are not wire types.
 */
export type TraceWaterfallStageKey =
  | "queue"
  | "routing"
  | "first_visible"
  | "engine"
  | "tools"
  | "persist";

export type TraceWaterfallStageStatus = "ok" | "warn" | "error" | "missing";

export interface TraceWaterfallStage {
  key: TraceWaterfallStageKey;
  label: string;
  offsetMs: number | null;
  durationMs: number | null;
  status: TraceWaterfallStageStatus;
  startedAt: string | null;
  endedAt: string | null;
  source: string;
  detail: string | null;
}

export interface TraceWaterfallTag {
  kind: "error" | "recovery" | "status" | "info";
  code: string;
  label: string;
  source: string;
}

export interface TraceWaterfallMetadata {
  dispatchId: string | null;
  requestId: string | null;
  billingRequestId: string | null;
  sessionId: string | null;
  attemptNo: number | null;
  dispatchStatus: string | null;
  dispatchOutcome: string | null;
  failureCode: string | null;
  conflictReason: string | null;
  resolution: string | null;
  clientNotified: boolean | null;
  firstVisibleKind: string | null;
  runtimeToolCalls: number | null;
  runtimeTotalMs: number | null;
  upstreamCalls: number | null;
  upstreamTtftMs: number | null;
  upstreamStreamMs: number | null;
  upstreamOutcome: string | null;
  materializationStatus: string | null;
  controlPlaneRelease: string | null;
  controlPlaneCommit: string | null;
  runtimeRelease: string | null;
  runtimeSourceCommit: string | null;
  runtimeBootHash: string | null;
  bundleRev: string | null;
  clientBuild: string | null;
}

export interface TraceWaterfallPayload {
  schemaVersion: 1;
  traceId: string;
  anchorStartAt: string | null;
  anchorEndAt: string | null;
  totalDurationMs: number | null;
  measuredStageCount: number;
  missingStageCount: number;
  stages: TraceWaterfallStage[];
  metadata: TraceWaterfallMetadata;
  tags: TraceWaterfallTag[];
  gaps: string[];
  sources: string[];
}
