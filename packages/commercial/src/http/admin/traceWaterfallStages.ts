import {
  elapsedMs,
  formatStageFailure,
  offsetFromAnchor,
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
  type TraceWaterfallStage,
  type TraceWaterfallStageStatus,
  type TraceWaterfallTag,
} from "./traceWaterfallTypes.js";
export function buildQueueStage(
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

export function buildRoutingStage(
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

export function buildFirstVisibleStage(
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

export function buildEngineStage(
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

export function buildToolsStage(
  extended: TraceExtendedRow | null,
  runtimeObs: TraceRuntimeObsRow | null,
  toolAuditRows: TraceToolAuditRow[],
  anchorMs: number | null,
  gaps?: string[],
): TraceWaterfallStage {
  const runtimeToolCalls =
    toNonNegInt(extended?.runtime_tool_calls) ?? toNonNegInt(runtimeObs?.tool_calls);
  const measuredAudit = toolAuditRows.filter((r) => toNonNegInt(r.duration_ms) !== null);
  const failedRows = toolAuditRows.filter((r) => !r.success);
  const failedMeasured = failedRows.filter((r) => toNonNegInt(r.duration_ms) !== null);
  const successMeasured = toolAuditRows.filter(
    (r) => r.success && toNonNegInt(r.duration_ms) !== null,
  );
  const failedCount = failedRows.length;
  const failedDurationMs =
    failedMeasured.length > 0
      ? failedMeasured.reduce((sum, r) => sum + (toNonNegInt(r.duration_ms) ?? 0), 0)
      : null;

  const measuredWithEpoch = measuredAudit
    .map((r) => ({ epoch: toEpochMs(r.occurred_at), duration: toNonNegInt(r.duration_ms) ?? 0 }))
    .filter((item): item is { epoch: number; duration: number } => item.epoch !== null);

  // Only plot a total tools duration bar when audit rows include success-call evidence,
  // carry valid per-row timestamps/durations, and cover all runtime tool calls.
  // In production `agent_audit` only persists `success=false` failure samples, so
  // partial/failure-only samples must never masquerade as the whole stage's duration.
  const hasCompleteCoverage =
    measuredAudit.length > 0 &&
    measuredAudit.length === toolAuditRows.length &&
    successMeasured.length > 0 &&
    measuredWithEpoch.length === measuredAudit.length &&
    (runtimeToolCalls === null || measuredAudit.length >= runtimeToolCalls);

  if (hasCompleteCoverage) {
    const durationMs = measuredAudit.reduce((sum, r) => sum + (toNonNegInt(r.duration_ms) ?? 0), 0);
    const startedMs = Math.min(...measuredWithEpoch.map((item) => item.epoch));
    const endedMs = Math.max(...measuredWithEpoch.map((item) => item.epoch + item.duration));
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

  if (failedCount > 0) {
    gaps?.push("partial:agent_audit_failure_only");
    const failedSampleText =
      failedDurationMs !== null ? `（失败样本耗时 ${failedDurationMs}ms）` : "";
    const detail =
      runtimeToolCalls !== null
        ? `共 ${runtimeToolCalls} 次调用，仅采到 ${failedCount} 条失败样本${failedSampleText}，总耗时未采集`
        : `仅采到 ${failedCount} 条失败样本${failedSampleText}，缺少成功调用起止证据，总耗时未采集`;
    return {
      key: "tools",
      label: "工具调用",
      offsetMs: null,
      durationMs: null,
      status: "missing",
      startedAt: null,
      endedAt: null,
      source: "agent_audit.duration_ms(failure_samples_only)",
      detail,
    };
  }

  if (measuredAudit.length > 0) {
    gaps?.push("partial:agent_audit_incomplete");
    const sampleDurationMs = measuredAudit.reduce(
      (sum, r) => sum + (toNonNegInt(r.duration_ms) ?? 0),
      0,
    );
    const detail =
      runtimeToolCalls !== null
        ? `共 ${runtimeToolCalls} 次调用，仅采到 ${measuredAudit.length} 条分项样本（样本耗时 ${sampleDurationMs}ms），总耗时未采集`
        : `仅采到 ${measuredAudit.length} 条不完整样本（样本耗时 ${sampleDurationMs}ms），总耗时未采集`;
    return {
      key: "tools",
      label: "工具调用",
      offsetMs: null,
      durationMs: null,
      status: "missing",
      startedAt: null,
      endedAt: null,
      source: "agent_audit.duration_ms(partial)",
      detail,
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

export function buildPersistStage(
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

export function buildTags(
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

