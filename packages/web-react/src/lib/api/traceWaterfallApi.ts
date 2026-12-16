/**
 * 管理后台「Trace 分阶段瀑布」只读 API 客户端（V6.2 Wave 1 · Track 3 / OCP-06）。
 *
 * 复用 `packages/web-react/src/lib/api/http.ts` 唯一认证通道 `fetchAuthenticatedJson`，
 * 对接非破坏扩展后的 `GET /api/admin/trace/:traceId`（不新增 HTTP 路由）。
 */
import type { AuthSession } from "../types";
import { fetchAuthenticatedJson } from "./http";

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

export interface TraceWaterfallData {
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

export interface TraceCoreInfo {
  trace_id: string;
  user_id: string;
  username: string | null;
  session_key: string;
  agent_id: string | null;
  model: string | null;
  created_at: string;
}

export interface TraceWaterfallLookupResponse {
  trace: TraceCoreInfo;
  waterfall?: TraceWaterfallData;
}

export const TRACE_LOOKUP_BASE_PATH = "/api/admin/trace";
export const TRACE_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

export function normalizeTraceId(raw: string): string {
  return raw.trim();
}

export function isValidTraceId(raw: string): boolean {
  return TRACE_ID_PATTERN.test(normalizeTraceId(raw));
}

export function buildTraceLookupUrl(traceId: string): string {
  return `${TRACE_LOOKUP_BASE_PATH}/${encodeURIComponent(normalizeTraceId(traceId))}`;
}

export interface LookupTraceWaterfallOptions {
  signal?: AbortSignal;
}

/** 按 trace_id 只读反查请求归属与分阶段耗时瀑布。 */
export function lookupTraceWaterfall(
  auth: AuthSession,
  traceId: string,
  opts: LookupTraceWaterfallOptions = {},
): Promise<TraceWaterfallLookupResponse> {
  const path = buildTraceLookupUrl(traceId);
  return fetchAuthenticatedJson<TraceWaterfallLookupResponse>(auth, path, {
    method: "GET",
    signal: opts.signal,
  });
}
