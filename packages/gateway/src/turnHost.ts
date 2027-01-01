/**
 * Turn composition for a gateway. Admission, preheating and advisor requests
 * must use the same route policy. Nothing is registered merely by importing it.
 */
import { connectTurnJournal, releaseTurnJournal, startTurnObservers, _recoverTurnDispatchInbox } from './turnGatewayLifecycle.js'
import { registerGatewayPort } from './gatewayTypes.js'
import { hashConsultTurnToken, verifyDelegateContextToken } from './callerIdentity.js'
import type { LocalExecutionPort, SessionPreheatPort } from './contracts/gatewayPorts.js'
import type { LoadMediaAlbum } from './contracts/featurePorts.js'
import { bindTurnDecisions, type DecisionOwner } from './turnDecisions.js'
import { advisorChoices, type AdvisorAdmissionPort } from './advisorHandlers.js'
import {
  DISCONNECTED_ASK_USER_DETACH_MS, __setDisconnectedAskUserDetachMsForTests,
  _persistDetachedAskUserCard as _persistDetachedAskUserCardImpl,
  _patchDetachedAskUserResolved as _patchDetachedAskUserResolvedImpl,
} from './askUserPermissions.js'
import { attachGatewayAssistant, notifyAssistantDecision } from './gatewayAssistantHost.js'
import { type TurnHandlerHost, TurnSessionRuntime, HttpPromptQueueClient, PromptQueueClientError, readPromptQueueClientConfig } from './turnSessionRuntime.js'
import { bindBoardAutomation, bindWorkspaceBoard, createTaskboardPreflight, installAssistantBoardPort, projectTaskboardRunSnapshots } from './taskboard/hostBindings.js'
import { runSessionPreheat, validateEnginePreheatBody } from './sessionPreheat.js'
import { bindSkillWork, gatewaySkillJobs, type SkillWorkOwner } from './skillGatewayJobs.js'
import {
  handleMemoryDecideLocal,
  handleMemoryEmbedLocal,
  MEMORY_DECIDE_LOCAL_MAX_BODY_BYTES,
  MEMORY_EMBED_LOCAL_MAX_BODY_BYTES,
  type MemoryManagedLocalRequest,
} from './memoryManagedLocal.js'
import { scheduleMediaBackfill } from './mediaBackfill.js'
import { createDreamService, createDreamOptimizer, dreamOperations } from './autoDreamGatewayServices.js'
import {
  decideLocalExecution, resolveLocalExecutionIfEnforced, localExecutionOverride, resolveExecutionModel,
  EXECUTION_MODEL_FALLBACK_ROUTE, resolveSyntheticTurnModel, downgradeSyntheticCodex,
  readLiveRunnerModel, peekLiveRunnerModel, liveSessionModelUnusableReason, liveSessionReuseSkipReason,
  EXECUTION_MODEL_FALLBACK, SYNTHETIC_TURN_NON_CODEX_MODEL_DEFAULT,
  TICKETLESS_INBOUND_LIVE_SESSION_FALLBACK_WARN, TICKETLESS_LIVE_SESSION_REPLACING_REASON,
} from './localExecution.js'
import {
  _buildCodexAdmitRouteOverride, _buildSafeCodexRouteOverride, _buildSafeAntigravityRouteOverride,
  _buildSafeZcodeRouteOverride, _buildSafeGrokRouteOverride, CODEX_OFFICIAL_RELAY_PROVIDER_ID,
  CODEX_API_RELAY_ROUTE_KEYS, CODEX_OFFICIAL_RELAY_BASE_PATH, CODEX_ROUTE_PROVIDER_ID_RE,
  CODEX_ROUTE_BASE_URL_MAX, CODEX_ROUTE_PROVIDER_NAME_MAX,
} from './routeOverrides.js'

export {
  type TurnHandlerHost, TurnSessionRuntime, HttpPromptQueueClient, PromptQueueClientError,
  readPromptQueueClientConfig, bindTurnDecisions, type DecisionOwner, runSessionPreheat,
  validateEnginePreheatBody, decideLocalExecution, resolveLocalExecutionIfEnforced,
  localExecutionOverride, resolveExecutionModel, EXECUTION_MODEL_FALLBACK_ROUTE,
  resolveSyntheticTurnModel, downgradeSyntheticCodex, readLiveRunnerModel, peekLiveRunnerModel,
  liveSessionModelUnusableReason, liveSessionReuseSkipReason, EXECUTION_MODEL_FALLBACK,
  SYNTHETIC_TURN_NON_CODEX_MODEL_DEFAULT, TICKETLESS_INBOUND_LIVE_SESSION_FALLBACK_WARN,
  TICKETLESS_LIVE_SESSION_REPLACING_REASON, _buildSafeCodexRouteOverride,
  _buildSafeAntigravityRouteOverride, _buildSafeZcodeRouteOverride, _buildSafeGrokRouteOverride,
  CODEX_OFFICIAL_RELAY_PROVIDER_ID, CODEX_API_RELAY_ROUTE_KEYS, CODEX_OFFICIAL_RELAY_BASE_PATH,
  CODEX_ROUTE_PROVIDER_ID_RE, CODEX_ROUTE_BASE_URL_MAX, CODEX_ROUTE_PROVIDER_NAME_MAX,
  DISCONNECTED_ASK_USER_DETACH_MS, __setDisconnectedAskUserDetachMsForTests,
  _persistDetachedAskUserCardImpl as _persistDetachedAskUserCard, _patchDetachedAskUserResolvedImpl as _patchDetachedAskUserResolved, advisorChoices,
  bindBoardAutomation, attachGatewayAssistant, bindSkillWork, type SkillWorkOwner, dreamOperations,
}

export function createAdvisorAdmission(
  defaults: Omit<AdvisorAdmissionPort, 'codexRoute' | 'antigravityRoute'>,
): Readonly<AdvisorAdmissionPort> {
  return Object.freeze({
    ...defaults,
    codexRoute: _buildCodexAdmitRouteOverride,
    antigravityRoute: _buildSafeAntigravityRouteOverride,
  })
}

/**
 * Queue replay and shutdown must use the same owner as the live journal.
 * Binding is inert: connect only after boot recovery, detach only after drain.
 */
export function bindTurnLifecycle(owner: ThisParameterType<typeof connectTurnJournal> & ThisParameterType<typeof startTurnObservers>) {
  return {
    connect: connectTurnJournal.bind(owner),
    observe: startTurnObservers.bind(owner),
    recover: _recoverTurnDispatchInbox.bind(owner),
    release: releaseTurnJournal.bind(owner),
  }
}

export function installTurnHost() {
  const local: LocalExecutionPort = {
    resolveLocalExecutionIfEnforced,
    localExecutionOverride,
    resolveSyntheticTurnModel,
    resolveExecutionModel,
  }
  const preheat: SessionPreheatPort = { validateEnginePreheatBody, runSessionPreheat }
  registerGatewayPort('localExecution', local)
  registerGatewayPort<LoadMediaAlbum>('mediaAlbum', () => import('./mediaGarden.js'))
  installAssistantBoardPort()
  TurnSessionRuntime.installFeaturePorts()
  registerGatewayPort('preheat', preheat)
  registerGatewayPort('preheatCodexRoute', _buildSafeCodexRouteOverride)
  return { local, preheat }
}

/** Both execution roles own these loopback handlers. The shared HTTP shell
 * supplies the authorized request metadata and a per-request bounded reader. */
export function bindManagedMemory() {
  return {
    // Only the execution role owns the caller key. The shared listener
    // never imports verification state or accepts model-supplied claims.
    verifySkillWriteCaller(raw: string) {
      const claims = verifyDelegateContextToken(raw)
      if (claims?.v !== 1 || claims.depth !== 0) return
      const { agentId, sessionKey, traceId } = claims
      return { agentId, sessionKey, traceId, callerHash: hashConsultTurnToken(raw) }
    },
    memoryEmbedLocal(input: Omit<MemoryManagedLocalRequest, 'readBody'>, read: (limit: number) => Promise<string>) {
      return handleMemoryEmbedLocal({ ...input, readBody: () => read(MEMORY_EMBED_LOCAL_MAX_BODY_BYTES) })
    },
    memoryDecideLocal(input: Omit<MemoryManagedLocalRequest, 'readBody'>, read: (limit: number) => Promise<string>) {
      return handleMemoryDecideLocal({ ...input, readBody: () => read(MEMORY_DECIDE_LOCAL_MAX_BODY_BYTES) })
    },
  }
}

export function createSkillStores() {
  return {
    training: gatewaySkillJobs.training(),
    evaluation: gatewaySkillJobs.evaluation(),
    generation: gatewaySkillJobs.generation(),
  }
}

type WorkspaceServices = Pick<
  Parameters<typeof import('./routes/gatewayRouteIoHandlers.js').buildWorkspaceApiRoutesIo>[1],
  'board' | 'preflightStages' | 'getRunSnapshots'
>

/** Read the live session list and agent config only at request time. */
export function bindWorkspaceFeatures(
  owner: object,
  config: () => Parameters<typeof createTaskboardPreflight>[0],
  lookup: Parameters<typeof projectTaskboardRunSnapshots>[1],
  warn: (err: unknown) => void,
): WorkspaceServices {
  return {
    board: bindWorkspaceBoard(() => notifyAssistantDecision(owner, warn)),
    preflightStages: stages => createTaskboardPreflight(config())(stages),
    getRunSnapshots: runs => projectTaskboardRunSnapshots(runs, lookup),
  }
}

// One gateway creates both services after the notification and session ports
// are ready. Keep all live state behind callbacks, including the lazy job store.
type DreamPorts = Parameters<typeof createDreamService>[0]
type OptimizerPorts = Parameters<typeof createDreamOptimizer>[0]
export function createTurnMaintenance(
  dream: Omit<DreamPorts, 'indexMedia'>,
  optimizer: Omit<OptimizerPorts, 'log'>,
) {
  return {
    learning: createDreamService({ ...dream, indexMedia: scheduleMediaBackfill }),
    optimizer: createDreamOptimizer({ ...optimizer, log: dream.log }),
  }
}
