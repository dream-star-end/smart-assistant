/**
 * PostgreSQL authoritative revocation epoch & action-scope barrier repository.
 *
 * Security invariants (P0 v2.1 §2.1 & §3.5):
 *   - Rows in `authz_revocation_epochs` are NEVER physically deleted. Membership removal writes a
 *     durable tombstone (`tombstoned_at = NOW()` + `epoch + 1`); re-invite clears `tombstoned_at`
 *     while incrementing `epoch` again to prevent ABA epoch regression.
 *   - Missing expected epoch, missing row, tombstoned row, or epoch mismatch always fail closed
 *     (never backfill `0` to authorize stale requests).
 *   - All functions operate strictly on the caller-provided `QueryRunner` (never calling
 *     `pool.connect()` inside a transaction callback) and provide deterministic ascending lock
 *     ordering via `lockAuthzEpochRowsInOrder`.
 */
import { type QueryRunner, query } from '../db/queries.js'

export type AuthzEpochScopeKind = 'user' | 'org_membership' | 'org' | 'session'

export type RevokedScopePrefix =
  | 'dispatch'
  | 'family'
  | 'device'
  | 'session'
  | 'org'
  | 'membership'
  | 'user'

export const DEFAULT_REVOKED_SCOPE_TTL_MS = 8 * 24 * 3600 * 1000

const MAX_PG_BIGINT = 9223372036854775807n
const MAX_PRUNE_LIMIT = 10_000
const DEFAULT_PRUNE_LIMIT = 500

const SCOPE_KIND_LOCK_RANK: Readonly<Record<AuthzEpochScopeKind, number>> = {
  user: 0,
  org: 1,
  org_membership: 2,
  session: 3,
}

const VALID_SCOPE_KINDS: ReadonlySet<string> = new Set<AuthzEpochScopeKind>([
  'user',
  'org_membership',
  'org',
  'session',
])

const VALID_REVOKED_PREFIXES: ReadonlySet<string> = new Set<RevokedScopePrefix>([
  'dispatch',
  'family',
  'device',
  'session',
  'org',
  'membership',
  'user',
])

const DECIMAL_UINT_RE = /^[0-9]{1,19}$/

export interface AuthzRevocationEpochRow {
  readonly scopeKind: AuthzEpochScopeKind
  readonly scopeId: string
  readonly epoch: bigint
  readonly tombstonedAt: Date | null
  readonly updatedAt: Date
}

export interface AuthzEpochTarget {
  readonly scopeKind: AuthzEpochScopeKind
  readonly scopeId: string
}

export interface BumpAuthzEpochOptions {
  readonly tombstone?: boolean
  readonly restore?: boolean
}

export type AuthzEpochAssertFailureReason =
  | 'MISSING_EXPECTED_EPOCH'
  | 'EPOCH_ROW_MISSING'
  | 'EPOCH_MISMATCH'
  | 'TOMBSTONED'

export type AuthzEpochAssertResult =
  | { readonly ok: true; readonly currentEpoch: bigint }
  | { readonly ok: false; readonly reason: AuthzEpochAssertFailureReason }

export interface RecordRevokedActionScopeInput {
  readonly scopeKey: string
  readonly reason: string
  readonly actorId?: string | null
  readonly ttlMs?: number
}

interface RawEpochRow {
  scope_kind: string
  scope_id: string
  epoch: string
  tombstoned_at: Date | string | null
  updated_at: Date | string
}

function hasControlOrWhitespace(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 32 || code === 127) return true
  }
  return false
}

function hasDisallowedControl(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code === 127 || (code < 32 && code !== 9 && code !== 10 && code !== 13)) return true
  }
  return false
}

function assertValidScopeKind(scopeKind: AuthzEpochScopeKind): void {
  if (typeof scopeKind !== 'string' || !VALID_SCOPE_KINDS.has(scopeKind)) {
    throw new TypeError(`invalid authz epoch scope kind: ${String(scopeKind)}`)
  }
}

function assertValidScopeId(scopeId: string): void {
  if (
    typeof scopeId !== 'string' ||
    scopeId.length < 1 ||
    scopeId.length > 256 ||
    hasControlOrWhitespace(scopeId)
  ) {
    throw new TypeError('invalid authz epoch scope id')
  }
}

function assertValidRevokedScopeKey(scopeKey: string): void {
  if (
    typeof scopeKey !== 'string' ||
    scopeKey.length < 3 ||
    scopeKey.length > 320 ||
    hasControlOrWhitespace(scopeKey)
  ) {
    throw new TypeError('invalid revoked action scope key')
  }
  const sepIdx = scopeKey.indexOf(':')
  if (sepIdx <= 0 || sepIdx === scopeKey.length - 1) {
    throw new TypeError('invalid revoked action scope key format')
  }
  const prefix = scopeKey.slice(0, sepIdx)
  if (!VALID_REVOKED_PREFIXES.has(prefix)) {
    throw new TypeError(`unsupported revoked action scope prefix: ${prefix}`)
  }
}

function parseActorBigIntString(actorId: string | null | undefined): string | null {
  if (actorId === null || actorId === undefined) return null
  if (typeof actorId !== 'string' || !DECIMAL_UINT_RE.test(actorId)) {
    throw new TypeError('invalid revoked action scope actorId')
  }
  if (BigInt(actorId) > MAX_PG_BIGINT) {
    throw new RangeError('revoked action scope actorId exceeds BIGINT range')
  }
  return actorId
}

function parseStoredEpoch(raw: string): bigint {
  const parsed = BigInt(raw)
  if (parsed < 1n) {
    throw new Error(`corrupted authz_revocation_epochs value: ${raw}`)
  }
  return parsed
}

function parseExpectedEpoch(
  expectedEpoch: bigint | number | string | null | undefined,
): bigint | null {
  if (expectedEpoch === null || expectedEpoch === undefined) return null
  if (typeof expectedEpoch === 'bigint') {
    return expectedEpoch
  }
  if (typeof expectedEpoch === 'number') {
    if (!Number.isSafeInteger(expectedEpoch)) return null
    return BigInt(expectedEpoch)
  }
  if (typeof expectedEpoch === 'string') {
    if (!/^-?[0-9]{1,20}$/.test(expectedEpoch)) return null
    try {
      return BigInt(expectedEpoch)
    } catch {
      return null
    }
  }
  return null
}

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value)
}

function mapEpochRow(row: RawEpochRow): AuthzRevocationEpochRow {
  return {
    scopeKind: row.scope_kind as AuthzEpochScopeKind,
    scopeId: row.scope_id,
    epoch: parseStoredEpoch(row.epoch),
    tombstonedAt: row.tombstoned_at === null ? null : toDate(row.tombstoned_at),
    updatedAt: toDate(row.updated_at),
  }
}

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function compareIdSegment(a: string, b: string): number {
  if (DECIMAL_UINT_RE.test(a) && DECIMAL_UINT_RE.test(b)) {
    const left = BigInt(a)
    const right = BigInt(b)
    return left < right ? -1 : left > right ? 1 : 0
  }
  return compareLex(a, b)
}

function compareScopeIds(kind: AuthzEpochScopeKind, a: string, b: string): number {
  if (kind === 'org_membership') {
    const aParts = a.split(':')
    const bParts = b.split(':')
    if (aParts.length === 2 && bParts.length === 2) {
      const orgCmp = compareIdSegment(aParts[0]!, bParts[0]!)
      if (orgCmp !== 0) return orgCmp
      return compareIdSegment(aParts[1]!, bParts[1]!)
    }
  }
  return compareIdSegment(a, b)
}

function compareEpochTargets(a: AuthzEpochTarget, b: AuthzEpochTarget): number {
  const rankDiff = SCOPE_KIND_LOCK_RANK[a.scopeKind] - SCOPE_KIND_LOCK_RANK[b.scopeKind]
  if (rankDiff !== 0) return rankDiff
  return compareScopeIds(a.scopeKind, a.scopeId, b.scopeId)
}

/**
 * Acquire `FOR UPDATE` row locks on existing `authz_revocation_epochs` rows in a single global
 * canonical ascending order (`user` -> `org` -> `org_membership` -> `session`, numerically within
 * integer IDs) to eliminate cross-transaction deadlocks (P0 v2.1 §3.5).
 */
export async function lockAuthzEpochRowsInOrder(
  runner: QueryRunner,
  targets: readonly AuthzEpochTarget[],
): Promise<AuthzRevocationEpochRow[]> {
  if (targets.length === 0) return []

  const deduped = new Map<string, AuthzEpochTarget>()
  for (const target of targets) {
    assertValidScopeKind(target.scopeKind)
    assertValidScopeId(target.scopeId)
    const key = `${target.scopeKind}\0${target.scopeId}`
    if (!deduped.has(key)) {
      deduped.set(key, { scopeKind: target.scopeKind, scopeId: target.scopeId })
    }
  }

  const ordered = [...deduped.values()].sort(compareEpochTargets)
  const locked: AuthzRevocationEpochRow[] = []
  for (const target of ordered) {
    const res = await query<RawEpochRow>(
      `SELECT scope_kind, scope_id, epoch::text AS epoch, tombstoned_at, updated_at
         FROM authz_revocation_epochs
        WHERE scope_kind = $1 AND scope_id = $2
          FOR UPDATE`,
      [target.scopeKind, target.scopeId],
      runner,
    )
    const row = res.rows[0]
    if (row) locked.push(mapEpochRow(row))
  }
  return locked
}

/**
 * Initialize a missing epoch row to `1n` idempotently; if the row already exists (including
 * tombstoned rows), return its current epoch without mutating `epoch` or `tombstoned_at`.
 */
export async function ensureAuthzEpochRow(
  runner: QueryRunner,
  scopeKind: AuthzEpochScopeKind,
  scopeId: string,
): Promise<bigint> {
  assertValidScopeKind(scopeKind)
  assertValidScopeId(scopeId)

  const inserted = await query<{ epoch: string }>(
    `INSERT INTO authz_revocation_epochs (scope_kind, scope_id, epoch, tombstoned_at, updated_at)
     VALUES ($1, $2, 1, NULL, NOW())
     ON CONFLICT (scope_kind, scope_id) DO NOTHING
     RETURNING epoch::text AS epoch`,
    [scopeKind, scopeId],
    runner,
  )
  if (inserted.rows[0]) {
    return parseStoredEpoch(inserted.rows[0].epoch)
  }

  const existing = await query<{ epoch: string }>(
    `SELECT epoch::text AS epoch
       FROM authz_revocation_epochs
      WHERE scope_kind = $1 AND scope_id = $2`,
    [scopeKind, scopeId],
    runner,
  )
  const row = existing.rows[0]
  if (!row) {
    throw new Error(`failed to initialize authz_revocation_epochs row for ${scopeKind}:${scopeId}`)
  }
  return parseStoredEpoch(row.epoch)
}

/**
 * Atomically increment a scope's revocation epoch in the caller's transaction.
 * Never deletes rows:
 *   - `{ tombstone: true }`: bumps epoch and sets `tombstoned_at = NOW()`.
 *   - `{ restore: true }`: bumps epoch and clears `tombstoned_at = NULL` (prevents ABA).
 *   - default: bumps epoch while preserving any existing `tombstoned_at`.
 */
export async function bumpAuthzEpoch(
  runner: QueryRunner,
  scopeKind: AuthzEpochScopeKind,
  scopeId: string,
  opts?: BumpAuthzEpochOptions,
): Promise<bigint> {
  assertValidScopeKind(scopeKind)
  assertValidScopeId(scopeId)

  const tombstone = opts?.tombstone === true
  const restore = opts?.restore === true
  if (tombstone && restore) {
    throw new TypeError('bumpAuthzEpoch cannot set both tombstone and restore')
  }

  let sql: string
  if (tombstone) {
    sql = `INSERT INTO authz_revocation_epochs (scope_kind, scope_id, epoch, tombstoned_at, updated_at)
           VALUES ($1, $2, 2, NOW(), NOW())
           ON CONFLICT (scope_kind, scope_id) DO UPDATE SET
             epoch = authz_revocation_epochs.epoch + 1,
             tombstoned_at = NOW(),
             updated_at = NOW()
           RETURNING epoch::text AS epoch`
  } else if (restore) {
    sql = `INSERT INTO authz_revocation_epochs (scope_kind, scope_id, epoch, tombstoned_at, updated_at)
           VALUES ($1, $2, 2, NULL, NOW())
           ON CONFLICT (scope_kind, scope_id) DO UPDATE SET
             epoch = authz_revocation_epochs.epoch + 1,
             tombstoned_at = NULL,
             updated_at = NOW()
           RETURNING epoch::text AS epoch`
  } else {
    sql = `INSERT INTO authz_revocation_epochs (scope_kind, scope_id, epoch, tombstoned_at, updated_at)
           VALUES ($1, $2, 2, NULL, NOW())
           ON CONFLICT (scope_kind, scope_id) DO UPDATE SET
             epoch = authz_revocation_epochs.epoch + 1,
             updated_at = NOW()
           RETURNING epoch::text AS epoch`
  }

  const res = await query<{ epoch: string }>(sql, [scopeKind, scopeId], runner)
  const row = res.rows[0]
  if (!row) {
    throw new Error(`bumpAuthzEpoch returned no row for ${scopeKind}:${scopeId}`)
  }
  return parseStoredEpoch(row.epoch)
}

/** Pure SELECT of the current epoch value. Returns `null` if the row is missing (fail-closed). */
export async function readAuthzEpochStrict(
  runner: QueryRunner,
  scopeKind: AuthzEpochScopeKind,
  scopeId: string,
): Promise<bigint | null> {
  assertValidScopeKind(scopeKind)
  assertValidScopeId(scopeId)

  const res = await query<{ epoch: string }>(
    `SELECT epoch::text AS epoch
       FROM authz_revocation_epochs
      WHERE scope_kind = $1 AND scope_id = $2`,
    [scopeKind, scopeId],
    runner,
  )
  const row = res.rows[0]
  return row ? parseStoredEpoch(row.epoch) : null
}

/** Pure SELECT of the full epoch row including tombstone and update timestamps. */
export async function readAuthzEpochRow(
  runner: QueryRunner,
  scopeKind: AuthzEpochScopeKind,
  scopeId: string,
): Promise<AuthzRevocationEpochRow | null> {
  assertValidScopeKind(scopeKind)
  assertValidScopeId(scopeId)

  const res = await query<RawEpochRow>(
    `SELECT scope_kind, scope_id, epoch::text AS epoch, tombstoned_at, updated_at
       FROM authz_revocation_epochs
      WHERE scope_kind = $1 AND scope_id = $2`,
    [scopeKind, scopeId],
    runner,
  )
  const row = res.rows[0]
  return row ? mapEpochRow(row) : null
}

/**
 * Strictly verify that a persisted epoch row exists, is not tombstoned, and matches
 * `expectedEpoch`. Always fails closed on missing expected value, missing row, tombstone, or drift.
 */
export async function assertExpectedAuthzEpoch(
  runner: QueryRunner,
  scopeKind: AuthzEpochScopeKind,
  scopeId: string,
  expectedEpoch: bigint | number | string | null | undefined,
): Promise<AuthzEpochAssertResult> {
  assertValidScopeKind(scopeKind)
  assertValidScopeId(scopeId)

  const expected = parseExpectedEpoch(expectedEpoch)
  if (expected === null) {
    return { ok: false, reason: 'MISSING_EXPECTED_EPOCH' }
  }

  const res = await query<{ epoch: string; tombstoned_at: Date | string | null }>(
    `SELECT epoch::text AS epoch, tombstoned_at
       FROM authz_revocation_epochs
      WHERE scope_kind = $1 AND scope_id = $2`,
    [scopeKind, scopeId],
    runner,
  )
  const row = res.rows[0]
  if (!row) {
    return { ok: false, reason: 'EPOCH_ROW_MISSING' }
  }
  if (row.tombstoned_at !== null) {
    return { ok: false, reason: 'TOMBSTONED' }
  }

  const currentEpoch = parseStoredEpoch(row.epoch)
  if (currentEpoch !== expected) {
    return { ok: false, reason: 'EPOCH_MISMATCH' }
  }

  return { ok: true, currentEpoch }
}

/**
 * Record an irreversible revocation barrier for a stable action scope key.
 * Default retention is 8 days (`DEFAULT_REVOKED_SCOPE_TTL_MS`). Repeated writes extend `expires_at`
 * monotonically via `GREATEST` and never shorten an existing barrier.
 */
export async function recordRevokedActionScope(
  runner: QueryRunner,
  input: RecordRevokedActionScopeInput,
): Promise<void> {
  assertValidRevokedScopeKey(input.scopeKey)

  if (
    typeof input.reason !== 'string' ||
    input.reason.trim().length === 0 ||
    input.reason.length > 512 ||
    hasDisallowedControl(input.reason)
  ) {
    throw new TypeError('invalid revoked action scope reason')
  }

  const actorId = parseActorBigIntString(input.actorId)
  const ttlMs = input.ttlMs ?? DEFAULT_REVOKED_SCOPE_TTL_MS
  if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new RangeError('revoked action scope ttlMs must be a positive finite number')
  }

  await query(
    `INSERT INTO revoked_action_scopes (scope_key, revoked_at, reason, actor_id, expires_at)
     VALUES ($1, NOW(), $2, $3::bigint, NOW() + ($4::double precision * INTERVAL '1 millisecond'))
     ON CONFLICT (scope_key) DO UPDATE SET
       revoked_at = LEAST(revoked_action_scopes.revoked_at, EXCLUDED.revoked_at),
       reason = EXCLUDED.reason,
       actor_id = COALESCE(EXCLUDED.actor_id, revoked_action_scopes.actor_id),
       expires_at = GREATEST(revoked_action_scopes.expires_at, EXCLUDED.expires_at)`,
    [input.scopeKey, input.reason, actorId, ttlMs],
    runner,
  )
}

/** Check whether any of the provided stable scope keys has an active (unexpired) revocation row. */
export async function isAnyActionScopeRevoked(
  runner: QueryRunner,
  scopeKeys: readonly string[],
): Promise<boolean> {
  if (scopeKeys.length === 0) return false

  const uniqueKeys = [...new Set(scopeKeys)]
  for (const key of uniqueKeys) {
    assertValidRevokedScopeKey(key)
  }

  const res = await query<{ revoked: number }>(
    `SELECT 1 AS revoked
       FROM revoked_action_scopes
      WHERE scope_key = ANY($1::text[])
        AND expires_at > NOW()
      LIMIT 1`,
    [uniqueKeys],
    runner,
  )
  return res.rows.length > 0
}

/** Delete up to `limit` expired rows (`expires_at < NOW()`) from `revoked_action_scopes`. */
export async function pruneExpiredRevokedActionScopes(
  runner: QueryRunner,
  limit = DEFAULT_PRUNE_LIMIT,
): Promise<number> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PRUNE_LIMIT) {
    throw new RangeError(`prune limit must be an integer between 1 and ${MAX_PRUNE_LIMIT}`)
  }

  const res = await query(
    `WITH doomed AS (
       SELECT scope_key
         FROM revoked_action_scopes
        WHERE expires_at < NOW()
        ORDER BY expires_at ASC
        LIMIT $1
     )
     DELETE FROM revoked_action_scopes r
     USING doomed d
     WHERE r.scope_key = d.scope_key`,
    [limit],
    runner,
  )
  return res.rowCount ?? 0
}
