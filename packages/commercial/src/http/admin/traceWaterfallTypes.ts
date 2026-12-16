/**
 * Read-only phased timing waterfall enrichment for `GET /api/admin/trace/:traceId`.
 *
 * Strictly uses static parameterized SQL (`$1`, `$2`) against existing read-only
 * observability tables (`turn_traces`, `turn_dispatches`, `turn_upstream_performance`,
 * `turn_runtime_observations`, `turn_tape_materialization_jobs`, `agent_audit`,
 * `product_friction_events`).
 *
 * Honesty invariant: whenever a stage's start/end timestamp or duration metric is
 * absent or out of order, it returns `durationMs: null` and `status: "missing"`
 * without ever synthesizing or interpolating fake latencies.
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

export interface TraceBaseRow {
  trace_id: string;
  user_id: string;
  session_key: string;
  agent_id: string | null;
  model: string | null;
  created_at: Date | string;
}

export interface TraceExtendedRow {
  dispatch_id: string | null;
  request_id: string | null;
  control_plane_release: string | null;
  control_plane_commit: string | null;
  runtime_release: string | null;
  runtime_source_commit: string | null;
  runtime_boot_hash: string | null;
  bundle_rev: string | null;
  client_build: string | null;
  first_visible_at: Date | string | null;
  first_visible_kind: string | null;
  runtime_total_ms: string | number | null;
  runtime_tool_calls: number | null;
  runtime_observed_at: Date | string | null;
}

export interface TraceDispatchRow {
  dispatch_id: string;
  session_id: string;
  billing_request_id: string;
  attempt_no: number;
  status: string;
  outcome: string | null;
  failure_code: string | null;
  conflict_reason: string | null;
  resolution: string | null;
  client_notified: boolean;
  admitted_at: Date | string;
  accepted_at: Date | string | null;
  last_attempt_at: Date | string | null;
  terminal_at: Date | string | null;
  visible_at: string | number | null;
  shutdown_ctx: Record<string, unknown> | null;
}

export interface TraceUpstreamRow {
  request_id: string;
  ttft_ms: number | null;
  stream_ms: number | null;
  outcome: string;
  observed_at: Date | string;
}

export interface TraceRuntimeObsRow {
  duration_ms: string | number;
  tool_calls: number;
  runtime_release: string | null;
  runtime_source_commit: string | null;
  runtime_boot_hash: string | null;
  observed_at: Date | string;
}

export interface TraceMaterializationRow {
  status: string;
  attempt: number;
  last_error: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface TraceToolAuditRow {
  tool: string;
  duration_ms: number | null;
  success: boolean;
  error_msg: string | null;
  occurred_at: Date | string;
}

export interface TraceFrictionRow {
  surface: string;
  stage: string;
  code: string;
  outcome: string;
  attempts: number;
  latency_ms: number | null;
}

export interface TraceWaterfallInput {
  base: TraceBaseRow;
  extended: TraceExtendedRow | null;
  dispatch: TraceDispatchRow | null;
  upstreamRows: TraceUpstreamRow[];
  runtimeObs: TraceRuntimeObsRow | null;
  materializationRows: TraceMaterializationRow[];
  toolAuditRows: TraceToolAuditRow[];
  frictionRows: TraceFrictionRow[];
  initialGaps?: string[];
}

export interface LoadTraceWaterfallOptions {
  /** Bounded timeout (ms) for each optional enrichment query so slow tables never block legacy trace lookup. */
  optionalQueryTimeoutMs?: number;
}

export const SQL_TRACE_EXTENDED = `
SELECT dispatch_id::text AS dispatch_id,
       request_id,
       control_plane_release,
       control_plane_commit,
       runtime_release,
       runtime_source_commit,
       runtime_boot_hash,
       bundle_rev,
       client_build,
       first_visible_at,
       first_visible_kind,
       runtime_total_ms,
       runtime_tool_calls,
       runtime_observed_at
  FROM turn_traces
 WHERE trace_id = $1
 LIMIT 1`;

export const SQL_DISPATCH_BY_ID = `
SELECT dispatch_id::text AS dispatch_id,
       session_id,
       billing_request_id,
       attempt_no,
       status,
       outcome,
       failure_code,
       conflict_reason,
       resolution,
       client_notified,
       admitted_at,
       accepted_at,
       last_attempt_at,
       terminal_at,
       visible_at,
       shutdown_ctx
  FROM turn_dispatches
 WHERE dispatch_id = $1::uuid
 LIMIT 1`;

export const SQL_DISPATCH_BY_BILLING_REQUEST = `
SELECT dispatch_id::text AS dispatch_id,
       session_id,
       billing_request_id,
       attempt_no,
       status,
       outcome,
       failure_code,
       conflict_reason,
       resolution,
       client_notified,
       admitted_at,
       accepted_at,
       last_attempt_at,
       terminal_at,
       visible_at,
       shutdown_ctx
  FROM turn_dispatches
 WHERE billing_request_id = $1
 LIMIT 1`;

export const SQL_DISPATCH_BY_USER_AND_TRACE = `
SELECT dispatch_id::text AS dispatch_id,
       session_id,
       billing_request_id,
       attempt_no,
       status,
       outcome,
       failure_code,
       conflict_reason,
       resolution,
       client_notified,
       admitted_at,
       accepted_at,
       last_attempt_at,
       terminal_at,
       visible_at,
       shutdown_ctx
  FROM turn_dispatches
 WHERE user_id = $2::bigint
   AND trace_id = $1
 ORDER BY admitted_at DESC
 LIMIT 1`;

export const SQL_DISPATCH_BY_TRACE = `
SELECT dispatch_id::text AS dispatch_id,
       session_id,
       billing_request_id,
       attempt_no,
       status,
       outcome,
       failure_code,
       conflict_reason,
       resolution,
       client_notified,
       admitted_at,
       accepted_at,
       last_attempt_at,
       terminal_at,
       visible_at,
       shutdown_ctx
  FROM turn_dispatches
 WHERE trace_id = $1
 ORDER BY admitted_at DESC
 LIMIT 1`;

export const SQL_UPSTREAM_BY_DISPATCH = `
SELECT request_id, ttft_ms, stream_ms, outcome, observed_at
  FROM turn_upstream_performance
 WHERE dispatch_id = $1::uuid
 ORDER BY observed_at ASC
 LIMIT 20`;

export const SQL_UPSTREAM_BY_REQUEST = `
SELECT request_id, ttft_ms, stream_ms, outcome, observed_at
  FROM turn_upstream_performance
 WHERE request_id = $1
 ORDER BY observed_at ASC
 LIMIT 20`;

export const SQL_RUNTIME_OBS_BY_TRACE = `
SELECT duration_ms, tool_calls, runtime_release, runtime_source_commit, runtime_boot_hash, observed_at
  FROM turn_runtime_observations
 WHERE trace_id = $1
 ORDER BY observed_at DESC
 LIMIT 1`;

export const SQL_RUNTIME_OBS_BY_DISPATCH = `
SELECT duration_ms, tool_calls, runtime_release, runtime_source_commit, runtime_boot_hash, observed_at
  FROM turn_runtime_observations
 WHERE dispatch_id = $1::uuid
 ORDER BY observed_at DESC
 LIMIT 1`;

export const SQL_MATERIALIZATION_BY_SESSION_AND_DISPATCH = `
SELECT status, attempt, last_error, created_at, updated_at
  FROM turn_tape_materialization_jobs
 WHERE dispatch_id = $1::uuid
   AND session_id = $2
 ORDER BY created_at ASC
 LIMIT 20`;

export const SQL_MATERIALIZATION_BY_DISPATCH = `
SELECT status, attempt, last_error, created_at, updated_at
  FROM turn_tape_materialization_jobs
 WHERE dispatch_id = $1::uuid
 ORDER BY created_at ASC
 LIMIT 20`;

export const SQL_TOOL_AUDIT_BY_TRACE = `
SELECT tool, duration_ms, success, error_msg, occurred_at
  FROM agent_audit
 WHERE trace_id = $1
 ORDER BY occurred_at ASC
 LIMIT 50`;

export const SQL_TOOL_AUDIT_BY_DISPATCH = `
SELECT tool, duration_ms, success, error_msg, occurred_at
  FROM agent_audit
 WHERE dispatch_id = $1::uuid
 ORDER BY occurred_at ASC
 LIMIT 50`;

export const SQL_FRICTION_BY_USER_WINDOW_AND_TRACE = `
SELECT surface, stage, code, outcome, attempts, latency_ms
  FROM product_friction_events
 WHERE trace_id = $1
   AND user_id = $2::bigint
   AND created_at >= $3::timestamptz - interval '5 minutes'
   AND created_at <= $3::timestamptz + interval '24 hours'
 ORDER BY created_at ASC
 LIMIT 20`;

export const SQL_FRICTION_BY_WINDOW_AND_TRACE = `
SELECT surface, stage, code, outcome, attempts, latency_ms
  FROM product_friction_events
 WHERE trace_id = $1
   AND created_at >= $2::timestamptz - interval '5 minutes'
   AND created_at <= $2::timestamptz + interval '24 hours'
 ORDER BY created_at ASC
 LIMIT 20`;

export const SQL_FRICTION_BY_TRACE = `
SELECT surface, stage, code, outcome, attempts, latency_ms
  FROM product_friction_events
 WHERE trace_id = $1
 ORDER BY created_at ASC
 LIMIT 20`;

export function toEpochMs(v: Date | string | number | null | undefined): number | null {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) {
    const t = v.getTime();
    return Number.isFinite(t) ? t : null;
  }
  if (typeof v === "number") {
    return Number.isFinite(v) && v > 0 ? Math.trunc(v) : null;
  }
  const s = v.trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) ? parsed : null;
}

export function toIsoFromMs(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

export function toNonNegInt(v: string | number | null | undefined): number | null {
  if (v === null || v === undefined) return null;
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n);
}

export function elapsedMs(
  startMs: number | null,
  endMs: number | null,
  label: string,
  gaps: string[],
): number | null {
  if (startMs === null || endMs === null) return null;
  const diff = endMs - startMs;
  if (diff < 0) {
    gaps.push(`out-of-order:${label}`);
    return null;
  }
  return Math.round(diff);
}

export function offsetFromAnchor(anchorMs: number | null, pointMs: number | null): number | null {
  if (anchorMs === null || pointMs === null) return null;
  const diff = pointMs - anchorMs;
  return diff >= 0 ? Math.round(diff) : null;
}

export function isSchemaMissingError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === "42P01" || code === "42703";
}

export function isQueryTimeoutError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === "57014";
}

export function formatStageFailure(outcome: string | null | undefined): boolean {
  return outcome === "crashed" || outcome === "executed_error" || outcome === "not_accepted";
}

