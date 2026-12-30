/** Composition takes an explicit master-private ledger; importing this module creates no state. */
import { createHash, randomBytes } from 'node:crypto'
import {
  systemActionRequestHash,
  type SystemActionRescueMetadata,
  type SystemActionStore,
} from '@openclaude/storage'
import type {
  SystemActionChange,
  SystemActionDetail,
  SystemActionExecutor,
  SystemActionPreview,
  SystemActionResult,
  SystemActionRiskTier,
  SystemActionState,
  SystemActionSummary,
  SystemHelpLookupResult,
} from '@openclaude/protocol'
import type { BrowserConfirmationPrincipal } from '../auth/browserConfirmation.js'
import { evaluateSystemPolicy, isProhibitedAgentOperation } from '../auth/policyEngine.js'
import type { QueryRunner } from '../db/queries.js'
import type { SystemHelpAdmissionSnapshot } from './helpGrant.js'
import { throwIfPolicyDecisionDenied } from './legacyWriteAdapter.js'
import {
  type SystemActionExecutionContext,
  type SystemOperationRegistry,
  SystemOperationRejected,
  type SystemActor,
} from './operations.js'
import {
  computeFrozenInputHash,
  computeRequestBindingHash,
  type ExecutorGoneRecoveryEvidence,
  type PgProposalRescueMetadata,
  type PgProposalStore,
  type SystemActionFlavor,
  UNKNOWN_P1_SLA_HOURS,
  type UnknownP1AlertEvent,
} from './pgProposalStore.js'
import {
  buildDeterministicActionResult,
  encodeBoundedPgReceiptResult,
  getPgActionReceipt,
  type PgActionReceiptBinding,
} from './pgReceipts.js'
import { lookupPgProposalByIdempotencyKey, type PgProposalCompatRow } from './proposalCompatReader.js'
import {
  assertWriteAllowedByControls,
  DEFAULT_SYSTEM_ACTION_WRITE_CONTROLS,
  isWriteBlockedByControls,
  shouldUsePgProposalAuthority,
  type SystemActionWriteControls,
} from './writeControls.js'

const SAFE_LOOKUP_CODE_RE = /^[A-Z][A-Z0-9_]{1,63}$/
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{1,128}$/

export interface SystemActionsServiceOptions {
  runner?: QueryRunner
  catalogCursorSecret?: Buffer
  pgStore?: PgProposalStore
  writeControls?: SystemActionWriteControls
  onUnknownP1Alert?: (ev: UnknownP1AlertEvent) => void
  flavor?: SystemActionFlavor
}

export interface SystemActionWriteOptions {
  admission?: SystemHelpAdmissionSnapshot | null
  tenantOrgId?: string | null
  sourceScope?: string
}

export interface SystemActionReconcileOptions {
  executorGoneEvidence?: ExecutorGoneRecoveryEvidence
}

export interface SystemActionRescueBinding {
  id: string
  operationId: string
  executor: SystemActionExecutor
  state: SystemActionState
  previewHash: string
}

export interface SystemActionResultOptions {
  sessionId?: string
}

type ResolvedProposalMeta =
  | { source: 'pg'; meta: PgProposalRescueMetadata }
  | { source: 'sqlite'; meta: SystemActionRescueMetadata }

function cleanReceiptLabel(raw: string, max: number): string {
  return Array.from(raw, ch => {
    const n = ch.charCodeAt(0)
    return n === 127 || n < 32 ? ' ' : ch
  }).join('').trim().slice(0, max)
}

function cleanReceiptText(raw: string, max: number): string {
  return Array.from(raw, ch => {
    const n = ch.charCodeAt(0)
    return n === 127 || (n < 32 && n !== 9 && n !== 10 && n !== 13) ? ' ' : ch
  }).join('').trim().slice(0, max)
}

function safeLookupCode(state: SystemActionState, candidate?: string | null): string {
  if (typeof candidate === 'string' && SAFE_LOOKUP_CODE_RE.test(candidate)) return candidate
  switch (state) {
    case 'prepared': return 'PREPARED'
    case 'approved_waiting_browser': return 'APPROVED_WAITING_BROWSER'
    case 'executing': return 'EXECUTING'
    case 'succeeded': return 'SUCCEEDED'
    case 'denied': return 'DENIED'
    case 'expired': return 'EXPIRED'
    case 'unknown': return 'RECONCILIATION_REQUIRED'
    case 'failed': return 'FAILED'
  }
}

function redactRemovedOperationResult(
  state: SystemActionState,
  result: SystemActionResult | null,
): SystemActionResult | null {
  if (!result) return null
  const safeCode = result.code !== undefined && SAFE_LOOKUP_CODE_RE.test(result.code) ? result.code : undefined
  if (state === 'succeeded') {
    return {
      summary: '历史操作已执行成功（操作已下架，敏感详情已隐藏）。',
      completion: result.completion,
      ...(safeCode !== undefined ? { code: safeCode } : {}),
    }
  }
  return {
    summary: state === 'unknown'
      ? '执行结果待核对，请勿重复执行。'
      : '历史操作未完成（操作已下架，敏感详情已隐藏）。',
    completion: result.completion,
    ...(safeCode !== undefined ? { code: safeCode } : {}),
  }
}

function summaryFromRescueMeta(meta: SystemActionRescueMetadata, registered: boolean): SystemActionSummary {
  return {
    id: meta.id,
    operationId: meta.operationId,
    title: meta.title,
    state: meta.state,
    executor: meta.executor,
    createdAt: meta.createdAt,
    expiresAt: meta.expiresAt,
    updatedAt: meta.updatedAt,
    result: registered ? meta.result : redactRemovedOperationResult(meta.state, meta.result),
  }
}

function isMissingPgProposalTableError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const pgCode = (error as { code?: unknown }).code
  if (pgCode === '42P01' || pgCode === '42703') return true
  if (error instanceof Error && /system_action_proposals|does not exist/i.test(error.message)) return true
  return false
}

/** Derive compact, redacted before/after receipt rows from a server-generated preview. */
export function extractReceiptChanges(preview: SystemActionPreview | null | undefined): SystemActionChange[] | undefined {
  if (!preview) return undefined
  const changes: SystemActionChange[] = []
  const usedAfter = new Set<number>()
  for (const b of preview.before) {
    if (changes.length >= 16) break
    const label = cleanReceiptLabel(b.label, 200)
    if (!label) continue
    const matchIdx = preview.after.findIndex((a, idx) => !usedAfter.has(idx) && cleanReceiptLabel(a.label, 200) === label)
    if (matchIdx >= 0) {
      usedAfter.add(matchIdx)
      const beforeVal = cleanReceiptText(b.value, 500)
      const afterVal = cleanReceiptText(preview.after[matchIdx]!.value, 500)
      changes.push(beforeVal && beforeVal !== afterVal
        ? { label, before: beforeVal, after: afterVal }
        : { label, after: afterVal })
    } else {
      changes.push({ label, before: cleanReceiptText(b.value, 500), after: '' })
    }
  }
  for (let i = 0; i < preview.after.length; i++) {
    if (changes.length >= 16) break
    if (usedAfter.has(i)) continue
    const label = cleanReceiptLabel(preview.after[i]!.label, 200)
    if (!label) continue
    changes.push({ label, after: cleanReceiptText(preview.after[i]!.value, 500) })
  }
  return changes.length > 0 ? changes : undefined
}
function boundDevice(principal: BrowserConfirmationPrincipal, deviceId: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(deviceId)) throw new SystemOperationRejected('INVALID_INPUT')
  return createHash('sha256').update(JSON.stringify([principal.id, principal.refreshFamilyId, principal.accessJti, deviceId])).digest('hex')
}
export class SystemActionsService {
  private accepting = true
  private readonly inFlight = new Set<Promise<SystemActionSummary>>()
  private readonly runner?: QueryRunner
  private readonly pgStore?: PgProposalStore
  private readonly writeControls: SystemActionWriteControls
  private readonly onUnknownP1Alert?: (ev: UnknownP1AlertEvent) => void
  private readonly flavor: SystemActionFlavor
  readonly catalogCursorSecret: Buffer
  /** Composition persists this new process-incarnation ID for a trusted supervisor to recover after proven exit. */
  constructor(
    private readonly ledger: SystemActionStore,
    readonly registry: SystemOperationRegistry,
    readonly executorId: string,
    private readonly lookupReceipt?: (binding: PgActionReceiptBinding) => Promise<SystemActionResult | null>,
    options?: SystemActionsServiceOptions,
  ) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(executorId)) throw new Error('Invalid executor incarnation')
    this.runner = options?.runner
    this.pgStore = options?.pgStore
    this.writeControls = options?.writeControls ?? DEFAULT_SYSTEM_ACTION_WRITE_CONTROLS
    this.onUnknownP1Alert = options?.onUnknownP1Alert
    this.flavor = options?.flavor ?? options?.pgStore?.flavor ?? 'dogfood'
    if (options?.catalogCursorSecret !== undefined) {
      if (!Buffer.isBuffer(options.catalogCursorSecret) || options.catalogCursorSecret.length < 16) {
        throw new Error('Invalid catalog cursor secret')
      }
      this.catalogCursorSecret = Buffer.from(options.catalogCursorSecret)
    } else {
      this.catalogCursorSecret = randomBytes(32)
    }
  }
  async drain(): Promise<void> {
    this.accepting = false
    await Promise.allSettled([...this.inFlight])
  }
  private assertWriteAllowed(operationId: string): void {
    if (isProhibitedAgentOperation(operationId)) {
      throw new SystemOperationRejected('FORBIDDEN')
    }
    const descriptor = this.registry.getOperationDescriptor(operationId)
    assertWriteAllowedByControls(this.writeControls, operationId, descriptor?.topic)
  }
  private assertWritePolicy(
    actor: SystemActor,
    operationId: string,
    commandKind: 'prepare' | 'apply',
    riskTier?: SystemActionRiskTier,
    admission?: SystemHelpAdmissionSnapshot | null,
  ): void {
    if (isProhibitedAgentOperation(operationId)) {
      throw new SystemOperationRejected('FORBIDDEN')
    }
    const descriptor = this.registry.getOperationDescriptor(operationId)
    assertWriteAllowedByControls(this.writeControls, operationId, descriptor?.topic)
    if (descriptor && descriptor.effect !== 'write') return
    const blocked = isWriteBlockedByControls(this.writeControls, operationId, descriptor?.topic).blocked
    const decision = evaluateSystemPolicy({
      channel: 'normal',
      subject: {
        userId: actor.userId,
        role: actor.role,
        userStatus: 'active',
        ...(admission ? { admission } : {}),
      },
      environment: {
        flavor: this.flavor,
        serviceEnabled: true,
        entrySurface: 'agent_system_help',
        writeCircuitBreakerOpen: blocked,
      },
      operation: {
        id: operationId,
        effect: 'write',
        registered: this.registry.isOperationRegistered(operationId),
        ...(riskTier !== undefined
          ? { riskTier }
          : descriptor?.riskTier !== undefined
            ? { riskTier: descriptor.riskTier }
            : {}),
        ...(descriptor?.minProtocolVersion !== undefined
          ? { minProtocolVersion: descriptor.minProtocolVersion }
          : {}),
        ...(operationId.startsWith('admin.') ? { domain: 'admin' } : {}),
      },
      commandKind,
      ...(descriptor?.minProtocolVersion === 2 ? { clientProtocolVersion: 2 } : {}),
    })
    throwIfPolicyDecisionDenied(decision)
  }
  private async resolveProposalMeta(userId: string, id: string): Promise<ResolvedProposalMeta> {
    if (this.pgStore) {
      const pgMeta = await this.pgStore.getRescueMetadata(userId, id)
      if (pgMeta) return { source: 'pg', meta: pgMeta }
    }
    return { source: 'sqlite', meta: this.ledger.getRescueMetadata(userId, id) }
  }
  private async awaitSettledPgSummary(
    userId: string,
    summary: SystemActionSummary,
    maxWaitMs = 3000,
  ): Promise<SystemActionSummary> {
    if (!this.pgStore || summary.state !== 'executing') return summary
    let latest = summary
    const deadline = Date.now() + maxWaitMs
    let delayMs = 10
    while (this.accepting && latest.state === 'executing' && Date.now() < deadline) {
      await new Promise<void>(resolve => setTimeout(resolve, delayMs))
      if (!this.accepting) break
      const refreshed = await this.pgStore.get(userId, latest.id)
      if (!refreshed) break
      latest = refreshed
      if (latest.state !== 'executing') break
      delayMs = Math.min(delayMs * 2, 100)
    }
    return latest
  }
  private emitUnknownP1Alert(input: {
    proposalId: string
    userId: string
    operationId: string
    resourceKey: string
    idempotencyKey: string
    evidence: ExecutorGoneRecoveryEvidence | null
  }): void {
    if (!this.onUnknownP1Alert) return
    const { evidence } = input
    const reason = !evidence
      ? 'missing_recovery_evidence'
      : evidence.executorObservation !== 'gone'
        ? `executor_observation_${evidence.executorObservation}`
        : !evidence.txProvenUncommitted
          ? 'tx_not_proven_uncommitted'
          : !evidence.leaseFenced
            ? 'lease_not_fenced'
            : !evidence.recoveryActorId || !evidence.reason
              ? 'invalid_recovery_evidence'
              : 'positive_receipt_present'
    try {
      this.onUnknownP1Alert({
        severity: 'P1',
        flavor: this.flavor,
        slaHours: UNKNOWN_P1_SLA_HOURS[this.flavor],
        proposalId: input.proposalId,
        userId: input.userId,
        operationId: input.operationId,
        resourceKey: input.resourceKey,
        idempotencyKey: input.idempotencyKey,
        reason,
        executorObservation: evidence?.executorObservation ?? 'unprovided',
        txProvenUncommitted: evidence?.txProvenUncommitted === true,
        leaseFenced: evidence?.leaseFenced === true,
        triggeredAt: Date.now(),
      })
    } catch {
      // Advisory alert callback must never mask retained unknown state
    }
  }
  async prepare(
    actor: SystemActor,
    operationId: string,
    raw: unknown,
    idempotencyKey: string,
    opts?: SystemActionWriteOptions,
  ): Promise<SystemActionSummary> {
    this.assertWritePolicy(actor, operationId, 'prepare', undefined, opts?.admission ?? null)
    await this.registry.authorizePreparation(actor, operationId, raw)
    if (shouldUsePgProposalAuthority(this.writeControls, operationId)) {
      if (!this.pgStore) throw new SystemOperationRejected('UNAVAILABLE')
      const descriptor = this.registry.getOperationDescriptor(operationId)
      if (!descriptor) throw new SystemOperationRejected('FORBIDDEN')
      const admission = opts?.admission ?? null
      const tenantOrgId =
        opts?.tenantOrgId !== undefined ? opts.tenantOrgId : (admission?.orgScopeCap?.orgId ?? null)
      const sourceScope = opts?.sourceScope ?? admission?.source ?? 'legacy_v1'
      const requestBindingHash = computeRequestBindingHash({
        sourceScope,
        sessionId: actor.sessionId,
        agentId: actor.agentId,
        commandKind: 'prepare',
        operationId,
        operationVersion: descriptor.version,
        tenantOrgId,
        canonicalRawArgs: raw,
      })
      const replay = await this.pgStore.replayPrepared(actor.userId, idempotencyKey, requestBindingHash)
      if (replay) return replay
      const { operation, prepared, riskTier } = await this.registry.prepare(actor, operationId, raw)
      const frozenInputHash = computeFrozenInputHash({
        operationId,
        operationVersion: operation.version,
        resourceKey: prepared.resourceKey,
        operationTitle: operation.title,
        executor: operation.executor,
        args: prepared.args,
        preview: prepared.preview,
        expectedVersion: prepared.expectedVersion ?? null,
        quoteHash: prepared.quoteHash ?? null,
        sessionId: actor.sessionId,
        agentId: actor.agentId,
        admissionSnapshot: admission,
      })
      return this.pgStore.prepare({
        userId: actor.userId,
        sessionId: actor.sessionId,
        agentId: actor.agentId,
        idempotencyKey,
        commandKind: 'prepare',
        operationId,
        operationTitle: operation.title,
        operationVersion: operation.version,
        executor: operation.executor,
        riskTier,
        resourceKey: prepared.resourceKey,
        requestBindingHash,
        frozenInputHash,
        args: prepared.args,
        preview: prepared.preview,
        admissionSnapshot: admission,
        tenantOrgId,
        expectedVersion: prepared.expectedVersion ?? null,
        quoteHash: prepared.quoteHash ?? null,
      })
    }
    const requestHash = systemActionRequestHash({ sessionId: actor.sessionId, agentId: actor.agentId, operationId, args: raw })
    const replay = this.ledger.replayPrepared(actor.userId, idempotencyKey, requestHash)
    if (replay) return replay
    const { operation, prepared } = await this.registry.prepare(actor, operationId, raw)
    return this.ledger.prepare({ userId: actor.userId, sessionId: actor.sessionId, agentId: actor.agentId,
      operationId, operationTitle: operation.title, operationVersion: operation.version, executor: operation.executor,
      idempotencyKey, requestHash, args: prepared.args, resourceKey: prepared.resourceKey, preview: prepared.preview,
      expectedVersion: prepared.expectedVersion, quoteHash: prepared.quoteHash })
  }
  /** Direct execution for server-evaluated low-risk operations only. Medium/high fail closed with CONFIRMATION_REQUIRED. */
  async applyDirect(
    actor: SystemActor,
    operationId: string,
    raw: unknown,
    idempotencyKey: string,
    opts?: SystemActionWriteOptions,
  ): Promise<SystemActionSummary> {
    this.assertWriteAllowed(operationId)
    const { riskTier } = await this.registry.authorizePreparation(actor, operationId, raw)
    this.assertWritePolicy(actor, operationId, 'apply', riskTier, opts?.admission ?? null)
    if (riskTier !== 'low') throw new SystemOperationRejected('CONFIRMATION_REQUIRED')
    if (shouldUsePgProposalAuthority(this.writeControls, operationId)) {
      if (!this.pgStore) throw new SystemOperationRejected('UNAVAILABLE')
      const descriptor = this.registry.getOperationDescriptor(operationId)
      if (!descriptor) throw new SystemOperationRejected('FORBIDDEN')
      const admission = opts?.admission ?? null
      const tenantOrgId =
        opts?.tenantOrgId !== undefined ? opts.tenantOrgId : (admission?.orgScopeCap?.orgId ?? null)
      const sourceScope = opts?.sourceScope ?? admission?.source ?? 'legacy_v1'
      const requestBindingHash = computeRequestBindingHash({
        sourceScope,
        sessionId: actor.sessionId,
        agentId: actor.agentId,
        commandKind: 'apply',
        operationId,
        operationVersion: descriptor.version,
        tenantOrgId,
        canonicalRawArgs: raw,
      })
      const replay = await this.pgStore.replayPrepared(actor.userId, idempotencyKey, requestBindingHash)
      if (replay) return this.awaitSettledPgSummary(actor.userId, replay)
      if (!this.accepting) throw new SystemOperationRejected('UNAVAILABLE')
      const { operation, prepared, riskTier: effectiveTier } = await this.registry.prepare(actor, operationId, raw)
      if (effectiveTier !== 'low' || prepared.preview.destructive || operation.executor !== 'master') {
        throw new SystemOperationRejected('CONFIRMATION_REQUIRED')
      }
      const frozenInputHash = computeFrozenInputHash({
        operationId,
        operationVersion: operation.version,
        resourceKey: prepared.resourceKey,
        operationTitle: operation.title,
        executor: operation.executor,
        args: prepared.args,
        preview: prepared.preview,
        expectedVersion: prepared.expectedVersion ?? null,
        quoteHash: prepared.quoteHash ?? null,
        sessionId: actor.sessionId,
        agentId: actor.agentId,
        admissionSnapshot: admission,
      })
      const claim = await this.pgStore.beginDirect({
        userId: actor.userId,
        sessionId: actor.sessionId,
        agentId: actor.agentId,
        idempotencyKey,
        commandKind: 'apply',
        operationId,
        operationTitle: operation.title,
        operationVersion: operation.version,
        executor: operation.executor,
        riskTier: effectiveTier,
        resourceKey: prepared.resourceKey,
        requestBindingHash,
        frozenInputHash,
        args: prepared.args,
        preview: prepared.preview,
        admissionSnapshot: admission,
        tenantOrgId,
        expectedVersion: prepared.expectedVersion ?? null,
        quoteHash: prepared.quoteHash ?? null,
      }, this.executorId)
      if ('replayed' in claim) return this.awaitSettledPgSummary(actor.userId, claim.replayed)
      const work = this.executeClaimForActor(actor, claim)
      this.inFlight.add(work)
      try { return await work } finally { this.inFlight.delete(work) }
    }
    const requestHash = systemActionRequestHash({ sessionId: actor.sessionId, agentId: actor.agentId, operationId, args: raw })
    const replay = this.ledger.replayPrepared(actor.userId, idempotencyKey, requestHash)
    if (replay) return replay
    if (!this.accepting) throw new SystemOperationRejected('UNAVAILABLE')
    const { operation, prepared, riskTier: effectiveTier } = await this.registry.prepare(actor, operationId, raw)
    if (effectiveTier !== 'low' || prepared.preview.destructive || operation.executor !== 'master') {
      throw new SystemOperationRejected('CONFIRMATION_REQUIRED')
    }
    const claim = this.ledger.beginDirect({ userId: actor.userId, sessionId: actor.sessionId, agentId: actor.agentId,
      operationId, operationTitle: operation.title, operationVersion: operation.version, executor: operation.executor,
      idempotencyKey, requestHash, args: prepared.args, resourceKey: prepared.resourceKey, preview: prepared.preview,
      expectedVersion: prepared.expectedVersion, quoteHash: prepared.quoteHash }, this.executorId)
    if ('replayed' in claim) return claim.replayed
    const work = this.executeClaimForActor(actor, { ...claim, proposalSource: 'sqlite' })
    this.inFlight.add(work)
    try { return await work } finally { this.inFlight.delete(work) }
  }
  /** Channel 1: strict fail-closed role & active-registration check for detail/challenge/confirm. */
  private assertActionRole(role: SystemActor['role'], operationId: string): void {
    if (!this.registry.isRoleAllowedForOperation(role, operationId)) {
      throw new SystemOperationRejected('FORBIDDEN')
    }
  }
  /** Channel 2/3: rescue authorization for result/lookup-by-key/deny/rescueBinding/reconcile. */
  private assertRescueRole(role: SystemActor['role'], operationId: string): void {
    if (!this.registry.isRoleAllowedForRescue(role, operationId)) {
      throw new SystemOperationRejected('FORBIDDEN')
    }
  }
  /** Channel 1: fail-closed on unknown/removed operations; never decrypts or returns preview when rejected. */
  async detail(userId: string, id: string, role: SystemActor['role'] = 'user'): Promise<SystemActionDetail> {
    const resolved = await this.resolveProposalMeta(userId, id)
    this.assertActionRole(role, resolved.meta.operationId)
    const detail = resolved.source === 'pg'
      ? await this.pgStore!.detail(userId, id)
      : this.ledger.detail(userId, id)
    if (!detail) throw new SystemOperationRejected('NOT_FOUND')
    // All signed-in owners share the same reply contract. Expose routing only
    // on a confirmable detail, never on the model-readable result or reference.
    if (detail.state === 'prepared' && detail.executor === 'master' && detail.preview) {
      return { ...detail, replySessionId: resolved.meta.sessionId, replyAgentId: resolved.meta.agentId }
    }
    return detail
  }
  /** Channel 2: minimal safe status summary; never decrypts sealed args/preview and enforces optional session isolation. */
  async result(
    userId: string,
    id: string,
    role: SystemActor['role'] = 'user',
    opts?: SystemActionResultOptions,
  ): Promise<SystemActionSummary> {
    const resolved = await this.resolveProposalMeta(userId, id)
    if (opts?.sessionId !== undefined && resolved.meta.sessionId !== opts.sessionId) {
      throw new SystemOperationRejected('NOT_FOUND')
    }
    this.assertRescueRole(role, resolved.meta.operationId)
    const registered = this.registry.isOperationRegistered(resolved.meta.operationId)
    return summaryFromRescueMeta(resolved.meta, registered)
  }
  /** Channel 2: read-only business-key lookup; cross-user, cross-session, or forbidden admin.* returns indistinguishable NOT_FOUND. */
  async lookupByKey(
    actor: Pick<SystemActor, 'userId' | 'role' | 'sessionId'>,
    idempotencyKey: string,
  ): Promise<SystemHelpLookupResult> {
    if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY_RE.test(idempotencyKey)) {
      throw new SystemOperationRejected('INVALID_INPUT')
    }
    if (!actor.sessionId) return { found: false, safeCode: 'NOT_FOUND' }
    if (this.pgStore) {
      const pgHit = await this.pgStore.lookupByIdempotencyKey(actor.userId, actor.sessionId, idempotencyKey)
      if (pgHit) {
        if (
          pgHit.sessionId !== actor.sessionId ||
          !this.registry.isRoleAllowedForRescue(actor.role, pgHit.operationId)
        ) {
          return { found: false, safeCode: 'NOT_FOUND' }
        }
        return {
          found: true,
          proposalId: pgHit.proposalId,
          state: pgHit.state,
          safeCode: safeLookupCode(pgHit.state, pgHit.safeCode),
          updatedAt: pgHit.updatedAt,
        }
      }
    } else if (this.runner) {
      let pgRow: PgProposalCompatRow | null = null
      try {
        pgRow = await lookupPgProposalByIdempotencyKey(this.runner, actor.userId, idempotencyKey)
      } catch (error) {
        if (!isMissingPgProposalTableError(error)) {
          throw new SystemOperationRejected('UNAVAILABLE')
        }
      }
      if (pgRow) {
        if (
          pgRow.sessionId !== actor.sessionId ||
          !this.registry.isRoleAllowedForRescue(actor.role, pgRow.operationId)
        ) {
          return { found: false, safeCode: 'NOT_FOUND' }
        }
        const effectiveState: SystemActionState =
          (pgRow.state === 'prepared' || pgRow.state === 'approved_waiting_browser') &&
          pgRow.expiresAt.getTime() <= Date.now()
            ? 'expired'
            : pgRow.state
        const rawCode = effectiveState === 'expired' ? 'EXPIRED' : (pgRow.errorCode ?? pgRow.receipt?.code)
        return {
          found: true,
          proposalId: pgRow.id,
          state: effectiveState,
          safeCode: safeLookupCode(effectiveState, rawCode),
          updatedAt: pgRow.updatedAt.getTime(),
        }
      }
    }
    const sqliteHit = this.ledger.lookupByIdempotencyKey(actor.userId, actor.sessionId, idempotencyKey)
    if (
      !sqliteHit ||
      sqliteHit.sessionId !== actor.sessionId ||
      !this.registry.isRoleAllowedForRescue(actor.role, sqliteHit.operationId)
    ) {
      return { found: false, safeCode: 'NOT_FOUND' }
    }
    return {
      found: true,
      proposalId: sqliteHit.proposalId,
      state: sqliteHit.state,
      safeCode: safeLookupCode(sqliteHit.state, sqliteHit.safeCode),
      updatedAt: sqliteHit.updatedAt,
    }
  }
  /** Channel 2/3: controlled non-sensitive binding metadata for native deny/reconcile without decrypting sealed preview. */
  async rescueBinding(userId: string, id: string, role: SystemActor['role'] = 'user'): Promise<SystemActionRescueBinding> {
    const resolved = await this.resolveProposalMeta(userId, id)
    this.assertRescueRole(role, resolved.meta.operationId)
    return {
      id: resolved.meta.id,
      operationId: resolved.meta.operationId,
      executor: resolved.meta.executor,
      state: resolved.meta.state,
      previewHash: resolved.meta.previewHash,
    }
  }
  /** Channel 3: First-party owner gesture only. Works for removed ops via PG positive receipt without exposing preview. */
  async reconcile(
    userId: string,
    id: string,
    role: SystemActor['role'] = 'user',
    opts?: SystemActionReconcileOptions,
  ): Promise<SystemActionSummary> {
    const resolved = await this.resolveProposalMeta(userId, id)
    this.assertRescueRole(role, resolved.meta.operationId)
    const registered = this.registry.isOperationRegistered(resolved.meta.operationId)
    if (resolved.meta.state !== 'unknown') return summaryFromRescueMeta(resolved.meta, registered)
    if (resolved.source === 'pg') {
      const pgMeta = resolved.meta
      const binding = await this.pgStore!.unknownReceiptBinding(userId, id)
      if (!binding) return summaryFromRescueMeta(pgMeta, registered)
      const pgBinding: PgActionReceiptBinding = {
        ...binding,
        requestBindingHash: binding.requestHash ?? pgMeta.requestBindingHash,
        frozenInputHash: binding.inputHash ?? pgMeta.frozenInputHash,
      }
      const receipt = this.lookupReceipt
        ? await this.lookupReceipt(pgBinding)
        : this.runner
          ? await getPgActionReceipt(pgBinding, this.runner)
          : null
      if (receipt) {
        try {
          const enrichedReceipt = registered
            ? this.attachOperationRefreshCategories(resolved.meta.operationId, receipt)
            : receipt
          const reconciled = await this.pgStore!.reconcileUnknownFromReceipt(binding, enrichedReceipt)
          return registered
            ? reconciled
            : { ...reconciled, result: redactRemovedOperationResult(reconciled.state, reconciled.result) }
        } catch (error) {
          const latest = await this.result(userId, id, role)
          if (latest.state === 'succeeded') return latest
          throw error
        }
      }
      const evidence = opts?.executorGoneEvidence ?? null
      const closed = await this.pgStore!.closeUnknownAsUncommitted(userId, id, evidence)
      if (closed.state === 'unknown') {
        this.emitUnknownP1Alert({
          proposalId: pgMeta.id,
          userId: pgMeta.userId,
          operationId: pgMeta.operationId,
          resourceKey: pgMeta.resourceKey,
          idempotencyKey: pgMeta.idempotencyKey,
          evidence,
        })
      }
      return registered
        ? closed
        : { ...closed, result: redactRemovedOperationResult(closed.state, closed.result) }
    }
    if (!this.lookupReceipt) {
      this.emitUnknownP1Alert({
        proposalId: resolved.meta.id,
        userId: resolved.meta.userId,
        operationId: resolved.meta.operationId,
        resourceKey: resolved.meta.operationId,
        idempotencyKey: resolved.meta.id,
        evidence: opts?.executorGoneEvidence ?? null,
      })
      return summaryFromRescueMeta(resolved.meta, registered)
    }
    const binding = this.ledger.unknownReceiptBinding(userId, id)
    if (!binding) return summaryFromRescueMeta(resolved.meta, registered)
    const receipt = await this.lookupReceipt(binding)
    if (!receipt) {
      this.emitUnknownP1Alert({
        proposalId: resolved.meta.id,
        userId: resolved.meta.userId,
        operationId: resolved.meta.operationId,
        resourceKey: resolved.meta.operationId,
        idempotencyKey: resolved.meta.id,
        evidence: opts?.executorGoneEvidence ?? null,
      })
      return await this.result(userId, id, role)
    }
    try {
      const enrichedReceipt = registered
        ? this.attachOperationRefreshCategories(resolved.meta.operationId, receipt)
        : receipt
      const reconciled = this.ledger.reconcileUnknownFromReceipt(binding, enrichedReceipt)
      return registered
        ? reconciled
        : { ...reconciled, result: redactRemovedOperationResult(reconciled.state, reconciled.result) }
    } catch (error) {
      const latest = await this.result(userId, id, role)
      if (latest.state === 'succeeded') return latest
      throw error
    }
  }
  /** Channel 1: strict active-operation check before issuing confirmation challenge. */
  async challenge(
    principal: BrowserConfirmationPrincipal,
    id: string,
    deviceId: string,
    previewHash: string,
  ): Promise<{ detail: SystemActionDetail; nonce: string }> {
    const resolved = await this.resolveProposalMeta(principal.id, id)
    this.assertActionRole(principal.role, resolved.meta.operationId)
    this.assertWriteAllowed(resolved.meta.operationId)
    if (resolved.source === 'pg') {
      const nonce = await this.pgStore!.issueChallenge(principal.id, id, boundDevice(principal, deviceId), previewHash)
      return { detail: await this.detail(principal.id, id, principal.role), nonce }
    }
    if (
      shouldUsePgProposalAuthority(this.writeControls, resolved.meta.operationId) &&
      (resolved.meta.state === 'prepared' || resolved.meta.state === 'approved_waiting_browser')
    ) {
      throw new SystemOperationRejected('LEGACY_TICKET_UNBOUND')
    }
    const nonce = this.ledger.issueChallenge(principal.id, id, boundDevice(principal, deviceId), previewHash)
    return { detail: await this.detail(principal.id, id, principal.role), nonce }
  }
  /** Channel 2: owner may deny even if the operation was subsequently removed; demoted admin remains blocked on admin.*. */
  async deny(principal: BrowserConfirmationPrincipal, id: string): Promise<SystemActionSummary> {
    const resolved = await this.resolveProposalMeta(principal.id, id)
    this.assertRescueRole(principal.role, resolved.meta.operationId)
    const denied = resolved.source === 'pg'
      ? await this.pgStore!.deny(principal.id, id)
      : this.ledger.deny(principal.id, id)
    const registered = this.registry.isOperationRegistered(resolved.meta.operationId)
    return registered
      ? denied
      : { ...denied, result: redactRemovedOperationResult(denied.state, denied.result) }
  }
  /** Channel 1: Call only after the independent browser principal was freshly verified for this actual request. */
  async confirm(
    principal: BrowserConfirmationPrincipal,
    id: string,
    proof: { deviceId: string; previewHash: string; nonce: string },
  ): Promise<SystemActionSummary | { browserGrant: string; action: SystemActionSummary }> {
    if (!this.accepting) throw new SystemOperationRejected('UNAVAILABLE')
    const resolved = await this.resolveProposalMeta(principal.id, id)
    this.assertActionRole(principal.role, resolved.meta.operationId)
    this.assertWriteAllowed(resolved.meta.operationId)
    if (resolved.source === 'pg') {
      let claim: Awaited<ReturnType<PgProposalStore['confirm']>>
      try {
        claim = await this.pgStore!.confirm(
          principal.id,
          id,
          { ...proof, deviceId: boundDevice(principal, proof.deviceId) },
          this.executorId,
        )
      } catch (error) {
        if (error instanceof SystemOperationRejected && error.code === 'LEGACY_TICKET_UNBOUND') {
          throw error
        }
        const current = await this.pgStore!.get(principal.id, id)
        if (current && !['prepared', 'approved_waiting_browser'].includes(current.state)) return current
        throw error
      }
      if ('browserGrant' in claim) return claim
      const work = this.executeClaimForActor(
        { userId: principal.id, role: principal.role, sessionId: claim.sessionId, agentId: claim.agentId },
        claim,
      )
      this.inFlight.add(work)
      try { return await work } finally { this.inFlight.delete(work) }
    }
    if (
      shouldUsePgProposalAuthority(this.writeControls, resolved.meta.operationId) &&
      (resolved.meta.state === 'prepared' || resolved.meta.state === 'approved_waiting_browser')
    ) {
      throw new SystemOperationRejected('LEGACY_TICKET_UNBOUND')
    }
    let claim: ReturnType<SystemActionStore['confirm']>
    try {
      claim = this.ledger.confirm(principal.id, id, { ...proof, deviceId: boundDevice(principal, proof.deviceId) }, this.executorId)
    } catch (error) {
      const current = this.ledger.get(principal.id, id)
      // Only the redacted owner-readable receipt is replayed. Never reconstruct a browser grant.
      if (!['prepared', 'approved_waiting_browser'].includes(current.state)) return current
      throw error
    }
    // A grant is approval only. The future browser-claim endpoint must recheck registry/ACL
    // and frozen version before releasing arguments; it cannot execute from this grant alone.
    if ('browserGrant' in claim) return claim
    const work = this.executeClaimForActor(
      { userId: principal.id, role: principal.role, sessionId: claim.sessionId, agentId: claim.agentId },
      { ...claim, proposalSource: 'sqlite' },
    )
    this.inFlight.add(work)
    try { return await work } finally { this.inFlight.delete(work) }
  }
  private finishClaim(
    claim: SystemActionExecutionContext,
    state: 'succeeded' | 'failed' | 'unknown',
    result: SystemActionResult,
  ): Promise<SystemActionSummary> | SystemActionSummary {
    if (claim.proposalSource === 'pg' && this.pgStore) {
      return this.pgStore.finish(claim, state, result)
    }
    return this.ledger.finish(claim, state, result)
  }
  private attachOperationRefreshCategories(
    operationId: string,
    rawResult: SystemActionResult,
  ): SystemActionResult {
    if (rawResult.refreshCategories !== undefined) return rawResult
    const categories = this.registry.getOperationUiRefresh(operationId)
    if (!categories || categories.length === 0) return rawResult
    return { ...rawResult, refreshCategories: [...categories] }
  }
  private async executeClaimForActor(
    actor: SystemActor,
    claim: SystemActionExecutionContext,
  ): Promise<SystemActionSummary> {
    let result: SystemActionResult
    try {
      const rawResult = await this.registry.execute(actor, claim)
      const withRefresh = this.attachOperationRefreshCategories(claim.operationId, rawResult)
      result = encodeBoundedPgReceiptResult(
        buildDeterministicActionResult(withRefresh, claim.preview),
      ).result
    } catch (error) {
      if (error instanceof SystemOperationRejected) {
        return await this.finishClaim(claim, 'failed', {
          summary:
            error.code === 'CONFLICT'
              ? '状态已变化，请重新查看并确认。'
              : error.code === 'AUTHORIZATION_REVOKED' ||
                  error.code === 'EPOCH_MISMATCH' ||
                  error.code === 'SCOPE_INVALIDATED'
                ? '当前权限或会话状态已变化，本次操作未执行。'
                : '本次操作未执行，请检查权限或稍后重试。',
          completion: 'done',
          code: error.code,
        })
      }
      // No automatic retry. A business receipt/reconciliation is required before another write.
      return await this.finishClaim(claim, 'unknown', {
        summary: '执行结果待核对，请勿重复执行。',
        completion: 'accepted',
        code: 'RECONCILIATION_REQUIRED',
      })
    }
    return await this.finishClaim(claim, 'succeeded', result)
  }
}
