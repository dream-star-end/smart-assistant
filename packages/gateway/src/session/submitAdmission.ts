/**
 * Submit-path admission gates, identity/compat verification, and replay-lifecycle hooks.
 */
import { existsSync, realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import {
  assertIdentityCompatReady,
  isServiceTier,
  resolveIdentityCompat,
  sameRemoteExecutionBackend,
  type IdentityCompatProfile,
  type TurnPromptProof,
} from '@openclaude/protocol'
import {
  IdentityAssetsError,
  fetchIdentityCompatProjection,
  getTurnDispatchByDispatchId,
  paths,
  resolveRuntimeExecutionAgent,
  type AgentDef,
  type IdentityCompatRuntimeContext,
} from '@openclaude/storage'
import { resolveForcedUnattendedPermissionDegradation } from '../engine/engineAdapter.js'
import type { SessionStreamEvent } from '../engine/engineEvents.js'
import { log } from '../sessionManagerLog.js'
import { isWebchatSessionKey, isWebRenderedIuiSessionKey } from '../contracts/sessionChannels.js'
import type { AgentSession } from '../sessionTypes.js'
import { getV3MasterSinkOrNull } from '../v3MasterSink.js'
import { assertPromptQueueExecutionAdmission } from './sessionUtils.js'
import type {
  GetOrCreateOpts,
  PromptQueueExecutionFence,
  SubmitOpts,
  SubmitReplayLifecycle,
  TurnUserInput,
} from './types.js'

export function normalizeToolsetListForCompare(toolsets: unknown): string[] | undefined {
  if (!Array.isArray(toolsets) || toolsets.length === 0) return undefined
  const out: string[] = []
  for (const value of toolsets) {
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    if (!trimmed || out.includes(trimmed)) continue
    out.push(trimmed)
  }
  return out.length > 0 ? out.sort() : undefined
}

export function sameToolsetsForCompare(a: unknown, b: unknown): boolean {
  const left = normalizeToolsetListForCompare(a)
  const right = normalizeToolsetListForCompare(b)
  if (!left && !right) return true
  if (!left || !right) return false
  return left.length === right.length && left.every((value, idx) => value === right[idx])
}

export function checkSubmitCommercialAndBillingGuards(args: {
  session: AgentSession
  requestId: string | undefined
  traceId: string | undefined
  modelSwitchInternal: string | undefined
  onEvent: (e: SessionStreamEvent) => void
  isCommercialManagedRuntime: () => boolean
  isEngineLocalTurnExempt: () => boolean
}): boolean {
  const { session, requestId, traceId, modelSwitchInternal, onEvent } = args
  if (args.isCommercialManagedRuntime() && getV3MasterSinkOrNull() === null) {
    log.error('commercial turn rejected: lossless sink unavailable', {
      sessionKey: session.sessionKey,
      agentId: session.agentId,
      channel: session.channel,
    })
    return false
  }
  const hasValidRequestId = typeof requestId === 'string' && /^[0-9a-f]{32}$/.test(requestId)
  if (
    session.runner.capabilities.needsServerRequestId &&
    !hasValidRequestId &&
    args.isCommercialManagedRuntime() &&
    !args.isEngineLocalTurnExempt() &&
    modelSwitchInternal === undefined
  ) {
    log.error('codex turn rejected: missing/malformed server-owned requestId (billing guard)', {
      sessionKey: session.sessionKey,
      agentId: session.agentId,
      engineId: session.runner.engineId,
      requestIdShape: requestId === undefined ? 'undefined' : `len=${String(requestId).length}`,
      ...(traceId ? { traceId } : {}),
    })
    onEvent({
      kind: 'error',
      error:
        'CODEX_BILLING_GUARD: codex turn requires a server-owned requestId in commercial runtime — turn rejected (fail-closed)',
    })
    return false
  }
  return true
}

export function resolveModelSwitchAdmission(
  session: AgentSession,
  model: string | undefined,
  opts: SubmitOpts | undefined,
): {
  transition: AgentSession['_modelSwitchTransition']
  consumingModelSwitch: boolean
} {
  let transition = session._modelSwitchTransition
  if (
    transition?.state === 'prepared' &&
    transition.expiresAt !== undefined &&
    Date.now() >= transition.expiresAt
  ) {
    if (model === transition.sourceModel && opts?.modelSwitchId === undefined) {
      session._modelSwitchTransition = undefined
      transition = undefined
    } else {
      throw new Error('MODEL_SWITCH_EXPIRED')
    }
  }
  const internalSwitchCompact =
    transition !== undefined && opts?.modelSwitchInternal === transition.id
  let consumingModelSwitch = false
  if (transition && !internalSwitchCompact) {
    if (
      transition.state !== 'prepared' ||
      model !== transition.targetModel ||
      opts?.modelSwitchId !== transition.id
    ) {
      throw new Error('MODEL_SWITCH_IN_PROGRESS')
    }
    transition.state = 'consuming'
    consumingModelSwitch = true
  }
  return { transition, consumingModelSwitch }
}

export function validateSubmitQueueAdmission(args: {
  session: AgentSession
  queueTurn: boolean
  queueExecutionFence: PromptQueueExecutionFence | undefined
  ownsDispatchFence: boolean
  hasQueueExecutionSession: boolean
  hasQueueExecutionKey: boolean
  hasDispatchFenceKey: boolean
}): void {
  if (args.queueExecutionFence && !args.ownsDispatchFence) {
    throw new Error('PROMPT_QUEUE_EXECUTION_INVARIANT: stale queue execution fence')
  }
  assertPromptQueueExecutionAdmission(
    args.queueTurn,
    args.session._activeTurnCount ?? 0,
    args.session._activeClientTurnCount ?? 0,
    args.hasQueueExecutionSession ||
      args.hasQueueExecutionKey ||
      (args.hasDispatchFenceKey && !args.ownsDispatchFence),
  )
}

export async function isDispatchCancelledBeforeStart(
  dispatchContext: AgentSession['_currentDispatch'] | undefined,
): Promise<boolean> {
  if (!dispatchContext) return false
  const current = await getTurnDispatchByDispatchId(
    dispatchContext.dispatchId,
    dispatchContext.attemptNo,
  )
  return (
    current?.state === 'rejected' &&
    current.userId === dispatchContext.userId &&
    current.sessionId === dispatchContext.sessionId &&
    current.clientMessageId === dispatchContext.clientMessageId &&
    current.dispatchId === dispatchContext.dispatchId &&
    current.attemptNo === dispatchContext.attemptNo
  )
}

const IDENTITY_ASSETS_CACHE_MAX = 128

interface CachedIdentityAdmissionEntry {
  fingerprint: string
  localManualPath: string
  canonicalPersonaPath: string
  resolved: { agent: AgentDef; context: IdentityCompatRuntimeContext }
}

const identityAdmissionCache = new Map<string, CachedIdentityAdmissionEntry>()
let identityAdmissionCacheHits = 0
let identityAdmissionCacheMisses = 0

export function resetRuntimeIdentityAdmissionCache(): void {
  identityAdmissionCache.clear()
  identityAdmissionCacheHits = 0
  identityAdmissionCacheMisses = 0
}

export function getRuntimeIdentityAdmissionCacheStats(): {
  size: number
  hits: number
  misses: number
} {
  return {
    size: identityAdmissionCache.size,
    hits: identityAdmissionCacheHits,
    misses: identityAdmissionCacheMisses,
  }
}

function statRegularFileFingerprint(filePath: string): string | null {
  try {
    const st = statSync(filePath, { bigint: true })
    if (!st.isFile()) return null
    return `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`
  } catch {
    return null
  }
}

function realPathOrNull(filePath: string): string | null {
  try {
    return realpathSync(filePath)
  } catch {
    return null
  }
}

function computeIdentityAssetsFsFingerprint(args: {
  profile: IdentityCompatProfile
  localManualPath: string
  canonicalPersonaPath: string
}): string | null {
  const { profile, localManualPath, canonicalPersonaPath } = args
  const agentsYamlStat = statRegularFileFingerprint(paths.agentsYaml)
  if (!agentsYamlStat) return null
  const configStat = statRegularFileFingerprint(paths.config)
  if (!configStat) return null
  const localManualReal = realPathOrNull(localManualPath)
  const localManualStat = localManualReal ? statRegularFileFingerprint(localManualReal) : null
  if (!localManualReal || !localManualStat) return null
  const canonicalPersonaReal = realPathOrNull(canonicalPersonaPath)
  const canonicalPersonaStat = canonicalPersonaReal
    ? statRegularFileFingerprint(canonicalPersonaReal)
    : null
  if (!canonicalPersonaReal || !canonicalPersonaStat || canonicalPersonaReal === localManualReal) {
    return null
  }
  if (
    existsSync(join(paths.agentDir(profile.legacyAgentId), 'SOUL.md')) ||
    existsSync(join(paths.agentDir(profile.canonicalAgentId), 'SOUL.md'))
  ) {
    return null
  }
  const legacyMemDir = realPathOrNull(paths.agentMemoryDir(profile.legacyAgentId))
  const canonicalMemDir = realPathOrNull(paths.agentMemoryDir(profile.canonicalAgentId))
  if (!legacyMemDir || !canonicalMemDir || legacyMemDir !== canonicalMemDir) return null
  const legacyMemMd = realPathOrNull(paths.agentMemoryMd(profile.legacyAgentId))
  const canonicalMemMd = realPathOrNull(paths.agentMemoryMd(profile.canonicalAgentId))
  if (!legacyMemMd || !canonicalMemMd || legacyMemMd !== canonicalMemMd) return null
  const legacyDefaultPersonaReal = realPathOrNull(paths.agentClaudeMd(profile.legacyAgentId)) ?? ''
  return [
    agentsYamlStat,
    configStat,
    localManualReal,
    localManualStat,
    canonicalPersonaReal,
    canonicalPersonaStat,
    legacyMemDir,
    legacyMemMd,
    legacyDefaultPersonaReal,
  ].join('|')
}

/**
 * Resolves runtime identity execution agent while caching local disk asset
 * validation and persona SHA-256 hashing by live filesystem fingerprint
 * (`path + realpath + ino + size + mtimeNs + ctimeNs` + SOUL.md absence).
 *
 * The master authority projection (`fetchIdentityCompatProjection`) is ALWAYS
 * fetched fresh so revocations, readiness changes, and HTTP errors remain
 * strictly fail-closed on every turn.
 */
export async function resolveCachedRuntimeExecutionAgent(
  requested: AgentDef,
  deps?: {
    fetchProjection?: typeof fetchIdentityCompatProjection
    resolveAgent?: typeof resolveRuntimeExecutionAgent
  },
): Promise<{ agent: AgentDef; context: IdentityCompatRuntimeContext }> {
  const fetchProjection = deps?.fetchProjection ?? fetchIdentityCompatProjection
  const resolveAgent = deps?.resolveAgent ?? resolveRuntimeExecutionAgent
  const authority = await fetchProjection()
  if (!authority) return { agent: requested, context: {} }
  const resolution = resolveIdentityCompat(requested.id, authority)
  assertIdentityCompatReady(resolution)
  if (!resolution.profile) return { agent: requested, context: {} }

  const profile = resolution.profile
  const cacheKey = JSON.stringify([
    paths.home,
    profile.profileId,
    profile.legacyAgentId,
    profile.canonicalAgentId,
    profile.localPersonaPath,
    profile.localSkillStorageId,
    requested.id,
    Array.isArray(requested.toolsets) ? requested.toolsets : null,
  ])
  const cached = identityAdmissionCache.get(cacheKey)
  if (cached) {
    const liveFp = computeIdentityAssetsFsFingerprint({
      profile,
      localManualPath: cached.localManualPath,
      canonicalPersonaPath: cached.canonicalPersonaPath,
    })
    if (liveFp !== null && liveFp === cached.fingerprint) {
      identityAdmissionCacheHits += 1
      return {
        agent: { ...cached.resolved.agent },
        context: { ...cached.resolved.context },
      }
    }
    identityAdmissionCache.delete(cacheKey)
  }

  identityAdmissionCacheMisses += 1
  const resolved = await resolveAgent(requested, undefined, authority)
  if (resolved.context.assets) {
    const fsFp = computeIdentityAssetsFsFingerprint({
      profile,
      localManualPath: resolved.context.assets.localManualPath,
      canonicalPersonaPath: resolved.context.assets.canonicalPersonaPath,
    })
    if (fsFp !== null) {
      if (identityAdmissionCache.size >= IDENTITY_ASSETS_CACHE_MAX) {
        const oldestKey = identityAdmissionCache.keys().next().value
        if (oldestKey !== undefined) identityAdmissionCache.delete(oldestKey)
      }
      identityAdmissionCache.set(cacheKey, {
        fingerprint: fsFp,
        localManualPath: resolved.context.assets.localManualPath,
        canonicalPersonaPath: resolved.context.assets.canonicalPersonaPath,
        resolved: {
          agent: { ...resolved.agent },
          context: { ...resolved.context },
        },
      })
    }
  }
  return resolved
}

/** Read-only identity resolution without session mutation or runner restart. */
export async function resolveRuntimeIdentityAdmissionCandidate(
  session: AgentSession,
): Promise<{ agent: AgentDef; context: IdentityCompatRuntimeContext; promptProof?: TurnPromptProof }> {
  const hermeticNoTools = session._identityCreationOpts?.hermeticNoTools === true
  if (hermeticNoTools) {
    return { agent: session._identityCreationOpts?.agent ?? { id: session.agentId }, context: {} }
  }
  // Keep this turn's proof separate from the reusable identity assets cache.
  let promptProof: TurnPromptProof | undefined
  const surface = isWebchatSessionKey(session.sessionKey) ? 'webchat'
    : isWebRenderedIuiSessionKey(session.sessionKey) ? 'taskboard' : 'other'
  const resolved = await resolveCachedRuntimeExecutionAgent(
    session._identityCreationOpts?.agent ?? { id: session.agentId },
    { fetchProjection: () => fetchIdentityCompatProjection({
      sessionId: session.peerId, surface, receive: proof => { promptProof = proof },
    }) },
  )
  return promptProof ? { ...resolved, promptProof } : resolved
}

/** Apply validated admission candidate to session and restart runner if compat fingerprint drifted. */
export async function applyRuntimeIdentityAdmission(
  session: AgentSession,
  admission: { agent: AgentDef; context: IdentityCompatRuntimeContext },
  restartRunnerForConfigChange: (runner: AgentSession['runner']) => Promise<void>,
): Promise<{ agent: AgentDef; context: IdentityCompatRuntimeContext }> {
  if (admission.agent.id !== session.agentId) {
    throw new Error('COMPAT_CONFIG_CONFLICT: runner identity changed; reopen this session')
  }
  if (
    admission.context.assets &&
    session.providerTag !== 'ccb' &&
    admission.context.assets.effectivePermissionMode !== undefined &&
    admission.context.assets.effectivePermissionMode !== 'bypassPermissions'
  ) {
    throw new IdentityAssetsError(
      'COMPAT_PERMISSION_CONFLICT',
      'COMPAT_PERMISSION_CONFLICT: selected engine cannot enforce the registered permission mode',
    )
  }
  if (
    admission.context.assets &&
    session._identityAgentFingerprint !== JSON.stringify(admission.agent)
  ) {
    throw new Error(
      'COMPAT_CONFIG_CONFLICT: execution configuration changed while awaiting the safe turn boundary; retry',
    )
  }
  if (session._identityCompat) {
    const changed = session._identityCompat.fingerprint !== admission.context.fingerprint
    Object.assign(
      session._identityCompat,
      { assets: undefined, fingerprint: undefined },
      admission.context,
    )
    if (changed) {
      log.info('runner_config_restart', { sessionKey: session.sessionKey, identityCompatChanged: true })
      await restartRunnerForConfigChange(session.runner)
    }
  } else if (admission.context.assets && session.channel !== 'auto-dream') {
    throw new Error('COMPAT_CONFIG_CONFLICT: runner has no validated identity context')
  }
  return admission
}

export async function validateRuntimeIdentityAdmission(
  session: AgentSession,
  restartRunnerForConfigChange: (runner: AgentSession['runner']) => Promise<void>,
): Promise<{ agent: AgentDef; context: IdentityCompatRuntimeContext }> {
  const admission = await resolveRuntimeIdentityAdmissionCandidate(session)
  return applyRuntimeIdentityAdmission(session, admission, restartRunnerForConfigChange)
}

export function startReplayLifecycleSafely(
  session: AgentSession,
  replayLifecycle: SubmitReplayLifecycle | undefined,
): boolean {
  if (!replayLifecycle) return false
  session._runningClientMessageId = replayLifecycle.clientMessageId
  try {
    replayLifecycle.onStart()
  } catch (err) {
    log.warn('active-turn replay start hook failed', { sessionKey: session.sessionKey }, err)
  }
  return true
}

export function extractCurrentUserText(userTextOrBlocks: TurnUserInput): string {
  if (typeof userTextOrBlocks === 'string') return userTextOrBlocks
  return userTextOrBlocks
    .filter((b) => b.type === 'text')
    .map((b) => (typeof b.text === 'string' ? b.text : ''))
    .join('\n')
}

export function shouldRefreshSessionIdentity(
  session: AgentSession,
  opts: SubmitOpts | undefined,
): boolean {
  if (!session._identityCreationOpts) return false
  return !(
    session._modelSwitchTransition?.state === 'preparing' &&
    opts?.modelSwitchInternal === session._modelSwitchTransition.id
  )
}

export function buildIdentityRefreshOpts(
  session: AgentSession,
  model: string | undefined,
  opts: SubmitOpts | undefined,
): GetOrCreateOpts {
  return {
    ...session._identityCreationOpts!,
    ...(model ? { model } : {}),
    modelSwitchId: opts?.modelSwitchId,
    promptQueueExecutionFence: opts?.queueExecutionFence,
  }
}

export function applySubmitTurnFlags(
  session: AgentSession,
  opts: SubmitOpts | undefined,
  onEvent?: (e: SessionStreamEvent) => void,
): void {
  session._turnReadOnly = opts?.readOnly === true
  session._turnPermissionMode = opts?.permissionMode
  session._turnInternalCompact = opts?._internalCompact === true
  session._turnServiceTier = session._turnReadOnly
    ? null
    : isServiceTier(opts?.serviceTier)
      ? opts.serviceTier
      : null
  session._antigravitySwarmCompaction = opts?.antigravitySwarmCompaction
  if (opts?.permissionMode !== undefined) {
    const notice = resolveForcedUnattendedPermissionDegradation(
      session.runner.engineId,
      session.runner.capabilities.permissionModel,
      opts.permissionMode,
    )
    if (notice) {
      session._permissionModeDegradation = notice
      onEvent?.({ kind: 'turn_status', status: { status: 'working', detail: notice.message } })
    }
  }
  if (
    !sameRemoteExecutionBackend(
      session.runner.executionBackend,
      opts?.modelAuthority?.executionDescriptor.executionBackend,
    )
  ) {
    throw new Error('CC5_BACKEND_SCOPE_CHANGED')
  }
}
