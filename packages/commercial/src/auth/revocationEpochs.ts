/**
 * Authorization policy: a missing expectation, missing row, tombstone, or
 * mismatched epoch must fail closed. The lower PG repository owns SQL,
 * row-lock order, storage validation and monotonic writes for all callers.
 */
import type { QueryRunner } from '../db/queries.js'
import {
  type AuthzEpochScopeKind,
  assertValidScopeId,
  assertValidScopeKind,
  parseStoredEpoch,
  readStoredEpochSnapshot,
} from '../db/revocationEpochStore.js'

export {
  type AuthzEpochScopeKind,
  type RevokedScopePrefix,
  type AuthzRevocationEpochRow,
  type AuthzEpochTarget,
  type BumpAuthzEpochOptions,
  type RecordRevokedActionScopeInput,
  DEFAULT_REVOKED_SCOPE_TTL_MS,
  lockAuthzEpochRowsInOrder,
  ensureAuthzEpochRow,
  bumpAuthzEpoch,
  readAuthzEpochStrict,
  readAuthzEpochRow,
  recordRevokedActionScope,
  isAnyActionScopeRevoked,
  pruneExpiredRevokedActionScopes,
} from '../db/revocationEpochStore.js'

export type AuthzEpochAssertFailureReason =
  | 'MISSING_EXPECTED_EPOCH'
  | 'EPOCH_ROW_MISSING'
  | 'EPOCH_MISMATCH'
  | 'TOMBSTONED'

export type AuthzEpochAssertResult =
  | { readonly ok: true; readonly currentEpoch: bigint }
  | { readonly ok: false; readonly reason: AuthzEpochAssertFailureReason }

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

  const row = await readStoredEpochSnapshot(runner, scopeKind, scopeId)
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
