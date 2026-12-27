// turn_traces 登记 — traceId(响应底部请求ID)的唯一持久落点。
//
// bridge 在 inbound.message 铸造 canonical traceId(userChatBridge CG2a)后调用本函数
// fire-and-forget 落一行;运维拿用户报的请求ID一条 SQL 定位 user/session/时间:
//   select * from turn_traces where trace_id = '<id>';
// 失败绝不影响 turn 主链路:观测面挂了不能拖垮对话面,只 warn 一条。
import type { Pool } from "pg";
import { insertTurnTrace, type TurnTraceRow } from "../admin/turnObservations.js";

export { insertTurnTrace, type TurnTraceRow } from "../admin/turnObservations.js";
export { normalizeRuntimeRelease, resolveRuntimeRelease } from "../configRegistry/runtimeLabels.js";

/**
 * OCV5-57 audit r3: INSERT and dispatch-id backfill share the same bounded
 * backoff so a single PG blip does not drop the row. Timers are unref'd.
 * ON CONFLICT DO NOTHING rowCount=0 is success (row already exists).
 */
export const TURN_TRACE_WRITE_RETRY_DELAYS_MS = [0, 50, 250] as const;
export const TURN_TRACE_DISPATCH_BACKFILL_DELAYS_MS = TURN_TRACE_WRITE_RETRY_DELAYS_MS;

function retryPoolWrite(opts: {
  delays: readonly number[];
  run: () => Promise<{ rowCount?: number | null }>;
  /** When true, rowCount=0 schedules another attempt (UPDATE miss). INSERT conflict is success. */
  retryOnEmpty: boolean;
  onDone: (ok: boolean, err: unknown | undefined, attempts: number) => void;
}): void {
  const attempt = (index: number): void => {
    void opts.run()
      .then((result) => {
        if (!opts.retryOnEmpty || (result.rowCount ?? 0) > 0) {
          opts.onDone(true, undefined, index + 1);
          return;
        }
        schedule(index, undefined);
      })
      .catch((err) => schedule(index, err));
  };
  const schedule = (index: number, err: unknown | undefined): void => {
    const next = index + 1;
    if (next >= opts.delays.length) {
      opts.onDone(false, err, next);
      return;
    }
    const timer = setTimeout(() => attempt(next), opts.delays[next]);
    timer.unref?.();
  };
  attempt(0);
}

export function recordTurnTrace(
  pool: Pool | undefined,
  warn: ((msg: string, fields?: Record<string, unknown>) => void) | undefined,
  row: TurnTraceRow,
): void {
  if (!pool) return;
  retryPoolWrite({
    delays: TURN_TRACE_WRITE_RETRY_DELAYS_MS,
    retryOnEmpty: false,
    run: () => insertTurnTrace(pool, row),
    onDone: (ok, err, attempts) => {
      if (ok) return;
      warn?.("turn-trace record failed", { err: String(err ?? "exhausted"), attempts });
    },
  });
}

/** Identity projection of a newly admitted webchat turn; never a frame default. */
export function admittedTraceIdentity(dispatch: { agentId: string; sessionId: string }) {
  return {
    agentId: dispatch.agentId,
    sessionKey: `agent:${dispatch.agentId}:webchat:dm:${dispatch.sessionId.replace(/[^a-zA-Z0-9_-]/g, "_")}`,
  };
}

/**
 * Enrich only this turn's trace after admission, without blocking its main path.
 * The optional identity comes from the persisted dispatch and replaces an early
 * frame-derived projection. Existing display links remain COALESCE; retries on
 * PG failures/empty rows stay bounded and warn-only. No historical scan or fill.
 */
export function updateTurnTraceDispatch(
  pool: Pool | undefined,
  warn: ((msg: string, fields?: Record<string, unknown>) => void) | undefined,
  input: {
    traceId: string;
    dispatchId: string;
    requestId: string;
    identity?: ReturnType<typeof admittedTraceIdentity>;
  },
): void {
  if (!pool) return;
  const identity = input.identity;
  const sql = identity
    ? `UPDATE turn_traces
          SET dispatch_id = COALESCE(dispatch_id, $2),
              request_id  = COALESCE(request_id, $3),
              agent_id = $4,
              session_key = $5
        WHERE trace_id = $1`
    : `UPDATE turn_traces
          SET dispatch_id = COALESCE(dispatch_id, $2),
              request_id  = COALESCE(request_id, $3)
        WHERE trace_id = $1`;
  const params = identity
    ? [input.traceId, input.dispatchId, input.requestId, identity.agentId, identity.sessionKey]
    : [input.traceId, input.dispatchId, input.requestId];
  retryPoolWrite({
    delays: TURN_TRACE_DISPATCH_BACKFILL_DELAYS_MS,
    retryOnEmpty: true,
    run: () => pool.query(sql, params),
    onDone: (ok, err, attempts) => {
      if (ok) return;
      warn?.(
        err ? "turn-trace dispatch backfill failed" : "turn-trace dispatch backfill missed",
        { err: err !== undefined ? String(err) : undefined, traceId: input.traceId, attempts },
      );
    },
  });
}
