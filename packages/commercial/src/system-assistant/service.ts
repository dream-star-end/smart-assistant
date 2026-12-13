/** Composition takes an explicit master-private ledger; importing this module creates no state. */
import { createHash, randomBytes } from 'node:crypto'
import {
  systemActionRequestHash,
  type SystemActionReceiptBinding,
  type SystemActionRescueMetadata,
  type SystemActionStore,
} from '@openclaude/storage'
import type {
  SystemActionChange,
  SystemActionDetail,
  SystemActionExecutor,
  SystemActionPreview,
  SystemActionResult,
  SystemActionState,
  SystemActionSummary,
  SystemHelpLookupResult,
} from '@openclaude/protocol'
import type { BrowserConfirmationPrincipal } from '../auth/browserConfirmation.js'
import type { QueryRunner } from '../db/queries.js'
import { type SystemOperationRegistry, SystemOperationRejected, type SystemActor } from './operations.js'
import { lookupPgProposalByIdempotencyKey, type PgProposalCompatRow } from './proposalCompatReader.js'

const SAFE_LOOKUP_CODE_RE = /^[A-Z][A-Z0-9_]{1,63}$/
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{1,128}$/

export interface SystemActionsServiceOptions {
  runner?: QueryRunner
  catalogCursorSecret?: Buffer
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
    const label = cleanReceiptText(b.label, 200)
    if (!label) continue
    const matchIdx = preview.after.findIndex((a, idx) => !usedAfter.has(idx) && cleanReceiptText(a.label, 200) === label)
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
    const label = cleanReceiptText(preview.after[i]!.label, 200)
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
  readonly catalogCursorSecret: Buffer
  /** Composition persists this new process-incarnation ID for a trusted supervisor to recover after proven exit. */
  constructor(
    private readonly ledger: SystemActionStore,
    readonly registry: SystemOperationRegistry,
    readonly executorId: string,
    private readonly lookupReceipt?: (binding: SystemActionReceiptBinding) => Promise<SystemActionResult | null>,
    options?: SystemActionsServiceOptions,
  ) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(executorId)) throw new Error('Invalid executor incarnation')
    this.runner = options?.runner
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
  async prepare(actor: SystemActor, operationId: string, raw: unknown, idempotencyKey: string): Promise<SystemActionSummary> {
    await this.registry.authorizePreparation(actor, operationId, raw)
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
  async applyDirect(actor: SystemActor, operationId: string, raw: unknown, idempotencyKey: string): Promise<SystemActionSummary> {
    const { riskTier } = await this.registry.authorizePreparation(actor, operationId, raw)
    if (riskTier !== 'low') throw new SystemOperationRejected('CONFIRMATION_REQUIRED')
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
    const work = this.executeClaimForActor(actor, claim)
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
    const meta = this.ledger.getRescueMetadata(userId, id)
    this.assertActionRole(role, meta.operationId)
    return this.ledger.detail(userId, id)
  }
  /** Channel 2: minimal safe status summary; never decrypts sealed args/preview and enforces optional session isolation. */
  async result(
    userId: string,
    id: string,
    role: SystemActor['role'] = 'user',
    opts?: SystemActionResultOptions,
  ): Promise<SystemActionSummary> {
    const meta = this.ledger.getRescueMetadata(userId, id)
    if (opts?.sessionId !== undefined && meta.sessionId !== opts.sessionId) {
      throw new SystemOperationRejected('NOT_FOUND')
    }
    this.assertRescueRole(role, meta.operationId)
    const registered = this.registry.isOperationRegistered(meta.operationId)
    return summaryFromRescueMeta(meta, registered)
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
    if (this.runner) {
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
    const meta = this.ledger.getRescueMetadata(userId, id)
    this.assertRescueRole(role, meta.operationId)
    return {
      id: meta.id,
      operationId: meta.operationId,
      executor: meta.executor,
      state: meta.state,
      previewHash: meta.previewHash,
    }
  }
  /** Channel 3: First-party owner gesture only. Works for removed ops via PG positive receipt without exposing preview. */
  async reconcile(userId: string, id: string, role: SystemActor['role'] = 'user'): Promise<SystemActionSummary> {
    const meta = this.ledger.getRescueMetadata(userId, id)
    this.assertRescueRole(role, meta.operationId)
    const registered = this.registry.isOperationRegistered(meta.operationId)
    if (meta.state !== 'unknown' || !this.lookupReceipt) return summaryFromRescueMeta(meta, registered)
    const binding = this.ledger.unknownReceiptBinding(userId, id)
    if (!binding) return summaryFromRescueMeta(meta, registered)
    const receipt = await this.lookupReceipt(binding)
    if (!receipt) return await this.result(userId, id, role)
    try {
      const reconciled = this.ledger.reconcileUnknownFromReceipt(binding, receipt)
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
    const meta = this.ledger.getRescueMetadata(principal.id, id)
    this.assertActionRole(principal.role, meta.operationId)
    const nonce = this.ledger.issueChallenge(principal.id, id, boundDevice(principal, deviceId), previewHash)
    return { detail: await this.detail(principal.id, id, principal.role), nonce }
  }
  /** Channel 2: owner may deny even if the operation was subsequently removed; demoted admin remains blocked on admin.*. */
  async deny(principal: BrowserConfirmationPrincipal, id: string): Promise<SystemActionSummary> {
    const meta = this.ledger.getRescueMetadata(principal.id, id)
    this.assertRescueRole(principal.role, meta.operationId)
    const denied = this.ledger.deny(principal.id, id)
    const registered = this.registry.isOperationRegistered(meta.operationId)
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
    const meta = this.ledger.getRescueMetadata(principal.id, id)
    this.assertActionRole(principal.role, meta.operationId)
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
    const work = this.executeClaimForActor({ userId: principal.id, role: principal.role, sessionId: claim.sessionId, agentId: claim.agentId }, claim)
    this.inFlight.add(work)
    try { return await work } finally { this.inFlight.delete(work) }
  }
  private async executeClaimForActor(actor: SystemActor, claim: import('@openclaude/storage').SystemActionExecution): Promise<SystemActionSummary> {
    try {
      const rawResult = await this.registry.execute(actor, claim)
      const changes = rawResult.changes ?? extractReceiptChanges(claim.preview)
      const result: SystemActionResult = changes?.length ? { ...rawResult, changes } : rawResult
      return this.ledger.finish(claim, 'succeeded', result)
    } catch (error) {
      if (error instanceof SystemOperationRejected) return this.ledger.finish(claim, 'failed', {
        summary: error.code === 'CONFLICT' ? '状态已变化，请重新查看并确认。' : '本次操作未执行，请检查权限或稍后重试。',
        completion: 'done', code: error.code,
      })
      // No automatic retry. A business receipt/reconciliation is required before another write.
      return this.ledger.finish(claim, 'unknown', { summary: '执行结果待核对，请勿重复执行。', completion: 'accepted', code: 'RECONCILIATION_REQUIRED' })
    }
  }
}
