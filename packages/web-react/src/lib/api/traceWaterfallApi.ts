/**
 * 管理后台「Trace 分阶段瀑布」只读 API 客户端（V6.2 Wave 1 · Track 3 / OCP-06）。
 *
 * 复用 `packages/web-react/src/lib/api/http.ts` 唯一认证通道 `fetchAuthenticatedJson`，
 * 对接非破坏扩展后的 `GET /api/admin/trace/:traceId`（不新增 HTTP 路由）。
 */
import type { TraceWaterfallPayload } from "@openclaude/protocol/httpContractsTypes";
import type { AuthSession } from "../types";
import { fetchAuthenticatedJson } from "./http";

export type {
  TraceWaterfallStageKey,
  TraceWaterfallStageStatus,
  TraceWaterfallStage,
  TraceWaterfallTag,
  TraceWaterfallMetadata,
  TraceWaterfallPayload as TraceWaterfallData,
} from "@openclaude/protocol/httpContractsTypes";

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
  waterfall?: TraceWaterfallPayload;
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
