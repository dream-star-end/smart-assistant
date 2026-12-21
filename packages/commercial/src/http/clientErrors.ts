/**
 * POST /api/client-errors — bounded browser product-friction signals.
 *
 * The legacy endpoint accepted message/stack/path/URL/UA and copied them to
 * journald.  It now accepts stable classifications only and persists them in
 * the recovery-aware table. Unknown/raw fields are ignored, so telemetry can
 * never become a second copy of conversation or browser data.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { readJsonBody, sendJson } from "./util.js";
import type { CommercialHttpDeps, RequestContext } from "./handlers.js";
import { DEFAULT_RATE_LIMITS, enforceRateLimit } from "../middleware/httpRateLimit.js";
import { verifyCommercialJwtSync } from "../auth/jwtSync.js";
import {
  productFrictionEventKey,
  recordProductFrictionEvent,
  type FrictionOutcome,
} from "../productFriction/events.js";
import { query, type QueryRunner } from "../db/queries.js";

const SAFE_LOWER = /^[a-z0-9_]{1,48}$/;
const SAFE_CODE = /^[A-Za-z0-9_]{1,64}$/;
const OUTCOMES = new Set<FrictionOutcome>([
  "pending", "failed", "recovered", "succeeded", "abandoned", "cancelled",
]);
/** Must match 0278 CHECK character-for-character. */
const FRICTION_PATH_RE = /^[a-z0-9_]{1,32}$/;
const FRICTION_REASON_RE = /^[a-z0-9_]{1,48}$/;
const PROBLEM_CARD_CORRELATION_RE = /^[A-Za-z0-9_:-]{1,225}$/;
const PRESENTATIONS = new Set(["red", "yellow", "soft", "banner", "placeholder"]);

function safeToken(value: unknown, max: number, pattern: RegExp): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > max) return null;
  return pattern.test(value) ? value : null;
}

function safeId(value: unknown): string | null {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,96}$/.test(value) ? value : null;
}

export type NormalizedClientFrictionReport = Omit<
  Parameters<typeof recordProductFrictionEvent>[0],
  "userId"
>;

export function isBrowserFirstTextPaintNamespace(report: NormalizedClientFrictionReport): boolean {
  return report.surface === "webchat" && report.stage === "first_text_paint";
}

export function isBrowserFirstTextPaintReport(report: NormalizedClientFrictionReport): boolean {
  return isBrowserFirstTextPaintNamespace(report) &&
    report.outcome === "succeeded" &&
    (report.code === "FIRST_TEXT_PAINT" || report.code === "FIRST_TEXT_PAINT_AFTER_BACKGROUND");
}

export async function resolveOwnedFirstTextPaintAttribution(
  report: NormalizedClientFrictionReport,
  userId: bigint,
  runner?: QueryRunner,
): Promise<{ model: string | null; provider: string | null } | null> {
  if (
    !isBrowserFirstTextPaintReport(report) ||
    !report.traceId ||
    !report.sessionId ||
    report.latencyMs == null
  ) return null;
  const attribution = await query<{
    model: string | null;
    provider: string | null;
  }>(
    `SELECT t.model,mc.provider_id AS provider
       FROM turn_traces t
       JOIN turn_dispatches d
         ON d.dispatch_id=t.dispatch_id
        AND d.user_id=t.user_id
        AND d.session_id=$3
       LEFT JOIN LATERAL (
         SELECT provider_id FROM model_catalog
          WHERE model_id=t.model ORDER BY created_at DESC LIMIT 1
       ) mc ON TRUE
      WHERE t.trace_id=$1 AND t.user_id=$2::bigint
      LIMIT 1`,
    [report.traceId,userId.toString(),report.sessionId],
    runner,
  ).catch(() => ({ rows: [], rowCount: 0 }));
  return attribution.rows[0] ?? null;
}

export async function resolveProblemCardDecisionReason(
  report: NormalizedClientFrictionReport,
  userId: bigint,
  runner?: QueryRunner,
): Promise<string | null> {
  if (report.stage !== "problem_card" || report.reason !== null || !report.traceId) {
    return null;
  }
  const decisionEventKey = productFrictionEventKey({
    surface: "recovery",
    stage: "recovery_decision",
    correlation: report.correlation,
  });
  const result = await query<{ reason: string | null }>(
    `SELECT reason
       FROM product_friction_events
      WHERE stage = 'recovery_decision'
        AND user_id = $2::bigint
        AND reason IS NOT NULL
        AND (trace_id = $1 OR event_key = $3)
      ORDER BY updated_at DESC
      LIMIT 1`,
    [report.traceId, userId.toString(), decisionEventKey],
    runner,
  ).catch(() => ({ rows: [], rowCount: 0 }));
  return safeToken(result.rows[0]?.reason, 48, FRICTION_REASON_RE);
}

export interface TurnFailureDispatchDiagRow {
  outcome: string | null;
  failure_code: string | null;
  owner_id: string | null;
  conflict_reason: string | null;
  was_accepted: boolean | null;
  was_visible: boolean | null;
  has_shutdown_ctx: boolean | null;
  runtime_kind: string | null;
}

/**
 * OCV5-1275 / OCV5-194: Derive a bounded, privacy-safe snake_case friction `reason`
 * from existing `turn_dispatches` attribution columns when `RUNNER_CRASHED` or
 * `DISPATCH_NOT_ACCEPTED` arrives with `reason = null`.
 */
export function classifyTurnFailureFrictionReason(
  code: string,
  row: TurnFailureDispatchDiagRow | null | undefined,
): string | null {
  if (!row) return null;
  const normalized = code.trim().toLowerCase();
  if (normalized === "dispatch_not_accepted") {
    if (row.owner_id === "bridge-admission-handoff") return "ws_closed_during_admission";
    if (row.has_shutdown_ctx) return "carrier_shutdown";
    if (row.was_accepted === true) return "container_rejected_after_accept";
    if (row.owner_id === "turn-dispatch-reconciler") return "admitted_lease_expired";
    const conflict = safeToken(row.conflict_reason, 48, FRICTION_REASON_RE);
    if (conflict) return conflict;
    if (row.outcome === "not_accepted") return "container_rejected";
    return null;
  }
  if (normalized === "runner_crashed") {
    if (row.has_shutdown_ctx) return "carrier_shutdown";
    if (row.was_accepted === false) return "crashed_before_accept";
    if (row.was_visible === true) return "crashed_after_first_visible";
    if (row.was_accepted === true && row.was_visible === false) return "crashed_before_first_visible";
    if (row.runtime_kind === "desktop") return "desktop_runner_crashed";
    return null;
  }
  return null;
}

export async function resolveTurnFailureFrictionReason(
  report: NormalizedClientFrictionReport,
  userId: bigint,
  runner?: QueryRunner,
): Promise<string | null> {
  if (
    report.reason !== null ||
    !report.traceId ||
    (report.stage !== "problem_card" && report.stage !== "turn_error")
  ) {
    return null;
  }
  const normalizedCode = report.code.trim().toLowerCase();
  if (normalizedCode !== "runner_crashed" && normalizedCode !== "dispatch_not_accepted") {
    return null;
  }
  const result = await query<TurnFailureDispatchDiagRow>(
    `SELECT d.outcome, d.failure_code, d.owner_id, d.conflict_reason,
            d.accepted_at IS NOT NULL AS was_accepted,
            d.visible_at IS NOT NULL AS was_visible,
            d.shutdown_ctx IS NOT NULL AND d.shutdown_ctx <> '{}'::jsonb AS has_shutdown_ctx,
            d.runtime_kind
       FROM turn_traces t
       JOIN turn_dispatches d ON d.dispatch_id = t.dispatch_id
      WHERE t.trace_id = $1 AND t.user_id = $2::bigint
      LIMIT 1`,
    [report.traceId, userId.toString()],
    runner,
  ).catch(() => ({ rows: [], rowCount: 0 }));
  return safeToken(
    classifyTurnFailureFrictionReason(normalizedCode, result.rows[0]),
    48,
    FRICTION_REASON_RE,
  );
}

export function classifyClientFrictionPersistError(err: unknown): {
  errorClass: string;
  errorCode: string | null;
  errorConstraint: string | null;
} {
  const fields = err && typeof err === "object" ? err as Record<string, unknown> : {};
  return {
    errorClass: err instanceof Error ? err.constructor.name : typeof err,
    errorCode: safeToken(fields.code, 32, /^[A-Za-z0-9_.:-]+$/),
    errorConstraint: safeToken(fields.constraint, 128, /^[A-Za-z0-9_.:-]+$/),
  };
}

function safeLine(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 10_000_000
    ? Math.trunc(value)
    : null;
}

function resolveClientFrictionCorrelation(
  body: Record<string, unknown>,
  surface: string,
  stage: string,
  traceId: string | null,
  fallbackEventId: string,
): string {
  let correlation = safeId(body.event_id) ?? traceId ?? safeId(body.request_id) ?? fallbackEventId;
  if (stage === "turn_error" && traceId) {
    return traceId;
  }
  if (surface === "chat" && stage === "problem_card") {
    const explicit = typeof body.correlation === "string" &&
      PROBLEM_CARD_CORRELATION_RE.test(body.correlation)
      ? body.correlation
      : null;
    if (explicit) correlation = explicit;
  }
  return correlation;
}

/** Reduce an untrusted browser body to the exact bounded telemetry schema.
 * Raw message/stack/path/URL/UA and every unknown field are deliberately
 * absent from the returned value. */
export function normalizeClientFrictionReport(
  body: Record<string, unknown>,
  fallbackEventId: string,
): NormalizedClientFrictionReport {
  const surface = typeof body.surface === "string" && SAFE_LOWER.test(body.surface)
    ? body.surface : "client";
  const stageRaw = typeof body.stage === "string" ? body.stage : body.type;
  const stage = typeof stageRaw === "string" && SAFE_LOWER.test(stageRaw)
    ? stageRaw : "runtime";
  const code = typeof body.code === "string" && SAFE_CODE.test(body.code)
    ? body.code : "CLIENT_UNKNOWN";
  const outcome = typeof body.outcome === "string" && OUTCOMES.has(body.outcome as FrictionOutcome)
    ? body.outcome as FrictionOutcome : "failed";
  const traceId = safeId(body.trace_id);
  const sessionId = safeId(body.session_id);
  const correlation = resolveClientFrictionCorrelation(
    body,
    surface,
    stage,
    traceId,
    fallbackEventId,
  );
  const presentation = typeof body.presentation === "string" && PRESENTATIONS.has(body.presentation)
    ? body.presentation as "red" | "yellow" | "soft" | "banner" | "placeholder"
    : null;
  return {
    correlation,
    surface,
    stage,
    code,
    outcome,
    attempts: typeof body.attempts === "number" ? body.attempts : 1,
    latencyMs: typeof body.latency_ms === "number" ? body.latency_ms : null,
    model: safeToken(body.model, 128, /^[A-Za-z0-9_.:+/-]+$/),
    provider: safeToken(body.provider, 32, /^[a-z0-9_-]+$/),
    clientBuild: safeToken(body.client_build, 64, /^[A-Za-z0-9._-]+$/),
    browserFamily: safeToken(body.browser_family, 24, /^[a-z0-9_]+$/),
    deviceClass: ["desktop", "mobile", "tablet", "unknown"].includes(String(body.device_class))
      ? body.device_class as "desktop" | "mobile" | "tablet" | "unknown"
      : "unknown",
    traceId,
    sessionId,
    entitySlug: safeToken(body.entity_slug, 128, /^[a-z0-9][a-z0-9._-]*$/),
    // 0248 有界错误定位:类名/bundle 基名/行列/指纹。仍然拒绝任何自由文本——
    // 不匹配有界模式的值一律折叠为 null,message/stack 永远不会经此进入存储。
    errorName: safeToken(body.error_name, 64, /^[A-Za-z0-9_.$-]{1,64}$/),
    scriptRef: safeToken(body.script_ref, 120, /^[A-Za-z0-9._-]{1,120}$/),
    lineNo: safeLine(body.line_no),
    colNo: safeLine(body.col_no),
    errorFingerprint: safeToken(body.error_fingerprint, 16, /^[a-f0-9]{1,16}$/),
    presentation,
    path: safeToken(body.path, 32, FRICTION_PATH_RE),
    reason: safeToken(body.reason, 48, FRICTION_REASON_RE),
  };
}

async function enrichReportForPersist(
  report: NormalizedClientFrictionReport,
  userId: bigint | null,
): Promise<NormalizedClientFrictionReport | null> {
  if (isBrowserFirstTextPaintNamespace(report)) {
    // The entire namespace is reserved. Malformed code/outcome and anonymous
    // requests must not fall through into generic product-friction storage.
    if (
      !isBrowserFirstTextPaintReport(report) ||
      userId === null ||
      !report.traceId ||
      !report.sessionId ||
      report.latencyMs == null
    ) {
      return null;
    }
    // This latency is accepted only when trace + session + authenticated user
    // resolve to the same durable turn. Independent hints must never be joined.
    const row = await resolveOwnedFirstTextPaintAttribution(report, userId);
    if (!row) return null;
    return { ...report, model: row.model, provider: row.provider };
  }

  let enriched = report;
  if (
    userId !== null &&
    report.traceId &&
    (!report.model || !report.provider || report.latencyMs == null)
  ) {
    const attribution = await query<{
      model: string | null;
      provider: string | null;
      latency_ms: number | null;
    }>(
      `SELECT t.model,mc.provider_id AS provider,
              CASE WHEN d.admitted_at IS NULL THEN NULL
                   ELSE LEAST(86400000,GREATEST(0,EXTRACT(EPOCH FROM (NOW()-d.admitted_at))*1000))::int END AS latency_ms
         FROM turn_traces t
         LEFT JOIN turn_dispatches d ON d.dispatch_id=t.dispatch_id
         LEFT JOIN LATERAL (
           SELECT provider_id FROM model_catalog
            WHERE model_id=t.model ORDER BY created_at DESC LIMIT 1
         ) mc ON TRUE
        WHERE t.trace_id=$1 AND t.user_id=$2::bigint
        LIMIT 1`,
      [report.traceId,userId.toString()],
    ).catch(() => ({ rows: [], rowCount: 0 }));
    const row = attribution.rows[0];
    enriched = {
      ...report,
      model: report.model ?? row?.model ?? null,
      provider: report.provider ?? row?.provider ?? null,
      latencyMs: report.latencyMs ?? row?.latency_ms ?? null,
    };
  }
  if (
    userId !== null &&
    enriched.stage === "problem_card" &&
    enriched.reason === null &&
    enriched.traceId
  ) {
    const decisionReason = await resolveProblemCardDecisionReason(enriched, userId);
    if (decisionReason) {
      enriched = { ...enriched, reason: decisionReason };
    }
  }
  if (
    userId !== null &&
    enriched.reason === null &&
    enriched.traceId &&
    (enriched.stage === "problem_card" || enriched.stage === "turn_error")
  ) {
    const dispatchReason = await resolveTurnFailureFrictionReason(enriched, userId);
    if (dispatchReason) {
      enriched = { ...enriched, reason: dispatchReason };
    }
  }
  return enriched;
}

export async function handleClientErrorReport(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  const cfg = deps.rateLimits?.clientErrors ?? DEFAULT_RATE_LIMITS.clientErrors;
  await enforceRateLimit(deps, cfg, ctx.clientIp);

  const authHeader = req.headers.authorization?.replace(/^Bearer\s+/, "") ?? "";
  const claims = authHeader ? verifyCommercialJwtSync(authHeader, deps.jwtSecret) : null;
  let userId: bigint | null = null;
  if (claims && /^\d+$/.test(claims.sub)) userId = BigInt(claims.sub);

  const body = (await readJsonBody(req)) as Record<string, unknown> | undefined;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    sendJson(res, 200, { ok: true });
    return;
  }

  const persist = async (report: NormalizedClientFrictionReport): Promise<boolean> => {
    const enriched = await enrichReportForPersist(report, userId);
    if (!enriched) return false;
    await recordProductFrictionEvent({ ...enriched, userId }).catch((err: unknown) => {
    // Telemetry must never affect the user path. Keep only structural database
    // diagnostics: PostgreSQL messages can include rejected row values, so raw
    // message/detail/stack must not become a second telemetry payload.
      ctx.log.warn("client_friction_persist_failed", {
        surface: report.surface, stage: report.stage, code: report.code,
        ...classifyClientFrictionPersistError(err),
      });
    });
    return true;
  };

  const events = body.events;
  if (Array.isArray(events)) {
    // Marketplace pages expose at most one 50-card page per request. Batch only
    // authenticated signals so the existing 30 req/min anti-spam boundary is not
    // multiplied for anonymous callers.
    if (!claims || events.length < 1 || events.length > 50) {
      sendJson(res, 200, { ok: true });
      return;
    }
    const reports = events
      .filter((event): event is Record<string, unknown> =>
        !!event && typeof event === "object" && !Array.isArray(event))
      .map((event, index) => normalizeClientFrictionReport(event, `${ctx.requestId}-${index}`));
    for (const report of reports) await persist(report);
    ctx.log.info("client_friction_batch_report", { uid: claims.sub, count: reports.length });
    sendJson(res, 200, { ok: true });
    return;
  }

  const report = normalizeClientFrictionReport(body, ctx.requestId);
  const persisted = await persist(report);
  if (!persisted) {
    sendJson(res, 200, { ok: true });
    return;
  }

  const logFields = {
    uid: claims?.sub ?? null,
    surface: report.surface,
    stage: report.stage,
    code: report.code,
    outcome: report.outcome,
  };
  if (report.outcome === "failed") {
    ctx.log.warn("client_friction_report", logFields);
  } else {
    ctx.log.info("client_friction_report", logFields);
  }
  sendJson(res, 200, { ok: true });
}
