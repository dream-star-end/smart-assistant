/**
 * Cohesive CCB / Official-CC Subprocess Spawn Environment & CLI Arg Builder (OCV5-1185 P2-1C).
 *
 * Extracted from `subprocessRunner.ts` with 100% pure deterministic functions
 * (zero `process.env`, zero `syncIo`, zero `emptyCatch`, zero `typeEscape`).
 */
import { resolve } from 'node:path'
import type { ServiceTier } from '@openclaude/protocol'
import { identityCompatEnvironment } from '@openclaude/storage/launch'
import { paths as storagePaths } from '@openclaude/storage/paths'
import { CCB_ADVISOR_HERMETIC_ENV } from '../../contracts/launchNames.js'
import { boxAutoCompactWindowEnv } from '../boxContextBudget.js'
import type { CcbTranscriptRestoreSocket } from '../../ccbTranscriptRestore.js'
import { figcheckTurnIdEnv } from '../../contracts/figcheckTurnId.js'
import type { LearningContextPaths } from '../../learningContextBuilder.js'
import {
  MODEL_EXECUTION_DESCRIPTOR_ENV,
  type HostSpawnProviderEnv,
  type SubprocessRunnerOpts,
  type TurnUpstreamHeaders,
  _buildAnthropicCustomHeadersEnv,
  _buildCcbServiceTierEnv,
  _buildCcbSpawnTraceEnv,
  _buildCcbUsageAttributionEnv,
  _ccbUpstreamIsEgress,
  _withTraceIdHeader,
  buildCcbCliArgs,
  buildHostSpawnProviderEnv,
  buildOfficialClaudeCliArgs,
  buildRemoteTargetEnv,
  finalizeCcbSpawnEnv,
  isOfficialClaudeCursorSandLoopbackEnv,
  usesStaticFirstPromptLayout,
} from '../../subprocessSpawnConfig.js'
import { systemHelpEnvironment } from '../../contracts/engineSystemHelp.js'
import type { SpawnOpts } from '../../terminalBackend.js'

/**
 * OCV5-556: CCB deletes transcripts older than `cleanupPeriodDays` (default 30)
 * from the persisted projects volume; keep them longer than the 90-day resume-map TTL.
 */
export const CCB_TRANSCRIPT_RETENTION_DAYS = 120

export function buildCcbSessionSettings(
  efficiency: Record<string, unknown> | null,
): Record<string, unknown> {
  return { ...(efficiency ?? {}), cleanupPeriodDays: CCB_TRANSCRIPT_RETENTION_DAYS }
}

export function isCcbAdvisorHermeticProfile(opts: {
  hermeticNoTools?: boolean
  agentId?: string
}): boolean {
  return Boolean(opts.hermeticNoTools && opts.agentId === 'advisor')
}

export function appendMaxTurnsCliArgs(
  args: readonly string[],
  maxTurns: number | undefined,
  harness: 'ccb' | 'official-cc',
): string[] {
  const out = [...args]
  if (typeof maxTurns !== 'number' || !Number.isFinite(maxTurns) || maxTurns <= 0) return out
  const normalized = String(Math.max(1, Math.floor(maxTurns)))
  if (harness === 'ccb') {
    if (out.length > 0 && out[out.length - 1] === '') {
      out.splice(out.length - 1, 0, '--max-turns', normalized)
      return out
    }
    out.push('--max-turns', normalized)
    return out
  }
  const addDirIdx = out.indexOf('--add-dir')
  if (addDirIdx >= 0) {
    out.splice(addDirIdx, 0, '--max-turns', normalized)
    return out
  }
  out.push('--max-turns', normalized)
  return out
}

export function buildRunnerHarnessCliArgs(input: {
  readonly denyNative?: boolean
  readonly harness: 'ccb' | 'official-cc'
  readonly opts: SubprocessRunnerOpts
  readonly readOnlyTurn: boolean
  readonly maxTurns: number | undefined
  readonly currentSessionId: string | null
  readonly restrictedMemorySources: boolean
  readonly effectiveAddDir: string
  readonly learningContext: LearningContextPaths
  readonly ccbRuntime?: string
  readonly ccbEntry?: string
}): string[] {
  const { harness, opts, learningContext } = input
  const baseArgs =
    harness === 'official-cc'
      ? buildOfficialClaudeCliArgs({
          readOnly: input.readOnlyTurn,
          model: opts.model,
          permissionMode: opts.permissionMode,
          extraPromptFile: learningContext.extraPromptFile,
          mcpConfigFile: learningContext.mcpConfigFile,
          settingsFile: learningContext.settingsFile,
          addDir: input.effectiveAddDir,
          resumeSessionId: input.currentSessionId,
          restrictedMemorySources: input.restrictedMemorySources,
        })
      : buildCcbCliArgs({
          runtime: input.ccbRuntime!,
          entry: input.ccbEntry!,
          readOnly: input.readOnlyTurn,
          model: opts.model,
          permissionMode: opts.permissionMode,
          extraPromptFile: learningContext.extraPromptFile,
          mcpConfigFile: learningContext.mcpConfigFile,
          addDir: input.effectiveAddDir,
          resumeSessionId: input.currentSessionId,
          restrictedMemorySources: input.restrictedMemorySources,
          workload: opts.workload,
          hermeticNoTools: opts.hermeticNoTools,
          settingsFile: learningContext.settingsFile,
          structuredOutputSchema: opts.structuredOutputSchema,
        })
  if (input.denyNative) {
    // Both harnesses use variadic --disallowedTools before the next flag.
    // The no-tools harness has no such flag and is already sealed.
    const index = baseArgs.indexOf('--disallowedTools')
    if (index >= 0) baseArgs.splice(index + 1, 0, 'Agent', 'Task')
  }
  return appendMaxTurnsCliArgs(baseArgs, input.maxTurns, harness)
}

export function resolveFinalizedProviderEnv(input: {
  readonly harness: 'ccb' | 'official-cc'
  readonly opts: SubprocessRunnerOpts
}): {
  readonly finalizedProviderEnv: Record<string, string>
  readonly hostSpawnRouting: HostSpawnProviderEnv
} {
  const { harness, opts } = input
  const providerEnv: Record<string, string> = {}
  const hostSpawnRouting = buildHostSpawnProviderEnv({
    model: opts.model,
    effectiveProvider: opts.agentProvider ?? opts.config.provider,
    claudeOAuthAccessToken: opts.config.auth.claudeOAuth?.accessToken,
  })
  Object.assign(providerEnv, hostSpawnRouting.env)
  const rawFinalized = finalizeCcbSpawnEnv({
    providerEnv,
    routing: hostSpawnRouting.routing,
  })
  const finalizedProviderEnv: Record<string, string> = {}
  for (const [key, val] of Object.entries(rawFinalized)) {
    if (typeof val === 'string') finalizedProviderEnv[key] = val
  }
  if (opts.providerEnvOverride) {
    Object.assign(finalizedProviderEnv, opts.providerEnvOverride)
  }
  if (harness === 'official-cc' && opts.authorityEngine === 'cursor' && !opts.boxResidentCc) {
    if (!isOfficialClaudeCursorSandLoopbackEnv(finalizedProviderEnv)) {
      throw new Error('OFFICIAL_CC_CURSOR_SAND_LOOPBACK_BINDING_INVALID')
    }
  }
  return { finalizedProviderEnv, hostSpawnRouting }
}

function buildAdvisorHermeticEnvPatch(input: {
  readonly opts: SubprocessRunnerOpts
  readonly advisorHomeDir: string | null
  readonly advisorConfigDir: string | null
}): Record<string, string> {
  if (!isCcbAdvisorHermeticProfile(input.opts)) return {}
  return {
    ...(input.advisorHomeDir ? { HOME: input.advisorHomeDir } : {}),
    ...(input.advisorConfigDir ? { CLAUDE_CONFIG_DIR: input.advisorConfigDir } : {}),
    ...(input.advisorHomeDir
      ? {
          XDG_CONFIG_HOME: resolve(input.advisorHomeDir, '.config'),
          XDG_CACHE_HOME: resolve(input.advisorHomeDir, '.cache'),
        }
      : {}),
    [CCB_ADVISOR_HERMETIC_ENV]: '1',
    CLAUDE_CODE_UNATTENDED_RETRY: '0',
  }
}

interface RunnerSpawnInput {
  readonly command: string
  readonly args: string[]
  readonly binaryDir: string
  readonly harness: 'ccb' | 'official-cc'
  readonly opts: SubprocessRunnerOpts
  readonly finalizedProviderEnv: Record<string, string>
  readonly workingOrAddDir: string
  readonly delegateContextFile: string | null
  readonly serviceTier: ServiceTier | null
  readonly readOnlyTurn: boolean
  readonly ccbContextFreezeFile: string
  readonly currentExecutionDescriptorEnv: string
  readonly isV3Container: boolean
  readonly generationRestoreSocket: CcbTranscriptRestoreSocket | null
  readonly advisorHomeDir: string | null
  readonly advisorConfigDir: string | null
  readonly pendingOfficialSpawnEnv: Record<string, string> | null
}

// Per-turn policy overlays belong after identity and before the immutable
// sandbox defaults. Provider overrides and trace stamping still happen last.
function runnerTurnPolicy(input: RunnerSpawnInput): Record<string, string> {
  const { opts } = input
  return {
    ...(input.delegateContextFile
      ? { OPENCLAUDE_DELEGATE_CONTEXT_FILE: input.delegateContextFile }
      : {}),
    ...(opts.skillEvalExclude ? { OPENCLAUDE_SKILL_EVAL_EXCLUDE: opts.skillEvalExclude } : {}),
    ...(opts.skillEvalDraft
      ? {
          OPENCLAUDE_SKILL_EVAL_DRAFT_NAME: opts.skillEvalDraft.name,
          OPENCLAUDE_SKILL_EVAL_DRAFT_DIR: opts.skillEvalDraft.dir,
        }
      : {}),
    CLAUDE_CODE_EFFORT_LEVEL: opts.effortLevel ?? '',
    ..._buildCcbServiceTierEnv(input.serviceTier),
    ...(opts.hermeticNoTools || input.readOnlyTurn ? { CLAUDE_CODE_DISABLE_ADVISOR_TOOL: '1' } : {}),
    ...(input.readOnlyTurn ? { ENABLE_SEARCH_EXTRA_TOOLS: 'false' } : {}),
  }
}

export function assembleRunnerSpawnOpts(input: RunnerSpawnInput): { readonly spawnOpts: SpawnOpts; readonly spawnedUpstreamIsEgress: boolean } {
  const { harness, opts } = input
  const envMap: Record<string, string> = {
    ...input.finalizedProviderEnv,
    OC_SESSION_KEY: opts.sessionKey,
    OPENCLAUDE_SESSION_KEY: opts.sessionKey,
    OPENCLAUDE_AGENT_ID: opts.agentId,
    OPENCLAUDE_SYSTEM_HELP_CONTEXT_FILE: opts.systemHelpContextFile ?? '',
    ...systemHelpEnvironment(opts.systemHelpContextFile, opts.config.gateway?.port),
    OC_AGENT_ID: opts.agentId,
    ...identityCompatEnvironment(opts.identityCompat),
    ...runnerTurnPolicy(input),
    IS_SANDBOX: '1',
    ...(harness === 'ccb' ? { FEATURE_VERIFICATION_AGENT: '1' } : {}),
    CLAUDE_CODE_DISABLE_CRON: '1',
    OPENCLAUDE_PROMPT_LAYOUT: usesStaticFirstPromptLayout(harness, opts.boxResidentCc) ? '2' : '',
    OPENCLAUDE_CONTEXT_FREEZE_FILE: input.ccbContextFreezeFile,
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: boxAutoCompactWindowEnv(opts.model, storagePaths.home),
    ...(harness === 'official-cc' ? { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' } : {}),
    ...(input.generationRestoreSocket
      ? {
          OPENCLAUDE_TRANSCRIPT_RECOVERY_SOCKET: input.generationRestoreSocket.socketPath,
          OPENCLAUDE_TRANSCRIPT_RECOVERY_PEER: opts.peerId!,
          OPENCLAUDE_TRANSCRIPT_RECOVERY_AGENT: opts.agentId,
        }
      : {}),
    ...(input.isV3Container
      ? {
          CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
          ...(harness === 'ccb' ? { OPENCLAUDE_TRANSCRIPT_INTEGRITY: '1' } : {}),
        }
      : {}),
    ...buildRemoteTargetEnv(opts.executionTarget),
    ...(harness === 'ccb'
      ? _buildCcbUsageAttributionEnv(opts.usageAttribution)
      : { CLAUDE_CODE_EXTRA_METADATA: '' }),
    ..._buildCcbSpawnTraceEnv(opts.traceId),
    [MODEL_EXECUTION_DESCRIPTOR_ENV]: input.currentExecutionDescriptorEnv,
    ...buildAdvisorHermeticEnvPatch({
      opts,
      advisorHomeDir: input.advisorHomeDir,
      advisorConfigDir: input.advisorConfigDir,
    }),
    ...(harness === 'official-cc' && !opts.boxResidentCc && input.pendingOfficialSpawnEnv
      ? input.pendingOfficialSpawnEnv
      : {}),
  }

  const spawnedUpstreamIsEgress = _ccbUpstreamIsEgress(envMap)
  const officialSpawnTrace =
    harness === 'official-cc' &&
    !opts.boxResidentCc &&
    input.pendingOfficialSpawnEnv &&
    spawnedUpstreamIsEgress
      ? opts.traceId
      : undefined
  if (officialSpawnTrace !== undefined) {
    envMap.ANTHROPIC_CUSTOM_HEADERS = _withTraceIdHeader(
      envMap.ANTHROPIC_CUSTOM_HEADERS ?? '',
      officialSpawnTrace,
    )
  }

  return {
    spawnedUpstreamIsEgress,
    spawnOpts: {
      command: input.command,
      args: input.args,
      ccbBinaryDir: input.binaryDir,
      workspaceHostDir: input.workingOrAddDir,
      subprocessCwd: input.workingOrAddDir,
      env: envMap,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    },
  }
}

export function buildCcbTurnStdinEnvUpdateVars(input: {
  readonly harness: 'ccb' | 'official-cc'
  readonly headers: TurnUpstreamHeaders | undefined
  readonly opts: SubprocessRunnerOpts
  readonly turnKey: string | undefined
  readonly currentExecutionDescriptorEnv: string
}): Record<string, string> | null {
  if (input.harness !== 'ccb') return null
  return {
    ..._buildAnthropicCustomHeadersEnv(input.headers),
    ..._buildCcbUsageAttributionEnv(input.opts.usageAttribution, input.turnKey),
    ...figcheckTurnIdEnv(input.turnKey),
    [MODEL_EXECUTION_DESCRIPTOR_ENV]: input.currentExecutionDescriptorEnv,
    CLAUDE_CODE_MAX_RETRIES: '0',
    ...(isCcbAdvisorHermeticProfile(input.opts)
      ? { CLAUDE_CODE_UNATTENDED_RETRY: '0', [CCB_ADVISOR_HERMETIC_ENV]: '1' }
      : {}),
  }
}
