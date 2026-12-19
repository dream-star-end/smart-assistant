import { createHash } from "node:crypto";
import type { QueryRunner } from "../db/queries.js";
import { query } from "../db/queries.js";

export type FrictionOutcome =
  | "pending"
  | "failed"
  | "recovered"
  | "succeeded"
  | "abandoned"
  | "cancelled";

export interface ProductFrictionEvent {
  /** Server-owned request/turn/session correlation input. Never persisted. */
  correlation: string;
  userId?: bigint | null;
  surface: string;
  stage: string;
  code: string;
  outcome: FrictionOutcome;
  attempts?: number;
  latencyMs?: number | null;
  model?: string | null;
  provider?: string | null;
  clientBuild?: string | null;
  browserFamily?: string | null;
  deviceClass?: "desktop" | "mobile" | "tablet" | "unknown" | null;
  traceId?: string | null;
  sessionId?: string | null;
  /** Stable product entity identity (for example marketplace skill slug). */
  entitySlug?: string | null;
  /**
   * Bounded JS error location identifiers (0248). Never raw message/stack:
   * error class name + bundle basename + line/col + fingerprint derived from
   * those bounded fields. Resolvable to source via client_build sourcemaps.
   */
  errorName?: string | null;
  scriptRef?: string | null;
  lineNo?: number | null;
  colNo?: number | null;
  errorFingerprint?: string | null;
  /** Bounded card tone (0278). Invalid values are stored as NULL. */
  presentation?: "red" | "yellow" | "soft" | "banner" | "placeholder" | null;
  /** Bounded snake token (0278 CHECK `^[a-z0-9_]{1,32}$`). Invalid → NULL. */
  path?: string | null;
  /** Bounded snake token (0278 CHECK `^[a-z0-9_]{1,48}$`). Invalid → NULL. */
  reason?: string | null;
}

function clampText(value: string | null | undefined, max: number): string | null {
  if (!value) return null;
  return value.slice(0, max);
}

const PRESENTATIONS = new Set(["red", "yellow", "soft", "banner", "placeholder"]);
/** Must match 0278 CHECK and clientErrors whitelist character-for-character. */
const FRICTION_PATH_RE = /^[a-z0-9_]{1,32}$/;
const FRICTION_REASON_RE = /^[a-z0-9_]{1,48}$/;

/**
 * OCV5-996: Merge window for repeated `remote_native_unavailable` problem cards
 * within the same session / crash cycle so retries update a single card with
 * retry count and latest state instead of emitting one red card per attempt.
 */
export const REMOTE_NATIVE_PROBLEM_CARD_MERGE_WINDOW_MS = 10 * 60 * 1000;
export const REMOTE_NATIVE_PROBLEM_CARD_RECOVERY_WINDOW_MS = 30 * 60 * 1000;

export function isRemoteNativeProblemCard(
  input: Pick<ProductFrictionEvent, "stage" | "code">,
): boolean {
  return (
    input.stage === "problem_card" &&
    input.code.trim().toLowerCase() === "remote_native_unavailable"
  );
}

export function extractSessionIdFromProblemCardCorrelation(correlation: string): string | null {
  const idx = correlation.indexOf(":");
  if (idx <= 0) return null;
  const candidate = correlation.slice(0, idx);
  return /^[A-Za-z0-9_-]{1,96}$/.test(candidate) ? candidate : null;
}

function sanitizePresentation(
  value: ProductFrictionEvent["presentation"],
): ProductFrictionEvent["presentation"] {
  return value && PRESENTATIONS.has(value) ? value : null;
}

function sanitizePath(value: string | null | undefined): string | null {
  const clamped = clampText(value, 32);
  return clamped && FRICTION_PATH_RE.test(clamped) ? clamped : null;
}

function sanitizeReason(value: string | null | undefined): string | null {
  const clamped = clampText(value, 48);
  return clamped && FRICTION_REASON_RE.test(clamped) ? clamped : null;
}

/**
 * Same predicate as the outcome CASE that actually adopts EXCLUDED.outcome.
 * presentation/path/reason only latest-non-null-win when this is true, so a
 * late failed(decision_timeout) cannot rewrite a recovered/cancelled row.
 */
const ADOPT_EXCLUDED_OUTCOME_SQL = `(product_friction_events.outcome NOT IN ('recovered','succeeded','abandoned','cancelled') AND (product_friction_events.outcome='pending' OR (product_friction_events.outcome='failed' AND EXCLUDED.outcome IN ('recovered','succeeded','abandoned','cancelled'))))`;

export function productFrictionEventKey(input: Pick<ProductFrictionEvent, "correlation" | "surface" | "stage">): string {
  return createHash("sha256")
    .update("oc-product-friction-v1\0")
    .update(input.surface)
    .update("\0")
    .update(input.stage)
    .update("\0")
    .update(input.correlation)
    .digest("hex");
}

const MERGE_REMOTE_NATIVE_PROBLEM_CARD_SQL = `WITH target AS (
       SELECT event_key
         FROM product_friction_events
        WHERE surface = $1
          AND stage = 'problem_card'
          AND LOWER(code) = 'remote_native_unavailable'
          AND session_id = $2
          AND outcome IN ('pending', 'failed')
          AND ($3::bigint IS NULL OR user_id IS NULL OR user_id = $3::bigint)
          AND (
            event_key = $4
            OR updated_at >= NOW() - ($16::bigint * INTERVAL '1 millisecond')
          )
        ORDER BY (event_key = $4) DESC, updated_at DESC
        LIMIT 1
        FOR UPDATE
     )
     UPDATE product_friction_events e
        SET outcome = CASE
              WHEN e.outcome IN ('recovered','succeeded','abandoned','cancelled')
                THEN e.outcome
              WHEN e.outcome = 'failed'
                   AND $5::varchar IN ('recovered','succeeded','abandoned','cancelled')
                THEN $5::varchar
              WHEN e.outcome = 'pending'
                THEN $5::varchar
              ELSE e.outcome
            END,
            attempts = LEAST(
              32,
              GREATEST(
                CASE WHEN $5::varchar = 'failed' THEN e.attempts + 1 ELSE e.attempts END,
                $6::int
              )
            ),
            user_id = COALESCE(e.user_id, $3::bigint),
            latency_ms = COALESCE($7, e.latency_ms),
            model = COALESCE($8, e.model),
            provider = COALESCE($9, e.provider),
            client_build = COALESCE($10, e.client_build),
            browser_family = COALESCE($11, e.browser_family),
            device_class = COALESCE($12, e.device_class),
            trace_id = COALESCE($13, e.trace_id),
            presentation = COALESCE($14, e.presentation),
            path = COALESCE($15, e.path),
            reason = COALESCE($17, e.reason),
            recovered_at = CASE
              WHEN $5::varchar IN ('recovered','succeeded') THEN COALESCE(e.recovered_at, NOW())
              ELSE e.recovered_at
            END,
            updated_at = NOW()
       FROM target
      WHERE e.event_key = target.event_key`;

const UPSERT_PRODUCT_FRICTION_EVENT_SQL = `INSERT INTO product_friction_events
       (event_key, user_id, surface, stage, code, outcome, attempts, latency_ms,
        model, provider, client_build, browser_family, device_class, trace_id,
        session_id, entity_slug, error_name, script_ref, line_no, col_no,
        error_fingerprint, presentation, path, reason, recovered_at)
     VALUES ($1,$2,$3,$4,$5,$6::varchar,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,
             $17,$18,$19,$20,$21,$22,$23,$24,
             CASE WHEN $6::varchar IN ('recovered','succeeded') THEN NOW() ELSE NULL END)
     ON CONFLICT (event_key) DO UPDATE SET
       outcome = CASE
         WHEN product_friction_events.outcome IN ('recovered','succeeded','abandoned','cancelled')
           THEN product_friction_events.outcome
         WHEN product_friction_events.outcome = 'failed'
              AND EXCLUDED.outcome IN ('recovered','succeeded','abandoned','cancelled')
           THEN EXCLUDED.outcome
         WHEN product_friction_events.outcome = 'pending'
           THEN EXCLUDED.outcome
         ELSE product_friction_events.outcome
       END,
       attempts = GREATEST(product_friction_events.attempts, EXCLUDED.attempts),
       user_id = COALESCE(product_friction_events.user_id, EXCLUDED.user_id),
       latency_ms = CASE WHEN ${ADOPT_EXCLUDED_OUTCOME_SQL} THEN COALESCE(EXCLUDED.latency_ms, product_friction_events.latency_ms) ELSE COALESCE(product_friction_events.latency_ms, EXCLUDED.latency_ms) END,
       model = COALESCE(product_friction_events.model, EXCLUDED.model),
       provider = COALESCE(product_friction_events.provider, EXCLUDED.provider),
       client_build = COALESCE(product_friction_events.client_build, EXCLUDED.client_build),
       browser_family = COALESCE(product_friction_events.browser_family, EXCLUDED.browser_family),
       device_class = COALESCE(product_friction_events.device_class, EXCLUDED.device_class),
       trace_id = COALESCE(product_friction_events.trace_id, EXCLUDED.trace_id),
       session_id = COALESCE(product_friction_events.session_id, EXCLUDED.session_id),
       entity_slug = COALESCE(product_friction_events.entity_slug, EXCLUDED.entity_slug),
       error_name = COALESCE(product_friction_events.error_name, EXCLUDED.error_name),
       script_ref = COALESCE(product_friction_events.script_ref, EXCLUDED.script_ref),
       line_no = COALESCE(product_friction_events.line_no, EXCLUDED.line_no),
       col_no = COALESCE(product_friction_events.col_no, EXCLUDED.col_no),
       error_fingerprint = COALESCE(product_friction_events.error_fingerprint, EXCLUDED.error_fingerprint),
       presentation = CASE WHEN ${ADOPT_EXCLUDED_OUTCOME_SQL} THEN COALESCE(EXCLUDED.presentation, product_friction_events.presentation) ELSE product_friction_events.presentation END,
       path = CASE WHEN ${ADOPT_EXCLUDED_OUTCOME_SQL} THEN COALESCE(EXCLUDED.path, product_friction_events.path) ELSE product_friction_events.path END,
       reason = CASE WHEN ${ADOPT_EXCLUDED_OUTCOME_SQL} THEN COALESCE(EXCLUDED.reason, product_friction_events.reason) ELSE product_friction_events.reason END,
       recovered_at = CASE
         WHEN product_friction_events.outcome IN ('recovered','succeeded','abandoned','cancelled')
           THEN product_friction_events.recovered_at
         WHEN EXCLUDED.outcome IN ('recovered','succeeded') THEN NOW()
         ELSE product_friction_events.recovered_at
       END,
       updated_at = NOW()`;

interface NormalizedFrictionFields {
  eventKey: string;
  userIdStr: string | null;
  attempts: number;
  latency: number | null;
  effectiveSessionId: string | null;
  model: string | null;
  provider: string | null;
  clientBuild: string | null;
  browserFamily: string | null;
  traceId: string | null;
  presentation: ProductFrictionEvent["presentation"];
  path: string | null;
  reason: string | null;
}

function clampLine(value: number | null | undefined): number | null {
  return value == null ? null : Math.max(0, Math.min(10_000_000, Math.trunc(value)));
}

function normalizeFrictionFields(input: ProductFrictionEvent): NormalizedFrictionFields {
  const attempts = Math.max(1, Math.min(32, Math.trunc(input.attempts ?? 1)));
  const latency =
    input.latencyMs == null
      ? null
      : Math.max(0, Math.min(86_400_000, Math.trunc(input.latencyMs)));
  const effectiveSessionId =
    clampText(input.sessionId, 96) ??
    (isRemoteNativeProblemCard(input)
      ? extractSessionIdFromProblemCardCorrelation(input.correlation)
      : null);
  return {
    eventKey: productFrictionEventKey(input),
    userIdStr: input.userId == null ? null : input.userId.toString(),
    attempts,
    latency,
    effectiveSessionId,
    model: clampText(input.model, 128),
    provider: clampText(input.provider, 32),
    clientBuild: clampText(input.clientBuild, 64),
    browserFamily: clampText(input.browserFamily, 24),
    traceId: clampText(input.traceId, 96),
    presentation: sanitizePresentation(input.presentation),
    path: sanitizePath(input.path),
    reason: sanitizeReason(input.reason),
  };
}

async function tryMergeRemoteNativeProblemCard(
  input: ProductFrictionEvent,
  fields: NormalizedFrictionFields,
  sessionId: string,
  runner?: QueryRunner,
): Promise<boolean> {
  const result = await query(
    MERGE_REMOTE_NATIVE_PROBLEM_CARD_SQL,
    [
      input.surface,
      sessionId,
      fields.userIdStr,
      fields.eventKey,
      input.outcome,
      fields.attempts,
      fields.latency,
      fields.model,
      fields.provider,
      fields.clientBuild,
      fields.browserFamily,
      input.deviceClass ?? null,
      fields.traceId,
      fields.presentation,
      fields.path,
      REMOTE_NATIVE_PROBLEM_CARD_MERGE_WINDOW_MS,
      fields.reason,
    ],
    runner,
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * Atomic monotonic upsert. pending may become failed/terminal and failed may
 * recover; terminal outcomes can never be overwritten by late/replayed events.
 * For `remote_native_unavailable` problem_cards (OCV5-996), repeated triggers
 * within the same session/crash window merge into the single active card row.
 */
export async function recordProductFrictionEvent(
  input: ProductFrictionEvent,
  runner?: QueryRunner,
): Promise<void> {
  const fields = normalizeFrictionFields(input);
  if (isRemoteNativeProblemCard(input) && fields.effectiveSessionId !== null) {
    const merged = await tryMergeRemoteNativeProblemCard(
      input,
      fields,
      fields.effectiveSessionId,
      runner,
    );
    if (merged) return;
  }
  await query(
    UPSERT_PRODUCT_FRICTION_EVENT_SQL,
    [
      fields.eventKey,
      fields.userIdStr,
      input.surface,
      input.stage,
      input.code,
      input.outcome,
      fields.attempts,
      fields.latency,
      fields.model,
      fields.provider,
      fields.clientBuild,
      fields.browserFamily,
      input.deviceClass ?? null,
      fields.traceId,
      fields.effectiveSessionId,
      clampText(input.entitySlug, 128),
      clampText(input.errorName, 64),
      clampText(input.scriptRef, 120),
      clampLine(input.lineNo),
      clampLine(input.colNo),
      clampText(input.errorFingerprint, 16),
      fields.presentation,
      fields.path,
      fields.reason,
    ],
    runner,
  );
  if (
    input.stage === "recovery_decision" &&
    fields.reason !== null &&
    (fields.traceId !== null || input.correlation.includes(":"))
  ) {
    const problemCardEventKey = input.correlation.includes(":")
      ? productFrictionEventKey({
          surface: "chat",
          stage: "problem_card",
          correlation: input.correlation,
        })
      : null;
    await query(
      `UPDATE product_friction_events
          SET reason = $1,
              updated_at = NOW()
        WHERE stage = 'problem_card'
          AND reason IS NULL
          AND (
            ($2::text IS NOT NULL AND trace_id = $2)
            OR ($3::text IS NOT NULL AND event_key = $3)
          )
          AND ($4::bigint IS NULL OR user_id IS NULL OR user_id = $4::bigint)`,
      [fields.reason, fields.traceId, problemCardEventKey, fields.userIdStr],
      runner,
    ).catch(() => undefined);
  }
}

/**
 * OCV5-996: Close any active `remote_native_unavailable` problem_card in this
 * session once automatic recovery (or a replacement container turn) succeeds,
 * keeping 24h problem-card recovery metrics accurate.
 */
export async function transitionRecentRemoteNativeProblemCardRecovered(
  input: {
    sessionId: string;
    userId?: bigint | null;
    windowMs?: number;
  },
  runner?: QueryRunner,
): Promise<boolean> {
  const sessionId = clampText(input.sessionId, 96);
  if (!sessionId) return false;
  const windowMs = Math.max(
    1_000,
    Math.trunc(input.windowMs ?? REMOTE_NATIVE_PROBLEM_CARD_RECOVERY_WINDOW_MS),
  );
  const result = await query(
    `UPDATE product_friction_events
        SET outcome = 'recovered',
            recovered_at = COALESCE(recovered_at, NOW()),
            updated_at = NOW()
      WHERE stage = 'problem_card'
        AND LOWER(code) = 'remote_native_unavailable'
        AND session_id = $1
        AND outcome IN ('pending', 'failed')
        AND ($2::bigint IS NULL OR user_id IS NULL OR user_id = $2::bigint)
        AND updated_at >= NOW() - ($3::bigint * INTERVAL '1 millisecond')`,
    [sessionId, input.userId == null ? null : input.userId.toString(), windowMs],
    runner,
  );
  return (result.rowCount ?? 0) > 0;
}

/** Transition an already-recorded journey without creating success noise.
 * Used by durable recovery paths that may run for every healthy turn but only
 * need to close a prior failure when one exists. */
export async function transitionProductFrictionEventIfPresent(input: {
  correlation: string;
  surface: string;
  stage: string;
  outcome: "failed" | "recovered" | "abandoned" | "cancelled";
  attemptIncrement?: number;
}, runner?: QueryRunner): Promise<boolean> {
  const increment = Math.max(1, Math.min(32, Math.trunc(input.attemptIncrement ?? 1)));
  const result = await query(
    `UPDATE product_friction_events
        SET outcome = $2::varchar,
            attempts=LEAST(32,attempts+$3),
            recovered_at=CASE
              WHEN $2::varchar='recovered' THEN NOW()
              ELSE recovered_at
            END,
            updated_at=NOW()
      WHERE event_key=$1
        AND outcome NOT IN ('recovered','succeeded','abandoned','cancelled')`,
    [productFrictionEventKey(input), input.outcome, increment],
    runner,
  );
  return (result.rowCount ?? 0) > 0;
}
