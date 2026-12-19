/**
 * Persistent projection fingerprinting and in-place per-turn credential refresh
 * for AntigravityAdapter (OCV5-1133 Wave 2 + Wave 3).
 */
import { createLogger } from '../../logger.js'
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { paths } from '@openclaude/storage'
import { hashConsultTurnToken, issueConsultTurnToken, issueMcpCallerToken, issueParentCallerToken } from '../../delegateContext.js'
import { hasRemoteMcpBridgeEndpoint } from '../../mcpRemoteBridgeEntry.js'
import { projectedMcpServersFingerprint, resolveProjectedMcpServers } from '../mcpProjectionHelper.js'
import { hasActiveAntigravityBrokerHookProvider } from '../antigravityBrokerHook.js'
import {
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

function issueDelegateToken(input: AntigravityPlatformInput, nowMs?: number, consultReceipt?: string): string {
  const base = { agentId: input.agentId, sessionKey: input.sessionKey, traceId: input.traceId, depth: input.delegationDepth }
  if (nowMs === undefined) return issueParentCallerToken({ ...base, consultTurn: input.consultTurn })
  const consult = input.consultTurn
  if (consult?.turnKey && consult.configVersion) {
    return issueConsultTurnToken({
      ...base,
      turnKey: consult.turnKey,
      turnIndex: consult.turnIndex,
      collabMode: 'advisor',
      configVersion: consult.configVersion,
      now: nowMs,
      ...(consultReceipt ? { receipt: consultReceipt } : {}),
    })
  }
  return issueMcpCallerToken({ ...base, now: nowMs })
}

/**
 * Fingerprint of all launch-time projection invariants that require rebuilding a
 * persistent launchHome + CLI + MCP process when changed.
 */
export function buildAntigravityProjectionFingerprint(
  input: Omit<AntigravityPlatformInput, 'credential' | 'traceId'>,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const openClaudeHome = env.OPENCLAUDE_HOME?.trim() || paths.home
  const hermeticNoTools = input.hermeticNoTools === true
  const readOnly = input.readOnly === true || hermeticNoTools
  const assistantOrchestrator = input.assistantOrchestrator === true
  const probeEnv: NodeJS.ProcessEnv = { ...env, OPENCLAUDE_HOME: openClaudeHome }
  const remoteMcpEnabled = !readOnly && !assistantOrchestrator && !input.skillEvalMode && hasRemoteMcpBridgeEndpoint(probeEnv)
  const gatewayTokenHash = input.gatewayToken
    ? createHash('sha256').update(input.gatewayToken, 'utf8').digest('hex').slice(0, 16)
    : ''
  const hasBrokerHook = input.brokerHook !== undefined
    ? Boolean(input.brokerHook)
    : hasActiveAntigravityBrokerHookProvider()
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
        env.OPENCLAUDE_BASELINE_SKILLS_DIR?.trim() || null,
        env.OC_MAX_CONCURRENT_LOCAL_SWARMS ?? null,
        remoteMcpEnabled,
        hasBrokerHook,
        ...(configuredMcpFp ? [`mcp:${configuredMcpFp}`] : []),
        ...(assistantOrchestrator ? ['assistant_orchestrator'] : []),
      ]),
      'utf8',
    )
    .digest('hex')
}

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
  emitLifecycleEvent(opts, { kind: 'refresh_attempt', launchHome: projection.launchHome })
  if (!isAntigravityLaunchLeaseActive(projection)) {
    emitLifecycleEvent(opts, { kind: 'refresh_failed', launchHome: projection.launchHome, reason: 'lease_inactive' })
    destroyAntigravityProjection(projection, { ...opts, reason: 'lease_inactive' })
    return false
  }
  const cliDir = join(projection.launchHome, '.gemini', 'antigravity-cli')
  if (!existsSync(projection.launchHome) || !existsSync(cliDir)) {
    emitLifecycleEvent(opts, { kind: 'refresh_failed', launchHome: projection.launchHome, reason: 'launch_home_missing' })
    destroyAntigravityProjection(projection, { ...opts, reason: 'launch_home_missing' })
    return false
  }
  try {
    const cliTokenFileExpiry = antigravityCliTokenFileExpiry(input.credential.accessTokenExpiresAt)
    atomicWritePrivateSync(
      join(cliDir, 'antigravity-oauth-token'),
      formatAntigravityOauthTokenPayload(input.credential, cliTokenFileExpiry),
    )
    projection.cliTokenFileExpiry = cliTokenFileExpiry
    let consultReceipt: string | undefined
    if (projection.delegateContextFile) {
      const nextDelegateToken = issueDelegateToken(input)
      consultReceipt = input.consultTurn?.turnKey ? hashConsultTurnToken(nextDelegateToken) : undefined
      atomicWritePrivateSync(projection.delegateContextFile, `${nextDelegateToken}\n`)
    }
    if (projection.renewBrokerTokens) {
      let renewed = false
      let renewReason = 'broker_renew_returned_false'
      try {
        renewed = projection.renewBrokerTokens() === true
      } catch (err) {
        renewReason = err instanceof Error ? `broker_renew_threw:${err.message}` : 'broker_renew_threw'
        renewed = false
      }
      if (!renewed) {
        emitLifecycleEvent(opts, { kind: 'refresh_failed', launchHome: projection.launchHome, reason: renewReason })
        destroyAntigravityProjection(projection, { ...opts, reason: renewReason })
        return false
      }
    }
    projection.refreshTurnCredentials = createAntigravityTurnCredentialRefresher({
      launchHome: projection.launchHome,
      cliDir,
      credential: input.credential,
      delegateContextFile: projection.delegateContextFile,
      issueDelegateToken: projection.delegateContextFile
        ? (nowMs) => issueDelegateToken(input, nowMs, consultReceipt)
        : null,
      renewBrokerTokens: projection.renewBrokerTokens ?? null,
      isLeaseActive: () => isAntigravityLaunchLeaseActive(projection),
      onTokenExpiryUpdated: (expiry) => { projection.cliTokenFileExpiry = expiry },
    })
    emitLifecycleEvent(opts, { kind: 'refresh_ok', launchHome: projection.launchHome })
    return true
  } catch (err) {
    const reason = err instanceof Error ? `update_threw:${err.message}` : 'update_threw'
    emitLifecycleEvent(opts, { kind: 'refresh_failed', launchHome: projection.launchHome, reason })
    destroyAntigravityProjection(projection, { ...opts, reason })
    return false
  }
}
