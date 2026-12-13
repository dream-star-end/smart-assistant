/**
 * Forward-compatible PG read path for `system_action_proposals` and legacy-ticket approval guard.
 *
 * Pure SELECT queries strictly bound to `user_id`; never returns cross-user rows.
 */
import type {
  SystemActionExecutor,
  SystemActionResult,
  SystemActionRiskTier,
  SystemActionState,
} from '@openclaude/protocol'
import { SYSTEM_ACTION_RISK_TIERS, SYSTEM_ACTION_STATES } from '@openclaude/protocol'
import { query, type QueryRunner } from '../db/queries.js'
import { parseCompatPgActionResult } from './pgReceipts.js'

const ADMISSION_SOURCES = new Set([
  'interactive_main',
  'subagent',
  'swarm_readonly',
  'delegate',
  'browser_direct',
] as const)

const ADMISSION_EXEC_MODES = new Set([
  'interactive',
  'subagent',
  'swarm_readonly',
  'delegate',
] as const)

const RISK_TIER_SET = new Set<string>(SYSTEM_ACTION_RISK_TIERS)
const STATE_SET = new Set<string>(SYSTEM_ACTION_STATES)
const EXECUTOR_SET = new Set<string>(['master', 'control', 'browser'])
const COMMAND_KIND_SET = new Set<string>(['prepare', 'apply'])

const POSITIVE_INT_STR_RE = /^[1-9][0-9]{0,18}$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type AdmissionSource =
  | 'interactive_main'
  | 'subagent'
  | 'swarm_readonly'
  | 'delegate'
  | 'browser_direct'

export type AdmissionExecMode = 'interactive' | 'subagent' | 'swarm_readonly' | 'delegate'

export interface AdmissionAuthzSnapshot {
  readonly source: AdmissionSource
  readonly execMode: AdmissionExecMode
  readonly userId: string
  readonly role: string
  readonly orgId: string | null
  readonly orgRole: string | null
  readonly sessionId: string
  readonly agentId: string
  readonly userAuthzEpoch: string
  readonly orgMembershipEpoch: string | null
  readonly orgGlobalEpoch: string | null
  readonly sessionAgentEpoch: string
  readonly maxRiskTier: 'low' | 'medium' | 'high'
}

export type LegacyTicketProofErrorCode = 'LEGACY_TICKET_UNBOUND' | 'LEGACY_TICKET_MISSING_CAPS'

export interface PgProposalCompatRow {
  readonly id: string
  readonly userId: string
  readonly sessionId: string
  readonly agentId: string
  readonly idempotencyKey: string
  readonly commandKind: 'prepare' | 'apply'
  readonly operationId: string
  readonly operationTitle: string
  readonly operationVersion: number
  readonly executor: SystemActionExecutor
  readonly riskTier: SystemActionRiskTier
  readonly state: SystemActionState
  readonly admissionSnapshot: AdmissionAuthzSnapshot | null
  readonly admissionProofError: LegacyTicketProofErrorCode | null
  readonly scopeSummary: Readonly<Record<string, unknown>> | null
  readonly requestBindingHash: string
  readonly frozenInputHash: string
  readonly previewHash: string
  readonly preview: unknown
  readonly resourceKey: string
  readonly expectedVersion: string | null
  readonly quoteHash: string | null
  readonly sealedPayloadKeyId: string | null
  readonly ownerId: string | null
  readonly leaseEpoch: string | null
  readonly executorIdentity: string | null
  readonly receipt: SystemActionResult | null
  readonly receiptMalformed: boolean
  readonly errorCode: string | null
  readonly createdAt: Date
  readonly updatedAt: Date
  readonly expiresAt: Date
  readonly terminalAt: Date | null
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isNonEmptySafeString(value: unknown, maxLen: number): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLen) return false
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 32 || code === 127) return false
  }
  return true
}

function isPositiveEpochString(value: unknown): value is string {
  return typeof value === 'string' && POSITIVE_INT_STR_RE.test(value)
}

function isAdmissionSource(value: unknown): value is AdmissionSource {
  return typeof value === 'string' && ADMISSION_SOURCES.has(value as AdmissionSource)
}

function isAdmissionExecMode(value: unknown): value is AdmissionExecMode {
  return typeof value === 'string' && ADMISSION_EXEC_MODES.has(value as AdmissionExecMode)
}

function isRiskTier(value: unknown): value is SystemActionRiskTier {
  return typeof value === 'string' && RISK_TIER_SET.has(value)
}

/**
 * Verifies an immutable admission authorization snapshot before any approval or execution path.
 * Blocks legacy tickets that lack admission provenance or bounded capability/epoch caps.
 */
export function assertProposalHasAdmissionProof(
  snapshot: unknown,
):
  | { ok: true; snapshot: AdmissionAuthzSnapshot }
  | { ok: false; code: LegacyTicketProofErrorCode } {
  if (!isPlainObject(snapshot)) {
    return { ok: false, code: 'LEGACY_TICKET_UNBOUND' }
  }

  const {
    source,
    execMode,
    userId,
    role,
    orgId,
    orgRole,
    sessionId,
    agentId,
    userAuthzEpoch,
    orgMembershipEpoch,
    orgGlobalEpoch,
    sessionAgentEpoch,
    maxRiskTier,
  } = snapshot

  if (
    !isAdmissionSource(source) ||
    !isAdmissionExecMode(execMode) ||
    !isNonEmptySafeString(userId, 128) ||
    !isNonEmptySafeString(role, 64) ||
    !isNonEmptySafeString(sessionId, 256) ||
    !isNonEmptySafeString(agentId, 128)
  ) {
    return { ok: false, code: 'LEGACY_TICKET_UNBOUND' }
  }

  const hasOrg = orgId !== null && orgId !== undefined
  if (hasOrg) {
    if (!isNonEmptySafeString(orgId, 128) || !isNonEmptySafeString(orgRole, 64)) {
      return { ok: false, code: 'LEGACY_TICKET_UNBOUND' }
    }
  } else {
    if (orgId !== null || orgRole !== null) {
      return { ok: false, code: 'LEGACY_TICKET_UNBOUND' }
    }
  }

  if (
    !isRiskTier(maxRiskTier) ||
    !isPositiveEpochString(userAuthzEpoch) ||
    !isPositiveEpochString(sessionAgentEpoch)
  ) {
    return { ok: false, code: 'LEGACY_TICKET_MISSING_CAPS' }
  }

  if (hasOrg) {
    if (!isPositiveEpochString(orgMembershipEpoch) || !isPositiveEpochString(orgGlobalEpoch)) {
      return { ok: false, code: 'LEGACY_TICKET_MISSING_CAPS' }
    }
    return {
      ok: true,
      snapshot: {
        source,
        execMode,
        userId,
        role,
        orgId: orgId as string,
        orgRole: orgRole as string,
        sessionId,
        agentId,
        userAuthzEpoch,
        orgMembershipEpoch,
        orgGlobalEpoch,
        sessionAgentEpoch,
        maxRiskTier,
      },
    }
  }

  if (orgMembershipEpoch !== null || orgGlobalEpoch !== null) {
    return { ok: false, code: 'LEGACY_TICKET_MISSING_CAPS' }
  }

  return {
    ok: true,
    snapshot: {
      source,
      execMode,
      userId,
      role,
      orgId: null,
      orgRole: null,
      sessionId,
      agentId,
      userAuthzEpoch,
      orgMembershipEpoch: null,
      orgGlobalEpoch: null,
      sessionAgentEpoch,
      maxRiskTier,
    },
  }
}

interface RawPgProposalRow {
  id: string
  user_id: string
  session_id: string
  agent_id: string
  idempotency_key: string
  command_kind: string
  operation_id: string
  operation_title: string
  operation_version: number
  executor: string
  risk_tier: string
  state: string
  admission_snapshot_json: unknown
  scope_summary_json: unknown
  request_binding_hash: string
  frozen_input_hash: string
  preview_hash: string
  preview_json: unknown
  resource_key: string
  expected_version: string | null
  quote_hash: string | null
  sealed_payload_key_id: string | null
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

const PROPOSAL_COMPAT_SELECT_COLUMNS = `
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
  preview_json,
  resource_key,
  expected_version,
  quote_hash,
  sealed_payload_key_id,
  owner_id,
  lease_epoch::text AS lease_epoch,
  executor_identity,
  receipt_json,
  error_code,
  created_at,
  updated_at,
  expires_at,
  terminal_at`

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value)
}

function mapCompatRow(row: RawPgProposalRow, expectedUserId: string): PgProposalCompatRow | null {
  if (row.user_id !== expectedUserId) return null
  if (
    !COMMAND_KIND_SET.has(row.command_kind) ||
    !EXECUTOR_SET.has(row.executor) ||
    !RISK_TIER_SET.has(row.risk_tier) ||
    !STATE_SET.has(row.state)
  ) {
    return null
  }

  const proof = assertProposalHasAdmissionProof(row.admission_snapshot_json)
  const scopeSummary = isPlainObject(row.scope_summary_json) ? row.scope_summary_json : null

  let receipt: SystemActionResult | null = null
  let receiptMalformed = false
  if (row.receipt_json !== null && row.receipt_json !== undefined) {
    const parsedReceipt = parseCompatPgActionResult(row.receipt_json)
    if (parsedReceipt) {
      receipt = parsedReceipt
    } else {
      receiptMalformed = true
    }
  }

  return {
    id: row.id,
    userId: row.user_id,
    sessionId: row.session_id,
    agentId: row.agent_id,
    idempotencyKey: row.idempotency_key,
    commandKind: row.command_kind as 'prepare' | 'apply',
    operationId: row.operation_id,
    operationTitle: row.operation_title,
    operationVersion: Number(row.operation_version),
    executor: row.executor as SystemActionExecutor,
    riskTier: row.risk_tier as SystemActionRiskTier,
    state: row.state as SystemActionState,
    admissionSnapshot: proof.ok ? proof.snapshot : null,
    admissionProofError: proof.ok ? null : proof.code,
    scopeSummary,
    requestBindingHash: row.request_binding_hash,
    frozenInputHash: row.frozen_input_hash,
    previewHash: row.preview_hash,
    preview: row.preview_json ?? null,
    resourceKey: row.resource_key,
    expectedVersion: row.expected_version ?? null,
    quoteHash: row.quote_hash ?? null,
    sealedPayloadKeyId: row.sealed_payload_key_id ?? null,
    ownerId: row.owner_id ?? null,
    leaseEpoch: row.lease_epoch ?? null,
    executorIdentity: row.executor_identity ?? null,
    receipt,
    receiptMalformed,
    errorCode: row.error_code ?? null,
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
    expiresAt: toDate(row.expires_at),
    terminalAt: row.terminal_at ? toDate(row.terminal_at) : null,
  }
}

/** Pure SELECT by `(user_id, id)`. Strictly rejects malformed IDs and never returns another user's row. */
export async function readPgProposalCompat(
  runner: QueryRunner,
  userId: string,
  proposalId: string,
): Promise<PgProposalCompatRow | null> {
  if (!POSITIVE_INT_STR_RE.test(userId) || !UUID_RE.test(proposalId)) return null
  const found = await query<RawPgProposalRow>(
    `SELECT ${PROPOSAL_COMPAT_SELECT_COLUMNS}
     FROM system_action_proposals
     WHERE user_id = $1::bigint AND id = $2::uuid`,
    [userId, proposalId],
    runner,
  )
  const row = found.rows[0]
  if (!row) return null
  return mapCompatRow(row, userId)
}

/** Pure SELECT by `(user_id, idempotency_key)`. Strictly user-isolated. */
export async function lookupPgProposalByIdempotencyKey(
  runner: QueryRunner,
  userId: string,
  idempotencyKey: string,
): Promise<PgProposalCompatRow | null> {
  if (!POSITIVE_INT_STR_RE.test(userId) || !isNonEmptySafeString(idempotencyKey, 256)) return null
  const found = await query<RawPgProposalRow>(
    `SELECT ${PROPOSAL_COMPAT_SELECT_COLUMNS}
     FROM system_action_proposals
     WHERE user_id = $1::bigint AND idempotency_key = $2`,
    [userId, idempotencyKey],
    runner,
  )
  const row = found.rows[0]
  if (!row) return null
  return mapCompatRow(row, userId)
}
