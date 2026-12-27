/**
 * Persistent projection fingerprinting and in-place per-turn credential refresh
 * for AntigravityAdapter (OCV5-1133 Wave 2 + Wave 3).
 */
import { createLogger } from '../../logger.js'
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { projectedMcpServersFingerprint, resolveProjectedMcpServers } from '../mcpProjectionHelper.js'
import { hasActiveAntigravityBrokerHookProvider, readAntigravityLocalToolPolicy } from '../antigravityBrokerHook.js'
import { lookupActiveLocalSwarmPlaybookPolicy } from '../antigravitySwarmPlaybookGuard.js'
import { isRegisteredAssistantOrchestrator } from '../assistantOrchestratorHook.js'
import {
  antigravityProjectionEnvironment,
  antigravitySessionBrainDir,
  prepareAntigravityDelegateTurn,
  cleanupAntigravityLaunch,
  isAntigravityLaunchLeaseActive,
  type AntigravityPlatformInput,
  type AntigravityPlatformProjection,
} from '../antigravityPlatform.js'
import {
  antigravityCliTokenFileExpiry,
  createAntigravityTurnCredentialRefresher,
  formatAntigravityOauthTokenPayload,
} from '../antigravityTurnCredentials.js'

const failureLog = createLogger({ module: 'projectionReuse' })

export type ProjectionLifecycleEventKind =
  | 'acquire'
  | 'refresh_attempt'
  | 'refresh_ok'
  | 'refresh_failed'
  | 'destroy'

export interface ProjectionLifecycleEvent {
  readonly kind: ProjectionLifecycleEventKind
  readonly launchHome: string
  readonly reason?: string
}

export type ProjectionLifecycleListener = (event: ProjectionLifecycleEvent) => void

export interface ProjectionLifecycleSnapshot {
  readonly calls: number
  readonly refreshes: number
  readonly destroys: number
  readonly active: number
}

export interface ProjectionLifecycleTracker {
  readonly calls: number
  readonly refreshes: number
  readonly destroys: number
  readonly active: number
  readonly events: readonly ProjectionLifecycleEvent[]
  readonly onLifecycleEvent: ProjectionLifecycleListener
  readonly markAcquired: (launchHome: string) => void
  readonly markDestroyed: (launchHome: string, reason?: string) => void
  readonly snapshot: () => ProjectionLifecycleSnapshot
  readonly reset: () => void
}

export interface UpdateAntigravityProjectionOptions {
  readonly onLifecycleEvent?: ProjectionLifecycleListener
  readonly tracker?: ProjectionLifecycleTracker
}

/**
 * Deterministic lifecycle counter (`calls / refreshes / destroys / active`) for proving
 * hot-reuse teardown closure (P0 B3). Tracks active `launchHome` entries in a set so both
 * explicit `markAcquired` and implicit refresh-driven observation converge to `active === 0`
 * on projection destruction.
 */
export function createProjectionLifecycleTracker(): ProjectionLifecycleTracker {
  let calls = 0
  let refreshes = 0
  let destroys = 0
  const activeHomes = new Set<string>()
  const events: ProjectionLifecycleEvent[] = []

  const onLifecycleEvent: ProjectionLifecycleListener = (event) => {
    events.push(event)
    switch (event.kind) {
      case 'acquire':
        activeHomes.add(event.launchHome)
        break
      case 'refresh_attempt':
        calls += 1
        activeHomes.add(event.launchHome)
        break
      case 'refresh_ok':
        refreshes += 1
        activeHomes.add(event.launchHome)
        break
      case 'refresh_failed':
        break
      case 'destroy':
        destroys += 1
        activeHomes.delete(event.launchHome)
        break
    }
  }

  return {
    get calls() { return calls },
    get refreshes() { return refreshes },
    get destroys() { return destroys },
    get active() { return activeHomes.size },
    get events() { return [...events] },
    onLifecycleEvent,
    markAcquired(launchHome: string) {
      onLifecycleEvent({ kind: 'acquire', launchHome })
    },
    markDestroyed(launchHome: string, reason?: string) {
      onLifecycleEvent({ kind: 'destroy', launchHome, ...(reason ? { reason } : {}) })
    },
    snapshot(): ProjectionLifecycleSnapshot {
      return { calls, refreshes, destroys, active: activeHomes.size }
    },
    reset() {
      calls = 0
      refreshes = 0
      destroys = 0
      activeHomes.clear()
      events.length = 0
    },
  }
}

const destroyedProjections = new WeakSet<object>()

function emitLifecycleEvent(
  opts: UpdateAntigravityProjectionOptions | undefined,
  event: ProjectionLifecycleEvent,
): void {
  if (!opts) return
  if (opts.tracker) {
    try {
      opts.tracker.onLifecycleEvent(event)
    } catch {
      // best-effort: tracker failure must not interrupt teardown
    }
  }
  if (opts.onLifecycleEvent && opts.onLifecycleEvent !== opts.tracker?.onLifecycleEvent) {
    try {
      opts.onLifecycleEvent(event)
    } catch {
      // best-effort: the optional lifecycle observer cannot block teardown
    }
  }
}

/**
 * Idempotently destroy a reused projection (revoke turn tokens, unlink launchHome / release
 * lease, and clear mutable renewal hooks) so a failed renewal never leaves stale credentials
 * or leaked leases behind (P0 B3).
 */
export function destroyAntigravityProjection(
  projection: AntigravityPlatformProjection,
  opts?: UpdateAntigravityProjectionOptions & { readonly reason?: string },
): boolean {
  const alreadyDestroyed = destroyedProjections.has(projection)
  destroyedProjections.add(projection)

  const revoke = projection.revokeTurnTokens
  const cleanup = projection.cleanup
  projection.renewBrokerTokens = null
  projection.revokeTurnTokens = null
  projection.refreshTurnCredentials = undefined
  projection.cleanup = null

  if (revoke) {
    try {
      revoke()
    } catch (err) {
      failureLog.warn('projection_revoke_failed', { errorType: err instanceof Error ? err.name : typeof err })
    }
  }
  if (cleanup) {
    try {
      cleanup({ persistSummaryCache: false })
    } catch (err) {
      failureLog.warn('projection_cleanup_failed', { errorType: err instanceof Error ? err.name : typeof err })
    }
  } else {
    try {
      cleanupAntigravityLaunch(projection, { persistSummaryCache: false })
    } catch (err) {
      failureLog.warn('projection_launch_cleanup_failed', { errorType: err instanceof Error ? err.name : typeof err })
    }
    // Always unlink per-turn credential files written by projectionReuse even for synthetic projections outside <root>/launch/.
    try {
      rmSync(join(projection.launchHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), { force: true })
    } catch (err) {
      failureLog.warn('projection_oauth_unlink_failed', { errorType: err instanceof Error ? err.name : typeof err })
    }
    if (projection.delegateContextFile) {
      try {
        rmSync(projection.delegateContextFile, { force: true })
      } catch (err) {
        failureLog.warn('projection_delegate_context_unlink_failed', { errorType: err instanceof Error ? err.name : typeof err })
      }
    }
  }
  if (!alreadyDestroyed) {
    emitLifecycleEvent(opts, {
      kind: 'destroy',
      launchHome: projection.launchHome,
      ...(opts?.reason ? { reason: opts.reason } : {}),
    })
  }
  return !alreadyDestroyed
}

function atomicWritePrivateSync(targetPath: string, content: string): void {
  const tmpPath = `${targetPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 })
    chmodSync(tmpPath, 0o600)
    renameSync(tmpPath, targetPath)
  } catch (err) {
    try { rmSync(tmpPath, { force: true }) } catch { /* ignore */ }
    throw err
  }
}

type ProjectionInput = Omit<AntigravityPlatformInput, 'credential' | 'traceId'>

function hasBrokerForTurn(input: ProjectionInput): boolean {
  return input.brokerHook !== undefined ? Boolean(input.brokerHook) : hasActiveAntigravityBrokerHookProvider()
}

function localToolPolicyForTurn(input: ProjectionInput, sessionBrainDir: string) {
  const mode = input.brokerHook?.mode ?? 'normal'
  const swarmPlaybookPolicy = input.swarmPlaybookPolicy ?? lookupActiveLocalSwarmPlaybookPolicy(sessionBrainDir)
  const policy = readAntigravityLocalToolPolicy(input.sessionKey, {
    mode, swarmPlaybookPolicy,
    assistantOrchestrator: input.assistantOrchestrator ?? isRegisteredAssistantOrchestrator(input.sessionKey),
  })
  return { mode, swarmPlaybookPolicy, ...policy }
}

/**
 * Fingerprint of all launch-time projection invariants that require rebuilding a
 * persistent launchHome + CLI + MCP process when changed.
 */
export function buildAntigravityProjectionFingerprint(
  input: ProjectionInput,
  env?: NodeJS.ProcessEnv,
): string {
  const { openClaudeHome, baselineSkillsDir, rawLocalSwarmCap, remoteBridgeEnv } = antigravityProjectionEnvironment(env)
  const hermeticNoTools = input.hermeticNoTools === true
  const readOnly = input.readOnly === true || hermeticNoTools
  const assistantOrchestrator = input.assistantOrchestrator ?? isRegisteredAssistantOrchestrator(input.sessionKey)
  const remoteMcpEnabled = remoteBridgeEnv({ readOnly, assistantOrchestrator, skillEvalMode: Boolean(input.skillEvalMode) }) !== null
  const gatewayTokenHash = input.gatewayToken
    ? createHash('sha256').update(input.gatewayToken, 'utf8').digest('hex').slice(0, 16)
    : ''
  const hasBrokerHook = hasBrokerForTurn(input)
  const localToolPolicy = hasBrokerHook && !readOnly
    ? localToolPolicyForTurn(input, antigravitySessionBrainDir(join(openClaudeHome, 'antigravity-cli'), input.sessionKey))
    : null
  const configuredMcpFp = projectedMcpServersFingerprint(
    resolveProjectedMcpServers({
      config: input.config,
      effectiveProvider: input.effectiveProvider ?? input.config?.provider ?? 'antigravity',
      agentToolsets: input.agentToolsets,
      agentMcpServers: input.agentMcpServers,
      readOnly,
      assistantOrchestrator,
      hermeticNoTools,
      stdioBaseEnv: {
        OPENCLAUDE_AGENT_ID: input.agentId,
        OC_AGENT_ID: input.agentId,
        OPENCLAUDE_HOME: openClaudeHome,
        OPENCLAUDE_SESSION_KEY: input.sessionKey,
      },
    }),
  )
  return createHash('sha256')
    .update(
      JSON.stringify([
        'agy-proj-fp-v1',
        openClaudeHome,
        input.sessionKey,
        input.agentId,
        input.projectId ?? null,
        input.gatewayPort,
        gatewayTokenHash,
        input.delegationDepth,
        input.consultTurn ?? null,
        input.claudeCodePath ?? null,
        input.systemHelpContextFile ?? null,
        input.identityCompat?.fingerprint ?? null,
        Boolean(input.skillEvalMode),
        input.skillEvalExclude ?? null,
        input.skillEvalDraft ?? null,
        input.skillTrainRunId ?? null,
        input.hostBin ?? null,
        readOnly,
        hermeticNoTools,
        input.workspaceCwd ?? null,
        input.swarmPlaybookPolicy ?? null,
        baselineSkillsDir ?? null,
        rawLocalSwarmCap ?? null,
        remoteMcpEnabled,
        hasBrokerHook,
        localToolPolicy,
        ...(configuredMcpFp ? [`mcp:${configuredMcpFp}`] : []),
        ...(assistantOrchestrator ? ['assistant_orchestrator'] : []),
      ]),
      'utf8',
    )
    .digest('hex')
}

type RefreshFailure =
  | 'lease_inactive'
  | 'local_tools_policy_changed'
  | 'launch_home_missing'
  | 'oauth_update_failed'
  | 'delegate_update_failed'
  | 'broker_renew_returned_false'
  | 'broker_renew_threw'
  | 'refresher_setup_failed'

/**
 * Refresh per-turn credentials (`antigravity-oauth-token`, `delegate-context`, and
 * broker token lease) in place on a leased persistent projection so subsequent turns
 * reuse the same launchHome and warm MCP servers without re-copying summary caches.
 *
 * P0 B3: Process reuse is strictly separated from per-turn business authorization.
 * Whenever `renewBrokerTokens()` returns `false` or throws (or any refresh step fails),
 * this function immediately destroys the projection (`revokeTurnTokens`, `cleanup`, and
 * clearing `renewBrokerTokens = null`) instead of merely returning `false` with stale
 * credentials or leases left behind.
 */
export function updateAntigravityProjectionForTurn(
  projection: AntigravityPlatformProjection,
  input: AntigravityPlatformInput,
  opts?: UpdateAntigravityProjectionOptions,
): boolean {
  // Never include raw filesystem/broker errors, token data or HOME in diagnostics.
  const fail = (reason: RefreshFailure): false => {
    emitLifecycleEvent(opts, { kind: 'refresh_failed', launchHome: projection.launchHome, reason })
    destroyAntigravityProjection(projection, { ...opts, reason })
    failureLog.warn('antigravity_projection_refresh_failed', { traceId: input.traceId, reason })
    return false
  }
  emitLifecycleEvent(opts, { kind: 'refresh_attempt', launchHome: projection.launchHome })
  if (!isAntigravityLaunchLeaseActive(projection)) return fail('lease_inactive')
  const cliDir = join(projection.launchHome, '.gemini', 'antigravity-cli')
  if (!existsSync(cliDir)) return fail('launch_home_missing')
  let failure: RefreshFailure = 'local_tools_policy_changed'
  try {
    // Policy can tighten after fingerprint comparison. Never renew a stale fast-path guard.
    if (projection.localToolsAllowed && (input.readOnly || input.hermeticNoTools || !hasBrokerForTurn(input) ||
        !localToolPolicyForTurn(input, projection.sessionBrainDir).localToolsAllowed)) {
      return fail('local_tools_policy_changed')
    }
    failure = 'oauth_update_failed'
    const cliTokenFileExpiry = antigravityCliTokenFileExpiry(input.credential.accessTokenExpiresAt)
    atomicWritePrivateSync(
      join(cliDir, 'antigravity-oauth-token'),
      formatAntigravityOauthTokenPayload(input.credential, cliTokenFileExpiry),
    )
    projection.cliTokenFileExpiry = cliTokenFileExpiry
    let renewDelegate: ((nowMs?: number) => string) | null = null
    if (projection.delegateContextFile) {
      failure = 'delegate_update_failed'
      const { token: nextDelegateToken, renew } = prepareAntigravityDelegateTurn(input)
      renewDelegate = renew
      atomicWritePrivateSync(projection.delegateContextFile, `${nextDelegateToken}\n`)
    }
    if (projection.renewBrokerTokens) {
      failure = 'broker_renew_threw'
      if (projection.renewBrokerTokens() !== true) return fail('broker_renew_returned_false')
    }
    failure = 'refresher_setup_failed'
    projection.refreshTurnCredentials = createAntigravityTurnCredentialRefresher({
      launchHome: projection.launchHome,
      cliDir,
      credential: input.credential,
      delegateContextFile: projection.delegateContextFile,
      issueDelegateToken: renewDelegate,
      renewBrokerTokens: projection.renewBrokerTokens ?? null,
      isLeaseActive: () => isAntigravityLaunchLeaseActive(projection),
      onTokenExpiryUpdated: (expiry) => { projection.cliTokenFileExpiry = expiry },
    })
    emitLifecycleEvent(opts, { kind: 'refresh_ok', launchHome: projection.launchHome })
    return true
  } catch {
    return fail(failure)
  }
}
