/**
 * Persistent projection fingerprinting and in-place per-turn credential refresh
 * for AntigravityAdapter (OCV5-1133 Wave 2 + Wave 3).
 */
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { paths } from '@openclaude/storage'
import { hashConsultTurnToken, issueConsultTurnToken, issueDelegateContextToken, issueParentCallerToken } from '../../delegateContext.js'
import { hasRemoteMcpBridgeEndpoint } from '../../mcpRemoteBridgeEntry.js'
import { hasActiveAntigravityBrokerHookProvider } from '../antigravityBrokerHook.js'
import {
  isAntigravityLaunchLeaseActive,
  type AntigravityPlatformInput,
  type AntigravityPlatformProjection,
} from '../antigravityPlatform.js'
import {
  antigravityCliTokenFileExpiry,
  createAntigravityTurnCredentialRefresher,
  formatAntigravityOauthTokenPayload,
} from '../antigravityTurnCredentials.js'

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
  return issueDelegateContextToken({ ...base, now: nowMs })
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
 */
export function updateAntigravityProjectionForTurn(
  projection: AntigravityPlatformProjection,
  input: AntigravityPlatformInput,
): boolean {
  if (!isAntigravityLaunchLeaseActive(projection)) return false
  const cliDir = join(projection.launchHome, '.gemini', 'antigravity-cli')
  if (!existsSync(projection.launchHome) || !existsSync(cliDir)) {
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
      try {
        renewed = projection.renewBrokerTokens() === true
      } catch {
        return false
      }
      if (!renewed) return false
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
    return true
  } catch {
    return false
  }
}
