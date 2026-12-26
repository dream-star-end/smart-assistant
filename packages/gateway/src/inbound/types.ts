/**
 * Shared types for the modular inbound dispatch pipeline (`packages/gateway/src/inbound/*`).
 * Type-only imports so no runtime edge or file cycle is ever created (OCV5-928).
 */
import type { ChannelAdapter } from '@openclaude/plugin-sdk'
import type {
  CollaborationMode,
  ExpertTeamPayload,
  InboundFrame,
  OutboundCallUsage,
  OutboundCodexBilling,
  OutboundError,
  OutboundExternalEngineBilling,
  OutboundMessage,
  OutboundTurnStatus,
  OutboundTurnUsage,
  RoundtableHandoffPayload,
  ServiceTier,
} from '@openclaude/protocol'
import type { AgentDef } from '@openclaude/storage'
import type { GatewayStreamEvent } from '../ccbMessageParser.js'
import type { CodexProviderConfigOverride } from '../engine/codexShared.js'
import type { TurnExecutionDescriptor } from '../modelAuthority.js'
import type { GatewayHostPort as Gateway } from '../contracts/gatewayHostPort.js'
import type { PromptQueueExternalTurnReservation } from '../session/types.js'
import type { AgentSession } from '../sessionTypes.js'

export interface InboundDispatchHost {
  _failClosedOnRunningCasMiss: typeof import('../turnDispatchInbox.js').failClosedOnRunningCasMiss
  _adoptOrphanedStdoutWaitDelegates: Gateway['_adoptOrphanedStdoutWaitDelegates']
  _ensureRemoteSwarmRuntime: Gateway['_ensureRemoteSwarmRuntime']
  _freezeAdvisorTurn: Gateway['_freezeAdvisorTurn']
  _getAgentsConfig: Gateway['_getAgentsConfig']
  _hiddenDelegateGuard: Gateway['_hiddenDelegateGuard']
  _isIdempotencyDuplicate: Gateway['_isIdempotencyDuplicate']
  _mapLocalExecutionError: Gateway['_mapLocalExecutionError']
  _markIdempotencyKey: Gateway['_markIdempotencyKey']
  _memberDelegateGuard: Gateway['_memberDelegateGuard']
  _outboundRing: Gateway['_outboundRing']
  _admittedClientTurnMeta?: Gateway['_admittedClientTurnMeta']
  _delegateQueueWaiters?: Gateway['_delegateQueueWaiters']
  _interruptDelegationsForParent?: Gateway['_interruptDelegationsForParent']
  _pendingPermissions: Gateway['_pendingPermissions']
  _promptQueueExecutionFenceByFrame: Gateway['_promptQueueExecutionFenceByFrame']
  _promptQueueLifecycleByFrame: Gateway['_promptQueueLifecycleByFrame']
  _recordRingEvictions: Gateway['_recordRingEvictions']
  _runDelegateTask: Gateway['_runDelegateTask']
  _runLog: Gateway['_runLog']
  _runtimeRecycleDrainUntil: Gateway['_runtimeRecycleDrainUntil']
  _runtimeRecycleIngressActive: Gateway['_runtimeRecycleIngressActive']
  _seenIdempotencyKeys: Gateway['_seenIdempotencyKeys']
  _sendAdapterOutboundMessage: Gateway['_sendAdapterOutboundMessage']
  _sendStampedSessionFrame: Gateway['_sendStampedSessionFrame']
  _settlePendingPermissionsForStop?: Gateway['_settlePendingPermissionsForStop']
  _shuttingDown: Gateway['_shuttingDown']
  _skillShadowReporter: Gateway['_skillShadowReporter']
  _syntheticTurnBarriers: Gateway['_syntheticTurnBarriers']
  _turnDelegatedNonHiddenByParent: Gateway['_turnDelegatedNonHiddenByParent']
  _updateWechatIdempotency: Gateway['_updateWechatIdempotency']
  autoDream: Gateway['autoDream']
  autoDreamOptimizer: Gateway['autoDreamOptimizer']
  clientsByPeer: Gateway['clientsByPeer']
  deliver: Gateway['deliver']
  deps: Gateway['deps']
  flushCcbLocalAgentPendingOnFinalize: Gateway['flushCcbLocalAgentPendingOnFinalize']
  handleCcbLocalAgentDelivered: Gateway['handleCcbLocalAgentDelivered']
  handleCcbLocalAgentNotification: Gateway['handleCcbLocalAgentNotification']
  lastActiveChannel: Gateway['lastActiveChannel']
  log: Gateway['log']
  rateLimiter: Gateway['rateLimiter']
  router: Gateway['router']
  sessions: Gateway['sessions']
  trustedGoalFrames: Gateway['trustedGoalFrames']
}

export type InboundMessageFrame = Extract<InboundFrame, { type: 'inbound.message' }>

export interface InboundFrameInternals {
  _userId?: unknown
  _goalState?: unknown
  _syntheticBarrierOwner?: unknown
  _idempotencyPreReserved?: unknown
  _masterHistoricalMessages?: unknown
  _rateLimitChannel?: unknown
  _skipRateLimit?: unknown
  _lastActiveChannel?: unknown
  _lastActivePeerId?: unknown
  _workspaceMode?: unknown
  /** Master-only: chat project of this session, injected on frames routed to a desktop. */
  _chatProjectId?: unknown
  _cronBoardProjectId?: unknown
  _wechatDispatchStarted?: unknown
  _onSyntheticQueued?: unknown
  _antigravitySwarmAllowedModels?: unknown
  _creditBudget?: unknown
  __oc_codex_route?: unknown
  __oc_grok_route?: unknown
  __oc_zcode_route?: unknown
  __oc_antigravity_route?: unknown
  __oc_prompt_queue_preflight_rejection?: {
    disposition: 'user_action_required' | 'retryable'
    reasonCode: string
  }
  traceId?: unknown
  clientTraceId?: unknown
  clientMessageId?: unknown
  model?: unknown
  modelSwitchId?: unknown
  effortLevel?: unknown
  serviceTier?: unknown
  requestId?: unknown
  teamMode?: unknown
  swarmMode?: unknown
  swarmAllowCrossFamily?: unknown
  collabMode?: unknown
  advisorModel?: unknown
  expertTeam?: unknown
  roundtableHandoff?: unknown
}

export type ExtendedInboundMessage = InboundMessageFrame & InboundFrameInternals

export interface SavedMedia {
  mediaIndex: number
  kind: string
  path: string
  name: string
  mimeType: string
  sizeHint: string
  url?: string
  sizeBytes?: number
}

export interface ExtractedTurnOptions {
  activeUserId: string
  safeServiceTier: ServiceTier | null
  safeEffortLevel: string | null | undefined
  safeModel: string | undefined
  safeModelSwitchId: string | undefined
  safeRequestId: string | undefined
  safeClientMessageId: string | undefined
  safeWorkspaceMode: ReturnType<typeof import('@openclaude/protocol').parseSessionWorkspaceMode> | undefined
  inboundCollabMode: CollaborationMode
  swarmMode: boolean
  safeExpertTeam: ExpertTeamPayload | undefined
  safeRoundtableHandoff: RoundtableHandoffPayload | undefined
  safeCodexRoute: CodexProviderConfigOverride | null
  safeGrokRoute: ReturnType<typeof import('../routeOverrides.js')._buildSafeGrokRouteOverride>
  safeZcodeRoute: ReturnType<typeof import('../routeOverrides.js')._buildSafeZcodeRouteOverride>
  safeAntigravityRoute: ReturnType<typeof import('../routeOverrides.js')._buildSafeAntigravityRouteOverride>
  effectiveToolsets: string[] | undefined
  effectiveAgent: AgentDef
}

export interface OutboundFrameBuilders {
  buildImageErrorFrame(input: {
    code: OutboundError['code']
    message: string
    detail?: string
  }): OutboundError & { _userId?: string }
  buildApiErrorBlockFrame(input: {
    code: OutboundError['code']
    message: string
    detail: string
  }): OutboundError & { _userId?: string }
  buildTurnUsageFrame(
    clientMessageId: string,
    usage: OutboundTurnUsage['usage'],
  ): OutboundTurnUsage & { _userId?: string }
  buildCallUsageFrame(
    clientMessageId: string,
    call: OutboundCallUsage['call'],
  ): OutboundCallUsage & { _userId?: string }
  buildPermissionRequestFrame(input: {
    requestId: string
    toolName: string
    toolUseId?: string
    inputPreview: string
    inputJson: Record<string, unknown>
    expiresAt: number
  }): Record<string, unknown>
  buildTurnStatusFrame(
    status: Extract<GatewayStreamEvent, { kind: 'turn_status' }>['status'],
  ): OutboundTurnStatus & { _userId?: string }
  buildCodexBillingFrame(
    e: Extract<GatewayStreamEvent, { kind: 'codex_billing' }>,
  ): OutboundCodexBilling & { _userId?: string; authRotatedInTurn?: boolean }
  buildExternalBillingFrame(
    e: Extract<GatewayStreamEvent, { kind: 'external_billing' }>,
  ): OutboundExternalEngineBilling & { _userId?: string }
  buildEngineErrorFrame(e: Extract<GatewayStreamEvent, { kind: 'error' }>): OutboundError & { _userId?: string }
}

export interface ExternalImageEditQueueState {
  completed: boolean
  reservation?: PromptQueueExternalTurnReservation
  lifecycleOwned: boolean
  persistAttempted: boolean
  terminalText?: string
  error?: unknown
  jobId: string | null
  outputPath: string | null
}

export interface InboundStageDelivery {
  out: OutboundMessage & { _userId?: string }
  adapter?: ChannelAdapter
  session: AgentSession
  sessionKey: string
  turnTraceId: string
  turnAuthority?: TurnExecutionDescriptor
}
