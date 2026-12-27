/**
 * PostgreSQL single-authority lifecycle store for `system_action_proposals` (P0 v2.1 §3.1/§3.2/§3.4/§3.5).
 *
 * Security invariants:
 * - External master keyring (`ProposalKeyring`) seals `{ args, preview }` via AES-256-GCM with AAD
 *   `{ proposalId, userId, operationId, frozenInputHash }`; never silently generates or persists keys.
 * - Cross-instance mutual exclusion is enforced by `UNIQUE (user_id, idempotency_key)` + resource
 *   advisory locks (`pg_advisory_xact_lock`); same key with different `request_binding_hash` always
 *   fails closed with `CONFLICT`.
 * - Non-sensitive `scope_summary_json` & `admission_snapshot_json` remain persisted after terminal/unknown
 *   cleanup of `sealed_payload_*`.
 * - `unknown` proposals keep `terminal_at = NULL` (resource fence) until either a matching positive PG
 *   receipt in `system_action_receipts` converges to `succeeded`, or strict §3.4 dead-executor uncommitted
 *   proof closes to `failed` (`EXECUTOR_CRASHED_UNCOMMITTED`) with same-tx recovery audit.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { timingSafeBufEqual, sha256HexUtf8 } from '../crypto/digest.js'
import type { Pool, PoolClient } from 'pg'
import type {
  SystemActionDetail,
  SystemActionExecutor,
  SystemActionPreview,
  SystemActionResult,
  SystemActionRiskTier,
  SystemActionState,
  SystemActionSummary,
} from '@openclaude/protocol'
import { SYSTEM_ACTION_RISK_TIERS, SYSTEM_ACTION_STATES } from '@openclaude/protocol'
import {
  SystemActionError,
  type SystemActionExecution,
  type SystemActionKeyLookup,
  type SystemActionReceiptBinding,
  type SystemActionRescueMetadata,
} from '@openclaude/storage'
import type { QueryRunner } from '../db/queries.js'
import type { ExecutorObservation } from './executorIdentity.js'
import type {
  SystemHelpAdmissionSnapshot,
  SystemHelpAdmissionSource,
  SystemHelpCommandKind,
  SystemHelpExecMode,
  SystemHelpOrgRoleCap,
  SystemHelpOrgScopeCap,
} from './helpGrant.js'
import {
  type SystemActionExecutionContext,
  SystemOperationRejected,
} from './operations.js'
import { encodeBoundedPgReceiptResult, parseCompatPgActionResult } from './pgReceipts.js'
import {
  assertProposalHasAdmissionProof,
  type LegacyTicketProofErrorCode,
} from './proposalCompatReader.js'
import type { ProposalKeyring } from './proposalKeyring.js'

const MAX_CANONICAL_BYTES = 4 * 1024 * 1024
const DEFAULT_TTL_MS = 300_000
const MAX_TTL_MS = 3_600_000
const RESOURCE_LOCK_SEED = 6100331
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SHA256_HEX_RE = /^[a-f0-9]{64}$/
const POSITIVE_INT_STR_RE = /^[1-9][0-9]{0,18}$/
const SAFE_LOOKUP_CODE_RE = /^[A-Z][A-Z0-9_]{1,63}$/

const VALID_COMMAND_KINDS: ReadonlySet<string> = new Set<SystemHelpCommandKind>([
  'catalog',
  'describe',
  'read',
  'prepare',
  'apply',
  'result',
  'lookup-by-key',
])
const VALID_ADMISSION_SOURCES: ReadonlySet<string> = new Set<SystemHelpAdmissionSource>([
  'interactive_main',
  'subagent',
  'swarm_readonly',
  'delegate',
  'browser_direct',
])
const VALID_EXEC_MODES: ReadonlySet<string> = new Set<SystemHelpExecMode>([
  'interactive',
  'subagent',
  'swarm_readonly',
  'delegate',
])
const VALID_ORG_ROLES: ReadonlySet<string> = new Set<SystemHelpOrgRoleCap>([
  'member',
  'admin',
  'owner',
])
const VALID_EXECUTORS: ReadonlySet<string> = new Set<SystemActionExecutor>([
  'master',
  'control',
  'browser',
])
const VALID_RISK_TIERS: ReadonlySet<string> = new Set<string>(SYSTEM_ACTION_RISK_TIERS)
const VALID_STATES: ReadonlySet<string> = new Set<string>(SYSTEM_ACTION_STATES)

const STATE_TO_SAFE_CODE: Readonly<Record<SystemActionState, string>> = Object.freeze({
  prepared: 'PREPARED',
  approved_waiting_browser: 'APPROVED_WAITING_BROWSER',
  executing: 'EXECUTING',
  succeeded: 'SUCCEEDED',
  failed: 'FAILED',
  denied: 'DENIED',
  expired: 'EXPIRED',
  unknown: 'RECONCILIATION_REQUIRED',
})

export type SystemActionFlavor = 'dogfood' | 'prod'

export const UNKNOWN_P1_SLA_HOURS: Readonly<Record<SystemActionFlavor, 24 | 2>> = Object.freeze({
  dogfood: 24,
  prod: 2,
})

export interface RequestBindingHashInput {
  sourceScope: string
  sessionId: string
  agentId: string
  commandKind: 'prepare' | 'apply'
  operationId: string
  operationVersion: number
  tenantOrgId: string | null
  canonicalRawArgs: unknown
}

export interface FrozenInputHashInput {
  operationId: string
  operationVersion: number
  resourceKey: string
  operationTitle: string
  executor: SystemActionExecutor
  args: unknown
  preview: SystemActionPreview
  expectedVersion: string | null
  quoteHash: string | null
  sessionId: string
  agentId: string
  admissionSnapshot: SystemHelpAdmissionSnapshot | null
}

export interface UnknownP1AlertEvent {
  readonly severity: 'P1'
  readonly flavor: SystemActionFlavor
  readonly slaHours: 24 | 2
  readonly proposalId: string
  readonly userId: string
  readonly operationId: string
  readonly resourceKey: string
  readonly idempotencyKey: string
  readonly reason: string
  readonly executorObservation: ExecutorObservation | 'unprovided'
  readonly txProvenUncommitted: boolean
  readonly leaseFenced: boolean
  readonly triggeredAt: number
}

export interface ExecutorGoneRecoveryEvidence {
  readonly executorObservation: ExecutorObservation
  readonly txProvenUncommitted: boolean
  readonly leaseFenced: boolean
  readonly recoveryActorId: string
  readonly reason: string
}

export interface PgRecoveryAuditRecord {
  readonly action: 'system_action.unknown.close_uncommitted'
  readonly proposalId: string
  readonly userId: string
  readonly operationId: string
  readonly idempotencyKey: string
  readonly resourceKey: string
  readonly recoveryActorId: string
  readonly reason: string
  readonly executorObservation: 'gone'
  readonly txProvenUncommitted: true
  readonly leaseFenced: true
  readonly previousExecutorIdentity: string | null
  readonly previousLeaseEpoch: string | null
  readonly closedAt: string
}

export interface PgProposalScopeSummary {
  readonly source: string | null
  readonly execMode: string | null
  readonly actorRoleCap: string | null
  readonly orgScopeCap: SystemHelpOrgScopeCap | null
  readonly operationVersion: number
  readonly resourceKey: string
  readonly commandKind: 'prepare' | 'apply'
}

export interface PgPrepareProposalInput {
  userId: string
  sessionId: string
  agentId: string
  idempotencyKey: string
  commandKind?: 'prepare' | 'apply'
  operationId: string
  operationTitle: string
  operationVersion: number
  executor: SystemActionExecutor
  riskTier?: SystemActionRiskTier
  resourceKey: string
  requestBindingHash: string
  frozenInputHash?: string
  args: unknown
  preview: SystemActionPreview
  admissionSnapshot?: SystemHelpAdmissionSnapshot | null
  tenantOrgId?: string | null
  expectedVersion?: string | null
  quoteHash?: string | null
  ttlMs?: number
}

export interface PgSystemActionClaim extends SystemActionExecutionContext {
  id: string
  userId: string
  executorId: string
  operationId: string
  operationVersion: number
  sessionId: string
  agentId: string
  executionNonce: string
  requestHash: string
  inputHash: string
  args: unknown
  preview: SystemActionPreview
  quoteHash: string | null
  expectedVersion: string | null
  idempotencyKey: string
  requestBindingHash: string
  frozenInputHash: string
  admissionSnapshot: SystemHelpAdmissionSnapshot | null
  tenantOrgId: string | null
  leaseEpoch: bigint
  proposalSource: 'pg'
}

export interface PgProposalRescueMetadata extends SystemActionRescueMetadata {
  idempotencyKey: string
  commandKind: 'prepare' | 'apply'
  riskTier: SystemActionRiskTier
  resourceKey: string
  requestBindingHash: string
  frozenInputHash: string
  hasValidAdmissionProof: boolean
  admissionProofError: LegacyTicketProofErrorCode | null
  scopeSummary: PgProposalScopeSummary | null
  ownerId: string | null
  leaseEpoch: bigint | null
  executorIdentity: string | null
  errorCode: string | null
  terminalAt: number | null
}

export interface PgProposalStoreOptions {
  pool: Pick<Pool, 'connect' | 'query'>
  keyring: ProposalKeyring
  now?: () => number
  onUnknownP1Alert?: (event: UnknownP1AlertEvent) => void
  onRecoveryAudit?: (runner: QueryRunner, record: PgRecoveryAuditRecord) => Promise<void>
  flavor?: SystemActionFlavor
  challengeTtlMs?: number
}

interface SealedBody {
  args: unknown
  preview: SystemActionPreview
}

interface RawProposalRow {
  id: string
  user_id: string
  session_id: string
  agent_id: string
  idempotency_key: string
  command_kind: string
  operation_id: string
  operation_title: string
  operation_version: number | string
  executor: string
  risk_tier: string
  state: string
  admission_snapshot_json: unknown
  scope_summary_json: unknown
  request_binding_hash: string
  frozen_input_hash: string
  preview_hash: string
  resource_key: string
  expected_version: string | null
  quote_hash: string | null
  sealed_payload_key_id: string | null
  sealed_payload_ciphertext: Buffer | Uint8Array | null
  sealed_payload_iv: Buffer | Uint8Array | null
  sealed_payload_tag: Buffer | Uint8Array | null
  challenge_nonce_hash: string | null
  challenge_device_hash: string | null
  challenge_expires_at: Date | string | null
  challenge_consumed_at: Date | string | null
  claim_nonce: string | null
  owner_id: string | null
  lease_epoch: string | null
  executor_identity: string | null
  receipt_json: unknown
  error_code: string | null
  created_at: Date | string
  updated_at: Date | string
  expires_at: Date | string
  terminal_at: Date | string | null
}

type RawMetadataRow = Omit<
  RawProposalRow,
  | 'sealed_payload_key_id'
  | 'sealed_payload_ciphertext'
  | 'sealed_payload_iv'
  | 'sealed_payload_tag'
  | 'challenge_nonce_hash'
  | 'challenge_device_hash'
  | 'challenge_expires_at'
  | 'challenge_consumed_at'
  | 'claim_nonce'
>

interface RawReceiptCheckRow {
  action_id: string
  user_id: string
  session_id: string
  agent_id: string
  operation_id: string
  operation_version: number | string
  request_hash: string
  input_hash: string
  request_binding_hash: string | null
  frozen_input_hash: string | null
}

const FULL_PROPOSAL_COLUMNS = `
  id::text AS id,
  user_id::text AS user_id,
  session_id,
  agent_id,
  idempotency_key,
  command_kind,
  operation_id,
  operation_title,
  operation_version,
  executor,
  risk_tier,
  state,
  admission_snapshot_json,
  scope_summary_json,
  request_binding_hash,
  frozen_input_hash,
  preview_hash,
  resource_key,
  expected_version,
  quote_hash,
  sealed_payload_key_id,
  sealed_payload_ciphertext,
  sealed_payload_iv,
  sealed_payload_tag,
  challenge_nonce_hash,
  challenge_device_hash,
  challenge_expires_at,
  challenge_consumed_at,
  claim_nonce,
  owner_id,
  lease_epoch::text AS lease_epoch,
  executor_identity,
  receipt_json,
  error_code,
  created_at,
  updated_at,
  expires_at,
  terminal_at`

const METADATA_PROPOSAL_COLUMNS = `
  id::text AS id,
  user_id::text AS user_id,
  session_id,
  agent_id,
  idempotency_key,
  command_kind,
  operation_id,
  operation_title,
  operation_version,
  executor,
  risk_tier,
  state,
  admission_snapshot_json,
  scope_summary_json,
  request_binding_hash,
  frozen_input_hash,
  preview_hash,
  resource_key,
  expected_version,
  quote_hash,
  owner_id,
  lease_epoch::text AS lease_epoch,
  executor_identity,
  receipt_json,
  error_code,
  created_at,
  updated_at,
  expires_at,
  terminal_at`

const SQL_EXPIRE_SINGLE_PROPOSAL_RETURNING = `UPDATE system_action_proposals
SET state = 'expired',
    sealed_payload_key_id = NULL,
    sealed_payload_ciphertext = NULL,
    sealed_payload_iv = NULL,
    sealed_payload_tag = NULL,
    challenge_nonce_hash = NULL,
    challenge_device_hash = NULL,
    challenge_expires_at = NULL,
    claim_nonce = NULL,
    preview_json = NULL,
    updated_at = $3,
    terminal_at = $3
WHERE id = $1::uuid
  AND user_id = $2::bigint
  AND state IN ('prepared', 'approved_waiting_browser')
  AND expires_at <= $3
RETURNING ${FULL_PROPOSAL_COLUMNS}`

const SQL_SELECT_METADATA_BY_IDEMPOTENCY_KEY = `SELECT ${METADATA_PROPOSAL_COLUMNS}
FROM system_action_proposals
WHERE user_id = $1::bigint AND idempotency_key = $2`

const SQL_SELECT_FULL_BY_IDEMPOTENCY_KEY = `SELECT ${FULL_PROPOSAL_COLUMNS}
FROM system_action_proposals
WHERE user_id = $1::bigint AND idempotency_key = $2`

const SQL_SELECT_METADATA_BY_ID = `SELECT ${METADATA_PROPOSAL_COLUMNS}
FROM system_action_proposals
WHERE id = $1::uuid AND user_id = $2::bigint`

const SQL_SELECT_FULL_BY_ID = `SELECT ${FULL_PROPOSAL_COLUMNS}
FROM system_action_proposals
WHERE id = $1::uuid AND user_id = $2::bigint`

const SQL_SELECT_FULL_BY_ID_FOR_UPDATE = `SELECT ${FULL_PROPOSAL_COLUMNS}
FROM system_action_proposals
WHERE id = $1::uuid AND user_id = $2::bigint
FOR UPDATE`

const SQL_INSERT_PREPARED_PROPOSAL = `INSERT INTO system_action_proposals (
  id, user_id, session_id, agent_id, idempotency_key, command_kind,
  operation_id, operation_title, operation_version, executor, risk_tier, state,
  admission_snapshot_json, scope_summary_json,
  request_binding_hash, frozen_input_hash, preview_hash, preview_json,
  resource_key, expected_version, quote_hash,
  sealed_payload_key_id, sealed_payload_ciphertext, sealed_payload_iv, sealed_payload_tag,
  created_at, updated_at, expires_at
) VALUES (
  $1::uuid, $2::bigint, $3, $4, $5, $6,
  $7, $8, $9, $10, $11, 'prepared',
  $12::jsonb, $13::jsonb,
  $14, $15, $16, NULL,
  $17, $18, $19,
  $20, $21, $22, $23,
  $24, $24, $25
)
ON CONFLICT (user_id, idempotency_key) DO NOTHING
RETURNING ${FULL_PROPOSAL_COLUMNS}`

const SQL_INSERT_EXECUTING_PROPOSAL = `INSERT INTO system_action_proposals (
  id, user_id, session_id, agent_id, idempotency_key, command_kind,
  operation_id, operation_title, operation_version, executor, risk_tier, state,
  admission_snapshot_json, scope_summary_json,
  request_binding_hash, frozen_input_hash, preview_hash, preview_json,
  resource_key, expected_version, quote_hash,
  sealed_payload_key_id, sealed_payload_ciphertext, sealed_payload_iv, sealed_payload_tag,
  claim_nonce, owner_id, lease_epoch, executor_identity,
  created_at, updated_at, expires_at
) VALUES (
  $1::uuid, $2::bigint, $3, $4, $5, $6,
  $7, $8, $9, $10, $11, 'executing',
  $12::jsonb, $13::jsonb,
  $14, $15, $16, NULL,
  $17, $18, $19,
  $20, $21, $22, $23,
  $24, $25, $26::bigint, $25,
  $27, $27, $28
)
ON CONFLICT (user_id, idempotency_key) DO NOTHING
RETURNING ${FULL_PROPOSAL_COLUMNS}`

const SQL_DENY_PROPOSAL = `UPDATE system_action_proposals
SET state = 'denied',
    sealed_payload_key_id = NULL,
    sealed_payload_ciphertext = NULL,
    sealed_payload_iv = NULL,
    sealed_payload_tag = NULL,
    challenge_nonce_hash = NULL,
    challenge_device_hash = NULL,
    challenge_expires_at = NULL,
    claim_nonce = NULL,
    preview_json = NULL,
    receipt_json = NULL,
    error_code = NULL,
    updated_at = $3,
    terminal_at = $3
WHERE id = $1::uuid
  AND user_id = $2::bigint
  AND state IN ('prepared', 'approved_waiting_browser')
RETURNING ${FULL_PROPOSAL_COLUMNS}`

const SQL_CONFIRM_PROPOSAL = `UPDATE system_action_proposals
SET state = $1,
    challenge_nonce_hash = NULL,
    challenge_consumed_at = $2,
    claim_nonce = $3,
    owner_id = $4,
    lease_epoch = $5::bigint,
    executor_identity = $4,
    updated_at = $2
WHERE id = $6::uuid
  AND user_id = $7::bigint
  AND state = 'prepared'
  AND challenge_nonce_hash = $8
  AND challenge_consumed_at IS NULL
  AND preview_hash = $9
  AND expires_at > $2
RETURNING ${FULL_PROPOSAL_COLUMNS}`

const SQL_FINISH_PROPOSAL = `UPDATE system_action_proposals
SET state = $1,
    sealed_payload_key_id = NULL,
    sealed_payload_ciphertext = NULL,
    sealed_payload_iv = NULL,
    sealed_payload_tag = NULL,
    challenge_nonce_hash = NULL,
    challenge_device_hash = NULL,
    challenge_expires_at = NULL,
    claim_nonce = NULL,
    preview_json = NULL,
    receipt_json = $2::jsonb,
    error_code = $3,
    updated_at = $4,
    terminal_at = $5
WHERE id = $6::uuid
  AND user_id = $7::bigint
  AND state = 'executing'
RETURNING ${FULL_PROPOSAL_COLUMNS}`

const SQL_RECONCILE_UNKNOWN_TO_SUCCEEDED = `UPDATE system_action_proposals
SET state = 'succeeded',
    sealed_payload_key_id = NULL,
    sealed_payload_ciphertext = NULL,
    sealed_payload_iv = NULL,
    sealed_payload_tag = NULL,
    challenge_nonce_hash = NULL,
    challenge_device_hash = NULL,
    challenge_expires_at = NULL,
    claim_nonce = NULL,
    preview_json = NULL,
    receipt_json = $1::jsonb,
    error_code = NULL,
    updated_at = $2,
    terminal_at = $2
WHERE id = $3::uuid
  AND user_id = $4::bigint
  AND state = 'unknown'
RETURNING ${FULL_PROPOSAL_COLUMNS}`

const SQL_CLOSE_UNKNOWN_UNCOMMITTED = `UPDATE system_action_proposals
SET state = 'failed',
    error_code = 'EXECUTOR_CRASHED_UNCOMMITTED',
    receipt_json = $1::jsonb,
    scope_summary_json = scope_summary_json || $2::jsonb,
    sealed_payload_key_id = NULL,
    sealed_payload_ciphertext = NULL,
    sealed_payload_iv = NULL,
    sealed_payload_tag = NULL,
    challenge_nonce_hash = NULL,
    challenge_device_hash = NULL,
    challenge_expires_at = NULL,
    claim_nonce = NULL,
    preview_json = NULL,
    updated_at = $3,
    terminal_at = $3
WHERE id = $4::uuid
  AND user_id = $5::bigint
  AND state = 'unknown'
RETURNING ${FULL_PROPOSAL_COLUMNS}`

function sha256Hex(value: string): string {
  return sha256HexUtf8(value)
}

function pgErrorCode(err: unknown): string | undefined {
  return err && typeof err === 'object' && 'code' in err
    ? String((err as { code?: unknown }).code)
    : undefined
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function hasControlChar(value: string, allowWhitespace = false): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const n = value.charCodeAt(i)
    if (n === 127) return true
    if (n < 32 && !(allowWhitespace && (n === 9 || n === 10 || n === 13))) return true
  }
  return false
}

function isNonEmptySafeString(value: unknown, maxLen: number): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maxLen &&
    !hasControlChar(value, false)
  )
}

function assertRequiredString(value: unknown, maxLen = 512): string {
  if (!isNonEmptySafeString(value, maxLen)) {
    throw new SystemOperationRejected('INVALID_INPUT')
  }
  return value
}

function assertContentString(value: unknown, maxLen: number): string {
  if (typeof value !== 'string' || value.length > maxLen || hasControlChar(value, true)) {
    throw new SystemOperationRejected('INVALID_INPUT')
  }
  return value
}

function sameSha256OfRaw(storedHash: string | null, rawCandidate: string): boolean {
  if (
    typeof rawCandidate !== 'string' ||
    rawCandidate.length === 0 ||
    rawCandidate.length > 256 ||
    !storedHash ||
    !SHA256_HEX_RE.test(storedHash)
  ) {
    return false
  }
  return timingSafeBufEqual(Buffer.from(storedHash, 'hex'), Buffer.from(sha256Hex(rawCandidate), 'hex'))
}

function canonicalJson(value: unknown, depth = 0): string {
  if (depth > 64) throw new SystemOperationRejected('INVALID_INPUT')
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value)
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new SystemOperationRejected('INVALID_INPUT')
    return JSON.stringify(Object.is(value, -0) ? 0 : value)
  }
  if (Array.isArray(value)) {
    const parts = value.map(item =>
      item === undefined ? 'null' : canonicalJson(item, depth + 1),
    )
    return `[${parts.join(',')}]`
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value)
      .filter(k => value[k] !== undefined)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    const entries = keys.map(k => `${JSON.stringify(k)}:${canonicalJson(value[k], depth + 1)}`)
    return `{${entries.join(',')}}`
  }
  throw new SystemOperationRejected('INVALID_INPUT')
}

function boundedCanonicalJson(value: unknown): string {
  const serialized = canonicalJson(value)
  if (Buffer.byteLength(serialized, 'utf8') > MAX_CANONICAL_BYTES) {
    throw new SystemOperationRejected('INVALID_INPUT')
  }
  return serialized
}

function validatePreview(preview: SystemActionPreview): void {
  if (!preview || typeof preview !== 'object' || Array.isArray(preview)) {
    throw new SystemOperationRejected('INVALID_INPUT')
  }
  assertRequiredString(preview.title, 200)
  assertContentString(preview.description, 4000)
  assertRequiredString(preview.scope, 2000)
  if (
    typeof preview.destructive !== 'boolean' ||
    !Array.isArray(preview.before) ||
    !Array.isArray(preview.after) ||
    !Array.isArray(preview.consequences)
  ) {
    throw new SystemOperationRejected('INVALID_INPUT')
  }
  for (const row of [...preview.before, ...preview.after]) {
    if (!row || typeof row !== 'object') throw new SystemOperationRejected('INVALID_INPUT')
    assertRequiredString(row.label, 500)
    assertContentString(row.value, 20000)
  }
  for (const text of preview.consequences) {
    assertRequiredString(text, 4000)
  }
  if (!preview.price || !['none', 'fixed', 'usage'].includes(preview.price.kind)) {
    throw new SystemOperationRejected('INVALID_INPUT')
  }
  assertRequiredString(preview.price.label, 2000)
  if (
    preview.price.kind === 'fixed' &&
    (!/^\d{1,24}$/.test(preview.price.amountFen ?? '') ||
      !['CNY', 'credits'].includes(preview.price.unit ?? ''))
  ) {
    throw new SystemOperationRejected('INVALID_INPUT')
  }
  if (preview.price.kind === 'usage' && !preview.price.rates?.length) {
    throw new SystemOperationRejected('INVALID_INPUT')
  }
  for (const row of preview.price.rates ?? []) {
    if (!row || typeof row !== 'object') throw new SystemOperationRejected('INVALID_INPUT')
    assertRequiredString(row.label, 500)
    assertContentString(row.value, 4000)
  }
  if (preview.price.note !== undefined) {
    assertContentString(preview.price.note, 4000)
  }
  if (preview.riskTier !== undefined && !VALID_RISK_TIERS.has(preview.riskTier)) {
    throw new SystemOperationRejected('INVALID_INPUT')
  }
}

/**
 * §3.2 Pre-freeze request binding digest.
 * Strictly distinguishes `commandKind` (`prepare` vs `apply`), `tenantOrgId`, `sourceScope`,
 * `sessionId`, `agentId`, `operationId`, `operationVersion`, and canonical raw arguments.
 */
export function computeRequestBindingHash(input: RequestBindingHashInput): string {
  assertRequiredString(input.sourceScope, 128)
  assertRequiredString(input.sessionId, 256)
  assertRequiredString(input.agentId, 128)
  if (input.commandKind !== 'prepare' && input.commandKind !== 'apply') {
    throw new SystemOperationRejected('INVALID_INPUT')
  }
  assertRequiredString(input.operationId, 128)
  if (!Number.isSafeInteger(input.operationVersion) || input.operationVersion < 1) {
    throw new SystemOperationRejected('INVALID_INPUT')
  }
  const tenantOrgId = input.tenantOrgId ?? null
  if (tenantOrgId !== null) {
    assertRequiredString(tenantOrgId, 128)
  }
  const payload = {
    sourceScope: input.sourceScope,
    sessionId: input.sessionId,
    agentId: input.agentId,
    commandKind: input.commandKind,
    operationId: input.operationId,
    operationVersion: input.operationVersion,
    tenantOrgId,
    canonicalRawArgs: input.canonicalRawArgs === undefined ? null : input.canonicalRawArgs,
  }
  return sha256Hex(boundedCanonicalJson(payload))
}

/**
 * §3.2 Post-freeze immutable input digest binding frozen args, preview, resource version, quote,
 * identity, and admission snapshot.
 */
export function computeFrozenInputHash(input: FrozenInputHashInput): string {
  assertRequiredString(input.operationId, 128)
  if (!Number.isSafeInteger(input.operationVersion) || input.operationVersion < 1) {
    throw new SystemOperationRejected('INVALID_INPUT')
  }
  assertRequiredString(input.resourceKey, 512)
  assertRequiredString(input.operationTitle, 256)
  if (!VALID_EXECUTORS.has(input.executor)) {
    throw new SystemOperationRejected('INVALID_INPUT')
  }
  assertRequiredString(input.sessionId, 256)
  assertRequiredString(input.agentId, 128)
  validatePreview(input.preview)
  const payload = {
    operationId: input.operationId,
    operationVersion: input.operationVersion,
    resourceKey: input.resourceKey,
    operationTitle: input.operationTitle,
    executor: input.executor,
    args: input.args === undefined ? null : input.args,
    preview: input.preview,
    expectedVersion: input.expectedVersion ?? null,
    quoteHash: input.quoteHash ?? null,
    sessionId: input.sessionId,
    agentId: input.agentId,
    admissionSnapshot: input.admissionSnapshot ?? null,
  }
  return sha256Hex(boundedCanonicalJson(payload))
}

export function computePreviewHash(preview: SystemActionPreview, frozenInputHash: string): string {
  validatePreview(preview)
  if (typeof frozenInputHash !== 'string' || !SHA256_HEX_RE.test(frozenInputHash)) {
    throw new SystemOperationRejected('INVALID_INPUT')
  }
  return sha256Hex(boundedCanonicalJson({ preview, frozenInputHash }))
}

function normalizeLeaseEpoch(leaseEpoch?: bigint | number): bigint {
  if (leaseEpoch === undefined) return 1n
  if (typeof leaseEpoch === 'bigint') {
    if (leaseEpoch < 0n) throw new SystemOperationRejected('INVALID_INPUT')
    return leaseEpoch
  }
  if (typeof leaseEpoch === 'number' && Number.isSafeInteger(leaseEpoch) && leaseEpoch >= 0) {
    return BigInt(leaseEpoch)
  }
  throw new SystemOperationRejected('INVALID_INPUT')
}

function toMillis(value: Date | string): number {
  return value instanceof Date ? value.getTime() : new Date(value).getTime()
}

function toBuffer(value: Buffer | Uint8Array | null): Buffer | null {
  if (value === null || value === undefined) return null
  return Buffer.isBuffer(value) ? value : Buffer.from(value)
}

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (raw === null || raw === undefined) return null
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw)
      return isPlainObject(parsed) ? parsed : null
    } catch {
      return null
    }
  }
  return isPlainObject(raw) ? raw : null
}

/**
 * Validates and enriches a `SystemHelpAdmissionSnapshot` into the JSONB document stored in
 * `system_action_proposals.admission_snapshot_json`, preserving both the 10-field §2.2
 * snapshot and all PR-2a `assertProposalHasAdmissionProof` compatibility fields.
 */
function buildPersistedAdmissionSnapshot(
  snapshot: SystemHelpAdmissionSnapshot,
  ctx: {
    userId: string
    sessionId: string
    agentId: string
    maxRiskTier: SystemActionRiskTier
  },
): Record<string, unknown> {
  if (!snapshot || typeof snapshot !== 'object') {
    throw new SystemOperationRejected('INVALID_INPUT')
  }
  if (
    !VALID_ADMISSION_SOURCES.has(snapshot.source) ||
    !VALID_EXEC_MODES.has(snapshot.execMode) ||
    (snapshot.actorRoleCap !== 'user' && snapshot.actorRoleCap !== 'admin') ||
    !POSITIVE_INT_STR_RE.test(snapshot.userAuthzEpoch) ||
    !POSITIVE_INT_STR_RE.test(snapshot.sessionAgentEpoch) ||
    !isNonEmptySafeString(snapshot.containerGeneration, 128) ||
    !Array.isArray(snapshot.allowedKinds)
  ) {
    throw new SystemOperationRejected('INVALID_INPUT')
  }
  const allowedKinds: SystemHelpCommandKind[] = []
  for (const kind of snapshot.allowedKinds) {
    if (typeof kind !== 'string' || !VALID_COMMAND_KINDS.has(kind)) {
      throw new SystemOperationRejected('INVALID_INPUT')
    }
    allowedKinds.push(kind as SystemHelpCommandKind)
  }

  let orgScopeCap: SystemHelpOrgScopeCap | null = null
  let orgId: string | null = null
  let orgRole: string | null = null
  let orgMembershipEpoch: string | null = null
  let orgGlobalEpoch: string | null = null

  if (snapshot.orgScopeCap !== null) {
    if (
      !snapshot.orgScopeCap ||
      typeof snapshot.orgScopeCap !== 'object' ||
      !isNonEmptySafeString(snapshot.orgScopeCap.orgId, 128) ||
      !VALID_ORG_ROLES.has(snapshot.orgScopeCap.orgRoleCap) ||
      typeof snapshot.orgScopeCap.canManageBillingCap !== 'boolean' ||
      !snapshot.orgMembershipEpoch ||
      !POSITIVE_INT_STR_RE.test(snapshot.orgMembershipEpoch) ||
      !snapshot.orgGlobalEpoch ||
      !POSITIVE_INT_STR_RE.test(snapshot.orgGlobalEpoch)
    ) {
      throw new SystemOperationRejected('INVALID_INPUT')
    }
    orgScopeCap = {
      orgId: snapshot.orgScopeCap.orgId,
      orgRoleCap: snapshot.orgScopeCap.orgRoleCap,
      canManageBillingCap: snapshot.orgScopeCap.canManageBillingCap,
    }
    orgId = orgScopeCap.orgId
    orgRole = orgScopeCap.orgRoleCap
    orgMembershipEpoch = snapshot.orgMembershipEpoch
    orgGlobalEpoch = snapshot.orgGlobalEpoch
  } else if (snapshot.orgMembershipEpoch !== null || snapshot.orgGlobalEpoch !== null) {
    throw new SystemOperationRejected('INVALID_INPUT')
  }

  const persisted: Record<string, unknown> = {
    source: snapshot.source,
    execMode: snapshot.execMode,
    allowedKinds,
    actorRoleCap: snapshot.actorRoleCap,
    orgScopeCap,
    userAuthzEpoch: snapshot.userAuthzEpoch,
    orgMembershipEpoch,
    orgGlobalEpoch,
    sessionAgentEpoch: snapshot.sessionAgentEpoch,
    containerGeneration: snapshot.containerGeneration,
    // PR-2a proposalCompatReader.ts compatibility fields:
    userId: ctx.userId,
    role: snapshot.actorRoleCap,
    orgId,
    orgRole,
    sessionId: ctx.sessionId,
    agentId: ctx.agentId,
    maxRiskTier: ctx.maxRiskTier,
  }

  const verified = assertProposalHasAdmissionProof(persisted)
  if (!verified.ok) {
    throw new SystemOperationRejected('INVALID_INPUT')
  }
  return persisted
}

/** Extracts `SystemHelpAdmissionSnapshot` from stored `admission_snapshot_json` (supports PR-2a compat rows). */
function extractAdmissionSnapshot(raw: unknown): SystemHelpAdmissionSnapshot | null {
  const obj = parseJsonObject(raw)
  if (!obj) return null
  const proof = assertProposalHasAdmissionProof(obj)
  if (!proof.ok) return null
  const snap = proof.snapshot

  const actorRoleCap: 'user' | 'admin' =
    obj.actorRoleCap === 'admin' || (obj.actorRoleCap === undefined && snap.role === 'admin')
      ? 'admin'
      : 'user'

  let allowedKinds: SystemHelpCommandKind[] = []
  if (Array.isArray(obj.allowedKinds)) {
    allowedKinds = obj.allowedKinds.filter(
      (k): k is SystemHelpCommandKind => typeof k === 'string' && VALID_COMMAND_KINDS.has(k),
    )
  }

  let orgScopeCap: SystemHelpOrgScopeCap | null = null
  if (snap.orgId !== null) {
    const rawOrgCap = parseJsonObject(obj.orgScopeCap)
    const roleCandidate = rawOrgCap?.orgRoleCap ?? snap.orgRole
    const orgRoleCap: SystemHelpOrgRoleCap =
      typeof roleCandidate === 'string' && VALID_ORG_ROLES.has(roleCandidate)
        ? (roleCandidate as SystemHelpOrgRoleCap)
        : 'member'
    orgScopeCap = {
      orgId: snap.orgId,
      orgRoleCap,
      canManageBillingCap: rawOrgCap?.canManageBillingCap === true,
    }
  }

  const containerGeneration = isNonEmptySafeString(obj.containerGeneration, 128)
    ? obj.containerGeneration
    : 'compat-v1'

  return {
    source: snap.source,
    execMode: snap.execMode,
    allowedKinds,
    actorRoleCap,
    orgScopeCap,
    userAuthzEpoch: snap.userAuthzEpoch,
    orgMembershipEpoch: snap.orgMembershipEpoch,
    orgGlobalEpoch: snap.orgGlobalEpoch,
    sessionAgentEpoch: snap.sessionAgentEpoch,
    containerGeneration,
  }
}

function extractTenantOrgId(
  admissionRaw: unknown,
  scopeSummaryRaw: unknown,
): string | null {
  const scope = parseJsonObject(scopeSummaryRaw)
  const scopeOrg = parseJsonObject(scope?.orgScopeCap)
  if (typeof scopeOrg?.orgId === 'string' && scopeOrg.orgId.length > 0) {
    return scopeOrg.orgId
  }
  const adm = parseJsonObject(admissionRaw)
  if (typeof adm?.orgId === 'string' && adm.orgId.length > 0) {
    return adm.orgId
  }
  const admOrg = parseJsonObject(adm?.orgScopeCap)
  if (typeof admOrg?.orgId === 'string' && admOrg.orgId.length > 0) {
    return admOrg.orgId
  }
  return null
}

function parseScopeSummary(raw: unknown): PgProposalScopeSummary | null {
  const obj = parseJsonObject(raw)
  if (!obj) return null
  if (
    typeof obj.operationVersion !== 'number' ||
    !Number.isSafeInteger(obj.operationVersion) ||
    typeof obj.resourceKey !== 'string' ||
    (obj.commandKind !== 'prepare' && obj.commandKind !== 'apply')
  ) {
    return null
  }
  const rawOrgCap = parseJsonObject(obj.orgScopeCap)
  const orgScopeCap: SystemHelpOrgScopeCap | null =
    rawOrgCap &&
    typeof rawOrgCap.orgId === 'string' &&
    typeof rawOrgCap.orgRoleCap === 'string' &&
    VALID_ORG_ROLES.has(rawOrgCap.orgRoleCap) &&
    typeof rawOrgCap.canManageBillingCap === 'boolean'
      ? {
          orgId: rawOrgCap.orgId,
          orgRoleCap: rawOrgCap.orgRoleCap as SystemHelpOrgRoleCap,
          canManageBillingCap: rawOrgCap.canManageBillingCap,
        }
      : null

  return {
    source: typeof obj.source === 'string' ? obj.source : null,
    execMode: typeof obj.execMode === 'string' ? obj.execMode : null,
    actorRoleCap: typeof obj.actorRoleCap === 'string' ? obj.actorRoleCap : null,
    orgScopeCap,
    operationVersion: obj.operationVersion,
    resourceKey: obj.resourceKey,
    commandKind: obj.commandKind,
  }
}

function resolveEffectiveState(
  state: SystemActionState,
  expiresAtMs: number,
  nowMs: number,
): SystemActionState {
  if (
    (state === 'prepared' || state === 'approved_waiting_browser') &&
    expiresAtMs <= nowMs
  ) {
    return 'expired'
  }
  return state
}

function resolveSafeCode(
  state: SystemActionState,
  errorCode: string | null,
  receipt: SystemActionResult | null,
): string {
  if (state === 'expired') return 'EXPIRED'
  const candidate = errorCode ?? receipt?.code
  if (typeof candidate === 'string' && SAFE_LOOKUP_CODE_RE.test(candidate)) {
    return candidate
  }
  return STATE_TO_SAFE_CODE[state] ?? 'FAILED'
}

export class PgProposalStore {
  private readonly pool: Pick<Pool, 'connect' | 'query'>
  private readonly keyring: ProposalKeyring
  private readonly now: () => number
  private readonly onUnknownP1Alert?: (event: UnknownP1AlertEvent) => void
  private readonly onRecoveryAudit?: (
    runner: QueryRunner,
    record: PgRecoveryAuditRecord,
  ) => Promise<void>
  readonly flavor: SystemActionFlavor
  private readonly challengeTtlMs: number

  constructor(options: PgProposalStoreOptions) {
    this.pool = options.pool
    this.keyring = options.keyring
    this.now = options.now ?? (() => Date.now())
    this.onUnknownP1Alert = options.onUnknownP1Alert
    this.onRecoveryAudit = options.onRecoveryAudit
    this.flavor = options.flavor ?? 'dogfood'
    this.challengeTtlMs = options.challengeTtlMs ?? DEFAULT_TTL_MS
  }

  private async withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    let client: PoolClient
    try {
      client = await this.pool.connect()
    } catch {
      throw new SystemOperationRejected('UNAVAILABLE')
    }
    let discard = false
    try {
      await client.query('BEGIN')
      await client.query("SET LOCAL lock_timeout = '5s'")
      await client.query("SET LOCAL statement_timeout = '15s'")
      const result = await fn(client)
      await client.query('COMMIT')
      return result
    } catch (err) {
      try {
        await client.query('ROLLBACK')
      } catch {
        discard = true
      }
      throw err
    } finally {
      client.release(discard)
    }
  }

  private async acquireResourceLock(
    client: PoolClient,
    userId: string,
    resourceKey: string,
  ): Promise<void> {
    const resourceKeyHash = sha256Hex(resourceKey)
    await client.query(
      'SELECT pg_advisory_xact_lock(hashtextextended($1, $2))',
      [`oc-proposal-res:${userId}:${resourceKeyHash}`, RESOURCE_LOCK_SEED],
    )
  }

  private async expireResourceRows(
    client: PoolClient,
    userId: string,
    resourceKey: string,
    nowDate: Date,
  ): Promise<void> {
    await client.query(
      `UPDATE system_action_proposals
       SET state = 'expired',
           sealed_payload_key_id = NULL,
           sealed_payload_ciphertext = NULL,
           sealed_payload_iv = NULL,
           sealed_payload_tag = NULL,
           challenge_nonce_hash = NULL,
           challenge_device_hash = NULL,
           challenge_expires_at = NULL,
           claim_nonce = NULL,
           preview_json = NULL,
           updated_at = $3,
           terminal_at = $3
       WHERE user_id = $1::bigint
         AND resource_key = $2
         AND state IN ('prepared', 'approved_waiting_browser')
         AND expires_at <= $3`,
      [userId, resourceKey, nowDate],
    )
  }

  private async expireSingleRowIfStale(
    client: PoolClient,
    row: RawProposalRow,
    nowDate: Date,
  ): Promise<RawProposalRow> {
    if (
      (row.state === 'prepared' || row.state === 'approved_waiting_browser') &&
      toMillis(row.expires_at) <= nowDate.getTime()
    ) {
      const updated = await client.query<RawProposalRow>(SQL_EXPIRE_SINGLE_PROPOSAL_RETURNING, [
        row.id,
        row.user_id,
        nowDate,
      ])
      return updated.rows[0] ?? row
    }
    return row
  }

  private parseRowReceipt(raw: unknown): SystemActionResult | null {
    if (raw === null || raw === undefined) return null
    return parseCompatPgActionResult(raw)
  }

  private toSummary(row: RawMetadataRow, nowMs = this.now()): SystemActionSummary {
    const expiresAt = toMillis(row.expires_at)
    const state = resolveEffectiveState(row.state as SystemActionState, expiresAt, nowMs)
    const result = state === 'expired' ? null : this.parseRowReceipt(row.receipt_json)
    return {
      id: row.id,
      operationId: row.operation_id,
      title: row.operation_title,
      state,
      executor: row.executor as SystemActionExecutor,
      createdAt: toMillis(row.created_at),
      expiresAt,
      updatedAt: toMillis(row.updated_at),
      result,
    }
  }

  private unsealPayload(row: RawProposalRow): SealedBody {
    const keyId = row.sealed_payload_key_id
    const ciphertext = toBuffer(row.sealed_payload_ciphertext)
    const iv = toBuffer(row.sealed_payload_iv)
    const tag = toBuffer(row.sealed_payload_tag)
    if (!keyId || !ciphertext || !iv || !tag) {
      throw new SystemOperationRejected('CONFLICT')
    }
    const plaintext = this.keyring.unseal(
      { keyId, ciphertext, iv, tag },
      {
        proposalId: row.id,
        userId: row.user_id,
        operationId: row.operation_id,
        frozenInputHash: row.frozen_input_hash,
      },
    )
    let parsed: unknown
    try {
      parsed = JSON.parse(plaintext.toString('utf8'))
    } catch {
      throw new SystemOperationRejected('CONFLICT')
    }
    if (!isPlainObject(parsed) || !('args' in parsed) || !('preview' in parsed)) {
      throw new SystemOperationRejected('CONFLICT')
    }
    return parsed as unknown as SealedBody
  }

  private validateAndBuildPrepareContext(
    input: PgPrepareProposalInput,
    expectedCommandKind: 'prepare' | 'apply',
  ) {
    if (!POSITIVE_INT_STR_RE.test(input.userId)) {
      throw new SystemOperationRejected('INVALID_INPUT')
    }
    assertRequiredString(input.sessionId, 256)
    assertRequiredString(input.agentId, 128)
    assertRequiredString(input.idempotencyKey, 256)
    assertRequiredString(input.operationId, 128)
    assertRequiredString(input.operationTitle, 256)
    assertRequiredString(input.resourceKey, 512)
    if (
      !Number.isSafeInteger(input.operationVersion) ||
      input.operationVersion < 1 ||
      input.operationVersion > 2_147_483_647
    ) {
      throw new SystemOperationRejected('INVALID_INPUT')
    }
    if (!VALID_EXECUTORS.has(input.executor)) {
      throw new SystemOperationRejected('INVALID_INPUT')
    }
    if (input.commandKind !== undefined && input.commandKind !== expectedCommandKind) {
      throw new SystemOperationRejected('INVALID_INPUT')
    }
    if (!SHA256_HEX_RE.test(input.requestBindingHash)) {
      throw new SystemOperationRejected('INVALID_INPUT')
    }
    if (
      input.quoteHash !== undefined &&
      input.quoteHash !== null &&
      !SHA256_HEX_RE.test(input.quoteHash)
    ) {
      throw new SystemOperationRejected('INVALID_INPUT')
    }
    if (
      input.expectedVersion !== undefined &&
      input.expectedVersion !== null &&
      !isNonEmptySafeString(input.expectedVersion, 512)
    ) {
      throw new SystemOperationRejected('INVALID_INPUT')
    }
    const ttlMs = input.ttlMs ?? DEFAULT_TTL_MS
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > MAX_TTL_MS) {
      throw new SystemOperationRejected('INVALID_INPUT')
    }

    validatePreview(input.preview)
    const rawTier =
      input.riskTier ?? input.preview.riskTier ?? (input.preview.destructive ? 'high' : 'medium')
    if (!VALID_RISK_TIERS.has(rawTier)) {
      throw new SystemOperationRejected('INVALID_INPUT')
    }
    const effectiveRiskTier: SystemActionRiskTier = input.preview.destructive ? 'high' : rawTier
    if (expectedCommandKind === 'apply') {
      if (
        input.executor !== 'master' ||
        effectiveRiskTier !== 'low' ||
        input.preview.destructive
      ) {
        throw new SystemOperationRejected('INVALID_INPUT')
      }
    }

    const admissionSnapshot = input.admissionSnapshot ?? null
    const expectedVersion = input.expectedVersion ?? null
    const quoteHash = input.quoteHash ?? null

    let frozenInputHash: string
    if (input.frozenInputHash !== undefined) {
      if (!SHA256_HEX_RE.test(input.frozenInputHash)) {
        throw new SystemOperationRejected('INVALID_INPUT')
      }
      frozenInputHash = input.frozenInputHash
    } else {
      frozenInputHash = computeFrozenInputHash({
        operationId: input.operationId,
        operationVersion: input.operationVersion,
        resourceKey: input.resourceKey,
        operationTitle: input.operationTitle,
        executor: input.executor,
        args: input.args,
        preview: input.preview,
        expectedVersion,
        quoteHash,
        sessionId: input.sessionId,
        agentId: input.agentId,
        admissionSnapshot,
      })
    }
    const previewHash = computePreviewHash(input.preview, frozenInputHash)

    const persistedAdmission =
      admissionSnapshot !== null
        ? buildPersistedAdmissionSnapshot(admissionSnapshot, {
            userId: input.userId,
            sessionId: input.sessionId,
            agentId: input.agentId,
            maxRiskTier: effectiveRiskTier,
          })
        : null

    const scopeSummary: PgProposalScopeSummary = {
      source: admissionSnapshot?.source ?? null,
      execMode: admissionSnapshot?.execMode ?? null,
      actorRoleCap: admissionSnapshot?.actorRoleCap ?? null,
      orgScopeCap: admissionSnapshot?.orgScopeCap ? { ...admissionSnapshot.orgScopeCap } : null,
      operationVersion: input.operationVersion,
      resourceKey: input.resourceKey,
      commandKind: expectedCommandKind,
    }

    const proposalId = randomUUID()
    const sealedBodyJson = boundedCanonicalJson({ args: input.args, preview: input.preview })
    const sealed = this.keyring.seal(sealedBodyJson, {
      proposalId,
      userId: input.userId,
      operationId: input.operationId,
      frozenInputHash,
    })

    return {
      proposalId,
      commandKind: expectedCommandKind,
      effectiveRiskTier,
      frozenInputHash,
      previewHash,
      admissionSnapshot,
      persistedAdmission,
      scopeSummary,
      expectedVersion,
      quoteHash,
      ttlMs,
      sealed,
      tenantOrgId: input.tenantOrgId ?? admissionSnapshot?.orgScopeCap?.orgId ?? null,
    }
  }

  /**
   * Owner-scoped idempotency pre-check before recomputing business snapshots.
   * Throws `CONFLICT` if the key already exists with a different `requestBindingHash`.
   */
  async replayPrepared(
    userId: string,
    idempotencyKey: string,
    requestBindingHash: string,
  ): Promise<SystemActionSummary | null> {
    if (
      !POSITIVE_INT_STR_RE.test(userId) ||
      !isNonEmptySafeString(idempotencyKey, 256) ||
      !SHA256_HEX_RE.test(requestBindingHash)
    ) {
      throw new SystemOperationRejected('INVALID_INPUT')
    }
    const found = await this.pool.query<RawMetadataRow>(SQL_SELECT_METADATA_BY_IDEMPOTENCY_KEY, [
      userId,
      idempotencyKey,
    ])
    const row = found.rows[0]
    if (!row) return null
    if (row.request_binding_hash !== requestBindingHash) {
      throw new SystemOperationRejected('CONFLICT')
    }
    const nowMs = this.now()
    if (
      (row.state === 'prepared' || row.state === 'approved_waiting_browser') &&
      toMillis(row.expires_at) <= nowMs
    ) {
      const nowDate = new Date(nowMs)
      await this.pool.query(
        `UPDATE system_action_proposals
         SET state = 'expired',
             sealed_payload_key_id = NULL,
             sealed_payload_ciphertext = NULL,
             sealed_payload_iv = NULL,
             sealed_payload_tag = NULL,
             challenge_nonce_hash = NULL,
             challenge_device_hash = NULL,
             challenge_expires_at = NULL,
             claim_nonce = NULL,
             preview_json = NULL,
             updated_at = $3,
             terminal_at = $3
         WHERE id = $1::uuid
           AND user_id = $2::bigint
           AND state IN ('prepared', 'approved_waiting_browser')
           AND expires_at <= $3`,
        [row.id, userId, nowDate],
      )
    }
    return this.toSummary(row, nowMs)
  }

  /**
   * Cross-instance race-safe `prepare` backed by `UNIQUE (user_id, idempotency_key)` and
   * resource-domain advisory lock + fence check.
   */
  async prepare(input: PgPrepareProposalInput): Promise<SystemActionSummary> {
    const ctx = this.validateAndBuildPrepareContext(input, 'prepare')

    return this.withTransaction(async client => {
      const nowMs = this.now()
      const nowDate = new Date(nowMs)
      const expiresDate = new Date(nowMs + ctx.ttlMs)

      await this.acquireResourceLock(client, input.userId, input.resourceKey)
      await this.expireResourceRows(client, input.userId, input.resourceKey, nowDate)

      const existingBefore = await client.query<RawProposalRow>(
        SQL_SELECT_FULL_BY_IDEMPOTENCY_KEY,
        [input.userId, input.idempotencyKey],
      )
      if (existingBefore.rows[0]) {
        const current = await this.expireSingleRowIfStale(client, existingBefore.rows[0], nowDate)
        if (current.request_binding_hash !== input.requestBindingHash) {
          throw new SystemOperationRejected('CONFLICT')
        }
        return this.toSummary(current, nowMs)
      }

      const fence = await client.query<{ state: string }>(
        `SELECT state
         FROM system_action_proposals
         WHERE user_id = $1::bigint
           AND resource_key = $2
           AND state IN ('unknown', 'executing')
         ORDER BY CASE state WHEN 'unknown' THEN 0 ELSE 1 END
         LIMIT 1`,
        [input.userId, input.resourceKey],
      )
      if (fence.rows[0]) {
        throw new SystemOperationRejected(
          fence.rows[0].state === 'unknown' ? 'RECONCILIATION_REQUIRED' : 'CONFLICT',
        )
      }

      const inserted = await client.query<RawProposalRow>(SQL_INSERT_PREPARED_PROPOSAL, [
          ctx.proposalId,
          input.userId,
          input.sessionId,
          input.agentId,
          input.idempotencyKey,
          ctx.commandKind,
          input.operationId,
          input.operationTitle,
          input.operationVersion,
          input.executor,
          ctx.effectiveRiskTier,
          ctx.persistedAdmission ? JSON.stringify(ctx.persistedAdmission) : null,
          JSON.stringify(ctx.scopeSummary),
          input.requestBindingHash,
          ctx.frozenInputHash,
          ctx.previewHash,
          input.resourceKey,
          ctx.expectedVersion,
          ctx.quoteHash,
          ctx.sealed.keyId,
          ctx.sealed.ciphertext,
          ctx.sealed.iv,
          ctx.sealed.tag,
          nowDate,
          expiresDate,
        ],
      )

      if (inserted.rows[0]) {
        return this.toSummary(inserted.rows[0], nowMs)
      }

      // Lost unique-constraint race against another instance inserting the same (user_id, idempotency_key)
      const existingAfter = await client.query<RawProposalRow>(
        SQL_SELECT_FULL_BY_IDEMPOTENCY_KEY,
        [input.userId, input.idempotencyKey],
      )
      const winner = existingAfter.rows[0]
      if (!winner || winner.request_binding_hash !== input.requestBindingHash) {
        throw new SystemOperationRejected('CONFLICT')
      }
      const checkedWinner = await this.expireSingleRowIfStale(client, winner, nowDate)
      return this.toSummary(checkedWinner, nowMs)
    })
  }

  /**
   * Cross-instance race-safe direct low-risk execution claim (`apply`).
   * Atomically creates an `executing` PG proposal row or replays an identical existing one.
   */
  async beginDirect(
    input: PgPrepareProposalInput,
    executorId: string,
    leaseEpoch?: bigint | number,
  ): Promise<PgSystemActionClaim | { replayed: SystemActionSummary }> {
    assertRequiredString(executorId, 128)
    const effectiveLeaseEpoch = normalizeLeaseEpoch(leaseEpoch)
    const ctx = this.validateAndBuildPrepareContext(input, 'apply')
    const executionNonce = randomBytes(32).toString('base64url')
    const claimNonceHash = sha256Hex(executionNonce)

    return this.withTransaction(async client => {
      const nowMs = this.now()
      const nowDate = new Date(nowMs)
      const expiresDate = new Date(nowMs + ctx.ttlMs)

      await this.acquireResourceLock(client, input.userId, input.resourceKey)
      await this.expireResourceRows(client, input.userId, input.resourceKey, nowDate)

      const existingBefore = await client.query<RawProposalRow>(
        SQL_SELECT_FULL_BY_IDEMPOTENCY_KEY,
        [input.userId, input.idempotencyKey],
      )
      if (existingBefore.rows[0]) {
        const current = await this.expireSingleRowIfStale(client, existingBefore.rows[0], nowDate)
        if (current.request_binding_hash !== input.requestBindingHash) {
          throw new SystemOperationRejected('CONFLICT')
        }
        return { replayed: this.toSummary(current, nowMs) }
      }

      const fence = await client.query<{ state: string }>(
        `SELECT state
         FROM system_action_proposals
         WHERE user_id = $1::bigint
           AND resource_key = $2
           AND state IN ('unknown', 'executing')
         ORDER BY CASE state WHEN 'unknown' THEN 0 ELSE 1 END
         LIMIT 1`,
        [input.userId, input.resourceKey],
      )
      if (fence.rows[0]) {
        throw new SystemOperationRejected(
          fence.rows[0].state === 'unknown' ? 'RECONCILIATION_REQUIRED' : 'CONFLICT',
        )
      }

      const inserted = await client.query<RawProposalRow>(SQL_INSERT_EXECUTING_PROPOSAL, [
          ctx.proposalId,
          input.userId,
          input.sessionId,
          input.agentId,
          input.idempotencyKey,
          ctx.commandKind,
          input.operationId,
          input.operationTitle,
          input.operationVersion,
          input.executor,
          ctx.effectiveRiskTier,
          ctx.persistedAdmission ? JSON.stringify(ctx.persistedAdmission) : null,
          JSON.stringify(ctx.scopeSummary),
          input.requestBindingHash,
          ctx.frozenInputHash,
          ctx.previewHash,
          input.resourceKey,
          ctx.expectedVersion,
          ctx.quoteHash,
          ctx.sealed.keyId,
          ctx.sealed.ciphertext,
          ctx.sealed.iv,
          ctx.sealed.tag,
          claimNonceHash,
          executorId,
          effectiveLeaseEpoch.toString(),
          nowDate,
          expiresDate,
        ],
      )

      if (inserted.rows[0]) {
        return {
          id: ctx.proposalId,
          userId: input.userId,
          executorId,
          operationId: input.operationId,
          operationVersion: input.operationVersion,
          sessionId: input.sessionId,
          agentId: input.agentId,
          executionNonce,
          requestHash: input.requestBindingHash,
          inputHash: ctx.frozenInputHash,
          args: input.args,
          preview: input.preview,
          quoteHash: ctx.quoteHash,
          expectedVersion: ctx.expectedVersion,
          idempotencyKey: input.idempotencyKey,
          requestBindingHash: input.requestBindingHash,
          frozenInputHash: ctx.frozenInputHash,
          admissionSnapshot: ctx.admissionSnapshot,
          tenantOrgId: ctx.tenantOrgId,
          leaseEpoch: effectiveLeaseEpoch,
          proposalSource: 'pg',
        }
      }

      const existingAfter = await client.query<RawProposalRow>(
        SQL_SELECT_FULL_BY_IDEMPOTENCY_KEY,
        [input.userId, input.idempotencyKey],
      )
      const winner = existingAfter.rows[0]
      if (!winner || winner.request_binding_hash !== input.requestBindingHash) {
        throw new SystemOperationRejected('CONFLICT')
      }
      const checkedWinner = await this.expireSingleRowIfStale(client, winner, nowDate)
      return { replayed: this.toSummary(checkedWinner, nowMs) }
    })
  }

  /** Pure SELECT summary for `(userId, id)`. Returns `null` when absent. */
  async get(userId: string, id: string): Promise<SystemActionSummary | null> {
    if (!POSITIVE_INT_STR_RE.test(userId) || !UUID_RE.test(id)) return null
    const found = await this.pool.query<RawMetadataRow>(SQL_SELECT_METADATA_BY_ID, [id, userId])
    const row = found.rows[0]
    if (!row) return null
    return this.toSummary(row)
  }

  /**
   * Returns full detail including decrypted preview when sealed payload is still live.
   * Returns `null` when not found for `(userId, id)`.
   */
  async detail(userId: string, id: string): Promise<SystemActionDetail | null> {
    if (!POSITIVE_INT_STR_RE.test(userId) || !UUID_RE.test(id)) return null
    const found = await this.pool.query<RawProposalRow>(SQL_SELECT_FULL_BY_ID, [id, userId])
    const row = found.rows[0]
    if (!row) return null

    const nowMs = this.now()
    const effectiveState = resolveEffectiveState(
      row.state as SystemActionState,
      toMillis(row.expires_at),
      nowMs,
    )
    if (effectiveState === 'expired') {
      if (row.state === 'prepared' || row.state === 'approved_waiting_browser') {
        const nowDate = new Date(nowMs)
        await this.pool.query(
          `UPDATE system_action_proposals
           SET state = 'expired',
               sealed_payload_key_id = NULL,
               sealed_payload_ciphertext = NULL,
               sealed_payload_iv = NULL,
               sealed_payload_tag = NULL,
               challenge_nonce_hash = NULL,
               challenge_device_hash = NULL,
               challenge_expires_at = NULL,
               claim_nonce = NULL,
               preview_json = NULL,
               updated_at = $3,
               terminal_at = $3
           WHERE id = $1::uuid
             AND user_id = $2::bigint
             AND state IN ('prepared', 'approved_waiting_browser')
             AND expires_at <= $3`,
          [row.id, userId, nowDate],
        )
      }
      return {
        ...this.toSummary(row, nowMs),
        previewHash: row.preview_hash,
        preview: null,
      }
    }

    const preview =
      row.sealed_payload_ciphertext !== null ? this.unsealPayload(row).preview : null
    return {
      ...this.toSummary(row, nowMs),
      previewHash: row.preview_hash,
      preview,
    }
  }

  /**
   * Pure SELECT non-sensitive metadata for rescue/lookup/deny/reconcile channels.
   * Never reads or decrypts `sealed_payload_*`. Returns `null` when absent.
   */
  async getRescueMetadata(userId: string, id: string): Promise<PgProposalRescueMetadata | null> {
    if (!POSITIVE_INT_STR_RE.test(userId) || !UUID_RE.test(id)) return null
    const found = await this.pool.query<RawMetadataRow>(SQL_SELECT_METADATA_BY_ID, [id, userId])
    const row = found.rows[0]
    if (!row) return null
    if (
      !VALID_STATES.has(row.state) ||
      !VALID_EXECUTORS.has(row.executor) ||
      !VALID_RISK_TIERS.has(row.risk_tier)
    ) {
      return null
    }
    const nowMs = this.now()
    const summary = this.toSummary(row, nowMs)
    const admissionProof = assertProposalHasAdmissionProof(row.admission_snapshot_json)
    return {
      id: summary.id,
      userId: row.user_id,
      sessionId: row.session_id,
      agentId: row.agent_id,
      operationId: summary.operationId,
      operationVersion: Number(row.operation_version),
      executor: summary.executor,
      state: summary.state,
      previewHash: row.preview_hash,
      title: summary.title,
      createdAt: summary.createdAt,
      updatedAt: summary.updatedAt,
      expiresAt: summary.expiresAt,
      result: summary.result,
      idempotencyKey: row.idempotency_key,
      commandKind: row.command_kind === 'apply' ? 'apply' : 'prepare',
      riskTier: row.risk_tier as SystemActionRiskTier,
      resourceKey: row.resource_key,
      requestBindingHash: row.request_binding_hash,
      frozenInputHash: row.frozen_input_hash,
      hasValidAdmissionProof: admissionProof.ok,
      admissionProofError: admissionProof.ok ? null : admissionProof.code,
      scopeSummary: parseScopeSummary(row.scope_summary_json),
      ownerId: row.owner_id,
      leaseEpoch: row.lease_epoch !== null ? BigInt(row.lease_epoch) : null,
      executorIdentity: row.executor_identity,
      errorCode: row.error_code,
      terminalAt: row.terminal_at ? toMillis(row.terminal_at) : null,
    }
  }

  /**
   * Pure SELECT owner+session scoped lookup by business idempotency key.
   * Cross-user or cross-session returns `null`; never reads or decrypts sealed payload.
   */
  async lookupByIdempotencyKey(
    userId: string,
    sessionId: string,
    idempotencyKey: string,
  ): Promise<SystemActionKeyLookup | null> {
    if (
      !POSITIVE_INT_STR_RE.test(userId) ||
      !isNonEmptySafeString(sessionId, 256) ||
      !isNonEmptySafeString(idempotencyKey, 256)
    ) {
      return null
    }
    const found = await this.pool.query<{
      id: string
      session_id: string
      operation_id: string
      state: string
      updated_at: Date | string
      expires_at: Date | string
      receipt_json: unknown
      error_code: string | null
    }>(
      `SELECT id::text AS id, session_id, operation_id, state,
              updated_at, expires_at, receipt_json, error_code
       FROM system_action_proposals
       WHERE user_id = $1::bigint
         AND session_id = $2
         AND idempotency_key = $3`,
      [userId, sessionId, idempotencyKey],
    )
    const row = found.rows[0]
    if (!row || !VALID_STATES.has(row.state)) return null
    const nowMs = this.now()
    const effectiveState = resolveEffectiveState(
      row.state as SystemActionState,
      toMillis(row.expires_at),
      nowMs,
    )
    const receipt = effectiveState === 'expired' ? null : this.parseRowReceipt(row.receipt_json)
    return {
      proposalId: row.id,
      state: effectiveState,
      safeCode: resolveSafeCode(effectiveState, row.error_code, receipt),
      updatedAt: toMillis(row.updated_at),
      operationId: row.operation_id,
      sessionId: row.session_id,
    }
  }

  /**
   * Issues a fresh one-time confirmation challenge for a `prepared` PG proposal.
   * Rejects proposals lacking a valid admission snapshot with `LEGACY_TICKET_UNBOUND`.
   * Re-challenging immediately overwrites `challenge_nonce_hash`, invalidating any prior challenge.
   */
  async issueChallenge(
    userId: string,
    id: string,
    deviceId: string,
    previewHash: string,
  ): Promise<string> {
    assertRequiredString(deviceId, 128)
    if (!SHA256_HEX_RE.test(previewHash)) {
      throw new SystemOperationRejected('INVALID_INPUT')
    }
    if (!POSITIVE_INT_STR_RE.test(userId) || !UUID_RE.test(id)) {
      throw new SystemOperationRejected('NOT_FOUND')
    }

    const outcome = await this.withTransaction<
      { kind: 'ok'; nonce: string } | { kind: 'expired' }
    >(async client => {
      const nowMs = this.now()
      const nowDate = new Date(nowMs)
      const found = await client.query<RawProposalRow>(SQL_SELECT_FULL_BY_ID_FOR_UPDATE, [id, userId],
      )
      const row = found.rows[0]
      if (!row) throw new SystemOperationRejected('NOT_FOUND')
      if (row.state === 'expired') return { kind: 'expired' }
      if (
        (row.state === 'prepared' || row.state === 'approved_waiting_browser') &&
        toMillis(row.expires_at) <= nowMs
      ) {
        await this.expireSingleRowIfStale(client, row, nowDate)
        return { kind: 'expired' }
      }
      if (row.state !== 'prepared' || row.preview_hash !== previewHash) {
        throw new SystemOperationRejected('CONFLICT')
      }

      const proof = assertProposalHasAdmissionProof(row.admission_snapshot_json)
      if (
        !proof.ok ||
        proof.snapshot.userId !== row.user_id ||
        proof.snapshot.sessionId !== row.session_id ||
        proof.snapshot.agentId !== row.agent_id
      ) {
        throw new SystemOperationRejected('LEGACY_TICKET_UNBOUND')
      }

      const nonce = randomBytes(32).toString('base64url')
      const challengeExpiresDate = new Date(
        Math.min(toMillis(row.expires_at), nowMs + this.challengeTtlMs),
      )
      const updated = await client.query(
        `UPDATE system_action_proposals
         SET challenge_nonce_hash = $1,
             challenge_device_hash = $2,
             challenge_expires_at = $3,
             challenge_consumed_at = NULL,
             updated_at = $4
         WHERE id = $5::uuid
           AND user_id = $6::bigint
           AND state = 'prepared'
           AND preview_hash = $7`,
        [
          sha256Hex(nonce),
          sha256Hex(deviceId),
          challengeExpiresDate,
          nowDate,
          id,
          userId,
          previewHash,
        ],
      )
      if (updated.rowCount !== 1) {
        throw new SystemOperationRejected('CONFLICT')
      }
      return { kind: 'ok', nonce }
    })

    if (outcome.kind === 'expired') {
      throw new SystemActionError('EXPIRED')
    }
    return outcome.nonce
  }

  /** Atomically denies a `prepared` or `approved_waiting_browser` proposal and purges sealed payload. */
  async deny(userId: string, id: string): Promise<SystemActionSummary> {
    if (!POSITIVE_INT_STR_RE.test(userId) || !UUID_RE.test(id)) {
      throw new SystemOperationRejected('NOT_FOUND')
    }

    const outcome = await this.withTransaction<
      { kind: 'ok'; summary: SystemActionSummary } | { kind: 'expired' }
    >(async client => {
      const nowMs = this.now()
      const nowDate = new Date(nowMs)
      const found = await client.query<RawProposalRow>(SQL_SELECT_FULL_BY_ID_FOR_UPDATE, [id, userId],
      )
      const row = found.rows[0]
      if (!row) throw new SystemOperationRejected('NOT_FOUND')
      if (
        (row.state === 'prepared' || row.state === 'approved_waiting_browser') &&
        toMillis(row.expires_at) <= nowMs
      ) {
        await this.expireSingleRowIfStale(client, row, nowDate)
        return { kind: 'expired' }
      }
      if (row.state !== 'prepared' && row.state !== 'approved_waiting_browser') {
        throw new SystemOperationRejected('CONFLICT')
      }
      const updated = await client.query<RawProposalRow>(SQL_DENY_PROPOSAL, [id, userId, nowDate])
      if (!updated.rows[0]) {
        throw new SystemOperationRejected('CONFLICT')
      }
      return { kind: 'ok', summary: this.toSummary(updated.rows[0], nowMs) }
    })

    if (outcome.kind === 'expired') {
      throw new SystemOperationRejected('CONFLICT')
    }
    return outcome.summary
  }

  /**
   * Atomically validates one-time challenge proof, admission snapshot, resource fence, and unseals
   * `{ args, preview }` via external `ProposalKeyring` before transitioning `prepared -> executing`
   * (or `approved_waiting_browser` for browser executors).
   */
  async confirm(
    userId: string,
    id: string,
    proof: { nonce: string; previewHash: string; deviceId: string },
    executorId: string,
    leaseEpoch?: bigint | number,
  ): Promise<PgSystemActionClaim | { browserGrant: string; action: SystemActionSummary }> {
    assertRequiredString(executorId, 128)
    assertRequiredString(proof.nonce, 128)
    assertRequiredString(proof.deviceId, 128)
    if (!SHA256_HEX_RE.test(proof.previewHash)) {
      throw new SystemOperationRejected('INVALID_INPUT')
    }
    const effectiveLeaseEpoch = normalizeLeaseEpoch(leaseEpoch)
    if (!POSITIVE_INT_STR_RE.test(userId) || !UUID_RE.test(id)) {
      throw new SystemOperationRejected('NOT_FOUND')
    }

    const outcome = await this.withTransaction<
      | { kind: 'expired' }
      | { kind: 'browser'; browserGrant: string; action: SystemActionSummary }
      | { kind: 'claim'; claim: PgSystemActionClaim }
    >(async client => {
      const nowMs = this.now()
      const nowDate = new Date(nowMs)

      // Acquire resource-domain advisory lock BEFORE taking row locks to preserve global lock order.
      const resLookup = await client.query<{ resource_key: string }>(
        `SELECT resource_key
         FROM system_action_proposals
         WHERE id = $1::uuid AND user_id = $2::bigint`,
        [id, userId],
      )
      const resourceKey = resLookup.rows[0]?.resource_key
      if (!resourceKey) throw new SystemOperationRejected('NOT_FOUND')

      await this.acquireResourceLock(client, userId, resourceKey)

      const found = await client.query<RawProposalRow>(SQL_SELECT_FULL_BY_ID_FOR_UPDATE, [id, userId],
      )
      const row = found.rows[0]
      if (!row) throw new SystemOperationRejected('NOT_FOUND')
      if (row.state === 'expired') return { kind: 'expired' }
      if (row.state === 'prepared' && toMillis(row.expires_at) <= nowMs) {
        await this.expireSingleRowIfStale(client, row, nowDate)
        return { kind: 'expired' }
      }
      if (row.state !== 'prepared') {
        throw new SystemOperationRejected('CONFLICT')
      }

      const admissionProof = assertProposalHasAdmissionProof(row.admission_snapshot_json)
      if (
        !admissionProof.ok ||
        admissionProof.snapshot.userId !== row.user_id ||
        admissionProof.snapshot.sessionId !== row.session_id ||
        admissionProof.snapshot.agentId !== row.agent_id
      ) {
        throw new SystemOperationRejected('LEGACY_TICKET_UNBOUND')
      }

      const fence = await client.query<{ state: string }>(
        `SELECT state
         FROM system_action_proposals
         WHERE user_id = $1::bigint
           AND resource_key = $2
           AND id <> $3::uuid
           AND state IN ('unknown', 'executing')
         ORDER BY CASE state WHEN 'unknown' THEN 0 ELSE 1 END
         LIMIT 1`,
        [userId, row.resource_key, id],
      )
      if (fence.rows[0]) {
        throw new SystemOperationRejected(
          fence.rows[0].state === 'unknown' ? 'RECONCILIATION_REQUIRED' : 'CONFLICT',
        )
      }

      if (
        row.preview_hash !== proof.previewHash ||
        row.challenge_consumed_at !== null ||
        row.challenge_expires_at === null ||
        toMillis(row.challenge_expires_at) <= nowMs ||
        !sameSha256OfRaw(row.challenge_device_hash, proof.deviceId) ||
        !sameSha256OfRaw(row.challenge_nonce_hash, proof.nonce)
      ) {
        throw new SystemActionError('INVALID_PROOF')
      }

      const sealed = this.unsealPayload(row)
      const executionNonce = randomBytes(32).toString('base64url')
      const claimNonceHash = sha256Hex(executionNonce)
      const isBrowser = row.executor === 'browser'
      const nextState: SystemActionState = isBrowser ? 'approved_waiting_browser' : 'executing'

      const updated = await client.query<RawProposalRow>(SQL_CONFIRM_PROPOSAL, [
          nextState,
          nowDate,
          claimNonceHash,
          executorId,
          effectiveLeaseEpoch.toString(),
          id,
          userId,
          row.challenge_nonce_hash,
          proof.previewHash,
        ],
      )
      const committed = updated.rows[0]
      if (!committed) {
        throw new SystemOperationRejected('CONFLICT')
      }
      if (isBrowser) {
        return {
          kind: 'browser',
          browserGrant: executionNonce,
          action: this.toSummary(committed, nowMs),
        }
      }
      return {
        kind: 'claim',
        claim: {
          id: committed.id,
          userId: committed.user_id,
          executorId,
          operationId: committed.operation_id,
          operationVersion: Number(committed.operation_version),
          sessionId: committed.session_id,
          agentId: committed.agent_id,
          executionNonce,
          requestHash: committed.request_binding_hash,
          inputHash: committed.frozen_input_hash,
          args: sealed.args,
          preview: sealed.preview,
          quoteHash: committed.quote_hash,
          expectedVersion: committed.expected_version,
          idempotencyKey: committed.idempotency_key,
          requestBindingHash: committed.request_binding_hash,
          frozenInputHash: committed.frozen_input_hash,
          admissionSnapshot: extractAdmissionSnapshot(committed.admission_snapshot_json),
          tenantOrgId: extractTenantOrgId(
            committed.admission_snapshot_json,
            committed.scope_summary_json,
          ),
          leaseEpoch: effectiveLeaseEpoch,
          proposalSource: 'pg',
        },
      }
    })

    if (outcome.kind === 'expired') {
      throw new SystemActionError('EXPIRED')
    }
    if (outcome.kind === 'browser') {
      return { browserGrant: outcome.browserGrant, action: outcome.action }
    }
    return outcome.claim
  }

  /**
   * Finalizes an `executing` claim to `succeeded`, `failed`, or `unknown`.
   * Enforces ≤8192B UTF-8 receipt budget via `encodeBoundedPgReceiptResult`, clears all sealed
   * payload/challenge/claim material, and keeps `terminal_at = NULL` on `unknown` to retain the fence.
   */
  async finish(
    handle: Pick<SystemActionExecution, 'id' | 'userId' | 'executorId' | 'executionNonce'>,
    state: 'succeeded' | 'failed' | 'unknown',
    result: SystemActionResult,
  ): Promise<SystemActionSummary> {
    if (state !== 'succeeded' && state !== 'failed' && state !== 'unknown') {
      throw new SystemOperationRejected('INVALID_INPUT')
    }
    if (!POSITIVE_INT_STR_RE.test(handle.userId) || !UUID_RE.test(handle.id)) {
      throw new SystemOperationRejected('NOT_FOUND')
    }
    const encoded = encodeBoundedPgReceiptResult(result)
    const errorCode =
      state === 'succeeded'
        ? null
        : encoded.result.code && encoded.result.code.length <= 128
          ? encoded.result.code
          : state === 'unknown'
            ? 'RECONCILIATION_REQUIRED'
            : 'FAILED'

    return this.withTransaction(async client => {
      const nowMs = this.now()
      const nowDate = new Date(nowMs)
      const found = await client.query<RawProposalRow>(SQL_SELECT_FULL_BY_ID_FOR_UPDATE, [handle.id, handle.userId],
      )
      const row = found.rows[0]
      if (!row) throw new SystemOperationRejected('NOT_FOUND')
      if (
        row.state !== 'executing' ||
        row.executor_identity !== handle.executorId ||
        !sameSha256OfRaw(row.claim_nonce, handle.executionNonce)
      ) {
        throw new SystemActionError('INVALID_PROOF')
      }

      const terminalAt = state === 'unknown' ? null : nowDate
      const updated = await client.query<RawProposalRow>(SQL_FINISH_PROPOSAL, [
        state,
        encoded.json,
        errorCode,
        nowDate,
        terminalAt,
        handle.id,
        handle.userId,
      ])
      if (!updated.rows[0]) {
        throw new SystemOperationRejected('CONFLICT')
      }
      return this.toSummary(updated.rows[0], nowMs)
    })
  }

  /**
   * Trusted supervisor hook: transitions `executing` proposals owned by a dead executor to `unknown`,
   * clearing sealed payload/claim material while keeping `terminal_at = NULL` (resource fence intact).
   */
  async markExecutorLost(executorId: string): Promise<number> {
    assertRequiredString(executorId, 128)
    const encoded = encodeBoundedPgReceiptResult({
      summary: '执行结果待核对，请勿重复执行。',
      completion: 'accepted',
      code: 'EXECUTOR_LOST',
    })
    return this.withTransaction(async client => {
      const nowDate = new Date(this.now())
      const res = await client.query(
        `UPDATE system_action_proposals
         SET state = 'unknown',
             sealed_payload_key_id = NULL,
             sealed_payload_ciphertext = NULL,
             sealed_payload_iv = NULL,
             sealed_payload_tag = NULL,
             challenge_nonce_hash = NULL,
             challenge_device_hash = NULL,
             challenge_expires_at = NULL,
             claim_nonce = NULL,
             preview_json = NULL,
             receipt_json = $1::jsonb,
             error_code = 'EXECUTOR_LOST',
             updated_at = $2,
             terminal_at = NULL
         WHERE state = 'executing'
           AND executor_identity = $3`,
        [encoded.json, nowDate, executorId],
      )
      return res.rowCount ?? 0
    })
  }

  /** Pure SELECT host-only receipt binding for an `unknown` proposal. Returns `null` if absent or non-unknown. */
  async unknownReceiptBinding(
    userId: string,
    id: string,
  ): Promise<SystemActionReceiptBinding | null> {
    if (!POSITIVE_INT_STR_RE.test(userId) || !UUID_RE.test(id)) return null
    const found = await this.pool.query<{
      id: string
      user_id: string
      session_id: string
      agent_id: string
      operation_id: string
      operation_version: number | string
      state: string
      request_binding_hash: string
      frozen_input_hash: string
    }>(
      `SELECT id::text AS id,
              user_id::text AS user_id,
              session_id,
              agent_id,
              operation_id,
              operation_version,
              state,
              request_binding_hash,
              frozen_input_hash
       FROM system_action_proposals
       WHERE id = $1::uuid AND user_id = $2::bigint`,
      [id, userId],
    )
    const row = found.rows[0]
    if (!row || row.state !== 'unknown') return null
    return {
      id: row.id,
      userId: row.user_id,
      sessionId: row.session_id,
      agentId: row.agent_id,
      operationId: row.operation_id,
      operationVersion: Number(row.operation_version),
      requestHash: row.request_binding_hash,
      inputHash: row.frozen_input_hash,
    }
  }

  /**
   * Atomically converges `unknown -> succeeded` after verifying both the proposal binding keys and
   * the matching positive PG receipt row in `system_action_receipts` inside the same transaction.
   */
  async reconcileUnknownFromReceipt(
    binding: SystemActionReceiptBinding,
    result: SystemActionResult,
  ): Promise<SystemActionSummary> {
    if (
      !POSITIVE_INT_STR_RE.test(binding.userId) ||
      !UUID_RE.test(binding.id) ||
      !binding.requestHash ||
      !SHA256_HEX_RE.test(binding.requestHash) ||
      !SHA256_HEX_RE.test(binding.inputHash) ||
      !Number.isSafeInteger(binding.operationVersion) ||
      binding.operationVersion < 1
    ) {
      throw new SystemOperationRejected('INVALID_INPUT')
    }
    const encoded = encodeBoundedPgReceiptResult(result)

    return this.withTransaction(async client => {
      const nowMs = this.now()
      const nowDate = new Date(nowMs)

      const found = await client.query<RawProposalRow>(SQL_SELECT_FULL_BY_ID_FOR_UPDATE, [binding.id, binding.userId],
      )
      const row = found.rows[0]
      if (!row) throw new SystemOperationRejected('NOT_FOUND')
      if (
        row.state !== 'unknown' ||
        row.session_id !== binding.sessionId ||
        row.agent_id !== binding.agentId ||
        row.operation_id !== binding.operationId ||
        Number(row.operation_version) !== binding.operationVersion ||
        row.request_binding_hash !== binding.requestHash ||
        row.frozen_input_hash !== binding.inputHash
      ) {
        throw new SystemActionError('INVALID_PROOF')
      }

      const receiptCheck = await client.query<RawReceiptCheckRow>(
        `SELECT action_id::text AS action_id,
                user_id::text AS user_id,
                session_id,
                agent_id,
                operation_id,
                operation_version,
                request_hash,
                input_hash,
                request_binding_hash,
                frozen_input_hash
         FROM system_action_receipts
         WHERE action_id = $1::uuid`,
        [binding.id],
      )
      const receiptRow = receiptCheck.rows[0]
      if (
        !receiptRow ||
        receiptRow.action_id !== binding.id ||
        receiptRow.user_id !== binding.userId ||
        receiptRow.session_id !== binding.sessionId ||
        receiptRow.agent_id !== binding.agentId ||
        receiptRow.operation_id !== binding.operationId ||
        Number(receiptRow.operation_version) !== binding.operationVersion ||
        receiptRow.request_hash !== binding.requestHash ||
        receiptRow.input_hash !== binding.inputHash ||
        (receiptRow.request_binding_hash !== null &&
          receiptRow.request_binding_hash !== binding.requestHash) ||
        (receiptRow.frozen_input_hash !== null &&
          receiptRow.frozen_input_hash !== binding.inputHash)
      ) {
        throw new SystemActionError('INVALID_PROOF')
      }

      const updated = await client.query<RawProposalRow>(SQL_RECONCILE_UNKNOWN_TO_SUCCEEDED, [
        encoded.json,
        nowDate,
        binding.id,
        binding.userId,
      ])
      if (!updated.rows[0]) {
        throw new SystemOperationRejected('CONFLICT')
      }
      return this.toSummary(updated.rows[0], nowMs)
    })
  }

  private async writeRecoveryAdminAuditIfAvailable(
    client: PoolClient,
    userId: string,
    proposalId: string,
    evidence: ExecutorGoneRecoveryEvidence,
    record: PgRecoveryAuditRecord,
  ): Promise<void> {
    const candidateAdminId = POSITIVE_INT_STR_RE.test(evidence.recoveryActorId)
      ? evidence.recoveryActorId
      : userId
    const beforeJson = JSON.stringify({ state: 'unknown', proposalId })
    const afterJson = JSON.stringify(record)
    const target = `system_action_proposal:${proposalId}`

    const attemptInsert = async (adminId: string): Promise<void> => {
      await client.query('SAVEPOINT sp_recovery_audit')
      try {
        await client.query(
          `INSERT INTO admin_audit (admin_id, action, target, before, after)
           VALUES ($1::bigint, $2, $3, $4::jsonb, $5::jsonb)`,
          [adminId, record.action, target, beforeJson, afterJson],
        )
        await client.query('RELEASE SAVEPOINT sp_recovery_audit')
      } catch (err) {
        await client.query('ROLLBACK TO SAVEPOINT sp_recovery_audit')
        await client.query('RELEASE SAVEPOINT sp_recovery_audit')
        throw err
      }
    }

    try {
      await attemptInsert(candidateAdminId)
    } catch (err) {
      const code = pgErrorCode(err)
      if (code === '42P01' || code === '42501') {
        return
      }
      if (code === '23503' && candidateAdminId !== userId) {
        try {
          await attemptInsert(userId)
          return
        } catch (retryErr) {
          const retryCode = pgErrorCode(retryErr)
          if (retryCode === '42P01' || retryCode === '42501') return
          throw retryErr
        }
      }
      throw err
    }
  }

  /**
   * §3.4 iron law: controlled closure of an `unknown` proposal to `failed`
   * (`EXECUTOR_CRASHED_UNCOMMITTED`) ONLY when:
   *   1. `evidence.executorObservation === 'gone'`
   *   2. `evidence.txProvenUncommitted === true`
   *   3. `evidence.leaseFenced === true`
   *   4. `system_action_receipts` contains NO positive receipt for this proposal (checked in-tx)
   *
   * On any missing/incomplete proof (including `live`, `unknown`, or positive receipt present),
   * MUST retain `state = 'unknown'` + resource fence (`terminal_at = NULL`) and emit a P1 SLA alert
   * (`dogfood: 24h` / `prod: 2h`).
   */
  async closeUnknownAsUncommitted(
    userId: string,
    id: string,
    evidence?: ExecutorGoneRecoveryEvidence | null,
  ): Promise<SystemActionSummary> {
    if (!POSITIVE_INT_STR_RE.test(userId) || !UUID_RE.test(id)) {
      throw new SystemOperationRejected('NOT_FOUND')
    }

    const outcome = await this.withTransaction<
      | { kind: 'summary'; summary: SystemActionSummary }
      | { kind: 'alert'; summary: SystemActionSummary; event: UnknownP1AlertEvent }
    >(async client => {
      const nowMs = this.now()
      const nowDate = new Date(nowMs)

      const found = await client.query<RawProposalRow>(SQL_SELECT_FULL_BY_ID_FOR_UPDATE, [id, userId],
      )
      const row = found.rows[0]
      if (!row) throw new SystemOperationRejected('NOT_FOUND')
      if (row.state !== 'unknown') {
        return { kind: 'summary', summary: this.toSummary(row, nowMs) }
      }

      const buildAlert = (reason: string): UnknownP1AlertEvent => ({
        severity: 'P1',
        flavor: this.flavor,
        slaHours: UNKNOWN_P1_SLA_HOURS[this.flavor],
        proposalId: row.id,
        userId: row.user_id,
        operationId: row.operation_id,
        resourceKey: row.resource_key,
        idempotencyKey: row.idempotency_key,
        reason,
        executorObservation: evidence?.executorObservation ?? 'unprovided',
        txProvenUncommitted: evidence?.txProvenUncommitted === true,
        leaseFenced: evidence?.leaseFenced === true,
        triggeredAt: nowMs,
      })

      const receiptCheck = await client.query(
        'SELECT 1 FROM system_action_receipts WHERE action_id = $1::uuid LIMIT 1',
        [id],
      )
      if (receiptCheck.rows.length > 0) {
        return {
          kind: 'alert',
          summary: this.toSummary(row, nowMs),
          event: buildAlert('positive_receipt_present'),
        }
      }

      const hasCompleteEvidence =
        evidence != null &&
        evidence.executorObservation === 'gone' &&
        evidence.txProvenUncommitted === true &&
        evidence.leaseFenced === true &&
        isNonEmptySafeString(evidence.recoveryActorId, 128) &&
        isNonEmptySafeString(evidence.reason, 512)

      if (!hasCompleteEvidence) {
        const alertReason = !evidence
          ? 'missing_recovery_evidence'
          : evidence.executorObservation !== 'gone'
            ? `executor_observation_${evidence.executorObservation}`
            : !evidence.txProvenUncommitted
              ? 'tx_not_proven_uncommitted'
              : !evidence.leaseFenced
                ? 'lease_not_fenced'
                : 'invalid_recovery_evidence'
        return {
          kind: 'alert',
          summary: this.toSummary(row, nowMs),
          event: buildAlert(alertReason),
        }
      }

      const failedResult = encodeBoundedPgReceiptResult({
        summary: '已核实原执行进程已退出且事务未提交，提案已受控关闭，可重新发起操作。',
        completion: 'done',
        code: 'EXECUTOR_CRASHED_UNCOMMITTED',
      })

      const recoveryAuditRecord: PgRecoveryAuditRecord = {
        action: 'system_action.unknown.close_uncommitted',
        proposalId: row.id,
        userId: row.user_id,
        operationId: row.operation_id,
        idempotencyKey: row.idempotency_key,
        resourceKey: row.resource_key,
        recoveryActorId: evidence.recoveryActorId,
        reason: evidence.reason,
        executorObservation: 'gone',
        txProvenUncommitted: true,
        leaseFenced: true,
        previousExecutorIdentity: row.executor_identity,
        previousLeaseEpoch: row.lease_epoch,
        closedAt: nowDate.toISOString(),
      }

      const updated = await client.query<RawProposalRow>(SQL_CLOSE_UNKNOWN_UNCOMMITTED, [
        failedResult.json,
        JSON.stringify({ recoveryAudit: recoveryAuditRecord }),
        nowDate,
        id,
        userId,
      ])
      if (!updated.rows[0]) {
        throw new SystemOperationRejected('CONFLICT')
      }

      await this.writeRecoveryAdminAuditIfAvailable(
        client,
        userId,
        id,
        evidence,
        recoveryAuditRecord,
      )
      if (this.onRecoveryAudit) {
        await this.onRecoveryAudit(client as unknown as QueryRunner, recoveryAuditRecord)
      }

      return { kind: 'summary', summary: this.toSummary(updated.rows[0], nowMs) }
    })

    if (outcome.kind === 'alert') {
      try {
        this.onUnknownP1Alert?.(outcome.event)
      } catch {
        // Advisory alert callback must never mask retained unknown state
      }
      return outcome.summary
    }
    return outcome.summary
  }
}
