/**
 * OCV5-1149 P1-1a — Shared Inference Pool Turn Runner & Base Driver Lifecycle Core.
 *
 * Unifies `seq` assignment, `evidenceLog` recording, `CreditBudgetGuard` metering,
 * `preDispatchBuffer` fence, normalized event emission, `TurnReceiptV5` construction,
 * durable settlement lifecycle, and consumer async-iterable bridging across
 * `LocalPoolDriver` and `RemotePoolV5Driver`.
 */
import { remoteCanonicalSha256 } from '@openclaude/protocol'
import {
  type DriverCapabilityManifest,
  type InferenceEngineFamily,
  type InferencePoolDriver,
  type InferencePoolKind,
  type InferenceServiceTier,
  type LogicalModelCapability,
  type NormalizedInferenceEvent,
  type NormalizedUsageCounters,
  type RequiredTurnCapabilities,
  type TurnReceiptV5,
  type UnifiedTurnRequest,
  validateDriverCapabilityManifest,
} from '@openclaude/protocol/inference-pool'
import {
  DurableSettlementCoordinator,
  type DriverTerminalStatus,
  type LookupAuthoritativeSettlementFn,
  type PendingSettlementOutbox,
  type PendingSettlementRecord,
  type PendingSettlementRecoveryReport,
  type TurnSettlementInfo,
} from './durableSettlementStore.js'
import {
  type AbandonResult,
  CreditBudgetGuard,
  type CreditEstimatorFn,
  DEFAULT_UNIFIED_USAGE_SEMANTICS,
  type DriverAdmission,
  type DriverTurnRequest,
  InferencePoolDriverError,
  type StopLaneResult,
  ZERO_USAGE_COUNTERS,
  buildValidatedTurnReceiptV5,
  isSha256Hex,
  mergeUsageCountersMax,
  safeNonNegativeInt,
  sanitizeIdentifier,
  sanitizeModelId,
} from './poolDriverPrimitives.js'

export interface PoolAdmissionRecordBase {
  readonly admissionId: string
  readonly operationId: string
  readonly laneGeneration: number
  readonly leaseId: string
  readonly request: UnifiedTurnRequest
  readonly originalRequest: DriverTurnRequest
  readonly requiredCapabilities: RequiredTurnCapabilities
  readonly matchedModel: LogicalModelCapability
  dispatched: boolean
  abandoning: boolean
  abandoned: boolean
  settled: boolean
  settledOnce: boolean
  settledReceipt: TurnReceiptV5 | null
  pendingSettlement: PendingSettlementRecord | null
  activeExecutionPromise: Promise<TurnReceiptV5 | null> | null
  interruptedReason?: string
}

export interface PoolDispatchedMeta {
  readonly nativeSessionId?: string
  readonly nativeTurnId?: string
  readonly upstreamModel?: string
}

export interface PoolBudgetRecordResult {
  readonly duplicate: boolean
  readonly justTriggered: boolean
  readonly cumulativeCreditsFen: bigint
}

export interface PoolTurnEventSink {
  readonly isDispatched: boolean
  nowIso(): string
  nextSeqHint(): number
  recordEvidence(tag: string, payload: unknown): void
  emitDispatched(meta?: PoolDispatchedMeta): void
  emitTextDelta(channel: 'answer' | 'reasoning', delta: string, ts: string): void
  emitToolCallDelta(callId: string, toolName: string, argsDelta: string, ts: string): void
  emitToolCallRequest(
    callId: string,
    toolName: string,
    args: Readonly<Record<string, unknown>>,
    ts: string,
    precomputedSha?: string,
  ): string
  emitToolCallObserved(
    callId: string,
    toolName: string,
    phase: 'started' | 'completed',
    argsSha256: string,
    ts: string,
  ): void
  emitPermissionRequest(
    permissionId: string,
    toolName: string,
    reason: string,
    ts: string,
    riskLevel?: 'low' | 'medium' | 'high',
  ): void
  emitContextPressure(usedTokens: number, contextWindow: number, ratio: number, ts: string): void
  emitContextCompacted(
    reason: string,
    ts: string,
    opts?: { readonly beforeTokens?: number; readonly afterTokens?: number; readonly clearedPromptCache?: boolean },
  ): void
  emitTurnStatus(phase: string, ts: string, message?: string): void
  emitDisallowedItem(itemType: string, reason: string, ts: string): void
  recordCallUsage(params: {
    readonly sampleId: string
    readonly scopeId: string
    readonly usage: NormalizedUsageCounters
    readonly ts: string
  }): PoolBudgetRecordResult
}

export interface PoolTurnContext<TRecord extends PoolAdmissionRecordBase> {
  readonly record: TRecord
  readonly req: UnifiedTurnRequest
  readonly serviceTier: InferenceServiceTier
  readonly placementEpoch: number
  readonly canonicalModel: string
  readonly upstreamModel: string
}

export interface PoolTurnTransportResult {
  readonly canonicalModel?: string
  readonly upstreamModel?: string
  readonly terminalId?: string
  readonly usageSemantics?: string
  readonly transportUsage?: NormalizedUsageCounters
  readonly rawEvidenceDigest?: string
  readonly status: 'success' | 'error' | 'interrupted'
  readonly errorCode?: string
}

export interface PoolTurnTransport<TRecord extends PoolAdmissionRecordBase> {
  admittedEvidencePayload?(ctx: PoolTurnContext<TRecord>): unknown
  prepareTurn?(ctx: PoolTurnContext<TRecord>): Promise<void> | void
  runStream(ctx: PoolTurnContext<TRecord>, sink: PoolTurnEventSink): Promise<PoolTurnTransportResult>
  cleanup?(ctx: PoolTurnContext<TRecord>): void
}

export interface PoolTurnRunnerConfig {
  readonly poolKind: InferencePoolKind
  readonly engineFamily: InferenceEngineFamily
  readonly driverId: string
  readonly driverVersion: string
  readonly usageSemantics: string
  readonly estimateCreditsFen?: CreditEstimatorFn
  readonly clock: () => number
  readonly settlementCoordinator: DurableSettlementCoordinator
  readonly allowEphemeralSettlementOutboxForTests: boolean
  readonly authoritativeSettleIdempotent: boolean
  readonly onAbandonJournal?: (admissionId: string, reason: string) => Promise<void> | void
}

function createConsumerChannel(): {
  readonly push: (ev: NormalizedInferenceEvent) => void
  readonly close: (err?: unknown) => void
  readonly iterable: AsyncIterable<NormalizedInferenceEvent>
} {
  const consumerQueue: NormalizedInferenceEvent[] = []
  let producerClosed = false
  let consumerDetached = false
  let producerError: unknown = null
  let notifyConsumer: (() => void) | null = null

  const wake = () => {
    if (!notifyConsumer) return
    const fn = notifyConsumer
    notifyConsumer = null
    fn()
  }
  const push = (ev: NormalizedInferenceEvent) => {
    if (consumerDetached) return
    consumerQueue.push(ev)
    wake()
  }
  const close = (err?: unknown) => {
    if (err !== undefined && producerError === null) producerError = err
    producerClosed = true
    wake()
  }
  const iterable = (async function* (): AsyncIterable<NormalizedInferenceEvent> {
    try {
      while (!producerClosed || consumerQueue.length > 0) {
        if (consumerQueue.length > 0) yield consumerQueue.shift()!
        else await new Promise<void>((r) => { notifyConsumer = r })
      }
      if (producerError !== null) throw producerError
    } finally {
      consumerDetached = true
      consumerQueue.length = 0
    }
  })()
  return { push, close, iterable }
}

function resolveTerminalOutcome(params: {
  readonly budgetExceeded: boolean
  readonly interruptedReason: string | undefined
  readonly transportResult: PoolTurnTransportResult
}): {
  readonly receiptStatus: 'success' | 'error' | 'interrupted'
  readonly errorCode: string | undefined
  readonly terminalStatus: DriverTerminalStatus
} {
  if (params.budgetExceeded) {
    return { receiptStatus: 'interrupted', errorCode: 'budget_exceeded', terminalStatus: 'budget_exceeded' }
  }
  if (params.interruptedReason !== undefined) {
    return {
      receiptStatus: 'interrupted',
      errorCode: sanitizeIdentifier(params.interruptedReason, 'interrupted'),
      terminalStatus: 'interrupted',
    }
  }
  const status = params.transportResult.status
  if (status === 'success') {
    return { receiptStatus: 'success', errorCode: undefined, terminalStatus: 'success' }
  }
  const fallback = status === 'interrupted' ? 'interrupted' : 'engine_error'
  return {
    receiptStatus: status,
    errorCode: sanitizeIdentifier(params.transportResult.errorCode ?? fallback, fallback),
    terminalStatus: status,
  }
}

interface TurnSinkParams<TRecord extends PoolAdmissionRecordBase> {
  readonly ctx: PoolTurnContext<TRecord>
  readonly budgetGuard: CreditBudgetGuard
  readonly evidenceLog: unknown[]
  readonly emitConsumerEvent: (ev: NormalizedInferenceEvent) => void
  readonly nowIso: () => string
  readonly nextSeq: () => number
  readonly peekSeq: () => number
  readonly getUpstreamModel: () => string
  readonly setUpstreamModel: (next: string) => void
}

function createDispatchGate<TRecord extends PoolAdmissionRecordBase>(params: TurnSinkParams<TRecord>) {
  const turnId = params.ctx.req.turnId
  let dispatched = false
  const preDispatchBuffer: Array<() => NormalizedInferenceEvent> = []

  const recordEvidence = (tag: string, payload: unknown) => {
    params.evidenceLog.push({ seq: params.evidenceLog.length + 1, tag, payload })
  }
  const emitBuffered = (makeEvent: (assignedSeq: number) => NormalizedInferenceEvent) => {
    if (!dispatched) {
      preDispatchBuffer.push(() => makeEvent(params.nextSeq()))
      return
    }
    params.emitConsumerEvent(makeEvent(params.nextSeq()))
  }
  const emitDispatched = (meta?: PoolDispatchedMeta) => {
    if (dispatched) return
    if (meta?.upstreamModel) {
      params.setUpstreamModel(sanitizeModelId(meta.upstreamModel, params.getUpstreamModel()))
    }
    const nativeSessionId = meta?.nativeSessionId ?? params.ctx.req.nativeSessionId ?? undefined
    const nativeTurnId = meta?.nativeTurnId ?? params.ctx.req.authorityTurnId ?? turnId
    const currentUpstream = params.getUpstreamModel()
    recordEvidence('turn_dispatched', { nativeSessionId: nativeSessionId ?? null, nativeTurnId, upstreamModel: currentUpstream })
    dispatched = true
    params.emitConsumerEvent({
      kind: 'turn_dispatched',
      turnId,
      ...(nativeSessionId ? { nativeSessionId } : {}),
      nativeTurnId,
      logicalModel: params.ctx.req.logicalModel,
      upstreamModel: currentUpstream,
      seq: params.nextSeq(),
      ts: params.nowIso(),
    })
    while (preDispatchBuffer.length > 0) params.emitConsumerEvent(preDispatchBuffer.shift()!())
  }
  return { get isDispatched() { return dispatched }, recordEvidence, emitBuffered, emitDispatched }
}

function createTurnSink<TRecord extends PoolAdmissionRecordBase>(
  params: TurnSinkParams<TRecord>,
): PoolTurnEventSink {
  const turnId = params.ctx.req.turnId
  const gate = createDispatchGate(params)

  return {
    get isDispatched() { return gate.isDispatched },
    nowIso: params.nowIso,
    nextSeqHint: () => params.peekSeq() + 1,
    recordEvidence: gate.recordEvidence,
    emitDispatched: gate.emitDispatched,
    emitTextDelta(channel, delta, ts) {
      gate.recordEvidence(channel === 'answer' ? 'text_delta' : 'reasoning_delta', delta.length)
      gate.emitBuffered((seq) => ({ kind: 'text_delta', turnId, channel, delta, seq, ts }))
    },
    emitToolCallDelta(callId, toolName, argsDelta, ts) {
      gate.recordEvidence('tool_call_delta', { callId, toolName })
      gate.emitBuffered((seq) => ({ kind: 'tool_call_delta', turnId, callId, toolName, argsDelta, seq, ts }))
    },
    emitToolCallRequest(callId, toolName, args, ts, precomputedSha) {
      const argsSha256 = isSha256Hex(precomputedSha) ? precomputedSha : remoteCanonicalSha256(args)
      gate.recordEvidence('tool_call_request', { callId, toolName, argsSha256 })
      gate.emitBuffered((seq) => ({ kind: 'tool_call_request', turnId, callId, toolName, arguments: args, argsSha256, seq, ts }))
      return argsSha256
    },
    emitToolCallObserved(callId, toolName, phase, argsSha256, ts) {
      gate.recordEvidence('tool_call_observed', { callId, phase })
      gate.emitBuffered((seq) => ({ kind: 'tool_call_observed', turnId, callId, toolName, phase, argsSha256, seq, ts }))
    },
    emitPermissionRequest(permissionId, toolName, reason, ts, riskLevel) {
      gate.recordEvidence('permission_request', { permissionId, toolName })
      gate.emitBuffered((seq) => ({
        kind: 'permission_request', turnId, permissionId, toolName, reason,
        ...(riskLevel === undefined ? {} : { riskLevel }), seq, ts,
      }))
    },
    emitContextPressure(usedTokens, contextWindow, ratio, ts) {
      gate.recordEvidence('context_pressure', { usedTokens, ratio })
      gate.emitBuffered((seq) => ({
        kind: 'context_pressure', turnId, usedTokens: safeNonNegativeInt(usedTokens),
        contextWindow: safeNonNegativeInt(contextWindow), ratio, seq, ts,
      }))
    },
    emitContextCompacted(reason, ts, opts) {
      gate.recordEvidence('context_compacted', { reason, beforeTokens: opts?.beforeTokens ?? null, afterTokens: opts?.afterTokens ?? null })
      gate.emitBuffered((seq) => ({
        kind: 'context_compacted', turnId, reason,
        ...(opts?.beforeTokens === undefined ? {} : { beforeTokens: safeNonNegativeInt(opts.beforeTokens) }),
        ...(opts?.afterTokens === undefined ? {} : { afterTokens: safeNonNegativeInt(opts.afterTokens) }),
        ...(opts?.clearedPromptCache === undefined ? {} : { clearedPromptCache: opts.clearedPromptCache }),
        seq, ts,
      }))
    },
    emitTurnStatus(phase, ts, message) {
      gate.emitBuffered((seq) => ({ kind: 'turn_status', turnId, phase, ...(message === undefined ? {} : { message }), seq, ts }))
    },
    emitDisallowedItem(itemType, reason, ts) {
      gate.recordEvidence('disallowed_item', { itemType, reason })
      gate.emitBuffered((seq) => ({ kind: 'disallowed_item', turnId, itemType, reason, seq, ts }))
    },
    recordCallUsage({ sampleId, scopeId, usage, ts }) {
      gate.recordEvidence('call_usage', { sampleId, usage })
      gate.emitBuffered((seq) => ({ kind: 'call_usage', turnId, sampleId, scopeId, usage, seq, ts }))
      const res = params.budgetGuard.recordSample(sampleId, usage)
      if (res.justTriggered) {
        gate.recordEvidence('credit_budget_exceeded', {
          cumulativeCreditsFen: res.cumulativeCreditsFen.toString(),
          budgetFen: params.ctx.record.originalRequest.creditBudgetFen?.toString() ?? null,
        })
      }
      return res
    },
  }
}

export class PoolTurnRunner<TRecord extends PoolAdmissionRecordBase> {
  private readonly cfg: PoolTurnRunnerConfig
  readonly admissions = new Map<string, TRecord>()
  readonly activeByTurnId = new Map<string, TRecord>()
  readonly operationToLease = new Map<string, string>()

  constructor(cfg: PoolTurnRunnerConfig) {
    this.cfg = cfg
  }

  private assertSettlementReadyForDispatch(): void {
    const { settlementCoordinator, allowEphemeralSettlementOutboxForTests, authoritativeSettleIdempotent } = this.cfg
    if (!settlementCoordinator.hasWriter || allowEphemeralSettlementOutboxForTests) return
    if (!settlementCoordinator.isDurable) {
      throw new InferencePoolDriverError(
        'DURABLE_SETTLEMENT_STORE_REQUIRED',
        'DURABLE_SETTLEMENT_STORE_REQUIRED: settlementWalDir or durable pendingSettlementOutbox is required before dispatching a billable turn',
      )
    }
    if (!settlementCoordinator.hasAuthoritativeLookup && !authoritativeSettleIdempotent) {
      throw new InferencePoolDriverError(
        'DURABLE_SETTLEMENT_AUTHORITY_REQUIRED',
        'DURABLE_SETTLEMENT_AUTHORITY_REQUIRED: lookupAuthoritativeSettlement/probeAuthoritativeSettlement or authoritativeSettleIdempotent=true is required before dispatching a billable turn',
      )
    }
  }

  async abandon(
    admissionId: string,
    reason: string,
    beforeJournal?: (record: TRecord) => Promise<void>,
  ): Promise<AbandonResult> {
    const record = this.admissions.get(admissionId)
    if (!record) {
      throw new InferencePoolDriverError('INFERENCE_ADMISSION_NOT_FOUND', `INFERENCE_ADMISSION_NOT_FOUND:${admissionId}`)
    }
    if (record.dispatched) {
      throw new InferencePoolDriverError('INFERENCE_ABANDON_AFTER_DISPATCH_FORBIDDEN', 'INFERENCE_ABANDON_AFTER_DISPATCH_FORBIDDEN')
    }
    if (record.abandoned) return Object.freeze({ abandoned: true, zeroSettled: true })
    if (record.abandoning) {
      throw new InferencePoolDriverError('INFERENCE_ABANDON_IN_FLIGHT', `INFERENCE_ABANDON_IN_FLIGHT:${admissionId}`)
    }
    record.abandoning = true
    try {
      if (beforeJournal) await beforeJournal(record)
      await this.cfg.onAbandonJournal?.(admissionId, reason)
      record.abandoned = true
      return Object.freeze({ abandoned: true, zeroSettled: true })
    } finally {
      record.abandoning = false
    }
  }

  dispatch(
    admissionId: string,
    resolveModels: (record: TRecord) => { readonly canonicalModel: string; readonly upstreamModel: string },
    transport: PoolTurnTransport<TRecord>,
  ): AsyncIterable<NormalizedInferenceEvent> {
    const record = this.admissions.get(admissionId)
    if (!record) {
      throw new InferencePoolDriverError('INFERENCE_ADMISSION_NOT_FOUND', `INFERENCE_ADMISSION_NOT_FOUND:${admissionId}`)
    }
    if (record.abandoned || record.abandoning) {
      throw new InferencePoolDriverError('INFERENCE_ADMISSION_ABANDONED', `INFERENCE_ADMISSION_ABANDONED:${admissionId}`)
    }
    if (record.dispatched) {
      throw new InferencePoolDriverError('INFERENCE_ADMISSION_ALREADY_DISPATCHED', `INFERENCE_ADMISSION_ALREADY_DISPATCHED:${admissionId}`)
    }
    this.assertSettlementReadyForDispatch()
    record.dispatched = true

    const channel = createConsumerChannel()
    const { canonicalModel, upstreamModel } = resolveModels(record)
    const ctx: PoolTurnContext<TRecord> = {
      record,
      req: record.request,
      serviceTier: record.request.serviceTier ?? 'standard',
      placementEpoch: record.request.placementHint?.placementEpoch ?? 1,
      canonicalModel,
      upstreamModel,
    }
    const executionPromise = this.execute(ctx, transport, channel.push, channel.close)
    executionPromise.catch(() => {})
    record.activeExecutionPromise = executionPromise
    return channel.iterable
  }

  markAdmissionSettled(admissionId: string, receipt: TurnReceiptV5, record?: TRecord): void {
    const target = record ?? this.admissions.get(admissionId)
    if (!target) return
    target.settledOnce = true
    target.settled = true
    target.settledReceipt = receipt
    target.pendingSettlement = null
    target.activeExecutionPromise = null
  }

  async settlePendingRecord(pending: PendingSettlementRecord, record?: TRecord): Promise<TurnReceiptV5> {
    if (record?.settledOnce && record.settledReceipt) return record.settledReceipt
    const outcome = await this.cfg.settlementCoordinator.settlePending(pending, (receipt) => {
      this.markAdmissionSettled(pending.admissionId, receipt, record)
    })
    return outcome.receipt
  }

  async listPendingSettlements(): Promise<readonly PendingSettlementRecord[]> {
    return await this.cfg.settlementCoordinator.listPending()
  }

  async retrySettlement(admissionIdOrBillingKey: string): Promise<TurnReceiptV5 | null> {
    const record = this.admissions.get(admissionIdOrBillingKey)
    if (record?.settledOnce && record.settledReceipt) return record.settledReceipt
    const pending =
      record?.pendingSettlement ?? (await this.cfg.settlementCoordinator.findPending(admissionIdOrBillingKey))
    if (!pending) return record?.settledReceipt ?? null
    return await this.settlePendingRecord(pending, record ?? this.admissions.get(pending.admissionId))
  }

  async recoverPendingSettlements(): Promise<PendingSettlementRecoveryReport> {
    return await this.cfg.settlementCoordinator.recoverPendingSettlements((pending, receipt) => {
      this.markAdmissionSettled(pending.admissionId, receipt)
    })
  }

  async reconcilePendingSettlements(): Promise<readonly TurnReceiptV5[]> {
    const pendingList = await this.cfg.settlementCoordinator.listPending()
    const settled: TurnReceiptV5[] = []
    for (const pending of pendingList) {
      settled.push(await this.settlePendingRecord(pending, this.admissions.get(pending.admissionId)))
    }
    return settled
  }

  async waitForSettlement(admissionId: string): Promise<TurnReceiptV5 | null> {
    const record = this.admissions.get(admissionId)
    if (!record) return await this.retrySettlement(admissionId)
    if (record.settledOnce && record.settledReceipt) return record.settledReceipt
    if (record.activeExecutionPromise) {
      try {
        return await record.activeExecutionPromise
      } catch (err) {
        if (record.settledOnce && record.settledReceipt) return record.settledReceipt
        if (!record.settled && record.pendingSettlement !== null) {
          record.activeExecutionPromise = null
          return await this.retrySettlement(admissionId)
        }
        throw err
      }
    }
    if (!record.settled && record.pendingSettlement !== null) return await this.retrySettlement(admissionId)
    return record.settledReceipt
  }

  private async settleReceipt(
    record: TRecord,
    receipt: TurnReceiptV5,
    terminalStatus: DriverTerminalStatus,
    budgetGuard: CreditBudgetGuard,
    nowIso: () => string,
  ): Promise<TurnReceiptV5> {
    if (record.settledOnce) return record.settledReceipt ?? receipt
    if (!this.cfg.settlementCoordinator.hasWriter && !this.cfg.settlementCoordinator.isDurable) {
      this.markAdmissionSettled(record.admissionId, receipt, record)
      return receipt
    }
    const pending: PendingSettlementRecord = Object.freeze({
      admissionId: record.admissionId,
      operationId: record.operationId,
      turnId: record.request.turnId,
      billingRequestId: record.request.requestId,
      billingIdempotencyKey: record.request.requestId,
      receipt,
      settlement: Object.freeze({
        admissionId: record.admissionId,
        operationId: record.operationId,
        terminalStatus,
        cumulativeCreditsFen: budgetGuard.cumulativeCreditsFen,
        budgetExceeded: budgetGuard.budgetExceeded,
      }),
      status: 'pending' as const,
      createdAt: nowIso(),
    })
    record.pendingSettlement = pending
    await this.cfg.settlementCoordinator.persistPending(pending)
    return await this.settlePendingRecord(pending, record)
  }

  private async finalizeTurn(params: {
    readonly ctx: PoolTurnContext<TRecord>
    readonly transportResult: PoolTurnTransportResult
    readonly currentUpstreamModel: string
    readonly budgetGuard: CreditBudgetGuard
    readonly evidenceLog: readonly unknown[]
    readonly emitConsumerEvent: (ev: NormalizedInferenceEvent) => void
    readonly nextSeq: () => number
    readonly nowIso: () => string
  }): Promise<TurnReceiptV5> {
    const { ctx, transportResult, budgetGuard, emitConsumerEvent, nextSeq, nowIso } = params
    const { record, req, serviceTier, placementEpoch } = ctx
    const finalUsage = mergeUsageCountersMax(
      budgetGuard.cumulativeUsage,
      transportResult.transportUsage ?? ZERO_USAGE_COUNTERS,
    )
    const outcome = resolveTerminalOutcome({
      budgetExceeded: budgetGuard.budgetExceeded,
      interruptedReason: record.interruptedReason,
      transportResult,
    })
    const rawEvidenceDigest = isSha256Hex(transportResult.rawEvidenceDigest)
      ? transportResult.rawEvidenceDigest
      : remoteCanonicalSha256({
          domain: 'oc-raw-evidence-v5',
          poolKind: this.cfg.poolKind,
          driverId: this.cfg.driverId,
          turnId: req.turnId,
          requestId: req.requestId,
          evidenceLog: params.evidenceLog,
        })

    const receipt = buildValidatedTurnReceiptV5({
      poolKind: this.cfg.poolKind,
      engineFamily: this.cfg.engineFamily,
      driverId: this.cfg.driverId,
      driverVersion: this.cfg.driverVersion,
      req,
      canonicalModel: transportResult.canonicalModel ?? ctx.canonicalModel,
      upstreamModel: transportResult.upstreamModel ?? params.currentUpstreamModel,
      serviceTier,
      placementEpoch,
      usageSemantics: transportResult.usageSemantics ?? this.cfg.usageSemantics,
      usage: finalUsage,
      status: outcome.receiptStatus,
      errorCode: outcome.errorCode,
      rawEvidenceDigest,
      finalizedAt: nowIso(),
    })

    const finalReceipt = await this.settleReceipt(record, receipt, outcome.terminalStatus, budgetGuard, nowIso)
    emitConsumerEvent({ kind: 'billing_receipt', turnId: req.turnId, receipt: finalReceipt, seq: nextSeq(), ts: nowIso() })
    emitConsumerEvent({
      kind: 'turn_terminal',
      turnId: req.turnId,
      terminalId: transportResult.terminalId ?? `term_${req.turnId}`,
      status: finalReceipt.status,
      ...(finalReceipt.errorCode === undefined ? {} : { errorCode: finalReceipt.errorCode }),
      seq: nextSeq(),
      ts: nowIso(),
    })
    return finalReceipt
  }

  private async execute(
    ctx: PoolTurnContext<TRecord>,
    transport: PoolTurnTransport<TRecord>,
    emitConsumerEvent: (ev: NormalizedInferenceEvent) => void,
    closeConsumer: (err?: unknown) => void,
  ): Promise<TurnReceiptV5 | null> {
    const { record, req, serviceTier, placementEpoch } = ctx
    let seq = 0
    const nextSeq = () => ++seq
    const nowIso = () => new Date(this.cfg.clock()).toISOString()
    const evidenceLog: unknown[] = []
    let currentUpstreamModel = ctx.upstreamModel

    const budgetGuard = new CreditBudgetGuard({
      creditBudgetFen: record.originalRequest.creditBudgetFen,
      serviceTier,
      estimateCreditsFen: this.cfg.estimateCreditsFen,
    })
    const sink = createTurnSink({
      ctx,
      budgetGuard,
      evidenceLog,
      emitConsumerEvent,
      nowIso,
      nextSeq,
      peekSeq: () => seq,
      getUpstreamModel: () => currentUpstreamModel,
      setUpstreamModel: (next) => { currentUpstreamModel = next },
    })

    await transport.prepareTurn?.(ctx)
    this.activeByTurnId.set(req.turnId, record)

    let backgroundError: unknown = undefined
    try {
      sink.recordEvidence(
        'turn_admitted',
        transport.admittedEvidencePayload?.(ctx) ?? { admissionId: record.admissionId, operationId: record.operationId },
      )
      emitConsumerEvent({
        kind: 'turn_admitted',
        turnId: req.turnId,
        poolKind: this.cfg.poolKind,
        driverId: this.cfg.driverId,
        placementEpoch,
        seq: nextSeq(),
        ts: nowIso(),
      })

      const transportResult = await transport.runStream(ctx, sink)
      sink.emitDispatched()

      return await this.finalizeTurn({
        ctx,
        transportResult,
        currentUpstreamModel,
        budgetGuard,
        evidenceLog,
        emitConsumerEvent,
        nextSeq,
        nowIso,
      })
    } catch (err) {
      backgroundError = err
      throw err
    } finally {
      transport.cleanup?.(ctx)
      this.activeByTurnId.delete(req.turnId)
      closeConsumer(backgroundError)
    }
  }
}

export interface BasePoolDriverOptions {
  readonly manifest: DriverCapabilityManifest
  readonly estimateCreditsFen?: CreditEstimatorFn
  readonly usageSemantics?: string
  readonly onAbandonJournal?: (admissionId: string, reason: string) => Promise<void> | void
  readonly onSettleReceipt?: (
    receipt: TurnReceiptV5,
    settlement: TurnSettlementInfo,
  ) => Promise<TurnReceiptV5 | undefined> | Promise<void> | TurnReceiptV5 | undefined | void
  readonly pendingSettlementOutbox?: PendingSettlementOutbox
  readonly settlementWalDir?: string
  readonly allowEphemeralSettlementOutboxForTests?: boolean
  readonly authoritativeSettleIdempotent?: boolean
  readonly lookupAuthoritativeSettlement?: LookupAuthoritativeSettlementFn
  readonly probeAuthoritativeSettlement?: (billingRequestId: string) => Promise<boolean> | boolean
  readonly clock?: () => number
  readonly initialLaneGeneration?: number
}

export abstract class BaseInferencePoolDriver<TRecord extends PoolAdmissionRecordBase>
  implements InferencePoolDriver
{
  readonly poolKind: InferencePoolKind
  readonly engineFamily: InferenceEngineFamily
  readonly driverId: string
  readonly driverVersion: string
  protected readonly manifest: DriverCapabilityManifest
  protected readonly runner: PoolTurnRunner<TRecord>
  protected laneGeneration: number

  constructor(opts: BasePoolDriverOptions, fallbackUsageSemantics = DEFAULT_UNIFIED_USAGE_SEMANTICS) {
    this.manifest = validateDriverCapabilityManifest(opts.manifest)
    this.poolKind = this.manifest.poolKind
    this.engineFamily = this.manifest.engineFamily
    this.driverId = this.manifest.driverId
    this.driverVersion = this.manifest.driverVersion
    this.laneGeneration = Math.max(1, Math.floor(opts.initialLaneGeneration ?? 1))
    this.runner = new PoolTurnRunner<TRecord>({
      poolKind: this.poolKind,
      engineFamily: this.engineFamily,
      driverId: this.driverId,
      driverVersion: this.driverVersion,
      usageSemantics: sanitizeIdentifier(opts.usageSemantics, fallbackUsageSemantics),
      estimateCreditsFen: opts.estimateCreditsFen,
      clock: opts.clock ?? (() => Date.now()),
      settlementCoordinator: new DurableSettlementCoordinator({
        pendingSettlementOutbox: opts.pendingSettlementOutbox,
        settlementWalDir: opts.settlementWalDir,
        onSettleReceipt: opts.onSettleReceipt,
        lookupAuthoritativeSettlement: opts.lookupAuthoritativeSettlement,
        probeAuthoritativeSettlement: opts.probeAuthoritativeSettlement,
      }),
      allowEphemeralSettlementOutboxForTests: opts.allowEphemeralSettlementOutboxForTests === true,
      authoritativeSettleIdempotent: opts.authoritativeSettleIdempotent === true,
      onAbandonJournal: opts.onAbandonJournal,
    })
  }

  abstract probeCapabilities(): Promise<DriverCapabilityManifest>
  abstract admit(req: DriverTurnRequest): Promise<DriverAdmission>
  abstract abandon(admissionId: string, reason: string): Promise<AbandonResult>
  abstract dispatch(admissionId: string): AsyncIterable<NormalizedInferenceEvent>
  abstract interruptTurn(turnId: string, reason?: string): Promise<void>
  abstract stopLane(operationId: string, reason: string): Promise<StopLaneResult>

  async listPendingSettlements(): Promise<readonly PendingSettlementRecord[]> {
    return await this.runner.listPendingSettlements()
  }
  async retrySettlement(admissionIdOrBillingKey: string): Promise<TurnReceiptV5 | null> {
    return await this.runner.retrySettlement(admissionIdOrBillingKey)
  }
  async retryPendingSettlement(admissionId: string): Promise<TurnReceiptV5 | null> {
    return await this.runner.retrySettlement(admissionId)
  }
  async recoverPendingSettlements(): Promise<PendingSettlementRecoveryReport> {
    return await this.runner.recoverPendingSettlements()
  }
  async reconcilePendingSettlements(): Promise<readonly TurnReceiptV5[]> {
    return await this.runner.reconcilePendingSettlements()
  }
  async waitForSettlement(admissionId: string): Promise<TurnReceiptV5 | null> {
    return await this.runner.waitForSettlement(admissionId)
  }
  async *executeTurn(request: DriverTurnRequest): AsyncIterable<NormalizedInferenceEvent> {
    const admission = await this.admit(request)
    for await (const event of this.dispatch(admission.admissionId)) yield event
  }
}
