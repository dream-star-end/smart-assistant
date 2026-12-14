import { randomUUID } from 'node:crypto'
import { isAllowedDelegateModel, isAntigravityEngineModel, STATIC_KEY_INBOUND_MODEL_IDS } from '@openclaude/protocol'
import { isTopLevelCollabAgent, isTopLevelInteractiveSessionKey } from './agentVisibility.js'
import { resolveMemberDelegationsPerTurn, type DelegateRuntimeHost } from './delegateRuntime.js'
import { observeNativeDelegation } from './engine/nativeDelegation.js'
import { nativeRuns } from './nativeRuns.js'

/** Capture the gateway owner at token issue, not from the hook's model-controlled
 * arguments. A reused token must never reserve against the next live turn. This
 * is an additional veto on existing hooks, not a new route to an engine. */
export function bindNativeHookAdmission(host: DelegateRuntimeHost, parent: string) {
  if (!observeNativeDelegation()) return
  const session = host.sessions.getByKey(parent)
  const key = session?._currentTurnKey
  const message = session?._runningClientMessageId ?? session?._currentDispatch?.clientMessageId
  const runner = session?.runner
  const model = runner?.model
  const owner = session?.userId
  const mode = session?._collabModeTurn
  return (tool: string, callId?: string, args: Readonly<Record<string, unknown>> = {}): boolean => {
    const engine = tool.toLowerCase() === 'invoke_subagent' ? 'antigravity' : 'ccb'
    if (engine === 'ccb' && (!/^(Agent|Task)$/i.test(tool) || !callId)) return false
    if (!model || !isAllowedDelegateModel(model) || model.endsWith('-remote') ||
        !(engine === 'antigravity' ? isAntigravityEngineModel(model) :
          STATIC_KEY_INBOUND_MODEL_IDS.includes(model))) return false
    // Model switching or a different execution target requires platform
    // routing. Do not interpret user-provided aliases as same-model evidence.
    if (Object.keys(args).some(k => /^(model|model_?id|model_?name|execution_?target)$/i.test(k))) return false
    if (!session || !key || !message || !runner || !observeNativeDelegation() ||
        session !== host.sessions.getByKey(parent) || session._currentTurnKey !== key ||
        session.userId !== owner || runner.model !== model || runner.executionBackend ||
        (session._runningClientMessageId ?? session._currentDispatch?.clientMessageId) !== message ||
        session.runner !== runner || runner.engineId !== engine ||
        session.parentSessionKey || !isTopLevelInteractiveSessionKey(parent) ||
        !isTopLevelCollabAgent(session.agentId) || session._turnReadOnly || session._advisorTurn ||
        session._collabModeTurn !== mode || !(mode === 'team' || mode === 'swarm') ||
        host._shuttingDown || nativeRuns.stopSignal(parent)?.aborted) return false
    // No stable id on some AGY versions. Never guess which receipt settled
    // such a hold; keep it until the owner closes and fence replay.
    return nativeRuns.reserve(parent, key, message, engine, callId ?? randomUUID(), () => {
      if (host._checkDelegateResourceGate({ parentBucketKey: parent })) return false
      const platform = host._memberDelegateGuard?.countFor(parent) ?? 0
      return platform + nativeRuns.capacity(parent).spent < resolveMemberDelegationsPerTurn()
    })
  }
}
