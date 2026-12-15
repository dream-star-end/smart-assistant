import { isAllowedDelegateModel, isCodexManagedProbeModel, isHiddenSystemAgentId, type UltraConsentRequest, type UltraConsentResult } from '@openclaude/protocol'
import { ULTRA_CONSENT, type UltraSessionLookup } from '../contracts/ultraConsentPort.js'

// Called only after bridge signature, replay and container owner checks.
// Synchronous check-and-delete: a parallel tab cannot spend the same offer.
export function decideUltraConsent(actor: string, sid: string, request: UltraConsentRequest,
                                   lookup: UltraSessionLookup): UltraConsentResult {
  const key = 'agent:' + request.agentId + ':webchat:dm:' + sid
  const { session, mode, rev } = lookup(key, sid)
  const slot = session?.[ULTRA_CONSENT]
  const block = (reason: 'session' | 'expired' | 'mismatch'): UltraConsentResult => {
    // A background capability read from a different tab must not cancel
    // another tab's live decision. Only an explicit matching send can spend it.
    if (slot && request.action === 'authorize' && slot.offer.id === request.id) slot.finish(false)
    return { state: 'blocked', reason }
  }
  if (!session || session.sessionKey !== key || isHiddenSystemAgentId(request.agentId) || session.agentId !== request.agentId ||
      !['master:' + actor, actor, 'default'].includes(session.userId ?? '') ||
      session._turnReadOnly || session._advisorTurn || session.parentSessionKey || session._modelSwitchTransition ||
      !Number.isSafeInteger(rev) || mode !== request.mode || !isCodexManagedProbeModel(request.model) ||
      !isAllowedDelegateModel(request.model) || !session.runner || (slot && session.runner.engineId !== slot.engineId) ||
      session.runner.model !== request.model || session.runner.executionBackend) return block('session')
  if (!slot) return { state: 'blocked', reason: request.action === 'prepare' ? 'worker' : 'expired' }
  const { offer, prepared } = slot
  if (request.action === 'authorize' && request.id !== offer.id) return block('expired')
  if (!slot.valid() || offer.session !== key || offer.model !== request.model || offer.mode !== mode ||
      (prepared && (prepared.actor !== actor || prepared.rev !== rev))) return block('expired')
  if (request.action === 'prepare') {
    slot.prepared ??= { actor, rev }
    return { state: 'offered', id: offer.id, expiresAt: offer.expiresAt }
  }
  if (!prepared || request.digest !== slot.digest) return block('mismatch')
  slot.finish(true)
  return { state: 'accepted', id: offer.id }
}
