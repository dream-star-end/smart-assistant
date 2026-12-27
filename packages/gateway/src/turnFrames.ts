// Keep the historical frame API for server.ts and existing turn consumers.
export {
  ACTIVE_TURN_REPLAY_CANDIDATE_MAX,
  _helloTurnStatusResendPhase,
  _matchActiveTurnReplayCandidate,
  _noteActiveTurnReplayServed,
  _shouldInterruptUnknownInFlight,
  _shouldPushTurnInterruptedFinal,
  _turnStatusWireFields,
  _unservedActiveTurnReplay,
  preparedModelSwitchCatchupFrame,
} from './contracts/routeHelloReplay.js'
export {
  type PrivateRoutingFields,
  _parseConnectionTraceIdFromUpgrade,
  _stripPrivateRoutingFields,
} from './contracts/routeWireFrames.js'

export { buildSessionCrashNotice } from './contracts/sessionCrashNotice.js'
export { userSentTurnFrames } from './contracts/routeWireFrames.js'

export {
  _buildTurnTraceContext, type TrustedUpstreamQuotaMetadata, _extractTrustedUpstreamQuotaError,
  _buildEngineErrorFrame, _earlyRejectErrorFrames, sessionStartFailureCode,
  sessionStartFailureErrorCode, sessionStartFailureMessage, _inheritOutboundRouting,
  _buildTurnStatusFrame, _buildContextRebuiltFrame, GATEWAY_TERMINAL_CODE_MESSAGES,
  _safeErrorFrameDetail,
} from './contracts/turnPresentation.js'
