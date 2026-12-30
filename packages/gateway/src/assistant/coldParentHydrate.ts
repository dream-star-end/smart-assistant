import type { IncomingMessage } from 'node:http'
import type { AgentDef } from '@openclaude/storage'
import type { GatewayRouteBuilderHost as Gateway } from '../contracts/gatewayHostPort.js'
import type { OriginWebchatSession } from '../cronOriginSession.js'
import { localExecutionOverride, resolveLocalExecutionIfEnforced } from '../localExecution.js'
import { sameAssistantUserId } from './operations.js'
import { isAssistantOrchestratorSession } from './orchestratorGuard.js'

/**
 * Lazily hydrates a cold assistant orchestrator parent session in `gw.sessions`
 * when a container restarted and no WS turn has recreated it yet (e.g. mobile
 * chatApp shortcut confirmation calling `/api/assistant/confirmations/:id/resolve`).
 * Prevents spurious `409 PARENT_NOT_LIVE` while staying strictly scoped to
 * registered assistant orchestrator sessions.
 */
export async function hydrateColdAssistantParent(
  gw: Gateway,
  req: IncomingMessage,
  origin: OriginWebchatSession,
  canonicalUid?: string,
  fallbackUserId?: string,
): Promise<boolean> {
  if (gw.sessions.getByKey(origin.sessionKey)) return true
  if (!isAssistantOrchestratorSession(origin.sessionKey)) return false
  if (typeof gw.sessions.getOrCreate !== 'function') return false
  try {
    const agentsCfg =
      typeof gw._getAgentsConfigUserView === 'function'
        ? await gw._getAgentsConfigUserView()
        : gw.deps?.agentsConfig
    const agentDef: AgentDef =
      agentsCfg?.agents?.find(a => a.id === origin.agentId) ??
      gw.deps?.agentsConfig?.agents?.find(a => a.id === origin.agentId) ??
      ({ id: origin.agentId, name: origin.agentId } as AgentDef)
    const rawReqUid = typeof gw.getUserId === 'function' ? gw.getUserId(req) : undefined
    const effectiveReqUid = rawReqUid && rawReqUid !== 'default' ? rawReqUid : fallbackUserId || rawReqUid
    const userId =
      (canonicalUid &&
      (!effectiveReqUid || effectiveReqUid === 'default' || sameAssistantUserId(effectiveReqUid, canonicalUid))
        ? canonicalUid
        : effectiveReqUid) || 'default'
    const preExec = await resolveLocalExecutionIfEnforced({
      agent: agentDef,
      kind: 'prewarm',
      sessionKey: origin.sessionKey,
      defaultModel: gw.deps?.config?.defaults?.model,
    })
    const override = localExecutionOverride(preExec)
    const hydrated = await gw.sessions.getOrCreate({
      sessionKey: origin.sessionKey,
      agent: agentDef,
      ...override,
      channel: origin.channel,
      peerId: origin.peerId,
      userId,
      preheatOnly: true,
    })
    return Boolean(hydrated || gw.sessions.getByKey(origin.sessionKey))
  } catch (err) {
    gw.log.warn('assistant cold parent hydration failed', {
      sessionKey: origin.sessionKey,
      type: err instanceof Error ? err.name : 'unknown',
    })
    return false
  }
}
