/**
 * Narrow Gateway HTTP route IO builders extracted from server.ts (OCV5-376 P2, OCV5-928).
 * Pure `gateway-interface` module: type-only imports so zero runtime cycles or scope violations occur.
 */
import type { GatewayRouteBuilderHost as Gateway } from '../contracts/gatewayHostPort.js'
import type { AppConfigRoutesIo } from './appConfig.js'
import type { ClientSessionsHttpIo } from './clientSessions.js'
import type { PlatformRoutesIo } from './platform.js'
import type { PreAuthRoutesIo } from './preAuth.js'
import type { SystemRoutesIo } from './system.js'
import type { WorkspaceApiRoutesIo } from './workspaceApi.js'

export function buildClientSessionsIo(gw: Gateway): ClientSessionsHttpIo {
  return {
    get clientBackgroundWork() { return gw.clientBackgroundWork },
    sendJson: (res, code, body) => gw.sendJson(res, code, body),
    readBody: (req, maxBytes) => gw.readBody(req, maxBytes),
    getUserId: (req) => gw.getUserId(req),
    sendSessionReadFailure: (res, error, sessionId, publicError) =>
      gw._sendSessionReadFailureBridge(res, error, sessionId, publicError),
    listSessions: () => gw.sessions.list(),
    preheatSessionOnOpen: (sessId, userId, row) => gw._preheatSessionOnOpen(sessId, userId, row),
    pendingPermissions: gw._pendingPermissions,
    delegateJobs: () => gw._delegateJobs,
    ensureDelegateInflightSurface: () => gw._ensureDelegateInflightSurface(),
    delegateCancelHost: () => gw._delegateCancelHost(),
    listCronJobsWithMeta: () => gw.cron?.listJobsWithMeta() ?? Promise.resolve([]),
    advisorConfigStore: () => gw.advisorConfigStore(),
  }
}

export function buildPreAuthRoutesIo(
  gw: Gateway,
  localHandlers: Pick<
    PreAuthRoutesIo,
    'dispatchLocalRelay' | 'searchProject' | 'embedQuery' | 'memoryEmbedLocal' | 'memoryDecideLocal' | 'verifySkillWriteCaller' | 'handleSystemHelp' | 'handleRemoteSwarmLocal' | 'handleToolBrokerLocal' | 'handleClusterWebhookIngress' | 'ultraOwner'
  >,
  jwtTtlSeconds: number,
): PreAuthRoutesIo {
  return {
    ...localHandlers,
    get verifiedSessionRoutes() { return gw.verifiedSessionRoutes },
    checkBridgeBypass: (...args) => gw.checkBridgeBypass(...args),
    skillSession: (key) => gw.sessions.getByKey(key),
    ultraSession(key, sid) {
      const doc = gw.advisorConfigStore().read()
      return { session: gw.sessions.getByKey(key), mode: doc.sessions[sid]?.mode ?? doc.defaultMode, rev: doc.rev }
    },
    delegateJobs: () => gw._delegateJobs,
    ensureDelegateInflightSurface: () => gw._ensureDelegateInflightSurface(),
    delegateCancelHost: () => gw._delegateCancelHost(),
    listCronJobsWithMeta: () => gw.cron?.listJobsWithMeta() ?? Promise.resolve([]),
    _handleSkillEvalGenStart: (...args) => gw._handleSkillEvalGenStart(...args),
    _handleSkillEvalGenStatus: (...args) => gw._handleSkillEvalGenStatus(...args),
    _handleSkillTrainRun: (...args) => gw._handleSkillTrainRun(...args),
    _handleSkillTrainStart: (...args) => gw._handleSkillTrainStart(...args),
    extractToken: (...args) => gw.extractToken(...args),
    readBody: (...args) => gw.readBody(...args),
    sendInternalError: (...args) => gw.sendInternalError(...args),
    sendJson: (...args) => gw.sendJson(...args),
    get deps() {
      return gw.deps
    },
    get log() {
      return gw.log
    },
    get rateLimiter() {
      return gw.rateLimiter
    },
    get JWT_TTL_SECONDS() {
      return jwtTtlSeconds
    },
  }
}

export function buildPlatformRoutesIo(gw: Gateway): PlatformRoutesIo {
  return {
    get containerBridgeRoutes() { return gw.containerBridgeRoutes },
    _delegateRunnerIdle: (...args) => gw._delegateRunnerIdle(...args),
    _ensureDelegateJobStore: (...args) => gw._ensureDelegateJobStore(...args),
    _getAgentsConfigUserView: (...args) => gw._getAgentsConfigUserView(...args),
    checkHttpAuth: (...args) => gw.checkHttpAuth(...args),
    checkInboundBypass: (...args) => gw.checkInboundBypass(...args),
    handleEnginePreheat: (...args) => gw.handleEnginePreheat(...args),
    handleTurnCancelIfQueued: (...args) => gw.handleTurnCancelIfQueued(...args),
    handleTurnDispatchState: (...args) => gw.handleTurnDispatchState(...args),
    handleTurnRejectIfAbsent: (...args) => gw.handleTurnRejectIfAbsent(...args),
    handleWechatInbound: (...args) => gw.handleWechatInbound(...args),
    handleWechatInboundCompensate: (...args) => gw.handleWechatInboundCompensate(...args),
    handleWechatStop: (...args) => gw.handleWechatStop(...args),
    isHttps: (...args) => gw.isHttps(...args),
    readBody: (...args) => gw.readBody(...args),
    sendError: (...args) => gw.sendError(...args),
    sendInternalError: (...args) => gw.sendInternalError(...args),
    sendJson: (...args) => gw.sendJson(...args),
    setSessionCookie: (...args) => gw.setSessionCookie(...args),
    refreshRuntimeConfig: () => gw.refreshRuntimeConfig(),
    get _runLog() {
      return gw._runLog
    },
    get _runtimeRecycleDrainCoordinator() {
      return gw._runtimeRecycleDrainCoordinator
    },
    set _runtimeRecycleDrainCoordinator(value) {
      gw._runtimeRecycleDrainCoordinator = value
    },
    get _runtimeRecycleDrainUntil() {
      return gw._runtimeRecycleDrainUntil
    },
    set _runtimeRecycleDrainUntil(value) {
      gw._runtimeRecycleDrainUntil = value
    },
    get _runtimeRecycleIngressActive() {
      return gw._runtimeRecycleIngressActive
    },
    get _localExecution() {
      return gw._localExecution
    },
    get deps() {
      return gw.deps
    },
    get log() {
      return gw.log
    },
    get sessions() {
      return gw.sessions
    },
  }
}

export function buildSystemRoutesIo(gw: Gateway): SystemRoutesIo {
  return {
    getUserId: (...args) => gw.getUserId(...args),
    readBody: (...args) => gw.readBody(...args),
    sendJson: (...args) => gw.sendJson(...args),
    getRuntimeConfigHealthz: () => gw.getRuntimeConfigHealthz(),
    get _dispatchAuthority() {
      return gw._dispatchAuthority
    },
    get _durableTurnDispatchReady() {
      return gw._durableTurnDispatchReady
    },
    get _runLog() {
      return gw._runLog
    },
    get deps() {
      return gw.deps
    },
    get log() {
      return gw.log
    },
    get sessions() {
      return gw.sessions
    },
    get webhookRouter() {
      return gw.webhookRouter
    },
  }
}

export function buildAppConfigRoutesIo(gw: Gateway): AppConfigRoutesIo {
  return {
    sendError: (...args) => gw.sendError(...args),
    sendJson: (...args) => gw.sendJson(...args),
    getServerFeatures: () => gw.getRuntimeServerFeatures(),
    getRuntimeConfigMeta: () => gw.getRuntimeConfigMeta(),
    get deps() {
      return gw.deps
    },
  }
}

export function buildWorkspaceApiRoutesIo(
  gw: Gateway,
  handlers: Pick<WorkspaceApiRoutesIo, 'board' | 'preflightStages' | 'getRunSnapshots' | 'handleCodexNative'>,
): WorkspaceApiRoutesIo {
  return {
    ...handlers,
    _getAgentsConfigUserView: (...args) => gw._getAgentsConfigUserView(...args),
    _handleTaskItem: (...args) => gw._handleTaskItem(...args),
    _handleTasksApi: (...args) => gw._handleTasksApi(...args),
    _handleWebhooksApi: (...args) => gw._handleWebhooksApi(...args),
    _handleWebhook: (...args) => gw._handleWebhook(...args),
    _handleWebhookTest: (...args) => gw._handleWebhookTest(...args),
    _handleWechat: (...args) => gw._handleWechat(...args),
    checkBridgeBypass: (...args) => gw.checkBridgeBypass(...args),
    getUserId: (...args) => gw.getUserId(...args),
    handleApiFile: (...args) => gw.handleApiFile(...args),
    handleCronApi: (...args) => gw.handleCronApi(...args),
    handleCronChannels: (...args) => gw.handleCronChannels(...args),
    handleCronItem: (...args) => gw.handleCronItem(...args),
    handleCronRun: (...args) => gw.handleCronRun(...args),
    handleCronRuns: (...args) => gw.handleCronRuns(...args),
    handleMediaGet: (...args) => gw.handleMediaGet(...args),
    handleOAuthCallback: (...args) => gw.handleOAuthCallback(...args),
    handleOAuthStart: (...args) => gw.handleOAuthStart(...args),
    handleSearch: (...args) => gw.handleSearch(...args),
    handleUpload: (...args) => gw.handleUpload(...args),
    handleChunkedUpload: (...args) => gw.handleChunkedUpload(...args),
    readBody: (...args) => gw.readBody(...args),
    sendInternalError: (...args) => gw.sendInternalError(...args),
    sendJson: (...args) => gw.sendJson(...args),
    verifyCommercialJwt: (...args) => gw.verifyCommercialJwt(...args),
    get _taskStore() {
      return gw._taskStore
    },
    get deps() {
      return gw.deps
    },
    get log() {
      return gw.log
    },
    get webhookRouter() {
      return gw.webhookRouter
    },
  }
}
