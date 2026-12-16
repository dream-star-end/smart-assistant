/**
 * 管理后台「Trace 分阶段瀑布」只读视图类型、语义映射与纯格式化函数（零裸色）。
 */
import type {
  TraceCoreInfo,
  TraceWaterfallData,
  TraceWaterfallLookupResponse,
  TraceWaterfallMetadata,
  TraceWaterfallStage,
  TraceWaterfallStageKey,
  TraceWaterfallStageStatus,
  TraceWaterfallTag,
} from "../../../lib/api/traceWaterfallApi";

export type {
  TraceCoreInfo,
  TraceWaterfallData,
  TraceWaterfallLookupResponse,
  TraceWaterfallMetadata,
  TraceWaterfallStage,
  TraceWaterfallStageKey,
  TraceWaterfallStageStatus,
  TraceWaterfallTag,
};

export type WaterfallSemanticTone =
  | "neutral"
  | "accent"
  | "success"
  | "warning"
  | "danger"
  | "info";

export interface TraceWaterfallViewProps {
  query: string;
  activeTraceId: string | null;
  data: TraceWaterfallLookupResponse | null;
  loading: boolean;
  notFound: boolean;
  error: string | null;
  copiedSummary: boolean;
  onQueryChange: (value: string) => void;
  onSubmit: () => void;
  onClear: () => void;
  onRefresh: () => void;
  onCopySummary: () => void;
  pageTitle?: string;
  pageDesc?: string;
}

export const STAGE_STATUS_META: Record<
  TraceWaterfallStageStatus,
  { label: string; tone: WaterfallSemanticTone; barClass: string }
> = {
  ok: { label: "已采集", tone: "success", barClass: "bg-accent" },
  warn: { label: "关注", tone: "warning", barClass: "bg-warning" },
  error: { label: "异常", tone: "danger", barClass: "bg-danger" },
  missing: { label: "未采集", tone: "neutral", barClass: "bg-muted" },
};

export const TAG_KIND_META: Record<
  TraceWaterfallTag["kind"],
  { label: string; tone: WaterfallSemanticTone }
> = {
  error: { label: "错误", tone: "danger" },
  recovery: { label: "恢复", tone: "warning" },
  status: { label: "终态", tone: "success" },
  info: { label: "信号", tone: "info" },
};

const DEFAULT_FALLBACK_STAGES: readonly { key: TraceWaterfallStageKey; label: string }[] = [
  { key: "queue", label: "队列准入" },
  { key: "routing", label: "路由与上游首包" },
  { key: "first_visible", label: "首字可见" },
  { key: "engine", label: "引擎执行" },
  { key: "tools", label: "工具调用" },
  { key: "persist", label: "落盘与物化" },
];

export function formatDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "未采集";
  if (ms < 1000) return `${Math.round(ms).toLocaleString("en-US")} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)} s`;
  const mins = Math.floor(ms / 60_000);
  const secs = ((ms % 60_000) / 1000).toFixed(1);
  return `${mins}m ${secs}s`;
}

export function formatLocalTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString("zh-CN");
}

export function shortHash(value: string | null | undefined): string {
  if (!value) return "—";
  const trimmed = value.trim();
  if (!trimmed) return "—";
  return trimmed.length > 12 ? trimmed.slice(0, 12) : trimmed;
}

export function outcomeTone(
  outcome: string | null | undefined,
  status: string | null | undefined,
): WaterfallSemanticTone {
  if (outcome === "completed") return "success";
  if (outcome === "interrupted") return "warning";
  if (outcome === "crashed" || outcome === "executed_error" || outcome === "not_accepted") {
    return "danger";
  }
  if (status === "manual_reconcile") return "danger";
  if (status === "admitted" || status === "accepted" || status === "rejecting") return "info";
  return "neutral";
}

/** 兼容旧版只返回 `{ trace }` 的响应，诚实构造全缺失瀑布，绝不虚构数据。 */
export function resolveWaterfallData(data: TraceWaterfallLookupResponse): TraceWaterfallData {
  if (data.waterfall) return data.waterfall;
  return {
    schemaVersion: 1,
    traceId: data.trace.trace_id,
    anchorStartAt: data.trace.created_at,
    anchorEndAt: null,
    totalDurationMs: null,
    measuredStageCount: 0,
    missingStageCount: DEFAULT_FALLBACK_STAGES.length,
    stages: DEFAULT_FALLBACK_STAGES.map((s) => ({
      key: s.key,
      label: s.label,
      offsetMs: null,
      durationMs: null,
      status: "missing",
      startedAt: null,
      endedAt: null,
      source: "turn_traces",
      detail: "服务端未返回分阶段耗时明细",
    })),
    metadata: {
      dispatchId: null,
      requestId: null,
      billingRequestId: null,
      sessionId: null,
      attemptNo: null,
      dispatchStatus: null,
      dispatchOutcome: null,
      failureCode: null,
      conflictReason: null,
      resolution: null,
      clientNotified: null,
      firstVisibleKind: null,
      runtimeToolCalls: null,
      runtimeTotalMs: null,
      upstreamCalls: null,
      upstreamTtftMs: null,
      upstreamStreamMs: null,
      upstreamOutcome: null,
      materializationStatus: null,
      controlPlaneRelease: null,
      controlPlaneCommit: null,
      runtimeRelease: null,
      runtimeSourceCommit: null,
      runtimeBootHash: null,
      bundleRev: null,
      clientBuild: null,
    },
    tags: [],
    gaps: ["missing:waterfall_payload"],
    sources: ["turn_traces"],
  };
}

export interface WaterfallBarGeometry {
  measured: boolean;
  leftPct: number;
  widthPct: number;
}

export interface WaterfallLayout {
  scaleMs: number | null;
  bars: Record<string, WaterfallBarGeometry>;
}

/** 计算瀑布时间轴比例尺与每个阶段的左右百分比位置；缺字段阶段不渲染伪条。 */
export function computeWaterfallLayout(waterfall: TraceWaterfallData): WaterfallLayout {
  let maxEnd = waterfall.totalDurationMs ?? 0;
  for (const stage of waterfall.stages) {
    if (stage.durationMs === null) continue;
    const end = (stage.offsetMs ?? 0) + stage.durationMs;
    if (end > maxEnd) maxEnd = end;
  }

  const hasMeasured = waterfall.stages.some((s) => s.durationMs !== null);
  const scaleMs = hasMeasured ? Math.max(maxEnd, 1) : null;
  const bars: Record<string, WaterfallBarGeometry> = {};

  for (const stage of waterfall.stages) {
    if (stage.durationMs === null || scaleMs === null) {
      bars[stage.key] = { measured: false, leftPct: 0, widthPct: 0 };
      continue;
    }
    const rawLeft = stage.offsetMs !== null ? (stage.offsetMs / scaleMs) * 100 : 0;
    const leftPct = Math.max(0, Math.min(96, rawLeft));
    const rawWidth = (stage.durationMs / scaleMs) * 100;
    const widthPct = Math.max(2, Math.min(100 - leftPct, rawWidth));
    bars[stage.key] = {
      measured: true,
      leftPct: Number(leftPct.toFixed(2)),
      widthPct: Number(widthPct.toFixed(2)),
    };
  }

  return { scaleMs, bars };
}

/** 生成一键复制的纯文本 Trace 诊断摘要（仅含脱敏元数据与真实耗时）。 */
export function buildDiagnosticSummary(data: TraceWaterfallLookupResponse): string {
  const wf = resolveWaterfallData(data);
  const { trace } = data;
  const { metadata } = wf;

  const lines: string[] = [
    `[Trace 诊断摘要] ${trace.trace_id}`,
    `用户: ${trace.username ? `${trace.username} (#${trace.user_id})` : `#${trace.user_id}`} | Agent: ${trace.agent_id ?? "—"} | 模型: ${trace.model ?? "—"}`,
    `会话: ${trace.session_key}`,
    `创建时间: ${trace.created_at}`,
    `调度: dispatch=${metadata.dispatchId ?? "—"} status=${metadata.dispatchStatus ?? "—"} outcome=${metadata.dispatchOutcome ?? "—"} failure=${metadata.failureCode ?? "—"}`,
    `总耗时: ${formatDurationMs(wf.totalDurationMs)} (已采集 ${wf.measuredStageCount}/${wf.stages.length} 阶段)`,
    "",
    "分阶段耗时:",
    ...wf.stages.map((s) => {
      const dur = formatDurationMs(s.durationMs);
      const offset = s.offsetMs !== null ? ` +${formatDurationMs(s.offsetMs)}` : "";
      const detail = s.detail ? ` (${s.detail})` : "";
      return `  - ${s.label} [${s.key}]: ${dur}${offset} | ${STAGE_STATUS_META[s.status].label}${detail}`;
    }),
  ];

  if (wf.tags.length > 0) {
    lines.push(
      "",
      "错误与恢复标签:",
      ...wf.tags.map((t) => `  - [${TAG_KIND_META[t.kind].label}] ${t.code}: ${t.label} (${t.source})`),
    );
  }

  if (wf.gaps.length > 0) {
    lines.push("", `缺失/异常说明: ${wf.gaps.join(", ")}`);
  }

  lines.push(
    "",
    `版本指纹: cp=${metadata.controlPlaneRelease ?? "—"}@${shortHash(metadata.controlPlaneCommit)} | rt=${metadata.runtimeRelease ?? "—"}@${shortHash(metadata.runtimeSourceCommit)} | client=${metadata.clientBuild ?? "—"}`,
    `数据来源: ${wf.sources.join(", ")}`,
  );

  return lines.join("\n");
}
