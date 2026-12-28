/** An ask-user response and a consult must see the same live Gateway instance:
 * neither the current session map nor pending permissions are copied. */
import type { AdvisorHandlersHost } from './advisorHandlers.js'
import type { AskUserPermissionsHost } from './askUserPermissions.js'
import {
  advisorConsultStore, _ensureConsultBillingProjection, advisorConfigStore,
  _projectAdvisorConsultSettled, _adviceFromConsult, _advisorSessionKey, _closeStaleConsult,
  _presentConsultBody, _presentExistingConsult, _freezeAdvisorTurn, _invocationFromLiveConsultTool,
  handleConsultAdvisor, _loadConsultHistoryTape, _resolveAdvisorConsultExecution,
  _spawnCcbAdvisorConsult, _advisorConsultRouteOverride, _spawnAdvisorConsult,
} from './advisorHandlers.js'
import {
  handlePermissionResponse, _broadcastPermissionSettled, handleEngineAskUser,
  _finishInWindowAskUserWait, _compensateInWindowAskUserAnswer, _loadDetachedAskUserCard,
  _hydrateDetachedAskUserPending, _submitDetachedAskUserAnswer, _forceDenyPendingPermission,
  _reapCrashedSessionPendingPermissions, _settlePendingPermissionsForStop, _autoDenyPendingPermissions,
  _handlePeerBrowserPresence, _sweepStalePendingPermissions,
} from './askUserPermissions.js'

export type DecisionOwner = AdvisorHandlersHost & AskUserPermissionsHost

export function bindTurnDecisions(owner: DecisionOwner) {
  return {
    advisor: {
      advisorConsultStore: advisorConsultStore.bind(owner),
      ensureConsultBillingProjection: _ensureConsultBillingProjection.bind(owner),
      advisorConfigStore: advisorConfigStore.bind(owner),
      projectAdvisorConsultSettled: _projectAdvisorConsultSettled.bind(owner),
      adviceFromConsult: _adviceFromConsult.bind(owner),
      advisorSessionKey: _advisorSessionKey.bind(owner),
      closeStaleConsult: _closeStaleConsult.bind(owner),
      presentConsultBody: _presentConsultBody.bind(owner),
      presentExistingConsult: _presentExistingConsult.bind(owner),
      freezeAdvisorTurn: _freezeAdvisorTurn.bind(owner),
      invocationFromLiveConsultTool: _invocationFromLiveConsultTool.bind(owner),
      handleConsultAdvisor: handleConsultAdvisor.bind(owner),
      loadConsultHistoryTape: _loadConsultHistoryTape.bind(owner),
      resolveAdvisorConsultExecution: _resolveAdvisorConsultExecution.bind(owner),
      spawnCcbAdvisorConsult: _spawnCcbAdvisorConsult.bind(owner),
      advisorConsultRouteOverride: _advisorConsultRouteOverride.bind(owner),
      spawnAdvisorConsult: _spawnAdvisorConsult.bind(owner),
    },
    permissions: {
      handlePermissionResponse: handlePermissionResponse.bind(owner),
      broadcastPermissionSettled: _broadcastPermissionSettled.bind(owner),
      handleEngineAskUser: handleEngineAskUser.bind(owner),
      finishInWindowAskUserWait: _finishInWindowAskUserWait.bind(owner),
      compensateInWindowAskUserAnswer: _compensateInWindowAskUserAnswer.bind(owner),
      loadDetachedAskUserCard: _loadDetachedAskUserCard.bind(owner),
      hydrateDetachedAskUserPending: _hydrateDetachedAskUserPending.bind(owner),
      submitDetachedAskUserAnswer: _submitDetachedAskUserAnswer.bind(owner),
      forceDenyPendingPermission: _forceDenyPendingPermission.bind(owner),
      reapCrashedSessionPendingPermissions: _reapCrashedSessionPendingPermissions.bind(owner),
      settlePendingPermissionsForStop: _settlePendingPermissionsForStop.bind(owner),
      autoDenyPendingPermissions: _autoDenyPendingPermissions.bind(owner),
      handlePeerBrowserPresence: _handlePeerBrowserPresence.bind(owner),
      sweepStalePendingPermissions: _sweepStalePendingPermissions.bind(owner),
    },
  }
}
