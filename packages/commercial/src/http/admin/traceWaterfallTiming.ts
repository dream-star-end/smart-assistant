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

import { query, type QueryRunner } from "../../db/queries.js";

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

const SQL_TRACE_EXTENDED = `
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

const SQL_DISPATCH_BY_ID = `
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

const SQL_DISPATCH_BY_TRACE = `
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

const SQL_UPSTREAM_BY_DISPATCH = `
SELECT request_id, ttft_ms, stream_ms, outcome, observed_at
  FROM turn_upstream_performance
 WHERE dispatch_id = $1::uuid
 ORDER BY observed_at ASC
 LIMIT 20`;

const SQL_UPSTREAM_BY_REQUEST = `
SELECT request_id, ttft_ms, stream_ms, outcome, observed_at
  FROM turn_upstream_performance
 WHERE request_id = $1
 ORDER BY observed_at ASC
 LIMIT 20`;

const SQL_RUNTIME_OBS_BY_TRACE = `
SELECT duration_ms, tool_calls, runtime_release, runtime_source_commit, runtime_boot_hash, observed_at
  FROM turn_runtime_observations
 WHERE trace_id = $1
 ORDER BY observed_at DESC
 LIMIT 1`;

const SQL_RUNTIME_OBS_BY_DISPATCH = `
SELECT duration_ms, tool_calls, runtime_release, runtime_source_commit, runtime_boot_hash, observed_at
  FROM turn_runtime_observations
 WHERE dispatch_id = $1::uuid
 ORDER BY observed_at DESC
 LIMIT 1`;

const SQL_MATERIALIZATION_BY_DISPATCH = `
SELECT status, attempt, last_error, created_at, updated_at
  FROM turn_tape_materialization_jobs
 WHERE dispatch_id = $1::uuid
 ORDER BY created_at ASC
 LIMIT 20`;

const SQL_TOOL_AUDIT_BY_TRACE = `
SELECT tool, duration_ms, success, error_msg, occurred_at
  FROM agent_audit
 WHERE trace_id = $1
 ORDER BY occurred_at ASC
 LIMIT 50`;

const SQL_TOOL_AUDIT_BY_DISPATCH = `
SELECT tool, duration_ms, success, error_msg, occurred_at
  FROM agent_audit
 WHERE dispatch_id = $1::uuid
 ORDER BY occurred_at ASC
 LIMIT 50`;

const SQL_FRICTION_BY_TRACE = `
SELECT surface, stage, code, outcome, attempts, latency_ms
  FROM product_friction_events
 WHERE trace_id = $1
 ORDER BY created_at ASC
 LIMIT 20`;

function toEpochMs(v: Date | string | number | null | undefined): number | null {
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

function toIsoFromMs(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

function toNonNegInt(v: string | number | null | undefined): number | null {
  if (v === null || v === undefined) return null;
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n);
}

function elapsedMs(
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

function offsetFromAnchor(anchorMs: number | null, pointMs: number | null): number | null {
  if (anchorMs === null || pointMs === null) return null;
  const diff = pointMs - anchorMs;
  return diff >= 0 ? Math.round(diff) : null;
}

function isSchemaMissingError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === "42P01" || code === "42703";
}

function formatStageFailure(outcome: string | null | undefined): boolean {
  return outcome === "crashed" || outcome === "executed_error" || outcome === "not_accepted";
}

function buildQueueStage(
  dispatch: TraceDispatchRow | null,
  anchorMs: number | null,
  gaps: string[],
): TraceWaterfallStage {
  const admittedMs = toEpochMs(dispatch?.admitted_at);
  const acceptedMs = toEpochMs(dispatch?.accepted_at);
  const durationMs = elapsedMs(admittedMs, acceptedMs, "queue(admitted_at->accepted_at)", gaps);
  if (durationMs === null) {
    return {
      key: "queue",
      label: "队列准入",
      offsetMs: null,
      durationMs: null,
      status: "missing",
      startedAt: toIsoFromMs(admittedMs),
      endedAt: toIsoFromMs(acceptedMs),
      source: "turn_dispatches(admitted_at→accepted_at)",
      detail: dispatch ? "缺少 accepted_at 时间戳" : "未关联 turn_dispatches 记录",
    };
  }
  const status: TraceWaterfallStageStatus =
    dispatch?.outcome === "not_accepted" ? "error" : "ok";
  return {
    key: "queue",
    label: "队列准入",
    offsetMs: offsetFromAnchor(anchorMs, admittedMs),
    durationMs,
    status,
    startedAt: toIsoFromMs(admittedMs),
    endedAt: toIsoFromMs(acceptedMs),
    source: "turn_dispatches(admitted_at→accepted_at)",
    detail:
      dispatch && dispatch.attempt_no > 1
        ? `尝试次数 #${dispatch.attempt_no}`
        : "受理入队至网关接单",
  };
}

function buildRoutingStage(
  dispatch: TraceDispatchRow | null,
  upstreamRows: TraceUpstreamRow[],
  anchorMs: number | null,
): TraceWaterfallStage {
  const firstWithTtft = upstreamRows.find((r) => toNonNegInt(r.ttft_ms) !== null);
  const ttftMs = firstWithTtft ? toNonNegInt(firstWithTtft.ttft_ms) : null;
  const acceptedMs = toEpochMs(dispatch?.accepted_at);
  const hasUpstreamErr = upstreamRows.some((r) => r.outcome !== "success");

  if (ttftMs === null) {
    return {
      key: "routing",
      label: "路由与上游首包",
      offsetMs: null,
      durationMs: null,
      status: "missing",
      startedAt: toIsoFromMs(acceptedMs),
      endedAt: null,
      source: "turn_upstream_performance.ttft_ms",
      detail:
        upstreamRows.length > 0
          ? `上游记录 ${upstreamRows.length} 次，但 ttft_ms 未采集`
          : "未关联 turn_upstream_performance 记录",
    };
  }
  const startMs = acceptedMs ?? anchorMs;
  const endMs = startMs !== null ? startMs + ttftMs : null;
  return {
    key: "routing",
    label: "路由与上游首包",
    offsetMs: offsetFromAnchor(anchorMs, startMs),
    durationMs: ttftMs,
    status: hasUpstreamErr ? "error" : "ok",
    startedAt: toIsoFromMs(startMs),
    endedAt: toIsoFromMs(endMs),
    source: "turn_upstream_performance.ttft_ms",
    detail:
      upstreamRows.length > 1
        ? `首次上游 TTFT（本回合共 ${upstreamRows.length} 次上游调用）`
        : "上游建连至首包 TTFT",
  };
}

function buildFirstVisibleStage(
  base: TraceBaseRow,
  extended: TraceExtendedRow | null,
  dispatch: TraceDispatchRow | null,
  anchorMs: number | null,
  gaps: string[],
): TraceWaterfallStage {
  const firstVisibleMs = toEpochMs(extended?.first_visible_at);
  const acceptedMs = toEpochMs(dispatch?.accepted_at);
  const admittedMs = toEpochMs(dispatch?.admitted_at);
  const traceCreatedMs = toEpochMs(base.created_at);
  const startMs = acceptedMs ?? admittedMs ?? traceCreatedMs;
  const startSource =
    acceptedMs !== null
      ? "turn_dispatches.accepted_at"
      : admittedMs !== null
        ? "turn_dispatches.admitted_at"
        : "turn_traces.created_at";
  const durationMs = elapsedMs(
    startMs,
    firstVisibleMs,
    "first_visible(start->first_visible_at)",
    gaps,
  );
  const kind = extended?.first_visible_kind ?? null;
  if (durationMs === null) {
    return {
      key: "first_visible",
      label: "首字可见",
      offsetMs: null,
      durationMs: null,
      status: "missing",
      startedAt: toIsoFromMs(startMs),
      endedAt: toIsoFromMs(firstVisibleMs),
      source: `${startSource}→turn_traces.first_visible_at`,
      detail: firstVisibleMs === null ? "未采集 first_visible_at" : "首字时间早于起点时间戳",
    };
  }
  return {
    key: "first_visible",
    label: "首字可见",
    offsetMs: offsetFromAnchor(anchorMs, startMs),
    durationMs,
    status: "ok",
    startedAt: toIsoFromMs(startMs),
    endedAt: toIsoFromMs(firstVisibleMs),
    source: `${startSource}→turn_traces.first_visible_at`,
    detail: kind ? `首现内容类型: ${kind}` : "用户可见首包到达",
  };
}

function buildEngineStage(
  extended: TraceExtendedRow | null,
  dispatch: TraceDispatchRow | null,
  upstreamRows: TraceUpstreamRow[],
  runtimeObs: TraceRuntimeObsRow | null,
  anchorMs: number | null,
  gaps: string[],
): TraceWaterfallStage {
  const acceptedMs = toEpochMs(dispatch?.accepted_at);
  const terminalMs = toEpochMs(dispatch?.terminal_at);
  const observedMs = toEpochMs(extended?.runtime_observed_at ?? runtimeObs?.observed_at);
  const runtimeMs =
    toNonNegInt(extended?.runtime_total_ms) ?? toNonNegInt(runtimeObs?.duration_ms);
  const streamValues = upstreamRows
    .map((r) => toNonNegInt(r.stream_ms))
    .filter((v): v is number => v !== null);
  const totalStreamMs =
    streamValues.length > 0 ? streamValues.reduce((acc, v) => acc + v, 0) : null;
  const hasUpstreamErr = upstreamRows.some((r) => r.outcome !== "success");

  const statusForMeasured = (): TraceWaterfallStageStatus => {
    if (formatStageFailure(dispatch?.outcome) || hasUpstreamErr) return "error";
    if (dispatch?.outcome === "interrupted") return "warn";
    return "ok";
  };

  if (runtimeMs !== null) {
    const startMs =
      acceptedMs ?? (observedMs !== null ? Math.max(anchorMs ?? 0, observedMs - runtimeMs) : null);
    const endMs = observedMs ?? (startMs !== null ? startMs + runtimeMs : null);
    const source =
      toNonNegInt(extended?.runtime_total_ms) !== null
        ? "turn_traces.runtime_total_ms"
        : "turn_runtime_observations.duration_ms";
    return {
      key: "engine",
      label: "引擎执行",
      offsetMs: offsetFromAnchor(anchorMs, startMs),
      durationMs: runtimeMs,
      status: statusForMeasured(),
      startedAt: toIsoFromMs(startMs),
      endedAt: toIsoFromMs(endMs),
      source,
      detail:
        totalStreamMs !== null
          ? `运行态总耗时（含上游流式累计 ${totalStreamMs} ms）`
          : "容器运行态完整执行耗时",
    };
  }

  if (totalStreamMs !== null) {
    return {
      key: "engine",
      label: "引擎执行",
      offsetMs: offsetFromAnchor(anchorMs, acceptedMs ?? anchorMs),
      durationMs: totalStreamMs,
      status: statusForMeasured(),
      startedAt: toIsoFromMs(acceptedMs),
      endedAt: toIsoFromMs(terminalMs),
      source: "turn_upstream_performance.stream_ms",
      detail: `上游流式累计耗时（${streamValues.length} 次调用）`,
    };
  }

  const dispatchExecMs = elapsedMs(acceptedMs, terminalMs, "engine(accepted_at->terminal_at)", gaps);
  if (dispatchExecMs !== null) {
    return {
      key: "engine",
      label: "引擎执行",
      offsetMs: offsetFromAnchor(anchorMs, acceptedMs),
      durationMs: dispatchExecMs,
      status: statusForMeasured(),
      startedAt: toIsoFromMs(acceptedMs),
      endedAt: toIsoFromMs(terminalMs),
      source: "turn_dispatches(accepted_at→terminal_at)",
      detail: "接单至终态耗时（未单独上报 runtime_total_ms）",
    };
  }

  return {
    key: "engine",
    label: "引擎执行",
    offsetMs: null,
    durationMs: null,
    status: "missing",
    startedAt: toIsoFromMs(acceptedMs),
    endedAt: toIsoFromMs(terminalMs ?? observedMs),
    source: "turn_traces.runtime_total_ms",
    detail: "未采集引擎执行耗时与流式耗时",
  };
}

function buildToolsStage(
  extended: TraceExtendedRow | null,
  runtimeObs: TraceRuntimeObsRow | null,
  toolAuditRows: TraceToolAuditRow[],
  anchorMs: number | null,
): TraceWaterfallStage {
  const runtimeToolCalls =
    toNonNegInt(extended?.runtime_tool_calls) ?? toNonNegInt(runtimeObs?.tool_calls);
  const measuredAudit = toolAuditRows.filter((r) => toNonNegInt(r.duration_ms) !== null);
  const failedCount = toolAuditRows.filter((r) => !r.success).length;

  if (measuredAudit.length > 0) {
    const durationMs = measuredAudit.reduce((sum, r) => sum + (toNonNegInt(r.duration_ms) ?? 0), 0);
    const epochs = toolAuditRows
      .map((r) => toEpochMs(r.occurred_at))
      .filter((v): v is number => v !== null);
    const startedMs = epochs.length > 0 ? Math.min(...epochs) : null;
    const endedMs = epochs.length > 0 ? Math.max(...epochs) : null;
    const detailParts = [`审计 ${toolAuditRows.length} 次`];
    if (failedCount > 0) detailParts.push(`失败 ${failedCount} 次`);
    if (runtimeToolCalls !== null) detailParts.push(`运行态总调用 ${runtimeToolCalls} 次`);
    return {
      key: "tools",
      label: "工具调用",
      offsetMs: offsetFromAnchor(anchorMs, startedMs),
      durationMs,
      status: failedCount > 0 ? "error" : "ok",
      startedAt: toIsoFromMs(startedMs),
      endedAt: toIsoFromMs(endedMs),
      source: "agent_audit.duration_ms",
      detail: detailParts.join(" · "),
    };
  }

  if (runtimeToolCalls === 0) {
    return {
      key: "tools",
      label: "工具调用",
      offsetMs: null,
      durationMs: 0,
      status: "ok",
      startedAt: null,
      endedAt: null,
      source:
        toNonNegInt(extended?.runtime_tool_calls) !== null
          ? "turn_traces.runtime_tool_calls"
          : "turn_runtime_observations.tool_calls",
      detail: "本回合无工具调用（0 次）",
    };
  }

  return {
    key: "tools",
    label: "工具调用",
    offsetMs: null,
    durationMs: null,
    status: "missing",
    startedAt: null,
    endedAt: null,
    source: "agent_audit.duration_ms",
    detail:
      runtimeToolCalls !== null
        ? `运行态记录 ${runtimeToolCalls} 次工具调用，但未采集分项耗时`
        : "未采集工具调用耗时",
  };
}

function buildPersistStage(
  dispatch: TraceDispatchRow | null,
  materializationRows: TraceMaterializationRow[],
  anchorMs: number | null,
  gaps: string[],
): TraceWaterfallStage {
  if (materializationRows.length > 0) {
    const startEpochs = materializationRows
      .map((r) => toEpochMs(r.created_at))
      .filter((v): v is number => v !== null);
    const endEpochs = materializationRows
      .map((r) => toEpochMs(r.updated_at))
      .filter((v): v is number => v !== null);
    const startedMs = startEpochs.length > 0 ? Math.min(...startEpochs) : null;
    const endedMs = endEpochs.length > 0 ? Math.max(...endEpochs) : null;
    const hasFailed = materializationRows.some((r) => r.status === "failed");
    const allComplete = materializationRows.every((r) => r.status === "complete");
    const isTerminal = hasFailed || allComplete;

    if (isTerminal) {
      const durationMs = elapsedMs(
        startedMs,
        endedMs,
        "persist(materialization created_at->updated_at)",
        gaps,
      );
      if (durationMs !== null) {
        const errText = materializationRows.find((r) => r.last_error)?.last_error ?? null;
        return {
          key: "persist",
          label: "落盘与物化",
          offsetMs: offsetFromAnchor(anchorMs, startedMs),
          durationMs,
          status: hasFailed ? "error" : "ok",
          startedAt: toIsoFromMs(startedMs),
          endedAt: toIsoFromMs(endedMs),
          source: "turn_tape_materialization_jobs(created_at→updated_at)",
          detail: hasFailed
            ? `物化失败${errText ? `：${errText.slice(0, 120)}` : ""}`
            : `物化完成（${materializationRows.length} 个作业）`,
        };
      }
    } else {
      return {
        key: "persist",
        label: "落盘与物化",
        offsetMs: null,
        durationMs: null,
        status: "missing",
        startedAt: toIsoFromMs(startedMs),
        endedAt: null,
        source: "turn_tape_materialization_jobs",
        detail: `物化作业进行中（状态: ${materializationRows.map((r) => r.status).join(", ")}）`,
      };
    }
  }

  const visibleMs = toEpochMs(dispatch?.visible_at);
  const terminalMs = toEpochMs(dispatch?.terminal_at);
  const durationMs = elapsedMs(visibleMs, terminalMs, "persist(visible_at->terminal_at)", gaps);
  if (durationMs !== null) {
    return {
      key: "persist",
      label: "落盘与物化",
      offsetMs: offsetFromAnchor(anchorMs, visibleMs),
      durationMs,
      status: "ok",
      startedAt: toIsoFromMs(visibleMs),
      endedAt: toIsoFromMs(terminalMs),
      source: "turn_dispatches(visible_at→terminal_at)",
      detail: "可见落点至终态收敛耗时",
    };
  }

  return {
    key: "persist",
    label: "落盘与物化",
    offsetMs: null,
    durationMs: null,
    status: "missing",
    startedAt: toIsoFromMs(visibleMs),
    endedAt: toIsoFromMs(terminalMs),
    source: "turn_tape_materialization_jobs",
    detail: "未采集物化作业或落盘起止时间",
  };
}

function buildTags(
  dispatch: TraceDispatchRow | null,
  upstreamRows: TraceUpstreamRow[],
  materializationRows: TraceMaterializationRow[],
  toolAuditRows: TraceToolAuditRow[],
  frictionRows: TraceFrictionRow[],
): TraceWaterfallTag[] {
  const tags: TraceWaterfallTag[] = [];

  if (dispatch) {
    if (dispatch.outcome) {
      tags.push({
        kind: formatStageFailure(dispatch.outcome)
          ? "error"
          : dispatch.outcome === "interrupted"
            ? "recovery"
            : "status",
        code: dispatch.outcome.toUpperCase(),
        label: `调度终态: ${dispatch.outcome}`,
        source: "turn_dispatches.outcome",
      });
    } else {
      tags.push({
        kind: dispatch.status === "manual_reconcile" ? "error" : "info",
        code: dispatch.status.toUpperCase(),
        label: `调度状态: ${dispatch.status}`,
        source: "turn_dispatches.status",
      });
    }
    if (dispatch.failure_code) {
      tags.push({
        kind: dispatch.failure_code === "USER_CANCELLED" ? "info" : "error",
        code: dispatch.failure_code,
        label: `失败码: ${dispatch.failure_code}`,
        source: "turn_dispatches.failure_code",
      });
    }
    if (dispatch.conflict_reason) {
      tags.push({
        kind: "error",
        code: dispatch.conflict_reason,
        label: `冲突原因: ${dispatch.conflict_reason}`,
        source: "turn_dispatches.conflict_reason",
      });
    }
    if (dispatch.resolution) {
      tags.push({
        kind: "recovery",
        code: dispatch.resolution,
        label: `收敛处置: ${dispatch.resolution}`,
        source: "turn_dispatches.resolution",
      });
    }
    if (dispatch.attempt_no > 1) {
      tags.push({
        kind: "recovery",
        code: `ATTEMPT_${dispatch.attempt_no}`,
        label: `重试执行（第 ${dispatch.attempt_no} 次）`,
        source: "turn_dispatches.attempt_no",
      });
    }
    const exitReason = dispatch.shutdown_ctx?.gatewayExitReason;
    if (typeof exitReason === "string" && exitReason.trim().length > 0) {
      tags.push({
        kind: "recovery",
        code: exitReason.trim(),
        label: `停机重启证据: ${exitReason.trim()}`,
        source: "turn_dispatches.shutdown_ctx",
      });
    }
  }

  for (const up of upstreamRows) {
    if (up.outcome !== "success") {
      tags.push({
        kind: "error",
        code: `UPSTREAM_${up.outcome.toUpperCase()}`,
        label: `上游调用异常: ${up.outcome}`,
        source: "turn_upstream_performance.outcome",
      });
    }
  }

  if (materializationRows.some((r) => r.status === "failed")) {
    tags.push({
      kind: "error",
      code: "MATERIALIZATION_FAILED",
      label: "Tape 物化作业失败",
      source: "turn_tape_materialization_jobs.status",
    });
  }

  const failedTools = toolAuditRows.filter((r) => !r.success);
  if (failedTools.length > 0) {
    tags.push({
      kind: "error",
      code: "TOOL_AUDIT_FAILED",
      label: `工具失败 ${failedTools.length} 次（${failedTools[0]!.tool}）`,
      source: "agent_audit.success",
    });
  }

  for (const fr of frictionRows) {
    const kind: TraceWaterfallTag["kind"] =
      fr.outcome === "recovered" || fr.outcome === "succeeded"
        ? "recovery"
        : fr.outcome === "failed" || fr.outcome === "abandoned"
          ? "error"
          : "info";
    tags.push({
      kind,
      code: fr.code,
      label: `${fr.surface}/${fr.stage} · ${fr.outcome}${fr.attempts > 1 ? ` (${fr.attempts}次)` : ""}`,
      source: "product_friction_events",
    });
  }

  return tags;
}

/** Pure builder: projects raw DB rows into a strictly honest phased waterfall payload. */
export function buildTraceWaterfall(input: TraceWaterfallInput): TraceWaterfallPayload {
  const gaps: string[] = [...(input.initialGaps ?? [])];
  const { base, extended, dispatch, upstreamRows, runtimeObs, materializationRows, toolAuditRows, frictionRows } =
    input;

  const sources: string[] = ["turn_traces"];
  if (dispatch) sources.push("turn_dispatches");
  if (upstreamRows.length > 0) sources.push("turn_upstream_performance");
  if (runtimeObs) sources.push("turn_runtime_observations");
  if (materializationRows.length > 0) sources.push("turn_tape_materialization_jobs");
  if (toolAuditRows.length > 0) sources.push("agent_audit");
  if (frictionRows.length > 0) sources.push("product_friction_events");

  const admittedMs = toEpochMs(dispatch?.admitted_at);
  const traceCreatedMs = toEpochMs(base.created_at);
  const anchorMs = admittedMs ?? traceCreatedMs;

  if (!dispatch) {
    gaps.push("missing:turn_dispatches");
  }

  const stages: TraceWaterfallStage[] = [
    buildQueueStage(dispatch, anchorMs, gaps),
    buildRoutingStage(dispatch, upstreamRows, anchorMs),
    buildFirstVisibleStage(base, extended, dispatch, anchorMs, gaps),
    buildEngineStage(extended, dispatch, upstreamRows, runtimeObs, anchorMs, gaps),
    buildToolsStage(extended, runtimeObs, toolAuditRows, anchorMs),
    buildPersistStage(dispatch, materializationRows, anchorMs, gaps),
  ];

  const terminalMs = toEpochMs(dispatch?.terminal_at);
  const runtimeTotalMs =
    toNonNegInt(extended?.runtime_total_ms) ?? toNonNegInt(runtimeObs?.duration_ms);
  const endCandidates = [
    terminalMs,
    toEpochMs(extended?.runtime_observed_at),
    toEpochMs(runtimeObs?.observed_at),
    toEpochMs(extended?.first_visible_at),
    ...stages.map((s) => toEpochMs(s.endedAt)),
  ].filter((v): v is number => v !== null);
  const anchorEndMs = endCandidates.length > 0 ? Math.max(...endCandidates) : null;

  const dispatchTotalMs = elapsedMs(admittedMs, terminalMs, "total(admitted_at->terminal_at)", gaps);
  const spanTotalMs =
    anchorMs !== null && anchorEndMs !== null && anchorEndMs > anchorMs
      ? Math.round(anchorEndMs - anchorMs)
      : null;
  const totalDurationMs = dispatchTotalMs ?? runtimeTotalMs ?? spanTotalMs;

  const firstUpstream = upstreamRows[0] ?? null;
  const streamValues = upstreamRows
    .map((r) => toNonNegInt(r.stream_ms))
    .filter((v): v is number => v !== null);
  const materializationStatus =
    materializationRows.length === 0
      ? null
      : materializationRows.some((r) => r.status === "failed")
        ? "failed"
        : materializationRows.every((r) => r.status === "complete")
          ? "complete"
          : "pending";

  const measuredStageCount = stages.filter((s) => s.durationMs !== null).length;
  const missingStageCount = stages.filter((s) => s.status === "missing").length;

  const metadata: TraceWaterfallMetadata = {
    dispatchId: dispatch?.dispatch_id ?? extended?.dispatch_id ?? null,
    requestId: extended?.request_id ?? null,
    billingRequestId: dispatch?.billing_request_id ?? null,
    sessionId: dispatch?.session_id ?? null,
    attemptNo: dispatch?.attempt_no ?? null,
    dispatchStatus: dispatch?.status ?? null,
    dispatchOutcome: dispatch?.outcome ?? null,
    failureCode: dispatch?.failure_code ?? null,
    conflictReason: dispatch?.conflict_reason ?? null,
    resolution: dispatch?.resolution ?? null,
    clientNotified: dispatch?.client_notified ?? null,
    firstVisibleKind: extended?.first_visible_kind ?? null,
    runtimeToolCalls:
      toNonNegInt(extended?.runtime_tool_calls) ?? toNonNegInt(runtimeObs?.tool_calls),
    runtimeTotalMs,
    upstreamCalls: upstreamRows.length > 0 ? upstreamRows.length : null,
    upstreamTtftMs: firstUpstream ? toNonNegInt(firstUpstream.ttft_ms) : null,
    upstreamStreamMs:
      streamValues.length > 0 ? streamValues.reduce((acc, v) => acc + v, 0) : null,
    upstreamOutcome: firstUpstream?.outcome ?? null,
    materializationStatus,
    controlPlaneRelease: extended?.control_plane_release ?? null,
    controlPlaneCommit: extended?.control_plane_commit ?? null,
    runtimeRelease: extended?.runtime_release ?? runtimeObs?.runtime_release ?? null,
    runtimeSourceCommit:
      extended?.runtime_source_commit ?? runtimeObs?.runtime_source_commit ?? null,
    runtimeBootHash: extended?.runtime_boot_hash ?? runtimeObs?.runtime_boot_hash ?? null,
    bundleRev: extended?.bundle_rev ?? null,
    clientBuild: extended?.client_build ?? null,
  };

  return {
    schemaVersion: 1,
    traceId: base.trace_id,
    anchorStartAt: toIsoFromMs(anchorMs),
    anchorEndAt: toIsoFromMs(anchorEndMs),
    totalDurationMs,
    measuredStageCount,
    missingStageCount,
    stages,
    metadata,
    tags: buildTags(dispatch, upstreamRows, materializationRows, toolAuditRows, frictionRows),
    gaps,
    sources,
  };
}

async function safeOptionalQuery<Row extends Record<string, unknown>>(
  sourceLabel: string,
  sql: string,
  params: readonly unknown[],
  gaps: string[],
  runner?: QueryRunner,
): Promise<Row[]> {
  try {
    const res = runner
      ? await runner.query<Row>(sql, params)
      : await query<Row>(sql, params);
    return res.rows;
  } catch (err) {
    if (isSchemaMissingError(err)) {
      gaps.push(`schema_unavailable:${sourceLabel}`);
      return [];
    }
    throw err;
  }
}

/**
 * Loads optional phased timing data for an already-located `turn_traces` row.
 * All SQL statements are static and parameterized; missing optional tables/columns
 * degrade honestly into `gaps` and `status: "missing"`.
 */
export async function loadTraceWaterfall(
  base: TraceBaseRow,
  runner?: QueryRunner,
): Promise<TraceWaterfallPayload> {
  const initialGaps: string[] = [];
  const extendedRows = await safeOptionalQuery<TraceExtendedRow & Record<string, unknown>>(
    "turn_traces_extended",
    SQL_TRACE_EXTENDED,
    [base.trace_id],
    initialGaps,
    runner,
  );
  const extended = extendedRows[0] ?? null;

  const dispatchRows = extended?.dispatch_id
    ? await safeOptionalQuery<TraceDispatchRow & Record<string, unknown>>(
        "turn_dispatches",
        SQL_DISPATCH_BY_ID,
        [extended.dispatch_id],
        initialGaps,
        runner,
      )
    : await safeOptionalQuery<TraceDispatchRow & Record<string, unknown>>(
        "turn_dispatches",
        SQL_DISPATCH_BY_TRACE,
        [base.trace_id],
        initialGaps,
        runner,
      );
  const dispatch = dispatchRows[0] ?? null;
  const resolvedDispatchId = dispatch?.dispatch_id ?? extended?.dispatch_id ?? null;
  const resolvedRequestId = dispatch?.billing_request_id ?? extended?.request_id ?? null;

  const [upstreamRows, runtimeObsRows, materializationRows, toolAuditRows, frictionRows] =
    await Promise.all([
      resolvedDispatchId
        ? safeOptionalQuery<TraceUpstreamRow & Record<string, unknown>>(
            "turn_upstream_performance",
            SQL_UPSTREAM_BY_DISPATCH,
            [resolvedDispatchId],
            initialGaps,
            runner,
          )
        : resolvedRequestId
          ? safeOptionalQuery<TraceUpstreamRow & Record<string, unknown>>(
              "turn_upstream_performance",
              SQL_UPSTREAM_BY_REQUEST,
              [resolvedRequestId],
              initialGaps,
              runner,
            )
          : Promise.resolve<TraceUpstreamRow[]>([]),
      safeOptionalQuery<TraceRuntimeObsRow & Record<string, unknown>>(
        "turn_runtime_observations",
        SQL_RUNTIME_OBS_BY_TRACE,
        [base.trace_id],
        initialGaps,
        runner,
      ).then((rows) =>
        rows.length > 0 || !resolvedDispatchId
          ? rows
          : safeOptionalQuery<TraceRuntimeObsRow & Record<string, unknown>>(
              "turn_runtime_observations",
              SQL_RUNTIME_OBS_BY_DISPATCH,
              [resolvedDispatchId],
              initialGaps,
              runner,
            ),
      ),
      resolvedDispatchId
        ? safeOptionalQuery<TraceMaterializationRow & Record<string, unknown>>(
            "turn_tape_materialization_jobs",
            SQL_MATERIALIZATION_BY_DISPATCH,
            [resolvedDispatchId],
            initialGaps,
            runner,
          )
        : Promise.resolve<TraceMaterializationRow[]>([]),
      safeOptionalQuery<TraceToolAuditRow & Record<string, unknown>>(
        "agent_audit",
        SQL_TOOL_AUDIT_BY_TRACE,
        [base.trace_id],
        initialGaps,
        runner,
      ).then((rows) =>
        rows.length > 0 || !resolvedDispatchId
          ? rows
          : safeOptionalQuery<TraceToolAuditRow & Record<string, unknown>>(
              "agent_audit",
              SQL_TOOL_AUDIT_BY_DISPATCH,
              [resolvedDispatchId],
              initialGaps,
              runner,
            ),
      ),
      safeOptionalQuery<TraceFrictionRow & Record<string, unknown>>(
        "product_friction_events",
        SQL_FRICTION_BY_TRACE,
        [base.trace_id],
        initialGaps,
        runner,
      ),
    ]);

  return buildTraceWaterfall({
    base,
    extended,
    dispatch,
    upstreamRows,
    runtimeObs: runtimeObsRows[0] ?? null,
    materializationRows,
    toolAuditRows,
    frictionRows,
    initialGaps,
  });
}
