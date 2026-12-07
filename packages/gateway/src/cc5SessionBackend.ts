/** Session admission for a signed remote-lane chat; no model or filesystem effects. */
import {
  type RemoteExecutionBackend,
  boxClaudeRunner,
  isCc5ExecutionBackend,
  isRemoteDriverChildSessionKey,
  isRemoteDriverExecutionBackend,
  isRemoteExecutionGenerationAdvance,
  parseCodexExecutionBackend,
  parseRemoteDriverExecutionBackend,
} from '@openclaude/protocol'

/** Remote-pool catalog ids always end in `-remote` (remoteBrainPool toRemotePoolModelId). */
export function isRemoteChatModel(model: string): boolean {
  return model.endsWith('-remote') || boxClaudeRunner(model) === 'interactive'
}
import { isCc5ResumeId, parseCc5ResumeId } from './engine/cc5ResumeId.js'
import { isRemoteV4ResumeId, parseRemoteV4ResumeId } from './execEnv/remoteResumeId.js'

/** True when a stored resume id is explicitly bound to a remote CC5 or remote-driver-v4 lane. */
export function isRemoteBoundResumeId(resumeId: string | null | undefined): boolean {
  return isCc5ResumeId(resumeId) || isRemoteV4ResumeId(resumeId)
}

const VALID_CONTINUITY_TIERS = new Set([
  'hot_native',
  'warm_capsule',
  'tape_rebuilt',
  'cold_degraded',
])

export interface CrossPoolMigrationGrant {
  readonly migrationId: string
  readonly placementEpoch: number
  readonly allowBackendTransition: true
  readonly continuityTier?: 'hot_native' | 'warm_capsule' | 'tape_rebuilt' | 'cold_degraded'
}

function isValidCrossPoolMigrationGrant(grant: CrossPoolMigrationGrant | undefined): boolean {
  if (!grant || typeof grant !== 'object') return false
  if (grant.allowBackendTransition !== true) return false
  if (typeof grant.migrationId !== 'string' || grant.migrationId.trim().length < 8) return false
  if (
    typeof grant.placementEpoch !== 'number' ||
    !Number.isSafeInteger(grant.placementEpoch) ||
    grant.placementEpoch < 1
  ) {
    return false
  }
  if (grant.continuityTier !== undefined && !VALID_CONTINUITY_TIERS.has(grant.continuityTier)) {
    return false
  }
  return true
}

export function cc5SessionBackend(input: {
  executionAuthority?: { source?: string; executionBackend?: RemoteExecutionBackend }
  engineId: string
  executionModel: string
  sessionKey: string
  storedResumeId?: string
  hermeticNoTools?: boolean
  delegationDepth?: number
  usageAttribution?: unknown
  advisorExecutionLock?: unknown
  channel?: string
  poolMigration?: CrossPoolMigrationGrant
}): RemoteExecutionBackend | undefined {
  const scope = input.executionAuthority?.executionBackend
  // A restart must never silently replay a remote chat locally while it still names a
  // remote model. Explicit switches to other models keep their preexisting behavior
  // (the new local runner starts without the remote resume id).
  if (
    isRemoteChatModel(input.executionModel) &&
    !scope &&
    (isCc5ResumeId(input.storedResumeId) || isRemoteV4ResumeId(input.storedResumeId)) &&
    !isValidCrossPoolMigrationGrant(input.poolMigration)
  ) {
    throw new Error('CC5_BACKEND_SCOPE_CHANGED_NEW_CHAT_REQUIRED')
  }
  if (scope === undefined) return undefined
  // The signed scope is the only authority for a remote lane, whatever engine it selects.
  if (
    input.executionAuthority?.source !== 'bridge_signed' ||
    scope.sessionKey !== input.sessionKey ||
    input.hermeticNoTools ||
    input.advisorExecutionLock
  ) {
    throw new Error('CC5_BACKEND_SCOPE_INVALID')
  }
  if (isRemoteDriverExecutionBackend(scope)) {
    const parsed = parseRemoteDriverExecutionBackend(scope)
    if (parsed.authorityEngine !== input.engineId) throw new Error('CC5_BACKEND_SCOPE_INVALID')
    const isSignedChild =
      (input.channel === 'delegate' || input.channel === 'swarm') &&
      isRemoteDriverChildSessionKey(parsed.sessionKey)
    if (isSignedChild) {
      if (
        input.delegationDepth !== undefined &&
        (!Number.isSafeInteger(input.delegationDepth) || input.delegationDepth < 1)
      ) {
        throw new Error('CC5_BACKEND_SCOPE_INVALID')
      }
      return parsed
    }
    if (
      input.delegationDepth ||
      input.usageAttribution ||
      (input.channel && input.channel !== 'webchat')
    ) {
      throw new Error('CC5_BACKEND_SCOPE_INVALID')
    }
    return parsed
  }
  if (
    input.delegationDepth ||
    input.usageAttribution ||
    (input.channel && input.channel !== 'webchat')
  ) {
    throw new Error('CC5_BACKEND_SCOPE_INVALID')
  }
  if (isCc5ExecutionBackend(scope)) {
    if (input.engineId !== 'ccb') throw new Error('CC5_BACKEND_SCOPE_INVALID')
    return scope
  }
  if ((scope as { kind?: unknown }).kind !== 'codex-app-server-v1' || input.engineId !== 'codex') {
    throw new Error('CC5_BACKEND_SCOPE_INVALID')
  }
  parseCodexExecutionBackend(scope)
  return scope
}

/** Call again after the final canonical session lock, immediately before any replacement. */
export async function assertFreshCc5Session(input: {
  current?: {
    turns: number
    runner: {
      nativeSessionId: string | null
      executionBackend?: RemoteExecutionBackend
    }
  }
  storedResumeId?: string
  storedResumeProvider?: string
  executionBackend?: RemoteExecutionBackend
  sessionIds: string[]
  hasPersistedTurnActivity: (ids: string[]) => Promise<boolean>
  poolMigration?: CrossPoolMigrationGrant
}): Promise<void> {
  if (isValidCrossPoolMigrationGrant(input.poolMigration)) {
    return
  }
  if (
    isRemoteExecutionGenerationAdvance(input.current?.runner.executionBackend, input.executionBackend) &&
    input.executionBackend &&
    (!input.storedResumeId ||
      parseRemoteV4ResumeId(input.storedResumeId)?.bindingId === input.executionBackend.operationId)
  ) {
    return
  }
  // An empty local runner pre-warmed after a restart has run nothing, holds no native session,
  // and owns no remote backend; it must not block resuming the matching bound remote lane.
  if (
    !input.current?.turns &&
    !input.current?.runner.nativeSessionId &&
    !input.current?.runner.executionBackend &&
    input.executionBackend &&
    ((isCc5ExecutionBackend(input.executionBackend) &&
      parseCc5ResumeId(input.storedResumeId)?.bindingId === input.executionBackend.operationId) ||
      (isRemoteDriverExecutionBackend(input.executionBackend) &&
        parseRemoteV4ResumeId(input.storedResumeId)?.bindingId === input.executionBackend.operationId))
  ) {
    return
  }
  // A codex lane resume names a native thread, not a cc5 resume id. The relay only accepts the
  // thread its own manifest binds, so a foreign thread id fails closed there, not here. An empty
  // runner pre-warmed after a restart has run nothing and holds no native session, so it does
  // not count as history. Any other stored or persisted history still requires a new chat.
  if (
    !input.current?.turns &&
    !input.current?.runner.nativeSessionId &&
    input.executionBackend &&
    !isCc5ExecutionBackend(input.executionBackend) &&
    !isRemoteDriverExecutionBackend(input.executionBackend) &&
    input.storedResumeId &&
    !isCc5ResumeId(input.storedResumeId) &&
    !isRemoteV4ResumeId(input.storedResumeId) &&
    input.storedResumeProvider === 'codex'
  ) {
    return
  }
  if (input.current?.turns || input.current?.runner.nativeSessionId || input.storedResumeId ||
    await input.hasPersistedTurnActivity(input.sessionIds)) {
    throw new Error('CC5_BACKEND_REQUIRES_NEW_SESSION')
  }
}
