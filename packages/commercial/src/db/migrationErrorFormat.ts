/**
 * Migration failure log sanitizer (OCV5-1176 / Dogfood DDL P1 remediation).
 *
 * PostgreSQL `DatabaseError` objects (for example SQLSTATE `23505` during a concurrent
 * `CREATE UNIQUE INDEX CONCURRENTLY` race) attach conflicting row tuple values in
 * `err.detail` (e.g. `Key (org_id, lower(email))=(123, user@corp.com) already exists.`).
 * Passing raw `err` to `console.error` dumps `err.detail` into release/deploy logs and
 * Lease Center outbox diagnostics.
 *
 * Release/CLI migration failure log contract (strict allowlist):
 *   - Emit ONLY `{ version, step, sqlstate }` (plus safe `errorClass` identifier when a
 *     pre-execution guard fails before any SQL statement).
 *   - NEVER serialize `err.detail`, `err.message`, `err.where`, `err.internalQuery`, or
 *     any driver row/literal payload.
 *
 * PostgreSQL server-side error log boundary:
 *   - `log_error_verbosity` is a PostgreSQL `SUSET` GUC and cannot be changed by
 *     non-superuser migration/app roles (`rolsuper = false`).
 *   - Host `/var/log/postgresql/*.log` is restricted to `0640 postgres:adm` and is never
 *     read or forwarded by `oc-lease` train logs or ticket/session outbox callbacks.
 */

export interface MigrationFailureContext {
  readonly version: string;
  readonly step: string;
}

const failureContextMap = new WeakMap<object, MigrationFailureContext>();

const SQLSTATE_TOKEN_RE = /^[0-9A-Z]{5}$/;
const SAFE_STEP_TOKEN_RE = /^[A-Za-z0-9_./:-]{1,48}$/;
const SAFE_VERSION_TOKEN_RE = /^[A-Za-z0-9_.-]{1,128}$/;
const SAFE_CLASS_TOKEN_RE = /^[A-Za-z0-9_]{1,64}$/;

export function attachMigrationFailureContext(
  err: unknown,
  ctx: MigrationFailureContext,
): void {
  if (typeof err !== "object" || err === null) return;
  if (failureContextMap.has(err)) return;
  failureContextMap.set(err, ctx);
}

export function getMigrationFailureContext(
  err: unknown,
): MigrationFailureContext | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  return failureContextMap.get(err);
}

function readSqlState(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null || !("code" in err)) return undefined;
  const raw = (err as { code?: unknown }).code;
  if (typeof raw !== "string") return undefined;
  const upper = raw.trim().toUpperCase();
  return SQLSTATE_TOKEN_RE.test(upper) ? upper : undefined;
}

function sanitizeToken(raw: string | undefined, pattern: RegExp, fallback: string): string {
  if (!raw) return fallback;
  return pattern.test(raw) ? raw : fallback;
}

export function formatMigrationFailureForLog(err: unknown): string {
  const ctx = getMigrationFailureContext(err);
  const sqlState = readSqlState(err);
  const version = sanitizeToken(ctx?.version, SAFE_VERSION_TOKEN_RE, "precheck");
  const step = sanitizeToken(ctx?.step, SAFE_STEP_TOKEN_RE, "precheck");
  if (sqlState !== undefined) {
    return `version=${version} step=${step} sqlstate=${sqlState}`;
  }
  const rawName = err instanceof Error ? err.name : typeof err;
  const errClass = sanitizeToken(rawName, SAFE_CLASS_TOKEN_RE, "Error");
  return `version=${version} step=${step} sqlstate=NONE errorClass=${errClass}`;
}
