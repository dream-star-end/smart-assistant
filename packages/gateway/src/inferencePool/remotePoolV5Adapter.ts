/**
 * OCV5-890 Wave 2 — Layer 2 RemotePoolV5Driver (`InferencePoolDriver`).
 *
 * Bridges remote `RemoteContainerLane` / v5 relay through the narrow `RemoteV5LaneBridge`
 * seam and the shared `PoolTurnRunner` core so Remote Pool and Local Pool are 100%
 * isomorphic from the caller's perspective.
 *
 * Architecture invariants:
 * - Zero `node:sqlite`, `process.env`, network APIs, forbidden crypto primitives, or engine special cases.
 * - Value imports restricted to L0 `@openclaude/protocol` and same-module L3 `gateway-runtime`.
 */
import { randomUUID } from 'node:crypto'
import {
  type RemoteDriverUsagePolicy,
  type RemotePresentationItem,
  type RemoteReceiptV4,
  type ToolBridgeEndpoint,
  type ToolResultEnvelope,
  computeStickyHomeKey,
  normalizeUsageWithPolicy,
} from '@openclaude/protocol'
import {
  type DriverCapabilityManifest,
  type InferenceServiceTier,
  type LogicalModelCapability,
  type NormalizedInferenceEvent,
  type NormalizedUsageCounters,
  type PlatformReasoningEffort,
  type RequiredTurnCapabilities,
  type UnifiedTurnInputBlock,
  type UnifiedTurnRequest,
  validateDriverCapabilityManifest,
} from '@openclaude/protocol/inference-pool'
import type { ExecEnvJobRegistry, ToolBrokerServer } from '../execEnv/index.js'
import {
  type AbandonResult,
  type BuildDriverCapabilityManifestOptions,
  DEFAULT_UNIFIED_USAGE_SEMANTICS,
  type DriverAdmission,
  type DriverTurnRequest,
  type StopLaneResult,
  ZERO_USAGE_COUNTERS,
  assertAdmitEligibility,
  buildDriverCapabilityManifest,
  mergeUsageCountersMax,
  reapToolHostResources,
  safeNonNegativeInt,
  sanitizeIdentifier,
  sanitizeModelId,
} from './poolDriverPrimitives.js'
import {
  BaseInferencePoolDriver,
  type BasePoolDriverOptions,
  type PoolAdmissionRecordBase,
  type PoolTurnContext,
  type PoolTurnEventSink,
  type PoolTurnTransport,
  type PoolTurnTransportResult,
} from './poolTurnRunner.js'
import { SingleTrackStreamDeduper } from '../remotePool/remoteAdapterHelpers.js'

export interface RemoteV5TurnDispatchPayload {
  readonly admissionId: string
  readonly operationId: string
  readonly laneGeneration: number
  readonly turnId: string
  readonly turnKey: string
  readonly requestId: string
  readonly tenantId: string
  readonly sessionKey: string
  readonly logicalModel: string
  readonly canonicalModel: string
  readonly upstreamModel: string
  readonly serviceTier: InferenceServiceTier
  readonly reasoningEffort?: PlatformReasoningEffort
  /** Structured multimodal input preserved verbatim (`text` | `blob_ref` | `image_ref`). */
  readonly input: readonly UnifiedTurnInputBlock[]
  readonly stickyHomeKey: string
  readonly cacheAffinityKey?: string
  readonly frozenPlatformPrompt?: string
  readonly systemInstructions?: string
  readonly toolBridge?: ToolBridgeEndpoint
  readonly readOnly: boolean
  readonly consultTurn: boolean
  readonly hermeticNoTools: boolean
  readonly needsSwarm: boolean
  readonly nativeSessionId?: string | null
  readonly authorityTurnId?: string
  readonly placementEpoch: number
  readonly creditBudgetFen?: bigint
}

export type RemoteV5LaneEvent =
  | { readonly kind: 'dispatched'; readonly nativeSessionId?: string; readonly nativeTurnId?: string; readonly upstreamModel?: string }
  | { readonly kind: 'text_delta'; readonly channel: 'answer' | 'reasoning'; readonly delta: string }
  | { readonly kind: 'tool_call_delta'; readonly callId: string; readonly toolName: string; readonly argsDelta: string }
  | { readonly kind: 'tool_call_request'; readonly callId: string; readonly toolName: string; readonly arguments: Readonly<Record<string, unknown>>; readonly argsSha256?: string }
  | { readonly kind: 'tool_call_observed'; readonly callId: string; readonly toolName: string; readonly phase: 'started' | 'completed'; readonly argsSha256: string }
  | { readonly kind: 'permission_request'; readonly permissionId: string; readonly toolName: string; readonly reason: string; readonly riskLevel?: 'low' | 'medium' | 'high' }
  | { readonly kind: 'context_pressure'; readonly usedTokens: number; readonly contextWindow: number; readonly ratio: number }
  | { readonly kind: 'compaction'; readonly reason?: string; readonly beforeTokens?: number; readonly afterTokens?: number; readonly clearedPromptCache?: boolean }
  | { readonly kind: 'presentation'; readonly item: RemotePresentationItem }
  | {
      readonly kind: 'call_usage'
      readonly sampleId: string
      readonly scopeId: string
      readonly usage?: NormalizedUsageCounters
      readonly rawCounters?: Readonly<Record<string, number>>
      readonly countersBaseline?: Readonly<Record<string, number>> | null
      readonly usagePolicy?: RemoteDriverUsagePolicy
    }
  | { readonly kind: 'turn_status'; readonly phase: string; readonly message?: string }
  | { readonly kind: 'disallowed_item'; readonly itemType: string; readonly reason: string }
  | { readonly kind: 'remote_receipt_v4'; readonly receipt: RemoteReceiptV4 }
  | {
      readonly kind: 'terminal'
      readonly terminalId?: string
      readonly status: 'success' | 'error' | 'interrupted'
      readonly errorCode?: string
      readonly usage?: NormalizedUsageCounters
      readonly rawCounters?: Readonly<Record<string, number>>
      readonly countersBaseline?: Readonly<Record<string, number>> | null
      readonly usagePolicy?: RemoteDriverUsagePolicy
      readonly rawEvidenceDigest?: string
    }

export interface RemoteV5LaneBridge {
  probeCapabilities?(): Promise<DriverCapabilityManifest>
  admitRemote?(
    payload: RemoteV5TurnDispatchPayload,
  ): Promise<{ readonly operationId?: string; readonly laneGeneration?: number } | undefined>
  abandonRemote?(admissionId: string, operationId: string, reason: string): Promise<void>
  dispatchTurn(payload: RemoteV5TurnDispatchPayload): AsyncIterable<RemoteV5LaneEvent>
  submitToolResult?(callId: string, result: ToolResultEnvelope): Promise<boolean>
  submitPermissionDecision?(permissionId: string, decision: unknown): Promise<boolean>
  interrupt(operationId: string, reason: string): Promise<void>
  stopRemote(operationId: string, reason: string): Promise<{ readonly remoteStopped: boolean }>
  stopToolHost?(
    operationId: string,
    leaseId: string,
    reason: string,
  ): Promise<{ readonly toolHostStopped: boolean }>
}

export interface RemotePoolV5DriverOptions extends BasePoolDriverOptions {
  readonly bridge: RemoteV5LaneBridge
  readonly usagePolicy?: RemoteDriverUsagePolicy
  readonly toolBroker?: ToolBrokerServer
  readonly jobRegistry?: ExecEnvJobRegistry
  readonly defaultLeaseId?: string
  readonly resolveCanonicalModel?: (logicalModel: string) => string
  readonly resolveUpstreamModel?: (logicalModel: string, matched: LogicalModelCapability) => string
  readonly onAdmitJournal?: (
    req: DriverTurnRequest,
    admission: DriverAdmission,
  ) => Promise<void> | void
}

export function buildRemoteDriverCapabilityManifest(
  opts: BuildDriverCapabilityManifestOptions,
): DriverCapabilityManifest {
  return buildDriverCapabilityManifest(opts, 'remote_pool')
}

function normalizeRemoteUsageInput(params: {
  readonly usage?: NormalizedUsageCounters
  readonly rawCounters?: Readonly<Record<string, number>>
  readonly countersBaseline?: Readonly<Record<string, number>> | null
  readonly usagePolicy?: RemoteDriverUsagePolicy
  readonly fallbackPolicy?: RemoteDriverUsagePolicy
}): NormalizedUsageCounters {
  if (params.usage) {
    return Object.freeze({
      inputTokens: safeNonNegativeInt(params.usage.inputTokens),
      outputTokens: safeNonNegativeInt(params.usage.outputTokens),
      cacheReadTokens: safeNonNegativeInt(params.usage.cacheReadTokens),
      cacheWriteTokens: safeNonNegativeInt(params.usage.cacheWriteTokens),
      ...(params.usage.reasoningTokens === undefined
        ? {}
        : { reasoningTokens: safeNonNegativeInt(params.usage.reasoningTokens) }),
    })
  }
  const policy = params.usagePolicy ?? params.fallbackPolicy
  if (params.rawCounters && policy) {
    const normalized = normalizeUsageWithPolicy(policy, params.rawCounters, params.countersBaseline ?? null)
    return Object.freeze({
      inputTokens: normalized.usage.inputTokens,
      outputTokens: normalized.usage.outputTokens,
      cacheReadTokens: normalized.usage.cacheReadTokens,
      cacheWriteTokens: normalized.usage.cacheWriteTokens,
    })
  }
  if (params.rawCounters) {
    return Object.freeze({
      inputTokens: safeNonNegativeInt(params.rawCounters.inputTokens ?? params.rawCounters.input_tokens),
      outputTokens: safeNonNegativeInt(params.rawCounters.outputTokens ?? params.rawCounters.output_tokens),
      cacheReadTokens: safeNonNegativeInt(
        params.rawCounters.cacheReadTokens ?? params.rawCounters.cache_read_input_tokens,
      ),
      cacheWriteTokens: safeNonNegativeInt(
        params.rawCounters.cacheWriteTokens ?? params.rawCounters.cache_creation_input_tokens,
      ),
    })
  }
  return ZERO_USAGE_COUNTERS
}

interface RemoteAdmissionRecord extends PoolAdmissionRecordBase {
  readonly dispatchPayload: RemoteV5TurnDispatchPayload
  remoteAbandoned: boolean
}

interface RemoteStreamState {
  canonicalModel: string
  upstreamModel: string
  remoteReceiptV4: RemoteReceiptV4 | null
  terminalStatusFromBridge: 'success' | 'error' | 'interrupted' | null
  terminalErrorCode?: string
  terminalId: string
  terminalUsage?: NormalizedUsageCounters
  bridgeRawEvidenceDigest?: string
  streamFailure: Error | null
  readonly streamDeduper: SingleTrackStreamDeduper
}

function buildInitialDispatchPayload(params: {
  readonly admissionId: string
  readonly operationId: string
  readonly laneGeneration: number
  readonly validated: UnifiedTurnRequest
  readonly req: DriverTurnRequest
  readonly requiredCapabilities: RequiredTurnCapabilities
  readonly matchedModel: LogicalModelCapability
  readonly stickyHomeKey: string
  readonly resolveCanonicalModel?: (logicalModel: string) => string
  readonly resolveUpstreamModel?: (logicalModel: string, matched: LogicalModelCapability) => string
}): RemoteV5TurnDispatchPayload {
  const { validated, req, requiredCapabilities, matchedModel } = params
  const canonicalModel = sanitizeModelId(
    params.resolveCanonicalModel?.(validated.logicalModel),
    validated.logicalModel,
  )
  const upstreamModel = sanitizeModelId(
    params.resolveUpstreamModel?.(validated.logicalModel, matchedModel) ?? matchedModel.upstreamModelId,
    canonicalModel,
  )
  const frozenPlatformPrompt = req.frozenPlatformPrompt ?? validated.systemInstructions

  return Object.freeze({
    admissionId: params.admissionId,
    operationId: params.operationId,
    laneGeneration: params.laneGeneration,
    turnId: validated.turnId,
    turnKey: validated.turnKey,
    requestId: validated.requestId,
    tenantId: validated.tenantId,
    sessionKey: validated.sessionKey,
    logicalModel: validated.logicalModel,
    canonicalModel,
    upstreamModel,
    serviceTier: validated.serviceTier ?? 'standard',
    ...(validated.reasoningEffort === undefined ? {} : { reasoningEffort: validated.reasoningEffort }),
    input: validated.input,
    stickyHomeKey: params.stickyHomeKey,
    ...(validated.placementHint?.cacheAffinityKey === undefined
      ? {}
      : { cacheAffinityKey: validated.placementHint.cacheAffinityKey }),
    ...(frozenPlatformPrompt === undefined ? {} : { frozenPlatformPrompt }),
    ...(validated.systemInstructions === undefined ? {} : { systemInstructions: validated.systemInstructions }),
    ...(validated.toolBridge === undefined ? {} : { toolBridge: validated.toolBridge }),
    readOnly: Boolean(requiredCapabilities.readOnly),
    consultTurn: Boolean(requiredCapabilities.consultTurn),
    hermeticNoTools: Boolean(requiredCapabilities.hermeticNoTools),
    needsSwarm: Boolean(requiredCapabilities.needsSwarm),
    ...(validated.nativeSessionId === undefined ? {} : { nativeSessionId: validated.nativeSessionId }),
    ...(validated.authorityTurnId === undefined ? {} : { authorityTurnId: validated.authorityTurnId }),
    placementEpoch: validated.placementHint?.placementEpoch ?? 1,
    ...(req.creditBudgetFen === undefined ? {} : { creditBudgetFen: req.creditBudgetFen }),
  })
}

function handleRemotePresentationItem(
  item: RemotePresentationItem,
  ts: string,
  sink: PoolTurnEventSink,
  state: RemoteStreamState,
): void {
  if (item.kind === 'compaction') {
    state.streamDeduper.onBarrier()
    sink.emitContextCompacted(item.text && item.text.length > 0 ? item.text : 'remote_compaction', ts)
  } else if ((item.kind === 'text_delta' || item.kind === 'thinking_delta') && typeof item.text === 'string') {
    const normalized = state.streamDeduper.ingestDelta({
      channel: item.kind === 'text_delta' ? 'answer' : 'reasoning',
      delta: item.text,
      source: 'presentation',
      ts,
    })
    if (normalized) {
      sink.emitTextDelta(normalized.channel, normalized.delta, normalized.ts)
    }
  } else if (item.kind === 'status') {
    sink.emitTurnStatus(item.code ?? 'status', ts, item.text)
  } else if (item.kind === 'error') {
    state.terminalErrorCode = item.code ?? 'remote_error'
    sink.recordEvidence('presentation_error', { code: state.terminalErrorCode })
  }
}

function handleRemoteReceiptOrTerminalEvent(
  ev: Extract<RemoteV5LaneEvent, { kind: 'remote_receipt_v4' | 'terminal' }>,
  sink: PoolTurnEventSink,
  state: RemoteStreamState,
  fallbackPolicy?: RemoteDriverUsagePolicy,
): void {
  if (ev.kind === 'remote_receipt_v4') {
    state.remoteReceiptV4 = ev.receipt
    state.canonicalModel = sanitizeModelId(ev.receipt.canonicalModel, state.canonicalModel)
    state.upstreamModel = sanitizeModelId(ev.receipt.upstreamModel, state.upstreamModel)
    state.terminalId = ev.receipt.terminalId || state.terminalId
    state.bridgeRawEvidenceDigest = ev.receipt.rawEvidenceDigest
    sink.recordEvidence('remote_receipt_v4', {
      receiptDigest: ev.receipt.receiptDigest,
      semanticDigest: ev.receipt.semanticDigest,
    })
    return
  }
  state.terminalStatusFromBridge = ev.status
  if (ev.errorCode !== undefined) state.terminalErrorCode = ev.errorCode
  if (ev.terminalId !== undefined) state.terminalId = ev.terminalId
  if (ev.rawEvidenceDigest !== undefined) state.bridgeRawEvidenceDigest = ev.rawEvidenceDigest
  if (ev.usage || ev.rawCounters) {
    state.terminalUsage = normalizeRemoteUsageInput({
      usage: ev.usage,
      rawCounters: ev.rawCounters,
      countersBaseline: ev.countersBaseline,
      usagePolicy: ev.usagePolicy,
      fallbackPolicy,
    })
  }
  sink.recordEvidence('terminal', { status: ev.status, errorCode: ev.errorCode ?? null })
}

function handleRemoteStreamEvent(
  ev: Exclude<RemoteV5LaneEvent, { kind: 'dispatched' | 'call_usage' }>,
  ts: string,
  sink: PoolTurnEventSink,
  state: RemoteStreamState,
  fallbackPolicy?: RemoteDriverUsagePolicy,
): void {
  switch (ev.kind) {
    case 'text_delta': {
      const normalized = state.streamDeduper.ingestDelta({
        channel: ev.channel,
        delta: ev.delta,
        source: 'security',
        ts,
      })
      if (normalized) {
        sink.emitTextDelta(normalized.channel, normalized.delta, normalized.ts)
      }
      return
    }
    case 'tool_call_delta':
      state.streamDeduper.onBarrier()
      sink.emitToolCallDelta(ev.callId, ev.toolName, ev.argsDelta, ts)
      return
    case 'tool_call_request':
      state.streamDeduper.onBarrier()
      sink.emitToolCallRequest(ev.callId, ev.toolName, ev.arguments, ts, ev.argsSha256)
      return
    case 'tool_call_observed':
      state.streamDeduper.onBarrier()
      sink.emitToolCallObserved(ev.callId, ev.toolName, ev.phase, ev.argsSha256, ts)
      return
    case 'permission_request':
      sink.emitPermissionRequest(ev.permissionId, ev.toolName, ev.reason, ts, ev.riskLevel)
      return
    case 'context_pressure':
      sink.emitContextPressure(ev.usedTokens, ev.contextWindow, ev.ratio, ts)
      return
    case 'compaction':
      state.streamDeduper.onBarrier()
      sink.emitContextCompacted(ev.reason ?? 'remote_compaction', ts, {
        beforeTokens: ev.beforeTokens,
        afterTokens: ev.afterTokens,
        clearedPromptCache: ev.clearedPromptCache,
      })
      return
    case 'presentation':
      handleRemotePresentationItem(ev.item, ts, sink, state)
      return
    case 'turn_status':
      sink.emitTurnStatus(ev.phase, ts, ev.message)
      return
    case 'disallowed_item':
      sink.emitDisallowedItem(ev.itemType, ev.reason, ts)
      return
    case 'remote_receipt_v4':
    case 'terminal':
      state.streamDeduper.onBarrier()
      handleRemoteReceiptOrTerminalEvent(ev, sink, state, fallbackPolicy)
      return
  }
}

function resolveRemoteTransportResult(state: RemoteStreamState): PoolTurnTransportResult {
  const v4Usage: NormalizedUsageCounters = state.remoteReceiptV4
    ? Object.freeze({
        inputTokens: safeNonNegativeInt(state.remoteReceiptV4.usage.inputTokens),
        outputTokens: safeNonNegativeInt(state.remoteReceiptV4.usage.outputTokens),
        cacheReadTokens: safeNonNegativeInt(state.remoteReceiptV4.usage.cacheReadTokens),
        cacheWriteTokens: safeNonNegativeInt(state.remoteReceiptV4.usage.cacheWriteTokens),
      })
    : ZERO_USAGE_COUNTERS
  const transportUsage = state.terminalUsage
    ? mergeUsageCountersMax(v4Usage, state.terminalUsage)
    : v4Usage

  const rawStatus =
    state.streamFailure !== null
      ? 'error'
      : state.terminalStatusFromBridge ?? state.remoteReceiptV4?.nativeStatus ?? 'error'
  const fallbackErr =
    state.streamFailure !== null
      ? state.streamFailure.message
      : state.terminalStatusFromBridge === null && state.remoteReceiptV4 === null
        ? 'remote_stream_incomplete'
        : rawStatus === 'interrupted'
          ? 'interrupted'
          : 'remote_error'
  const errorCode =
    rawStatus === 'success'
      ? undefined
      : sanitizeIdentifier(state.terminalErrorCode ?? fallbackErr, 'remote_error')

  return {
    canonicalModel: state.canonicalModel,
    upstreamModel: state.upstreamModel,
    terminalId: state.terminalId,
    ...(state.remoteReceiptV4?.usageSemantics ? { usageSemantics: state.remoteReceiptV4.usageSemantics } : {}),
    transportUsage,
    ...(state.bridgeRawEvidenceDigest ? { rawEvidenceDigest: state.bridgeRawEvidenceDigest } : {}),
    status: rawStatus,
    ...(errorCode === undefined ? {} : { errorCode }),
  }
}

export class RemotePoolV5Driver extends BaseInferencePoolDriver<RemoteAdmissionRecord> {
  static readonly buildRemoteDriverCapabilityManifest = buildRemoteDriverCapabilityManifest

  private readonly bridge: RemoteV5LaneBridge
  private readonly usagePolicy?: RemoteDriverUsagePolicy
  private readonly toolBroker?: ToolBrokerServer
  private readonly jobRegistry?: ExecEnvJobRegistry
  private readonly defaultLeaseId?: string
  private readonly resolveCanonicalModel?: (logicalModel: string) => string
  private readonly resolveUpstreamModel?: (
    logicalModel: string,
    matched: LogicalModelCapability,
  ) => string
  private readonly onAdmitJournal?: RemotePoolV5DriverOptions['onAdmitJournal']

  constructor(opts: RemotePoolV5DriverOptions) {
    super(
      { ...opts, usageSemantics: opts.usageSemantics ?? opts.usagePolicy?.semanticsId },
      DEFAULT_UNIFIED_USAGE_SEMANTICS,
    )
    this.bridge = opts.bridge
    this.usagePolicy = opts.usagePolicy
    this.toolBroker = opts.toolBroker
    this.jobRegistry = opts.jobRegistry
    this.defaultLeaseId = opts.defaultLeaseId
    this.resolveCanonicalModel = opts.resolveCanonicalModel
    this.resolveUpstreamModel = opts.resolveUpstreamModel
    this.onAdmitJournal = opts.onAdmitJournal
  }

  async probeCapabilities(): Promise<DriverCapabilityManifest> {
    if (this.bridge.probeCapabilities) {
      return validateDriverCapabilityManifest(await this.bridge.probeCapabilities())
    }
    return this.manifest
  }

  async admit(req: DriverTurnRequest): Promise<DriverAdmission> {
    const { validated, requiredCapabilities, matchedModel } = assertAdmitEligibility(
      this.manifest,
      req,
    )
    const admissionId = `adm_${randomUUID().replace(/-/g, '')}`
    let operationId = req.operationId ?? randomUUID()
    let laneGeneration = Math.max(1, Math.floor(req.laneGeneration ?? this.laneGeneration))
    const stickyHomeKey =
      req.stickyHomeKey ??
      validated.placementHint?.stickyHomeKey ??
      computeStickyHomeKey(validated.sessionKey)
    const leaseId = req.leaseId ?? this.defaultLeaseId ?? `lease_${stickyHomeKey}`

    const initialPayload = buildInitialDispatchPayload({
      admissionId,
      operationId,
      laneGeneration,
      validated,
      req,
      requiredCapabilities,
      matchedModel,
      stickyHomeKey,
      resolveCanonicalModel: this.resolveCanonicalModel,
      resolveUpstreamModel: this.resolveUpstreamModel,
    })
    if (this.bridge.admitRemote) {
      const remoteAck = await this.bridge.admitRemote(initialPayload)
      if (remoteAck?.operationId) operationId = remoteAck.operationId
      if (remoteAck?.laneGeneration !== undefined) {
        laneGeneration = Math.max(1, Math.floor(remoteAck.laneGeneration))
      }
    }

    const record: RemoteAdmissionRecord = {
      admissionId,
      operationId,
      laneGeneration,
      leaseId,
      request: validated,
      originalRequest: req,
      requiredCapabilities,
      matchedModel,
      dispatchPayload: Object.freeze({ ...initialPayload, operationId, laneGeneration }),
      dispatched: false,
      abandoning: false,
      remoteAbandoned: false,
      abandoned: false,
      settled: false,
      settledOnce: false,
      settledReceipt: null,
      pendingSettlement: null,
      activeExecutionPromise: null,
    }
    const admission: DriverAdmission = Object.freeze({ admissionId, operationId, laneGeneration })
    this.runner.admissions.set(admissionId, record)
    this.runner.operationToLease.set(operationId, leaseId)
    try {
      await this.onAdmitJournal?.(req, admission)
    } catch (err) {
      this.runner.admissions.delete(admissionId)
      throw err
    }
    return admission
  }

  async abandon(admissionId: string, reason: string): Promise<AbandonResult> {
    return await this.runner.abandon(admissionId, reason, async (record) => {
      if (this.bridge.abandonRemote && !record.remoteAbandoned) {
        await this.bridge.abandonRemote(admissionId, record.operationId, reason)
        record.remoteAbandoned = true
      }
    })
  }

  dispatch(admissionId: string): AsyncIterable<NormalizedInferenceEvent> {
    return this.runner.dispatch(
      admissionId,
      (record) => ({
        canonicalModel: record.dispatchPayload.canonicalModel,
        upstreamModel: record.dispatchPayload.upstreamModel,
      }),
      this.createRemoteTransport(),
    )
  }

  private createRemoteTransport(): PoolTurnTransport<RemoteAdmissionRecord> {
    return {
      admittedEvidencePayload: (ctx) => ({
        admissionId: ctx.record.admissionId,
        operationId: ctx.record.operationId,
        stickyHomeKey: ctx.record.dispatchPayload.stickyHomeKey,
        serviceTier: ctx.serviceTier,
      }),
      runStream: async (
        ctx: PoolTurnContext<RemoteAdmissionRecord>,
        sink: PoolTurnEventSink,
      ): Promise<PoolTurnTransportResult> => {
        const { record, req } = ctx
        const payload = record.dispatchPayload
        const state: RemoteStreamState = {
          canonicalModel: payload.canonicalModel,
          upstreamModel: payload.upstreamModel,
          remoteReceiptV4: null,
          terminalStatusFromBridge: null,
          terminalId: `term_${req.turnId}`,
          streamFailure: null,
          streamDeduper: new SingleTrackStreamDeduper(),
        }
        try {
          for await (const ev of this.bridge.dispatchTurn(payload)) {
            const ts = sink.nowIso()
            if (ev.kind === 'dispatched') {
              sink.emitDispatched(ev)
              if (ev.upstreamModel) {
                state.upstreamModel = sanitizeModelId(ev.upstreamModel, state.upstreamModel)
              }
              continue
            }
            if (!sink.isDispatched) sink.emitDispatched()
            if (ev.kind === 'call_usage') {
              const normalized = normalizeRemoteUsageInput({
                usage: ev.usage,
                rawCounters: ev.rawCounters,
                countersBaseline: ev.countersBaseline,
                usagePolicy: ev.usagePolicy,
                fallbackPolicy: this.usagePolicy,
              })
              const guardResult = sink.recordCallUsage({
                sampleId: ev.sampleId,
                scopeId: ev.scopeId,
                usage: normalized,
                ts,
              })
              if (guardResult.justTriggered) {
                await this.bridge.interrupt(record.operationId, 'budget_exceeded')
              }
            } else {
              handleRemoteStreamEvent(ev, ts, sink, state, this.usagePolicy)
            }
          }
        } catch (err) {
          state.streamFailure = err instanceof Error ? err : new Error(String(err))
          sink.recordEvidence('stream_failure', state.streamFailure.message)
        }
        return resolveRemoteTransportResult(state)
      },
    }
  }

  async submitToolResult(callId: string, result: ToolResultEnvelope): Promise<boolean> {
    return this.bridge.submitToolResult ? Boolean(await this.bridge.submitToolResult(callId, result)) : false
  }

  async submitPermissionDecision(permissionId: string, decision: unknown): Promise<boolean> {
    return this.bridge.submitPermissionDecision
      ? Boolean(await this.bridge.submitPermissionDecision(permissionId, decision))
      : false
  }

  async interrupt(reason = 'system'): Promise<boolean> {
    const targets = [...this.runner.activeByTurnId.values()]
    if (targets.length === 0) return false
    for (const active of targets) {
      active.interruptedReason ??= reason
      await this.bridge.interrupt(active.operationId, reason)
    }
    return true
  }

  async interruptTurn(turnId: string, reason = 'system'): Promise<void> {
    const active = this.runner.activeByTurnId.get(turnId)
    if (!active) return
    active.interruptedReason ??= reason
    await this.bridge.interrupt(active.operationId, reason)
  }

  async stopLane(operationId: string, reason: string): Promise<StopLaneResult> {
    const leaseId =
      this.runner.operationToLease.get(operationId) ?? this.defaultLeaseId ?? operationId
    const remoteRes = await this.bridge.stopRemote(operationId, reason)
    let toolHostStopped = false
    if (this.bridge.stopToolHost) {
      const toolHostRes = await this.bridge.stopToolHost(operationId, leaseId, reason)
      toolHostStopped = Boolean(toolHostRes.toolHostStopped)
    }
    const reaped = await reapToolHostResources({
      leaseId,
      reason,
      jobRegistry: this.jobRegistry,
      toolBroker: this.toolBroker,
    })
    if (!this.bridge.stopToolHost) toolHostStopped = true
    this.laneGeneration += 1
    return Object.freeze({
      driverStopped: Boolean(remoteRes.remoteStopped),
      toolHostStopped,
      ...(reaped.reapProof === undefined ? {} : { reapProof: reaped.reapProof }),
    })
  }
}
