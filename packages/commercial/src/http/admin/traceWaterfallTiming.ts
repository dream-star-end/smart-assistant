import { query, type QueryRunner } from "../../db/queries.js";
import {
  SQL_DISPATCH_BY_ID,
  SQL_DISPATCH_BY_TRACE,
  SQL_FRICTION_BY_TRACE,
  SQL_MATERIALIZATION_BY_DISPATCH,
  SQL_RUNTIME_OBS_BY_DISPATCH,
  SQL_RUNTIME_OBS_BY_TRACE,
  SQL_TOOL_AUDIT_BY_DISPATCH,
  SQL_TOOL_AUDIT_BY_TRACE,
  SQL_TRACE_EXTENDED,
  SQL_UPSTREAM_BY_DISPATCH,
  SQL_UPSTREAM_BY_REQUEST,
  elapsedMs,
  isSchemaMissingError,
  toEpochMs,
  toIsoFromMs,
  toNonNegInt,
  type TraceBaseRow,
  type TraceDispatchRow,
  type TraceExtendedRow,
  type TraceFrictionRow,
  type TraceMaterializationRow,
  type TraceRuntimeObsRow,
  type TraceToolAuditRow,
  type TraceUpstreamRow,
  type TraceWaterfallInput,
  type TraceWaterfallMetadata,
  type TraceWaterfallPayload,
  type TraceWaterfallStage,
} from "./traceWaterfallTypes.js";
import {
  buildEngineStage,
  buildFirstVisibleStage,
  buildPersistStage,
  buildQueueStage,
  buildRoutingStage,
  buildTags,
  buildToolsStage,
} from "./traceWaterfallStages.js";

export type {
  TraceBaseRow,
  TraceDispatchRow,
  TraceExtendedRow,
  TraceFrictionRow,
  TraceMaterializationRow,
  TraceRuntimeObsRow,
  TraceToolAuditRow,
  TraceUpstreamRow,
  TraceWaterfallInput,
  TraceWaterfallMetadata,
  TraceWaterfallPayload,
  TraceWaterfallStage,
  TraceWaterfallStageKey,
  TraceWaterfallStageStatus,
  TraceWaterfallTag,
} from "./traceWaterfallTypes.js";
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
