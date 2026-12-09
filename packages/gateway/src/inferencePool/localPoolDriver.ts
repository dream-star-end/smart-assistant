/**
 * OCV5-890 Wave 2 — Layer 2 LocalPoolDriver (`InferencePoolDriver`).
 *
 * Wraps any local `EngineAdapter` behind the unified v5 three-phase transaction
 * state machine (`admit` -> `abandon` | `dispatch`) powered by `PoolTurnRunner`,
 * monotonic local `ToolBrokerServer` policy tightening, and dual-proof `stopLane`
 * that reaps ONLY `ephemeral_turn` jobs.
 *
 * Architecture invariants:
 * - Zero `node:sqlite` imports (Node 20.20.2 compatible).
 * - Zero `process.env`, network APIs, forbidden crypto primitives, or engine-name special cases.
 * - Value imports restricted to L0 `@openclaude/protocol` and same-module L3 `gateway-runtime`.
 */
import { randomUUID } from 'node:crypto'
import {
  type ExecutionPolicyEnvelope,
  type ToolResultEnvelope,
  computeStickyHomeKey,
  isReadOnlyAllowedCanonicalTool,
  remoteCanonicalSha256,
} from '@openclaude/protocol'
import {
  type DriverCapabilityManifest,
  type LogicalModelCapability,
  type NormalizedInferenceEvent,
  type NormalizedUsageCounters,
  type RequiredTurnCapabilities,
  type UnifiedTurnInputBlock,
} from '@openclaude/protocol/inference-pool'
import type { EngineAdapter, EngineSessionTotals, TurnParams } from '../engine/engineAdapter.js'
import type { EngineEvent, TurnSummary } from '../engine/engineEvents.js'
import type { ExecEnvJobRegistry, ToolBrokerServer } from '../execEnv/index.js'
import {
  DurableSettlementCoordinator,
  FilePendingSettlementOutbox,
  InMemoryPendingSettlementOutbox,
  SettlementWriterUnavailableError,
  type AuthoritativeSettlementLookupResult,
  type DriverTerminalStatus,
  type LookupAuthoritativeSettlementFn,
  type PendingSettlementOutbox,
  type PendingSettlementRecord,
  type PendingSettlementRecoveryFailure,
  type PendingSettlementRecoveryReport,
  type TurnSettlementInfo,
} from './durableSettlementStore.js'
import {
  type AbandonResult,
  type BuildDriverCapabilityManifestOptions,
  CreditBudgetGuard,
  type CreditEstimatorFn,
  DEFAULT_UNIFIED_USAGE_SEMANTICS,
  type DriverAdmission,
  type DriverModelCapabilityTriplet,
  type DriverTurnRequest,
  type DriverTurnRetryContext,
  InferencePoolDriverError,
  type StopLaneResult,
  assertAdmitEligibility,
  buildDriverCapabilityManifest,
  buildValidatedTurnReceiptV5,
  defaultEstimateCreditsFen,
  deriveRequiredCapabilities,
  extractCoreUnifiedTurnRequest,
  hasVisionInputBlocks,
  isPlainRecord,
  isSha256Hex,
  mapStopReasonToExecEnvReason,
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

export {
  CreditBudgetGuard,
  DEFAULT_UNIFIED_USAGE_SEMANTICS,
  DurableSettlementCoordinator,
  FilePendingSettlementOutbox,
  InMemoryPendingSettlementOutbox,
  InferencePoolDriverError,
  SettlementWriterUnavailableError,
  assertAdmitEligibility,
  buildValidatedTurnReceiptV5,
  defaultEstimateCreditsFen,
  deriveRequiredCapabilities,
  extractCoreUnifiedTurnRequest,
  hasVisionInputBlocks,
  isPlainRecord,
  isSha256Hex,
  mapStopReasonToExecEnvReason,
  mergeUsageCountersMax,
  safeNonNegativeInt,
  sanitizeIdentifier,
  sanitizeModelId,
}
export type {
  AbandonResult,
  AuthoritativeSettlementLookupResult,
  BuildDriverCapabilityManifestOptions,
  CreditEstimatorFn,
  DriverAdmission,
  DriverModelCapabilityTriplet,
  DriverTerminalStatus,
  DriverTurnRequest,
  DriverTurnRetryContext,
  LookupAuthoritativeSettlementFn,
  PendingSettlementOutbox,
  PendingSettlementRecord,
  PendingSettlementRecoveryFailure,
  PendingSettlementRecoveryReport,
  StopLaneResult,
  TurnSettlementInfo,
}

export interface LocalPoolDriverOptions extends BasePoolDriverOptions {
  readonly adapter: EngineAdapter
  readonly toolBroker?: ToolBrokerServer
  readonly jobRegistry?: ExecEnvJobRegistry
  readonly defaultLeaseId?: string
  readonly resolveCanonicalModel?: (logicalModel: string) => string
  readonly resolveUpstreamModel?: (logicalModel: string, matched: LogicalModelCapability) => string
  readonly onAdmitJournal?: (
    req: DriverTurnRequest,
    admission: DriverAdmission,
  ) => Promise<void> | void
  readonly onSubmitToolResult?: (
    callId: string,
    result: ToolResultEnvelope,
  ) => Promise<boolean> | boolean
  readonly onStopToolHost?: (
    operationId: string,
    leaseId: string,
    reason: string,
  ) => Promise<boolean> | boolean
  readonly sessionTotals?: EngineSessionTotals
  readonly toolUseIdToName?: Map<string, string>
}

export function buildLocalDriverCapabilityManifest(
  opts: BuildDriverCapabilityManifestOptions,
): DriverCapabilityManifest {
  return buildDriverCapabilityManifest(opts, 'local_pool')
}

interface LocalToolTrackingState {
  readonly emittedToolRequests: Set<string>
  readonly emittedToolCompletions: Set<string>
  readonly toolArgsShaByCallId: Map<string, string>
}

interface LocalStreamMutableState {
  streamErrorCode?: string
  latestTurnUsage?: NormalizedUsageCounters
}

function tightenToolBrokerPolicy(
  broker: ToolBrokerServer,
  leaseId: string,
  required: RequiredTurnCapabilities,
): void {
  if (!required.hermeticNoTools && !required.readOnly) return
  const existing = broker.getPolicy(leaseId)
  if (required.hermeticNoTools || existing?.mode === 'hermetic_no_tools') {
    const hermetic: ExecutionPolicyEnvelope = {
      schemaVersion: 1,
      mode: 'hermetic_no_tools',
      allowedTools: [],
      ...(existing?.deniedTools ? { deniedTools: [...existing.deniedTools] } : {}),
      allowNetworkEgress: false,
      allowWorkspaceWrite: false,
      allowSubprocessSpawn: false,
      maxToolCallsPerTurn: 0,
    }
    broker.setPolicy(leaseId, hermetic)
    return
  }

  const allowedTools = existing
    ? existing.allowedTools.filter((name) => isReadOnlyAllowedCanonicalTool(name))
    : broker
        .listCatalog()
        .map((entry) => entry.canonicalName)
        .filter((name) => isReadOnlyAllowedCanonicalTool(name))

  const readOnlyPolicy: ExecutionPolicyEnvelope = {
    schemaVersion: 1,
    mode: 'read_only',
    allowedTools,
    ...(existing?.deniedTools ? { deniedTools: [...existing.deniedTools] } : {}),
    allowNetworkEgress: existing ? existing.allowNetworkEgress : false,
    allowWorkspaceWrite: false,
    allowSubprocessSpawn: false,
    ...(existing?.maxToolCallsPerTurn === undefined
      ? {}
      : { maxToolCallsPerTurn: existing.maxToolCallsPerTurn }),
  }
  broker.setPolicy(leaseId, readOnlyPolicy)
}

function toLocalTurnInput(
  blocks: readonly UnifiedTurnInputBlock[],
): string | Array<{ type: string; [k: string]: unknown }> {
  if (blocks.every((b) => b.type === 'text')) {
    return blocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n')
  }
  return blocks.map((block) => {
    if (block.type === 'text') return { type: 'text', text: block.text }
    if (block.type === 'blob_ref') {
      return {
        type: 'blob_ref',
        blobId: block.blobId,
        sha256: block.sha256,
        mimeType: block.mimeType,
        ...(block.logicalName === undefined ? {} : { logicalName: block.logicalName }),
      }
    }
    return {
      type: 'image_ref',
      ...(block.blobId === undefined ? {} : { blobId: block.blobId }),
      ...(block.uri === undefined ? {} : { uri: block.uri }),
      ...(block.sha256 === undefined ? {} : { sha256: block.sha256 }),
      mimeType: block.mimeType,
      ...(block.altText === undefined ? {} : { altText: block.altText }),
    }
  })
}

function normalizeEngineUsage(raw: {
  readonly inputTokens?: unknown
  readonly outputTokens?: unknown
  readonly cacheReadTokens?: unknown
  readonly cacheCreationTokens?: unknown
}): NormalizedUsageCounters {
  return Object.freeze({
    inputTokens: safeNonNegativeInt(raw.inputTokens),
    outputTokens: safeNonNegativeInt(raw.outputTokens),
    cacheReadTokens: safeNonNegativeInt(raw.cacheReadTokens),
    cacheWriteTokens: safeNonNegativeInt(raw.cacheCreationTokens),
  })
}

function handleLocalBlockEvent(
  b: Extract<EngineEvent, { kind: 'block' }>['block'],
  ts: string,
  sink: PoolTurnEventSink,
  tools: LocalToolTrackingState,
): void {
  if (b.kind === 'text' || b.kind === 'thinking') {
    sink.emitTextDelta(b.kind === 'text' ? 'answer' : 'reasoning', b.text, ts)
    return
  }
  if (b.kind === 'tool_use') {
    const callId = b.blockId ?? `call_${sink.nextSeqHint()}`
    if (b.partial === true && typeof b.partialJsonDelta === 'string') {
      sink.emitToolCallDelta(callId, b.toolName, b.partialJsonDelta, ts)
    } else if (!b.partial && !tools.emittedToolRequests.has(callId)) {
      const args = isPlainRecord(b.inputJson) ? b.inputJson : {}
      tools.emittedToolRequests.add(callId)
      tools.toolArgsShaByCallId.set(callId, sink.emitToolCallRequest(callId, b.toolName, args, ts))
    }
    return
  }
  if (b.kind === 'tool_result') {
    const callId = b.toolUseBlockId ?? b.blockId ?? `call_${sink.nextSeqHint()}`
    if (tools.emittedToolCompletions.has(callId)) return
    tools.emittedToolCompletions.add(callId)
    const argsSha256 = tools.toolArgsShaByCallId.get(callId) ?? remoteCanonicalSha256({})
    sink.emitToolCallObserved(callId, b.toolName, 'completed', argsSha256, ts)
  }
}

function handleLocalToolDetection(
  e: Extract<EngineEvent, { kind: 'tool_use_detected' | 'tool_result_detected' }>,
  ts: string,
  sink: PoolTurnEventSink,
  tools: LocalToolTrackingState,
): void {
  if (e.kind === 'tool_use_detected') {
    const callId = e.tool.id
    const args = isPlainRecord(e.tool.input) ? e.tool.input : {}
    if (!tools.emittedToolRequests.has(callId)) {
      tools.emittedToolRequests.add(callId)
      tools.toolArgsShaByCallId.set(callId, sink.emitToolCallRequest(callId, e.tool.name, args, ts))
    } else {
      const argsSha256 = remoteCanonicalSha256(args)
      tools.toolArgsShaByCallId.set(callId, argsSha256)
      sink.emitToolCallObserved(callId, e.tool.name, 'started', argsSha256, ts)
    }
    return
  }
  const callId = e.result.toolUseId
  if (tools.emittedToolCompletions.has(callId)) return
  tools.emittedToolCompletions.add(callId)
  const argsSha256 = tools.toolArgsShaByCallId.get(callId) ?? remoteCanonicalSha256({})
  sink.emitToolCallObserved(callId, e.result.toolName, 'completed', argsSha256, ts)
}

function handleLocalUsageOrStatusEvent(
  e: Extract<EngineEvent, { kind: 'call_usage' | 'usage' | 'turn_status' | 'error' | 'final' }>,
  ts: string,
  sink: PoolTurnEventSink,
  state: LocalStreamMutableState,
  onBudgetExceeded: () => void,
): void {
  if (e.kind === 'call_usage') {
    const guardResult = sink.recordCallUsage({
      sampleId: e.call.callId,
      scopeId: e.call.targetIds[0] ?? 'main',
      usage: normalizeEngineUsage(e.call.usage),
      ts,
    })
    if (guardResult.justTriggered) onBudgetExceeded()
  } else if (e.kind === 'usage') {
    state.latestTurnUsage = normalizeEngineUsage(e.usage)
    sink.recordEvidence('usage', state.latestTurnUsage)
  } else if (e.kind === 'turn_status') {
    const phase = e.status === null ? 'idle' : typeof e.status === 'string' ? e.status : e.status.status
    sink.emitTurnStatus(phase, ts)
  } else if (e.kind === 'error') {
    state.streamErrorCode = e.errorCode ?? e.errorClass ?? 'engine_error'
    sink.recordEvidence('error', { code: state.streamErrorCode })
  } else if (e.meta) {
    state.latestTurnUsage = normalizeEngineUsage(e.meta)
    sink.recordEvidence('final_meta', state.latestTurnUsage)
  }
}

function dispatchLocalEngineEvent(params: {
  readonly event: EngineEvent
  readonly defaultContextWindow: number
  readonly sink: PoolTurnEventSink
  readonly tools: LocalToolTrackingState
  readonly state: LocalStreamMutableState
  readonly onBudgetExceeded: () => void
}): void {
  const { event: e, sink, tools, state } = params
  const ts = sink.nowIso()
  switch (e.kind) {
    case 'block':
      handleLocalBlockEvent(e.block, ts, sink, tools)
      return
    case 'tool_use_detected':
    case 'tool_result_detected':
      handleLocalToolDetection(e, ts, sink, tools)
      return
    case 'permission_request':
      sink.emitPermissionRequest(e.request.requestId, e.request.toolName, 'engine_permission_request', ts)
      return
    case 'context_pressure':
      sink.emitContextPressure(
        e.pressure.usedTokens ?? 0,
        e.pressure.windowTokens ?? params.defaultContextWindow,
        e.pressure.usedRatio,
        ts,
      )
      return
    case 'context_compacted':
      sink.emitContextCompacted(e.compaction.strategy, ts, {
        beforeTokens: e.compaction.beforeTokens,
        afterTokens: e.compaction.afterTokens,
        clearedPromptCache: e.compaction.strategy === 'checkpoint_reset' ? true : undefined,
      })
      return
    case 'call_usage':
    case 'usage':
    case 'turn_status':
    case 'error':
    case 'final':
      handleLocalUsageOrStatusEvent(e, ts, sink, state, params.onBudgetExceeded)
      return
    default:
      return
  }
}

export class LocalPoolDriver extends BaseInferencePoolDriver<PoolAdmissionRecordBase> {
  static readonly buildLocalDriverCapabilityManifest = buildLocalDriverCapabilityManifest

  private readonly adapter: EngineAdapter
  private readonly toolBroker?: ToolBrokerServer
  private readonly jobRegistry?: ExecEnvJobRegistry
  private readonly defaultLeaseId?: string
  private readonly resolveCanonicalModel?: (logicalModel: string) => string
  private readonly resolveUpstreamModel?: (
    logicalModel: string,
    matched: LogicalModelCapability,
  ) => string
  private readonly onAdmitJournal?: LocalPoolDriverOptions['onAdmitJournal']
  private readonly onSubmitToolResult?: LocalPoolDriverOptions['onSubmitToolResult']
  private readonly onStopToolHost?: LocalPoolDriverOptions['onStopToolHost']
  private readonly sessionTotals: EngineSessionTotals
  private readonly toolUseIdToName: Map<string, string>

  constructor(opts: LocalPoolDriverOptions) {
    super(opts)
    this.adapter = opts.adapter
    this.toolBroker = opts.toolBroker
    this.jobRegistry = opts.jobRegistry
    this.defaultLeaseId = opts.defaultLeaseId
    this.resolveCanonicalModel = opts.resolveCanonicalModel
    this.resolveUpstreamModel = opts.resolveUpstreamModel
    this.onAdmitJournal = opts.onAdmitJournal
    this.onSubmitToolResult = opts.onSubmitToolResult
    this.onStopToolHost = opts.onStopToolHost
    this.sessionTotals = opts.sessionTotals ?? { totalCostUSD: 0, turns: 0 }
    this.toolUseIdToName = opts.toolUseIdToName ?? new Map<string, string>()
  }

  async probeCapabilities(): Promise<DriverCapabilityManifest> {
    return this.manifest
  }

  async admit(req: DriverTurnRequest): Promise<DriverAdmission> {
    const { validated, requiredCapabilities, matchedModel } = assertAdmitEligibility(
      this.manifest,
      req,
    )
    const admissionId = `adm_${randomUUID().replace(/-/g, '')}`
    const operationId = req.operationId ?? randomUUID()
    const laneGeneration = Math.max(1, Math.floor(req.laneGeneration ?? this.laneGeneration))
    const leaseId =
      req.leaseId ?? this.defaultLeaseId ?? `lease_${computeStickyHomeKey(validated.sessionKey)}`

    const record: PoolAdmissionRecordBase = {
      admissionId,
      operationId,
      laneGeneration,
      leaseId,
      request: validated,
      originalRequest: req,
      requiredCapabilities,
      matchedModel,
      dispatched: false,
      abandoning: false,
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
    return await this.runner.abandon(admissionId, reason)
  }

  dispatch(admissionId: string): AsyncIterable<NormalizedInferenceEvent> {
    return this.runner.dispatch(
      admissionId,
      (record) => {
        const canonicalModel = sanitizeModelId(
          this.resolveCanonicalModel?.(record.request.logicalModel),
          record.request.logicalModel,
        )
        const upstreamModel = sanitizeModelId(
          this.resolveUpstreamModel?.(record.request.logicalModel, record.matchedModel) ??
            record.matchedModel.upstreamModelId,
          canonicalModel,
        )
        return { canonicalModel, upstreamModel }
      },
      this.createLocalTransport(),
    )
  }

  private createLocalTransport(): PoolTurnTransport<PoolAdmissionRecordBase> {
    let observedNativeSessionId: string | null = null
    let onSessionId: ((sid: string) => void) | null = null

    return {
      prepareTurn: (ctx: PoolTurnContext<PoolAdmissionRecordBase>) => {
        if (this.toolBroker) {
          tightenToolBrokerPolicy(this.toolBroker, ctx.record.leaseId, ctx.record.requiredCapabilities)
        }
        observedNativeSessionId = this.adapter.nativeSessionId ?? ctx.req.nativeSessionId ?? null
        onSessionId = (sid: string) => {
          if (typeof sid === 'string' && sid.length > 0) observedNativeSessionId = sid
        }
        this.adapter.on('session_id', onSessionId)
      },
      runStream: async (
        ctx: PoolTurnContext<PoolAdmissionRecordBase>,
        sink: PoolTurnEventSink,
      ): Promise<PoolTurnTransportResult> => {
        const { record, req } = ctx
        const originalReq = record.originalRequest
        this.adapter.setModel(ctx.upstreamModel)
        if (req.reasoningEffort !== undefined) this.adapter.setEffortLevel(req.reasoningEffort)
        if (req.nativeSessionId && typeof this.adapter.setResumeSessionId === 'function') {
          this.adapter.setResumeSessionId(req.nativeSessionId)
        }
        const tools: LocalToolTrackingState = {
          emittedToolRequests: new Set(),
          emittedToolCompletions: new Set(),
          toolArgsShaByCallId: new Map(),
        }
        const state: LocalStreamMutableState = {}
        const turnParams: TurnParams = {
          input: toLocalTurnInput(req.input),
          ...(record.requiredCapabilities.readOnly ? { readOnly: true } : {}),
          serviceTier:
            ctx.serviceTier === 'fast' || ctx.serviceTier === 'ultrafast' ? ctx.serviceTier : null,
          requestId: req.requestId,
          turnKey: req.turnKey,
          ...(originalReq.creditBudgetFen === undefined
            ? {}
            : { creditBudgetFen: originalReq.creditBudgetFen }),
          ...(record.requiredCapabilities.consultTurn
            ? { consultTurn: originalReq.consultTurnConfig ?? { configVersion: 'v5', turnIndex: 1 } }
            : {}),
          onEvent: (event) =>
            dispatchLocalEngineEvent({
              event,
              defaultContextWindow: record.matchedModel.contextWindow ?? 0,
              sink,
              tools,
              state,
              onBudgetExceeded: () => {
                this.adapter.interrupt('system')
              },
            }),
          sessionTotals: this.sessionTotals,
          toolUseIdToName: this.toolUseIdToName,
        }

        const turnRun = this.adapter.submitTurn(turnParams)
        let submitError: Error | null = null
        try {
          await turnRun.submitted
        } catch (err) {
          submitError = err instanceof Error ? err : new Error(String(err))
          sink.recordEvidence('submit_error', submitError.message)
        }
        sink.emitDispatched({
          nativeSessionId:
            observedNativeSessionId ?? this.adapter.nativeSessionId ?? req.nativeSessionId ?? undefined,
          nativeTurnId: req.authorityTurnId ?? req.turnId,
        })

        let summary: TurnSummary | null = null
        try {
          summary = await turnRun.summary
        } catch {
          summary = null
        }
        const transportUsage = summary ? normalizeEngineUsage(summary.usage) : state.latestTurnUsage
        if (submitError !== null || state.streamErrorCode !== undefined || summary === null || summary.isError) {
          return {
            status: 'error',
            errorCode: state.streamErrorCode ?? summary?.errorClass ?? submitError?.message ?? 'engine_error',
            ...(transportUsage ? { transportUsage } : {}),
          }
        }
        return { status: 'success', ...(transportUsage ? { transportUsage } : {}) }
      },
      cleanup: () => {
        if (onSessionId) {
          this.adapter.off('session_id', onSessionId)
          onSessionId = null
        }
      },
    }
  }

  async submitToolResult(callId: string, result: ToolResultEnvelope): Promise<boolean> {
    return this.onSubmitToolResult ? Boolean(await this.onSubmitToolResult(callId, result)) : false
  }

  async submitPermissionDecision(permissionId: string, decision: unknown): Promise<boolean> {
    return this.adapter.sendPermissionResponse(permissionId, decision)
  }

  async interrupt(reason: 'user' | 'system' | string = 'system'): Promise<boolean> {
    for (const active of this.runner.activeByTurnId.values()) {
      active.interruptedReason ??= reason
    }
    return this.adapter.interrupt(reason === 'user' ? 'user' : 'system')
  }

  async interruptTurn(turnId: string, reason = 'system'): Promise<void> {
    const active = this.runner.activeByTurnId.get(turnId)
    if (active) active.interruptedReason ??= reason
    this.adapter.interrupt(reason === 'user' ? 'user' : 'system')
  }

  async stopLane(operationId: string, reason: string): Promise<StopLaneResult> {
    const leaseId =
      this.runner.operationToLease.get(operationId) ?? this.defaultLeaseId ?? operationId
    await this.adapter.shutdown()
    if (typeof this.adapter.waitForOutputDrain === 'function') {
      await this.adapter.waitForOutputDrain()
    }
    const reaped = await reapToolHostResources({
      leaseId,
      reason,
      jobRegistry: this.jobRegistry,
      toolBroker: this.toolBroker,
    })
    const toolHostStopped = this.onStopToolHost
      ? Boolean(await this.onStopToolHost(operationId, leaseId, reason))
      : true
    this.laneGeneration += 1
    return Object.freeze({
      driverStopped: true,
      toolHostStopped,
      ...(reaped.reapProof === undefined ? {} : { reapProof: reaped.reapProof }),
    })
  }
}
