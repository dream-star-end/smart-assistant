/** PG-only effects and their positive receipts commit on the same connection. No constructor I/O. */
import { acquireDomainQuotaLock, hasControlChar } from '../db/domainQuotaLock.js'
import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import {
  isSystemActionRefreshCategory,
  SYSTEM_ACTION_REFRESH_CATEGORIES,
  type SystemActionChange,
  type SystemActionPreview,
  type SystemActionRefreshCategory,
  type SystemActionResult,
} from '@openclaude/protocol'
import type { SystemActionExecution, SystemActionReceiptBinding } from '@openclaude/storage'
import {
  type AuthzEpochScopeKind,
  type AuthzEpochTarget,
  type AuthzRevocationEpochRow,
  isAnyActionScopeRevoked,
  lockAuthzEpochRowsInOrder,
} from '../auth/revocationEpochs.js'
import { getPool } from '../db/index.js'
import { query, type QueryRunner } from '../db/queries.js'
import {
  type SystemHelpAdmissionSnapshot,
  SystemHelpGrantError,
  validateAdmissionSnapshot,
} from './helpGrant.js'
import {
  type SystemActionExecutionContext,
  SystemOperationRejected,
  type SystemActor,
} from './operations.js'

export const MAX_PG_RECEIPT_RESULT_BYTES = 8192
export { acquireDomainQuotaLock, REMOTE_MCP_QUOTA_LOCK_DOMAIN } from '../db/domainQuotaLock.js'

const MAX_SUMMARY_CHARS = 4000
const MAX_CHANGE_ITEMS = 16
const MAX_CHANGE_LABEL_CHARS = 200
const MAX_CHANGE_CONTENT_CHARS = 500

function truncateSafeUnicode(str: string, maxLength: number): string {
  if (str.length <= maxLength) return str
  let out = ''
  for (const ch of str) {
    if (out.length + ch.length > maxLength) break
    out += ch
  }
  return out
}

function fitSummaryToByteBudget(
  baseWithoutSummary: Omit<SystemActionResult, 'summary'>,
  summary: string,
  maxBytes: number,
): string | null {
  const capped = truncateSafeUnicode(summary, MAX_SUMMARY_CHARS)
  if (
    Buffer.byteLength(JSON.stringify({ ...baseWithoutSummary, summary: capped }), 'utf8') <=
    maxBytes
  ) {
    return capped
  }
  const codePoints = Array.from(capped)
  let lo = 1
  let hi = codePoints.length
  let best = ''
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const slice = codePoints.slice(0, mid).join('')
    const size = Buffer.byteLength(
      JSON.stringify({ ...baseWithoutSummary, summary: slice }),
      'utf8',
    )
    if (size <= maxBytes) {
      best = slice
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return best.length > 0 ? best : null
}

const bounded = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine(s => !hasControlChar(s, false))

const boundedContent = (max: number) =>
  z
    .string()
    .max(max)
    .refine(s => !hasControlChar(s, true))

const changeSchema = z
  .object({
    label: bounded(MAX_CHANGE_LABEL_CHARS),
    before: boundedContent(MAX_CHANGE_CONTENT_CHARS).optional(),
    after: boundedContent(MAX_CHANGE_CONTENT_CHARS),
  })
  .strict()

const refreshCategoriesSchema = z
  .array(z.enum(SYSTEM_ACTION_REFRESH_CATEGORIES))
  .max(SYSTEM_ACTION_REFRESH_CATEGORIES.length)

function normalizeRefreshCategories(
  raw: readonly SystemActionRefreshCategory[] | undefined,
): SystemActionRefreshCategory[] | undefined {
  if (!raw || raw.length === 0) return undefined
  const seen = new Set<SystemActionRefreshCategory>()
  const out: SystemActionRefreshCategory[] = []
  for (const item of raw) {
    if (isSystemActionRefreshCategory(item) && !seen.has(item)) {
      seen.add(item)
      out.push(item)
    }
  }
  return out.length > 0 ? out : undefined
}

const writeResultSchema = z
  .object({
    summary: bounded(MAX_SUMMARY_CHARS),
    completion: z.enum(['done', 'accepted', 'awaiting_user']),
    effectReference: bounded(512).optional(),
    code: bounded(200).optional(),
    changes: z.array(changeSchema).max(MAX_CHANGE_ITEMS).optional(),
    refreshCategories: refreshCategoriesSchema.optional(),
  })
  .strict()

const compatEnvelopeSchema = z
  .object({
    summary: z
      .string()
      .min(1)
      .refine(s => !hasControlChar(s, false)),
    completion: z.enum(['done', 'accepted', 'awaiting_user']),
    effectReference: bounded(512).optional(),
    code: bounded(200).optional(),
    changes: z.unknown().optional(),
    refreshCategories: z.unknown().optional(),
  })
  .passthrough()

const compatChangeSchema = z
  .object({
    label: z
      .string()
      .min(1)
      .refine(s => !hasControlChar(s, false)),
    before: z
      .string()
      .refine(s => !hasControlChar(s, true))
      .optional(),
    after: z.string().refine(s => !hasControlChar(s, true)),
  })
  .passthrough()

export function encodeBoundedPgReceiptResult(result: SystemActionResult): {
  result: SystemActionResult
  json: string
  bytes: number
  droppedChanges: boolean
} {
  const parsed = writeResultSchema.safeParse(result)
  if (!parsed.success) throw new SystemOperationRejected('INVALID_INPUT')

  const data = parsed.data
  const normalizedChanges =
    data.changes && data.changes.length > 0
      ? data.changes.map(c =>
          c.before !== undefined
            ? { label: c.label, before: c.before, after: c.after }
            : { label: c.label, after: c.after },
        )
      : undefined

  const normalizedRefresh = normalizeRefreshCategories(data.refreshCategories)
  const normalized: SystemActionResult = {
    summary: data.summary,
    completion: data.completion,
    ...(data.effectReference !== undefined ? { effectReference: data.effectReference } : {}),
    ...(data.code !== undefined ? { code: data.code } : {}),
    ...(normalizedChanges !== undefined ? { changes: normalizedChanges } : {}),
    ...(normalizedRefresh !== undefined ? { refreshCategories: normalizedRefresh } : {}),
  }

  const fullJson = JSON.stringify(normalized)
  const fullBytes = Buffer.byteLength(fullJson, 'utf8')
  if (fullBytes <= MAX_PG_RECEIPT_RESULT_BYTES) {
    return { result: normalized, json: fullJson, bytes: fullBytes, droppedChanges: false }
  }

  if (normalizedChanges !== undefined) {
    const withoutChanges: SystemActionResult = {
      summary: data.summary,
      completion: data.completion,
      ...(data.effectReference !== undefined ? { effectReference: data.effectReference } : {}),
      ...(data.code !== undefined ? { code: data.code } : {}),
      ...(normalizedRefresh !== undefined ? { refreshCategories: normalizedRefresh } : {}),
    }
    const compactJson = JSON.stringify(withoutChanges)
    const compactBytes = Buffer.byteLength(compactJson, 'utf8')
    if (compactBytes <= MAX_PG_RECEIPT_RESULT_BYTES) {
      return {
        result: withoutChanges,
        json: compactJson,
        bytes: compactBytes,
        droppedChanges: true,
      }
    }
  }

  throw new SystemOperationRejected('INVALID_INPUT')
}

export function parseCompatPgActionResult(raw: unknown): SystemActionResult | null {
  const envelope = compatEnvelopeSchema.safeParse(raw)
  if (!envelope.success) return null

  const {
    summary: rawSummary,
    completion,
    effectReference,
    code,
    changes: rawChanges,
    refreshCategories: rawRefreshCategories,
  } = envelope.data

  const parsedRefreshCategories = Array.isArray(rawRefreshCategories)
    ? normalizeRefreshCategories(
        rawRefreshCategories.filter((item): item is SystemActionRefreshCategory =>
          isSystemActionRefreshCategory(item),
        ),
      )
    : undefined

  let normalizedChanges: SystemActionChange[] | undefined
  if (rawChanges !== undefined) {
    if (!Array.isArray(rawChanges)) return null
    if (rawChanges.length > 0) {
      const parsedItems: SystemActionChange[] = []
      let oversizedChanges = rawChanges.length > MAX_CHANGE_ITEMS
      for (const item of rawChanges) {
        const parsedItem = compatChangeSchema.safeParse(item)
        if (!parsedItem.success) return null
        const c = parsedItem.data
        if (
          c.label.length > MAX_CHANGE_LABEL_CHARS ||
          c.after.length > MAX_CHANGE_CONTENT_CHARS ||
          (c.before !== undefined && c.before.length > MAX_CHANGE_CONTENT_CHARS)
        ) {
          oversizedChanges = true
        } else if (!oversizedChanges) {
          parsedItems.push(
            c.before !== undefined
              ? { label: c.label, before: c.before, after: c.after }
              : { label: c.label, after: c.after },
          )
        }
      }
      if (!oversizedChanges && parsedItems.length > 0) {
        normalizedChanges = parsedItems
      }
    }
  }

  const baseWithoutSummary: Omit<SystemActionResult, 'summary'> = {
    completion,
    ...(effectReference !== undefined ? { effectReference } : {}),
    ...(code !== undefined ? { code } : {}),
    ...(parsedRefreshCategories !== undefined ? { refreshCategories: parsedRefreshCategories } : {}),
  }

  const truncatedSummary = truncateSafeUnicode(rawSummary, MAX_SUMMARY_CHARS)
  if (normalizedChanges !== undefined) {
    const withChanges: SystemActionResult = {
      summary: truncatedSummary,
      ...baseWithoutSummary,
      changes: normalizedChanges,
    }
    if (Buffer.byteLength(JSON.stringify(withChanges), 'utf8') <= MAX_PG_RECEIPT_RESULT_BYTES) {
      return withChanges
    }
  }

  const fittedSummary = fitSummaryToByteBudget(
    baseWithoutSummary,
    truncatedSummary,
    MAX_PG_RECEIPT_RESULT_BYTES,
  )
  if (!fittedSummary) return null
  return { summary: fittedSummary, ...baseWithoutSummary }
}

const hash = /^[a-f0-9]{64}$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const POSITIVE_BIGINT_RE = /^[1-9][0-9]{0,18}$/
const NON_NEGATIVE_BIGINT_RE = /^(0|[1-9][0-9]{0,18})$/
const MAX_PG_BIGINT = 9223372036854775807n
const VALID_REVOKED_SCOPE_PREFIXES: ReadonlySet<string> = new Set([
  'dispatch',
  'family',
  'device',
  'session',
  'org',
  'membership',
  'user',
])

function hasControlOrWhitespace(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    const n = s.charCodeAt(i)
    if (n <= 32 || n === 127) return true
  }
  return false
}

function isValidEpochScopeId(value: string): boolean {
  return typeof value === 'string' && value.length >= 1 && value.length <= 256 && !hasControlOrWhitespace(value)
}

function isValidRevokedScopeKey(value: string): boolean {
  if (typeof value !== 'string' || value.length < 3 || value.length > 320 || hasControlOrWhitespace(value)) {
    return false
  }
  const sep = value.indexOf(':')
  if (sep <= 0 || sep === value.length - 1) return false
  return VALID_REVOKED_SCOPE_PREFIXES.has(value.slice(0, sep))
}

function isPositivePgBigIntString(value: string): boolean {
  return typeof value === 'string' && POSITIVE_BIGINT_RE.test(value) && BigInt(value) <= MAX_PG_BIGINT
}

function normalizeSortedBigIntIds(ids: readonly string[]): string[] {
  const unique = new Set<string>()
  for (const id of ids) {
    if (!isPositivePgBigIntString(id)) throw new SystemOperationRejected('INVALID_INPUT')
    unique.add(id)
  }
  return [...unique].sort((a, b) => {
    const left = BigInt(a)
    const right = BigInt(b)
    return left < right ? -1 : left > right ? 1 : 0
  })
}

function cleanChangeLabel(raw: string): string {
  const cleaned = Array.from(raw, ch => {
    const n = ch.charCodeAt(0)
    return n === 127 || n < 32 ? ' ' : ch
  })
    .join('')
    .trim()
  return truncateSafeUnicode(cleaned, MAX_CHANGE_LABEL_CHARS)
}

function cleanChangeContent(raw: string): string {
  const cleaned = Array.from(raw, ch => {
    const n = ch.charCodeAt(0)
    return n === 127 || (n < 32 && n !== 9 && n !== 10 && n !== 13) ? ' ' : ch
  })
    .join('')
    .trim()
  return truncateSafeUnicode(cleaned, MAX_CHANGE_CONTENT_CHARS)
}

function extractReceiptChangesFromPreview(
  preview: SystemActionPreview | null | undefined,
): SystemActionChange[] | undefined {
  if (!preview || !Array.isArray(preview.before) || !Array.isArray(preview.after)) return undefined
  const changes: SystemActionChange[] = []
  const usedAfter = new Set<number>()
  for (const b of preview.before) {
    if (changes.length >= MAX_CHANGE_ITEMS) break
    const label = cleanChangeLabel(b.label)
    if (!label) continue
    const matchIdx = preview.after.findIndex(
      (a, idx) => !usedAfter.has(idx) && cleanChangeLabel(a.label) === label,
    )
    if (matchIdx >= 0) {
      usedAfter.add(matchIdx)
      const beforeVal = cleanChangeContent(b.value)
      const afterVal = cleanChangeContent(preview.after[matchIdx]!.value)
      changes.push(
        beforeVal && beforeVal !== afterVal
          ? { label, before: beforeVal, after: afterVal }
          : { label, after: afterVal },
      )
    } else {
      changes.push({ label, before: cleanChangeContent(b.value), after: '' })
    }
  }
  for (let i = 0; i < preview.after.length; i += 1) {
    if (changes.length >= MAX_CHANGE_ITEMS) break
    if (usedAfter.has(i)) continue
    const label = cleanChangeLabel(preview.after[i]!.label)
    if (!label) continue
    changes.push({ label, after: cleanChangeContent(preview.after[i]!.value) })
  }
  return changes.length > 0 ? changes : undefined
}

/**
 * Assemble a deterministic `SystemActionResult` before PG commit (W4 §6.4), ensuring
 * normal completion and crash-recovery `reconcile` produce byte-for-byte identical receipts.
 * Unmatched `preview.before` rows emit `{ label, before, after: '' }` (aligned with `service.ts`).
 */
export function buildDeterministicActionResult(
  rawResult: SystemActionResult,
  preview?: SystemActionPreview | null,
): SystemActionResult {
  const changes = rawResult.changes ?? extractReceiptChangesFromPreview(preview)
  const refreshCategories = normalizeRefreshCategories(rawResult.refreshCategories)
  return {
    summary: rawResult.summary,
    completion: rawResult.completion,
    ...(rawResult.effectReference !== undefined
      ? { effectReference: rawResult.effectReference }
      : {}),
    ...(rawResult.code !== undefined ? { code: rawResult.code } : {}),
    ...(changes && changes.length > 0 ? { changes } : {}),
    ...(refreshCategories !== undefined ? { refreshCategories } : {}),
  }
}

export type PgActionExecutionContext = SystemActionExecutionContext

export interface PgActionReceiptBinding extends SystemActionReceiptBinding {
  requestBindingHash?: string | null
  frozenInputHash?: string | null
}

export interface PgOrgMembershipLockTarget {
  readonly orgId: string
  readonly userId: string
}

export interface PgOnlineTurnFence {
  readonly sessionId: string
  readonly agentId: string
  readonly dispatchId?: string | null
  readonly attemptNo?: number | null
  readonly ownerId?: string | null
  readonly dispatchLeaseEpoch?: string | bigint | number | null
}

export interface PgDomainQuotaLock {
  readonly domain: string
  readonly key: string
}

export interface PgExpectedAuthzEpochs {
  readonly userAuthzEpoch?: string | bigint | number | null
  readonly sessionAgentEpoch?: string | bigint | number | null
  readonly orgId?: string | null
  readonly orgGlobalEpoch?: string | bigint | number | null
  readonly orgMembershipEpoch?: string | bigint | number | null
}

export interface PgActionReceiptTxOptions {
  /** PG proposal UUID when executing a `system_action_proposals` authority row (Stage 1). */
  readonly proposalId?: string | null
  /** Business idempotency key stored in `system_action_receipts.idempotency_key` (Stage 8). */
  readonly idempotencyKey?: string | null
  /** Pre-freeze request binding SHA-256 hex stored & verified on `system_action_receipts` (Stage 7-8). */
  readonly requestBindingHash?: string | null
  /** Post-freeze input SHA-256 hex stored & verified on `system_action_receipts` (Stage 7-8). */
  readonly frozenInputHash?: string | null
  /** Immutable 10-field admission snapshot re-verified inside the PG transaction (Stage 2). */
  readonly admissionSnapshot?: SystemHelpAdmissionSnapshot | null
  /** Force locking & re-checking `authz_revocation_epochs` / `revoked_action_scopes` in Stage 2. */
  readonly enforceRevocationEpochs?: boolean
  /** Optional explicit expected epoch assertions when `enforceRevocationEpochs` is used without full admission snapshot. */
  readonly expectedEpochs?: PgExpectedAuthzEpochs | null
  /** Additional user IDs locked in ascending BigInt order alongside `actor.userId` (Stage 2). */
  readonly lockUsers?: readonly string[]
  /** Extra `revoked_action_scopes` keys checked alongside derived user/session/org/membership/dispatch keys (Stage 2). */
  readonly revokedScopeKeys?: readonly string[]
  /** Organization IDs locked in ascending BigInt order (Stage 3). */
  readonly lockOrgIds?: readonly string[]
  /** `(orgId, userId)` pairs locked in ascending order on `org_memberships` (Stage 4). */
  readonly lockMemberships?: readonly PgOrgMembershipLockTarget[]
  /** Online turn fence verifying `client_sessions` & `turn_dispatches` remain live and unfenced (Stage 5). */
  readonly onlineTurnFence?: PgOnlineTurnFence | null
  /** Domain-scoped quota advisory xact lock acquired before business work (Stage 6). */
  readonly quotaLock?: PgDomainQuotaLock | null
  /** Preview used to build deterministic receipt `changes` prior to commit (Stage 8). Pass `null` to suppress. */
  readonly defaultChangesFromPreview?: SystemActionPreview | null
  /** Same-connection, same-transaction audit hook executed before `COMMIT` with the final bounded receipt (Stage 8). */
  readonly preCommitAudit?: (runner: QueryRunner, finalResult: SystemActionResult) => Promise<void>
}

interface ReceiptRow {
  action_id: string
  user_id: string
  session_id: string
  agent_id: string
  operation_id: string
  operation_version: number
  request_hash: string
  input_hash: string
  request_binding_hash?: string | null
  frozen_input_hash?: string | null
  result_json: unknown
}

interface LockedUserRow {
  id: string
  role: string
  status: string
  deleted_at: Date | string | null
}

/** The caller must retain the ledger's unknown fence until a positive exact receipt is available. */
export class PgActionOutcomeUnknown extends Error {
  constructor() {
    super('System action outcome requires a committed receipt')
    this.name = 'PgActionOutcomeUnknown'
  }
}

function validBinding(binding: PgActionReceiptBinding): boolean {
  return (
    UUID_RE.test(binding.id) &&
    isPositivePgBigIntString(binding.userId) &&
    typeof binding.requestHash === 'string' &&
    hash.test(binding.requestHash) &&
    hash.test(binding.inputHash) &&
    Number.isSafeInteger(binding.operationVersion) &&
    binding.operationVersion > 0 &&
    (binding.requestBindingHash == null || hash.test(binding.requestBindingHash)) &&
    (binding.frozenInputHash == null || hash.test(binding.frozenInputHash))
  )
}

function isUndefinedColumnError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: unknown }).code === '42703')
}

async function queryWithMissingColumnFallback<T>(
  runner: QueryRunner,
  inTx: boolean,
  savepointName: string,
  primary: () => Promise<T>,
  fallback: () => Promise<T>,
): Promise<T> {
  if (inTx) {
    await runner.query(`SAVEPOINT ${savepointName}`)
  }
  try {
    const value = await primary()
    if (inTx) {
      await runner.query(`RELEASE SAVEPOINT ${savepointName}`)
    }
    return value
  } catch (err) {
    if (!isUndefinedColumnError(err)) {
      throw err
    }
    if (inTx) {
      await runner.query(`ROLLBACK TO SAVEPOINT ${savepointName}`)
      await runner.query(`RELEASE SAVEPOINT ${savepointName}`)
    }
    return fallback()
  }
}

async function lookup(
  binding: PgActionReceiptBinding,
  runner: QueryRunner,
  inTx: boolean,
): Promise<SystemActionResult | null> {
  const found = await queryWithMissingColumnFallback(
    runner,
    inTx,
    'oc_receipt_lookup_v2',
    () =>
      query<ReceiptRow>(
        `SELECT action_id::text,user_id::text,session_id,agent_id,operation_id,
          operation_version,request_hash,input_hash,request_binding_hash,frozen_input_hash,result_json
         FROM system_action_receipts WHERE action_id=$1::uuid`,
        [binding.id],
        runner,
      ),
    () =>
      query<ReceiptRow>(
        `SELECT action_id::text,user_id::text,session_id,agent_id,operation_id,
          operation_version,request_hash,input_hash,result_json
         FROM system_action_receipts WHERE action_id=$1::uuid`,
        [binding.id],
        runner,
      ),
  )
  const row = found.rows[0]
  if (!row) return null
  if (
    row.action_id !== binding.id ||
    row.user_id !== binding.userId ||
    row.session_id !== binding.sessionId ||
    row.agent_id !== binding.agentId ||
    row.operation_id !== binding.operationId ||
    row.operation_version !== binding.operationVersion ||
    row.request_hash !== binding.requestHash ||
    row.input_hash !== binding.inputHash
  ) {
    throw new PgActionOutcomeUnknown()
  }
  if (
    row.request_binding_hash != null &&
    binding.requestBindingHash != null &&
    row.request_binding_hash !== binding.requestBindingHash
  ) {
    throw new PgActionOutcomeUnknown()
  }
  if (
    row.frozen_input_hash != null &&
    binding.frozenInputHash != null &&
    row.frozen_input_hash !== binding.frozenInputHash
  ) {
    throw new PgActionOutcomeUnknown()
  }
  const parsed = parseCompatPgActionResult(row.result_json)
  if (!parsed) throw new PgActionOutcomeUnknown()
  return parsed
}

function parseExpectedEpochBigInt(raw: string | bigint | number | null | undefined): bigint | null {
  if (raw === null || raw === undefined) return null
  if (typeof raw === 'bigint') return raw >= 1n && raw <= MAX_PG_BIGINT ? raw : null
  if (typeof raw === 'number') return Number.isSafeInteger(raw) && raw >= 1 ? BigInt(raw) : null
  if (typeof raw === 'string' && isPositivePgBigIntString(raw)) return BigInt(raw)
  return null
}

function assertLockedEpochMatches(
  lockedMap: ReadonlyMap<string, AuthzRevocationEpochRow>,
  scopeKind: AuthzEpochScopeKind,
  scopeId: string,
  expectedRaw: string | bigint | number | null | undefined,
): void {
  const expected = parseExpectedEpochBigInt(expectedRaw)
  if (expected === null) throw new SystemOperationRejected('EPOCH_MISMATCH')
  const row = lockedMap.get(`${scopeKind}\0${scopeId}`)
  if (!row) throw new SystemOperationRejected('EPOCH_MISMATCH')
  if (row.tombstonedAt !== null) throw new SystemOperationRejected('AUTHORIZATION_REVOKED')
  if (row.epoch !== expected) throw new SystemOperationRejected('EPOCH_MISMATCH')
}

function normalizeSortedMemberships(
  targets: readonly PgOrgMembershipLockTarget[],
): PgOrgMembershipLockTarget[] {
  const deduped = new Map<string, PgOrgMembershipLockTarget>()
  for (const target of targets) {
    if (!isPositivePgBigIntString(target.orgId) || !isPositivePgBigIntString(target.userId)) {
      throw new SystemOperationRejected('INVALID_INPUT')
    }
    const key = `${target.orgId}:${target.userId}`
    if (!deduped.has(key)) {
      deduped.set(key, { orgId: target.orgId, userId: target.userId })
    }
  }
  return [...deduped.values()].sort((a, b) => {
    const orgLeft = BigInt(a.orgId)
    const orgRight = BigInt(b.orgId)
    if (orgLeft !== orgRight) return orgLeft < orgRight ? -1 : 1
    const userLeft = BigInt(a.userId)
    const userRight = BigInt(b.userId)
    return userLeft < userRight ? -1 : userLeft > userRight ? 1 : 0
  })
}

async function insertReceiptRow(
  runner: QueryRunner,
  input: {
    actionId: string
    userId: string
    sessionId: string
    agentId: string
    operationId: string
    operationVersion: number
    requestHash: string
    inputHash: string
    actorRole: string
    resultJson: string
    proposalId: string | null
    idempotencyKey: string | null
    requestBindingHash: string | null
    frozenInputHash: string | null
    receiptBytes: number
  },
): Promise<void> {
  await queryWithMissingColumnFallback(
    runner,
    true,
    'oc_receipt_insert_v2',
    () =>
      runner.query(
        `INSERT INTO system_action_receipts
          (action_id,user_id,session_id,agent_id,operation_id,operation_version,
           request_hash,input_hash,actor_role,result_json,
           schema_version,proposal_id,idempotency_key,request_binding_hash,frozen_input_hash,receipt_bytes)
         VALUES ($1::uuid,$2::bigint,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,2,$11::uuid,$12,$13,$14,$15)`,
        [
          input.actionId,
          input.userId,
          input.sessionId,
          input.agentId,
          input.operationId,
          input.operationVersion,
          input.requestHash,
          input.inputHash,
          input.actorRole,
          input.resultJson,
          input.proposalId,
          input.idempotencyKey,
          input.requestBindingHash,
          input.frozenInputHash,
          input.receiptBytes,
        ],
      ),
    () =>
      runner.query(
        `INSERT INTO system_action_receipts
          (action_id,user_id,session_id,agent_id,operation_id,operation_version,request_hash,input_hash,actor_role,result_json)
         VALUES ($1::uuid,$2::bigint,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)`,
        [
          input.actionId,
          input.userId,
          input.sessionId,
          input.agentId,
          input.operationId,
          input.operationVersion,
          input.requestHash,
          input.inputHash,
          input.actorRole,
          input.resultJson,
        ],
      ),
  )
}

/** Pure SELECT. Current ownership comes from the private binding and active canonical account. */
export async function getPgActionReceipt(
  binding: PgActionReceiptBinding,
  runner: QueryRunner = getPool() as unknown as QueryRunner,
): Promise<SystemActionResult | null> {
  if (!validBinding(binding)) return null
  const active = await query(
    "SELECT 1 FROM users WHERE id=$1::bigint AND status='active' AND deleted_at IS NULL",
    [binding.userId],
    runner,
  )
  if (active.rows.length !== 1) throw new SystemOperationRejected('FORBIDDEN')
  return lookup(binding, runner, false)
}

/**
 * Execute a PG-only business effect + deterministic positive receipt in one connection & one transaction,
 * strictly enforcing the P0 v2.1 §3.5 8-stage canonical lock order and W4 §6.4 ≤8 KiB receipt budget.
 * `work` must contain PG effects only and use the provided `runner` for every write (no `pool.connect()` or I/O).
 */
export async function withPgActionReceipt(
  actor: SystemActor,
  execution: SystemActionExecution | PgActionExecutionContext,
  work: (runner: QueryRunner) => Promise<SystemActionResult>,
  pool: Pick<Pool, 'connect'> = getPool(),
  options?: PgActionReceiptTxOptions,
): Promise<SystemActionResult> {
  const execCtx = execution as PgActionExecutionContext
  const effectiveProposalId =
    options?.proposalId !== undefined
      ? options.proposalId
      : execCtx.proposalSource === 'pg'
        ? execution.id
        : null
  const effectiveIdempotencyKey =
    options?.idempotencyKey !== undefined
      ? options.idempotencyKey
      : (execCtx.idempotencyKey ?? null)
  const effectiveRequestBindingHash =
    options?.requestBindingHash !== undefined
      ? options.requestBindingHash
      : (execCtx.requestBindingHash ?? null)
  const effectiveFrozenInputHash =
    options?.frozenInputHash !== undefined
      ? options.frozenInputHash
      : (execCtx.frozenInputHash ?? null)
  const rawAdmissionSnapshot =
    options?.admissionSnapshot !== undefined
      ? options.admissionSnapshot
      : (execCtx.admissionSnapshot ?? null)
  const effectivePreview =
    options?.defaultChangesFromPreview !== undefined
      ? options.defaultChangesFromPreview
      : (execution.preview ?? null)

  const receiptBinding: PgActionReceiptBinding = {
    ...execution,
    ...(effectiveRequestBindingHash !== null
      ? { requestBindingHash: effectiveRequestBindingHash }
      : {}),
    ...(effectiveFrozenInputHash !== null ? { frozenInputHash: effectiveFrozenInputHash } : {}),
  }

  if (
    !validBinding(receiptBinding) ||
    actor.userId !== execution.userId ||
    actor.sessionId !== execution.sessionId ||
    actor.agentId !== execution.agentId
  ) {
    throw new SystemOperationRejected('UNAVAILABLE')
  }
  if (effectiveProposalId !== null && !UUID_RE.test(effectiveProposalId)) {
    throw new SystemOperationRejected('INVALID_INPUT')
  }
  if (
    effectiveIdempotencyKey !== null &&
    (typeof effectiveIdempotencyKey !== 'string' ||
      effectiveIdempotencyKey.length < 1 ||
      effectiveIdempotencyKey.length > 256 ||
      hasControlChar(effectiveIdempotencyKey, false))
  ) {
    throw new SystemOperationRejected('INVALID_INPUT')
  }

  let effectiveAdmissionSnapshot: SystemHelpAdmissionSnapshot | null = null
  if (rawAdmissionSnapshot !== null) {
    try {
      effectiveAdmissionSnapshot = validateAdmissionSnapshot(rawAdmissionSnapshot)
    } catch (err) {
      if (err instanceof SystemHelpGrantError) {
        throw new SystemOperationRejected('AUTHORIZATION_REVOKED')
      }
      throw err
    }
    if (!isValidEpochScopeId(actor.sessionId)) {
      throw new SystemOperationRejected('AUTHORIZATION_REVOKED')
    }
    if (actor.role === 'admin' && effectiveAdmissionSnapshot.actorRoleCap !== 'admin') {
      throw new SystemOperationRejected('AUTHORIZATION_REVOKED')
    }
  }

  const sortedUserIds = normalizeSortedBigIntIds([actor.userId, ...(options?.lockUsers ?? [])])
  const sortedOrgIds =
    options?.lockOrgIds && options.lockOrgIds.length > 0
      ? normalizeSortedBigIntIds(options.lockOrgIds)
      : []
  const sortedMemberships =
    options?.lockMemberships && options.lockMemberships.length > 0
      ? normalizeSortedMemberships(options.lockMemberships)
      : []

  if (options?.revokedScopeKeys) {
    for (const key of options.revokedScopeKeys) {
      if (!isValidRevokedScopeKey(key)) throw new SystemOperationRejected('INVALID_INPUT')
    }
  }
  if (options?.expectedEpochs?.orgId != null && !isPositivePgBigIntString(options.expectedEpochs.orgId)) {
    throw new SystemOperationRejected('INVALID_INPUT')
  }

  let client: PoolClient
  try {
    client = await pool.connect()
  } catch {
    throw new SystemOperationRejected('UNAVAILABLE')
  }
  const runner = client as unknown as QueryRunner
  let commitStarted = false
  let discard = false
  try {
    await client.query('BEGIN')
    await client.query("SET LOCAL lock_timeout = '5s'")
    await client.query("SET LOCAL statement_timeout = '15s'")

    // Stage 1: Proposal row lock (PG authority) or action advisory lock (legacy/non-PG proposal).
    if (effectiveProposalId !== null) {
      const proposalRow = await query<{ id: string }>(
        'SELECT id::text AS id FROM system_action_proposals WHERE id=$1::uuid AND user_id=$2::bigint FOR UPDATE',
        [effectiveProposalId, actor.userId],
        runner,
      )
      if (proposalRow.rows.length !== 1) {
        throw new SystemOperationRejected('CONFLICT')
      }
    } else {
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('oc-system-action:' || $1::text,6100327))",
        [execution.id],
      )
    }

    // Stage 2: Canonical ascending locks on authz_revocation_epochs -> users FOR UPDATE.
    const shouldCheckRevocation =
      effectiveAdmissionSnapshot !== null || options?.enforceRevocationEpochs === true
    const epochTargets: AuthzEpochTarget[] = []
    if (shouldCheckRevocation) {
      for (const uid of sortedUserIds) {
        epochTargets.push({ scopeKind: 'user', scopeId: uid })
      }
      if (effectiveAdmissionSnapshot !== null) {
        epochTargets.push({ scopeKind: 'session', scopeId: actor.sessionId })
        if (effectiveAdmissionSnapshot.orgScopeCap !== null) {
          const orgId = effectiveAdmissionSnapshot.orgScopeCap.orgId
          epochTargets.push({ scopeKind: 'org', scopeId: orgId })
          epochTargets.push({ scopeKind: 'org_membership', scopeId: `${orgId}:${actor.userId}` })
        }
      } else if (options?.expectedEpochs) {
        if (options.expectedEpochs.sessionAgentEpoch != null) {
          if (!isValidEpochScopeId(actor.sessionId)) throw new SystemOperationRejected('AUTHORIZATION_REVOKED')
          epochTargets.push({ scopeKind: 'session', scopeId: actor.sessionId })
        }
        if (options.expectedEpochs.orgId) {
          epochTargets.push({ scopeKind: 'org', scopeId: options.expectedEpochs.orgId })
          epochTargets.push({
            scopeKind: 'org_membership',
            scopeId: `${options.expectedEpochs.orgId}:${actor.userId}`,
          })
        }
      }
      for (const orgId of sortedOrgIds) {
        epochTargets.push({ scopeKind: 'org', scopeId: orgId })
      }
      for (const m of sortedMemberships) {
        epochTargets.push({ scopeKind: 'org_membership', scopeId: `${m.orgId}:${m.userId}` })
      }
    }

    const lockedEpochs =
      epochTargets.length > 0 ? await lockAuthzEpochRowsInOrder(runner, epochTargets) : []

    const lockedUsers = await query<LockedUserRow>(
      'SELECT id::text AS id, role, status, deleted_at FROM users WHERE id = ANY($1::bigint[]) ORDER BY id ASC FOR UPDATE',
      [sortedUserIds],
      runner,
    )

    if (shouldCheckRevocation) {
      const lockedEpochMap = new Map<string, AuthzRevocationEpochRow>(
        lockedEpochs.map(row => [`${row.scopeKind}\0${row.scopeId}`, row]),
      )

      if (effectiveAdmissionSnapshot !== null) {
        assertLockedEpochMatches(
          lockedEpochMap,
          'user',
          actor.userId,
          effectiveAdmissionSnapshot.userAuthzEpoch,
        )
        assertLockedEpochMatches(
          lockedEpochMap,
          'session',
          actor.sessionId,
          effectiveAdmissionSnapshot.sessionAgentEpoch,
        )
        if (effectiveAdmissionSnapshot.orgScopeCap !== null) {
          const orgId = effectiveAdmissionSnapshot.orgScopeCap.orgId
          assertLockedEpochMatches(
            lockedEpochMap,
            'org',
            orgId,
            effectiveAdmissionSnapshot.orgGlobalEpoch,
          )
          assertLockedEpochMatches(
            lockedEpochMap,
            'org_membership',
            `${orgId}:${actor.userId}`,
            effectiveAdmissionSnapshot.orgMembershipEpoch,
          )
        }
      } else {
        const expected = options?.expectedEpochs
        if (expected?.userAuthzEpoch != null) {
          assertLockedEpochMatches(lockedEpochMap, 'user', actor.userId, expected.userAuthzEpoch)
        } else {
          const userRow = lockedEpochMap.get(`user\0${actor.userId}`)
          if (userRow && userRow.tombstonedAt !== null) {
            throw new SystemOperationRejected('AUTHORIZATION_REVOKED')
          }
        }
        if (expected?.sessionAgentEpoch != null) {
          assertLockedEpochMatches(
            lockedEpochMap,
            'session',
            actor.sessionId,
            expected.sessionAgentEpoch,
          )
        }
        if (expected?.orgId) {
          if (expected.orgGlobalEpoch != null) {
            assertLockedEpochMatches(lockedEpochMap, 'org', expected.orgId, expected.orgGlobalEpoch)
          }
          if (expected.orgMembershipEpoch != null) {
            assertLockedEpochMatches(
              lockedEpochMap,
              'org_membership',
              `${expected.orgId}:${actor.userId}`,
              expected.orgMembershipEpoch,
            )
          }
        }
      }
    }

    const revokedKeys: string[] = []
    if (shouldCheckRevocation) {
      revokedKeys.push(`user:${actor.userId}`)
      if (isValidEpochScopeId(actor.sessionId)) {
        revokedKeys.push(`session:${actor.sessionId}`)
      }
      const orgId =
        effectiveAdmissionSnapshot?.orgScopeCap?.orgId ?? options?.expectedEpochs?.orgId ?? null
      if (orgId) {
        revokedKeys.push(`org:${orgId}`, `membership:${orgId}:${actor.userId}`)
      }
    }
    if (
      (shouldCheckRevocation || (options?.revokedScopeKeys?.length ?? 0) > 0) &&
      options?.onlineTurnFence?.dispatchId &&
      UUID_RE.test(options.onlineTurnFence.dispatchId)
    ) {
      revokedKeys.push(`dispatch:${options.onlineTurnFence.dispatchId}`)
    }
    if (options?.revokedScopeKeys && options.revokedScopeKeys.length > 0) {
      revokedKeys.push(...options.revokedScopeKeys)
    }
    if (revokedKeys.length > 0 && (await isAnyActionScopeRevoked(runner, revokedKeys))) {
      throw new SystemOperationRejected('AUTHORIZATION_REVOKED')
    }

    const actorRow = lockedUsers.rows.find(row => row.id === actor.userId)
    if (
      !actorRow ||
      actorRow.status !== 'active' ||
      actorRow.deleted_at !== null ||
      actorRow.role !== actor.role
    ) {
      throw new SystemOperationRejected('FORBIDDEN')
    }

    // Stage 3: Ascending lock on orgs (when requested).
    if (sortedOrgIds.length > 0) {
      await query(
        'SELECT id::text AS id FROM orgs WHERE id = ANY($1::bigint[]) ORDER BY id ASC FOR UPDATE',
        [sortedOrgIds],
        runner,
      )
    }

    // Stage 4: Ascending lock on org_memberships by (org_id, user_id) (when requested).
    if (sortedMemberships.length > 0) {
      await query(
        `SELECT org_id::text AS org_id, user_id::text AS user_id
           FROM org_memberships
          WHERE (org_id, user_id) IN (SELECT * FROM UNNEST($1::bigint[], $2::bigint[]))
          ORDER BY org_id ASC, user_id ASC
            FOR UPDATE`,
        [
          sortedMemberships.map(m => m.orgId),
          sortedMemberships.map(m => m.userId),
        ],
        runner,
      )
    }

    // Stage 5: Online turn fence (client_sessions & turn_dispatches active and unfenced).
    if (options?.onlineTurnFence) {
      const fence = options.onlineTurnFence
      if (fence.sessionId !== actor.sessionId || fence.agentId !== actor.agentId) {
        throw new SystemOperationRejected('SCOPE_INVALIDATED')
      }
      const sessionRes = await query<{ id: string }>(
        `SELECT id
           FROM client_sessions
          WHERE id = $1
            AND user_id = ('c:' || $2::text)
            AND agent_id = $3
            AND deleted_at IS NULL
            FOR SHARE`,
        [fence.sessionId, actor.userId, fence.agentId],
        runner,
      )
      if (sessionRes.rows.length !== 1) {
        throw new SystemOperationRejected('SCOPE_INVALIDATED')
      }
      if (fence.dispatchId != null) {
        if (!UUID_RE.test(fence.dispatchId)) {
          throw new SystemOperationRejected('SCOPE_INVALIDATED')
        }
        const attemptParam = fence.attemptNo ?? null
        if (attemptParam !== null && (!Number.isSafeInteger(attemptParam) || attemptParam < 1)) {
          throw new SystemOperationRejected('SCOPE_INVALIDATED')
        }
        const leaseEpochParam =
          fence.dispatchLeaseEpoch == null ? null : String(fence.dispatchLeaseEpoch)
        if (leaseEpochParam !== null && !NON_NEGATIVE_BIGINT_RE.test(leaseEpochParam)) {
          throw new SystemOperationRejected('SCOPE_INVALIDATED')
        }
        const dispatchRes = await query<{ dispatch_id: string }>(
          `SELECT dispatch_id::text AS dispatch_id
             FROM turn_dispatches
            WHERE dispatch_id = $1::uuid
              AND user_id = $2::bigint
              AND session_id = $3
              AND agent_id = $4
              AND terminal_at IS NULL
              AND producer_fenced_at IS NULL
              AND ($5::integer IS NULL OR attempt_no = $5::integer)
              AND ($6::text IS NULL OR owner_id = $6::text)
              AND ($7::bigint IS NULL OR lease_epoch = $7::bigint)
              FOR SHARE`,
          [
            fence.dispatchId,
            actor.userId,
            fence.sessionId,
            fence.agentId,
            attemptParam,
            fence.ownerId ?? null,
            leaseEpochParam,
          ],
          runner,
        )
        if (dispatchRes.rows.length !== 1) {
          throw new SystemOperationRejected('SCOPE_INVALIDATED')
        }
      } else {
        const dispatchRes = await query<{ dispatch_id: string }>(
          `SELECT dispatch_id::text AS dispatch_id
             FROM turn_dispatches
            WHERE user_id = $1::bigint
              AND session_id = $2
              AND agent_id = $3
              AND terminal_at IS NULL
              AND producer_fenced_at IS NULL
            LIMIT 1
              FOR SHARE`,
          [actor.userId, fence.sessionId, fence.agentId],
          runner,
        )
        if (dispatchRes.rows.length !== 1) {
          throw new SystemOperationRejected('SCOPE_INVALIDATED')
        }
      }
    }

    // Stage 6: Business quota serialization advisory lock.
    if (options?.quotaLock) {
      await acquireDomainQuotaLock(runner, options.quotaLock.domain, options.quotaLock.key)
    }

    // Stage 7: Re-check positive receipt, then execute business writes on the same runner.
    let result = await lookup(receiptBinding, runner, true)

    // Stage 8: Build deterministic ≤8 KiB receipt, run same-tx audit, persist receipt, COMMIT.
    if (!result) {
      const deterministic = buildDeterministicActionResult(await work(runner), effectivePreview)
      const encoded = encodeBoundedPgReceiptResult(deterministic)
      result = encoded.result
      if (options?.preCommitAudit) {
        await options.preCommitAudit(runner, result)
      }
      await insertReceiptRow(runner, {
        actionId: execution.id,
        userId: execution.userId,
        sessionId: execution.sessionId,
        agentId: execution.agentId,
        operationId: execution.operationId,
        operationVersion: execution.operationVersion,
        requestHash: execution.requestHash!,
        inputHash: execution.inputHash,
        actorRole: actor.role,
        resultJson: encoded.json,
        proposalId: effectiveProposalId,
        idempotencyKey: effectiveIdempotencyKey,
        requestBindingHash: effectiveRequestBindingHash,
        frozenInputHash: effectiveFrozenInputHash,
        receiptBytes: encoded.bytes,
      })
    }

    commitStarted = true
    await client.query('COMMIT')
    return result
  } catch (error) {
    let rolledBack = false
    try {
      await client.query('ROLLBACK')
      rolledBack = true
    } catch {
      discard = true
    }
    if (commitStarted || error instanceof PgActionOutcomeUnknown || !rolledBack) {
      discard = true
      throw new PgActionOutcomeUnknown()
    }
    if (error instanceof SystemOperationRejected) throw error
    throw new SystemOperationRejected('UNAVAILABLE')
  } finally {
    client.release(discard)
  }
}
