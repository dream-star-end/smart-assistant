/** Composition takes an explicit master-private ledger; importing this module creates no state. */
import { createHash } from 'node:crypto'
import { systemActionRequestHash, type SystemActionStore, type SystemActionReceiptBinding } from '@openclaude/storage'
import type { SystemActionChange, SystemActionDetail, SystemActionPreview, SystemActionSummary, SystemActionResult } from '@openclaude/protocol'
import type { BrowserConfirmationPrincipal } from '../auth/browserConfirmation.js'
import { type SystemOperationRegistry, SystemOperationRejected, type SystemActor } from './operations.js'

function cleanReceiptText(raw: string, max: number): string {
  return Array.from(raw, ch => {
    const n = ch.charCodeAt(0)
    return n === 127 || (n < 32 && n !== 9 && n !== 10 && n !== 13) ? ' ' : ch
  }).join('').trim().slice(0, max)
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
      changes.push({ label, after: cleanReceiptText(b.value, 500) })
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
  /** Composition persists this new process-incarnation ID for a trusted supervisor to recover after proven exit. */
  constructor(private readonly ledger: SystemActionStore, readonly registry: SystemOperationRegistry, readonly executorId: string,
    private readonly lookupReceipt?: (binding: SystemActionReceiptBinding) => Promise<SystemActionResult | null>) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(executorId)) throw new Error('Invalid executor incarnation')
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
  private assertActionRole(role: SystemActor['role'], operationId: string): void {
    if (!this.registry.isRoleAllowedForOperation(role, operationId)) {
      throw new SystemOperationRejected('FORBIDDEN')
    }
  }
  detail(userId: string, id: string, role: SystemActor['role'] = 'user'): SystemActionDetail {
    const d = this.ledger.detail(userId, id)
    this.assertActionRole(role, d.operationId)
    return d
  }
  result(userId: string, id: string, role: SystemActor['role'] = 'user'): SystemActionSummary {
    const r = this.ledger.get(userId, id)
    this.assertActionRole(role, r.operationId)
    return r
  }
  /** First-party owner gesture only. A missing receipt never permits another business execution. */
  async reconcile(userId: string, id: string, role: SystemActor['role'] = 'user'): Promise<SystemActionSummary> {
    const current = this.ledger.get(userId, id)
    this.assertActionRole(role, current.operationId)
    if (current.state !== 'unknown' || !this.lookupReceipt) return current
    const binding = this.ledger.unknownReceiptBinding(userId, id)
    if (!binding) return current
    const result = await this.lookupReceipt(binding)
    if (!result) return this.result(userId, id, role)
    try { return this.ledger.reconcileUnknownFromReceipt(binding, result) }
    catch (error) {
      const latest = this.result(userId, id, role)
      if (latest.state === 'succeeded') return latest
      throw error
    }
  }
  challenge(principal: BrowserConfirmationPrincipal, id: string, deviceId: string, previewHash: string): { detail: SystemActionDetail; nonce: string } {
    const existing = this.ledger.get(principal.id, id)
    this.assertActionRole(principal.role, existing.operationId)
    const nonce = this.ledger.issueChallenge(principal.id, id, boundDevice(principal, deviceId), previewHash)
    return { detail: this.detail(principal.id, id, principal.role), nonce }
  }
  deny(principal: BrowserConfirmationPrincipal, id: string): SystemActionSummary {
    const existing = this.ledger.get(principal.id, id)
    this.assertActionRole(principal.role, existing.operationId)
    return this.ledger.deny(principal.id, id)
  }
  /** Call only after the independent browser principal was freshly verified for this actual request. */
  async confirm(principal: BrowserConfirmationPrincipal, id: string, proof: { deviceId: string; previewHash: string; nonce: string }): Promise<SystemActionSummary | { browserGrant: string; action: SystemActionSummary }> {
    if (!this.accepting) throw new SystemOperationRejected('UNAVAILABLE')
    const existing = this.ledger.get(principal.id, id)
    this.assertActionRole(principal.role, existing.operationId)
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
