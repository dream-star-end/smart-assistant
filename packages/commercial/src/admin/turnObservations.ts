/** Shared trace and provider performance writes, attributed to the serving control plane. */
import type { Pool } from "pg";
import { resolveRuntimeRelease } from "../configRegistry/runtimeLabels.js";
import { controlPlaneIdentity } from "./observabilityIdentity.js";

export interface TurnTraceRow {
  traceId: string;
  userId: bigint;
  sessionKey: string;
  agentId?: string | null;
  model?: string | null;
  // durable turn dispatch(RFC §2):纯展示,记 dispatch 身份/请求 id 供运维定位,不参与任何判定。
  dispatchId?: string | null;
  requestId?: string | null;
  /** Actual container runtime release label (or OC_RUNTIME_RELEASE fallback). */
  runtimeRelease?: string | null;
  /** Actual container platform bundle label returned by ensureRunning. */
  bundleRev?: string | null;
  /** Browser DOM oc-build reported in inbound.hello; absent/invalid stays NULL. */
  clientBuild?: string | null;
}

/** Awaitable persistence seam; existing bridge callers retain fire-and-forget retries. */
export function insertTurnTrace(pool: Pool, row: TurnTraceRow, timeoutMs?: number) {
  const version = controlPlaneIdentity();
  const runtimeRelease = resolveRuntimeRelease(row.runtimeRelease);
  const text =
      `INSERT INTO turn_traces
         (trace_id,user_id,session_key,agent_id,model,dispatch_id,request_id,
          control_plane_release,control_plane_commit,runtime_release,bundle_rev,client_build)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT (trace_id) DO NOTHING`;
  const values = [
        row.traceId,
        row.userId.toString(),
        row.sessionKey,
        row.agentId ?? null,
        row.model ?? null,
        row.dispatchId ?? null,
        row.requestId ?? null,
        version.release,
        version.commit,
        runtimeRelease,
        row.bundleRev ?? null,
        row.clientBuild ?? null,
      ];
  const query = { text, values, query_timeout: timeoutMs };
  return timeoutMs === undefined ? pool.query(text, values) : pool.query(query);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function observationDispatchId(value: string | null | undefined): string | null {
  return typeof value === "string" && UUID_RE.test(value) ? value : null;
}

export type UpstreamPerformanceOutcome = "success" | "error" | "aborted";

export function recordUpstreamPerformance(
  pool: Pool | undefined,
  warn: ((message: string, fields?: Record<string, unknown>) => void) | undefined,
  input: {
    requestId: string;
    userId: bigint;
    dispatchId?: string | null;
    model: string;
    ttftMs: number | null;
    streamMs: number | null;
    outcome: UpstreamPerformanceOutcome;
  },
): void {
  if (!pool) return;
  const requestId = typeof input.requestId === "string" ? input.requestId.trim().slice(0, 128) : "";
  const model = typeof input.model === "string" ? input.model.trim().slice(0, 128) : "";
  if (requestId.length === 0 || model.length === 0) return;
  const dispatchId = observationDispatchId(input.dispatchId);
  const version = controlPlaneIdentity();
  const ttftMs =
    input.ttftMs === null || !Number.isFinite(input.ttftMs)
      ? null
      : Math.max(0, Math.trunc(input.ttftMs));
  const streamMs =
    input.streamMs === null || !Number.isFinite(input.streamMs)
      ? null
      : Math.max(0, Math.trunc(input.streamMs));
  const sql = dispatchId !== null
    ? `INSERT INTO turn_upstream_performance
         (request_id,user_id,dispatch_id,model,ttft_ms,stream_ms,outcome,
          control_plane_release,control_plane_commit,observed_at)
       VALUES ($1,$2,$3::uuid,$4,$5,$6,$7,$8,$9,NOW())
       ON CONFLICT (request_id) DO UPDATE SET
         dispatch_id=COALESCE(turn_upstream_performance.dispatch_id,EXCLUDED.dispatch_id),
         model=EXCLUDED.model,
         ttft_ms=COALESCE(EXCLUDED.ttft_ms,turn_upstream_performance.ttft_ms),
         stream_ms=COALESCE(EXCLUDED.stream_ms,turn_upstream_performance.stream_ms),
         outcome=EXCLUDED.outcome,
         control_plane_release=EXCLUDED.control_plane_release,
         control_plane_commit=EXCLUDED.control_plane_commit,
         observed_at=EXCLUDED.observed_at`
    : `INSERT INTO turn_upstream_performance
         (request_id,user_id,dispatch_id,model,ttft_ms,stream_ms,outcome,
          control_plane_release,control_plane_commit,observed_at)
       SELECT $1,$2,j.dispatch_id,$3,$4,$5,$6,$7,$8,NOW()
         FROM request_finalize_journal j
        WHERE j.request_id=$1 AND j.user_id=$2
       ON CONFLICT (request_id) DO UPDATE SET
         dispatch_id=COALESCE(turn_upstream_performance.dispatch_id,EXCLUDED.dispatch_id),
         model=EXCLUDED.model,
         ttft_ms=COALESCE(EXCLUDED.ttft_ms,turn_upstream_performance.ttft_ms),
         stream_ms=COALESCE(EXCLUDED.stream_ms,turn_upstream_performance.stream_ms),
         outcome=EXCLUDED.outcome,
         control_plane_release=EXCLUDED.control_plane_release,
         control_plane_commit=EXCLUDED.control_plane_commit,
         observed_at=EXCLUDED.observed_at`;
  const params = dispatchId !== null
    ? [
        requestId,
        input.userId.toString(),
        dispatchId,
        model,
        ttftMs,
        streamMs,
        input.outcome,
        version.release,
        version.commit,
      ]
    : [
        requestId,
        input.userId.toString(),
        model,
        ttftMs,
        streamMs,
        input.outcome,
        version.release,
        version.commit,
      ];
  try {
    void Promise.resolve(pool.query(sql, params)).catch((err) =>
      warn?.("turn upstream performance record failed", { err: String(err) }),
    );
  } catch (err) {
    warn?.("turn upstream performance record failed", { err: String(err) });
  }
}
