import { contextFeature } from './settings/contextGovernance.js'
import { launchLedger } from './contracts/contextAccounting.js'
/**
 * L1/L2/L3 learning-loop context builder, MCP schema/config injection,
 * prompt-freeze orchestration, broker hook settings, delegate context token
 * refresh, and remote tool-lane environment construction for `SubprocessRunner`.
 *
 * Extracted from `subprocessRunner.ts` to separate subprocess process/IPC
 * lifecycle from prompt/MCP/workspace artifact preparation.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'
import type { GoalStateSnapshot, PromptPrivacyPolicy } from '@openclaude/protocol'
import {
  type McpServerConfig,
  type OpenClaudeConfig,
  identityCompatEnvironment,
  isProjectSearchEnabled,
  paths as storagePaths,
} from '@openclaude/storage'
import { hashConsultTurnToken, issueConsultTurnToken, issueDelegateContextToken, issueMcpCallerToken } from './callerIdentity.js'
import { ccbDelegateMcpBudgetEnvironment } from './execEnv/ccbMcpBudget.js'
import {
  atomicWriteJsonFile,
  buildCcbEfficiencySettings,
  isEfficiencyBrokerHookRequired,
  resolveActiveEfficiencyBrokerHook,
} from './efficiencyHookConfig.js'
import { decideEngineCwd, resolveDesktopWorkspaceDir } from './engineCwd.js'
import { probeDesktopNativeContext } from './execEnv/desktopNativeContext.js'
import { isDesktopExecEnvEnabled } from './execEnv/desktopNodeToolHelpers.js'
import { renderCcbGoalPrompt } from './contracts/engineGoalPrompt.js'
import {
  baselineSkillsEnv,
  ccbMcpDeadlineSettings,
  desktopNativeProbeSettings,
  desktopWorkspaceSettings,
  officialClaudeBinaryPath,
  platformHome,
} from './gatewayRuntimeSettings.js'
import type { resolveMcpMemoryLaunch } from './engine/memoryMcpLaunch.js'
import {
  OPENCLAUDE_REMOTE_MCP_SERVER_ID,
  buildRemoteMcpBridgeEnv,
  hasRemoteMcpBridgeEndpoint,
  resolveMcpRemoteBridgeLaunch,
} from './remoteMcpLaunch.js'
import { modelHintAppliedTotal } from './metrics.js'
import {
  type FrozenPromptBuild,
  type PromptFreezeInputs,
  applyPromptFreeze,
  PROMPT_FREEZE_TOUCH_MS,
  recordContextEvalEvent,
  touchFrozenPrompt,
  promptFreezeInputsKey,
  recordPromptFreezeEvalEvent,
  resolvePromptFreezeMode,
} from './promptFreeze.js'
import {
  bindLaunchPrompt,
  buildPromptContext as buildPromptSlots,
  isRegisteredAssistantOrchestrator,
  memoryInstructionsFingerprint,
} from './promptSlots.js'
import { createLaunchPrompts, type PromptRuntime } from './engine/launchPrompt.js'
import { probeEnvFacts } from './promptEnvProbe.js'
import type { RepoSnapshot } from './sessionRepoWorkspace.js'
import { buildCcbSessionSettings } from './engine/runner/spawnEnvBuilder.js'
import {
  CCB_PLATFORM_DISALLOWED_TOOLS,
  type SubprocessRunnerOpts,
  assertOfficialCcSpawnPreconditions,
  resolveClaudeCodeLaunch,
  usesStaticFirstPromptLayout,
} from './subprocessSpawnConfig.js'
export { buildRemoteToolLaneEnv } from './engine/runner/remoteToolContext.js'

// One real runtime for process launches, even when an adapter is constructed
// before the gateway lifecycle starts. The host link is from the same cached
// probe as the ENV slot; the adapter still controls read-only eligibility.
export const learningPromptRuntime: PromptRuntime & { recordContextEvalEvent: typeof recordContextEvalEvent } = {
  async select(input, selection) {
    return bindLaunchPrompt(await buildPromptSlots(input), selection)
  },
  resolveHostBin: () => probeEnvFacts().hostBin,
  memoryInstructionsFingerprint,
  recordContextEvalEvent,
}

// Native launches select the same prompt and snapshot writer without importing
// a CCB runner or initializing its process-specific transport and test hooks.
export const launchPrompts = createLaunchPrompts(learningPromptRuntime)
export { recordContextEvalEvent }

export function touchSessionPromptIfDue(sessionKey: string, previous: number, now: number): number {
  if (now - previous < PROMPT_FREEZE_TOUCH_MS) return previous
  touchFrozenPrompt(storagePaths.home, sessionKey, now)
  return now
}

// The container host still owns the tool names and AskUserQuestion. A remote
// Antigravity brain does not get CCB's baked-in search and recovery instructions.
function toolPolicyProfile(opts: SubprocessRunnerOpts) {
  const backend = opts.executionBackend
  return backend?.kind === 'remote-driver-v4' && backend.authorityEngine === 'antigravity'
    ? backend.authorityEngine
    : undefined
}

function promptProvider(effectiveProvider: string | undefined) {
  return effectiveProvider === 'claude-subscription' ? 'claude-subscription' : 'ccb'
}

export function buildPromptContext(input: {
  opts: SubprocessRunnerOpts
  effectiveProvider: string | undefined
  promptPolicy: PromptPrivacyPolicy | undefined
  modelSupportsVision: boolean | undefined
  availableMcpTools: string[]
  repoSnapshot: RepoSnapshot | null
  harness: 'ccb' | 'official-cc'
}) {
  const { opts, effectiveProvider, promptPolicy, modelSupportsVision, availableMcpTools, repoSnapshot, harness } = input
  return buildPromptSlots({
    promptPolicy,
    agentId: opts.agentId,
    sessionKey: opts.sessionKey,
    persona: opts.persona,
    identityCompat: opts.identityCompat?.assets,
    provider: promptProvider(effectiveProvider),
    toolPolicyProfile: toolPolicyProfile(opts),
    model: opts.model,
    modelSupportsVision,
    availableMcpTools,
    effortLevel: opts.effortLevel,
    repoSnapshot,
    skillEvalExclude: opts.skillEvalExclude,
    skillEvalDraft: opts.skillEvalDraft,
    sessionId: opts.sessionId,
    projectId: opts.projectId,
    cacheLayout: usesStaticFirstPromptLayout(harness, opts.boxResidentCc) ? 'static-first' : 'legacy',
  })
}

export interface LearningContextLogger {
  info(msg: string, meta?: Record<string, unknown>): void
  warn(msg: string, meta?: Record<string, unknown>, err?: unknown): void
}

export interface LearningContextPaths {
  extraPromptFile?: string
  mcpConfigFile?: string
  settingsFile?: string
  workingDir?: string
}

export interface SessionPromptFreezeOutcome {
  chosen: FrozenPromptBuild
  ccbContextFreezeFile: string
  promptFreezeActive: boolean
  promptFreezeTouchedAt: number
}

export interface LearningMcpCollection {
  allowedMcpIds: Set<string> | null
  configuredTools: string[]
}

type StdioMcpServerEntry = {
  type: 'stdio'
  command: string
  args: string[]
  env: Record<string, string>
}

type HttpMcpServerEntry = {
  type: 'http' | 'sse'
  url: string
  headers?: Record<string, string>
}

type McpConfigEntry = StdioMcpServerEntry | HttpMcpServerEntry

export function resolveHarnessBinaryLaunch(input: {
  harness: 'ccb' | 'official-cc'
  opts: SubprocessRunnerOpts
}): {
  command: string
  binaryDir: string
  ccbEntry?: string
  ccbRuntime?: string
} {
  if (input.harness === 'official-cc') {
    assertOfficialCcSpawnPreconditions(input.opts)
    const command = officialClaudeBinaryPath()
    if (!isAbsolute(command)) {
      throw new Error('Official Claude Code binary path must be absolute')
    }
    if (!existsSync(command)) {
      throw new Error(`Official Claude Code binary not found: ${command}`)
    }
    return { command, binaryDir: dirname(command) }
  }
  const launch = resolveClaudeCodeLaunch(input.opts.config)
  if (launch.runtime === 'direct' && launch.command) {
    if (!existsSync(launch.command)) {
      throw new Error(
        `Claude Code binary not found: ${launch.command}. Set auth.claudeCodePath in ~/.openclaude/openclaude.json or OPENCLAUDE_CLAUDE_CODE_PATH`,
      )
    }
    return {
      command: launch.command,
      binaryDir: launch.binaryDir,
      ccbEntry: '',
      ccbRuntime: 'direct',
    }
  }
  if (!existsSync(launch.binaryDir)) {
    throw new Error(
      `Claude Code path not found: ${launch.binaryDir}. Set auth.claudeCodePath in ~/.openclaude/openclaude.json or OPENCLAUDE_CLAUDE_CODE_PATH`,
    )
  }
  return {
    command: launch.runtime,
    binaryDir: launch.binaryDir,
    ccbEntry: launch.entry,
    ccbRuntime: launch.runtime,
  }
}

export function readSessionRepoSnapshot(input: {
  opts: SubprocessRunnerOpts
  log: LearningContextLogger
}): {
  repoSnapshot: RepoSnapshot | null
  effectiveAddDir: string
  boundRepoBinding: { selectionVersion: number; workspaceDir: string } | null
} {
  let repoSnapshot: RepoSnapshot | null = null
  if (!input.opts.hermeticNoTools && input.opts.sessionId && input.opts.getRepoSnapshot) {
    try {
      repoSnapshot = input.opts.getRepoSnapshot(input.opts.sessionId)
    } catch (err) {
      input.log.warn(
        'getRepoSnapshot threw; treating as no-bind',
        { sessionKey: input.opts.sessionKey },
        err,
      )
      repoSnapshot = null
    }
  }
  const desktopWorkspaceDir = resolveDesktopWorkspaceDir(desktopWorkspaceSettings(), process.platform, input.opts.agentBaseDir)
  const isReady = repoSnapshot?.status === 'ready' && Boolean(repoSnapshot.workspaceDir)
  const effectiveAddDir =
    isReady && repoSnapshot?.workspaceDir
      ? repoSnapshot.workspaceDir
      : desktopWorkspaceDir || input.opts.agentBaseDir
  const boundRepoBinding =
    isReady && repoSnapshot?.workspaceDir
      ? {
          selectionVersion: repoSnapshot.selectionVersion,
          workspaceDir: repoSnapshot.workspaceDir,
        }
      : null
  return { repoSnapshot, effectiveAddDir, boundRepoBinding }
}

export function buildHermeticNoToolsContext(input: {
  sessionDir: string
  isAdvisorHermetic: boolean
}): {
  result: LearningContextPaths
  advisorHomeDir: string | null
  advisorConfigDir: string | null
} {
  const { sessionDir, isAdvisorHermetic } = input
  const mcpPath = resolve(sessionDir, 'mcp-config.json')
  const settingsPath = resolve(sessionDir, 'settings.json')
  writeFileSync(mcpPath, JSON.stringify({ mcpServers: {} }), { mode: 0o600 })
  // --bare deliberately ignores ANTHROPIC_AUTH_TOKEN as an auth source.
  // Restore the existing commercial bearer through an explicit flag
  // setting without copying its value into argv or onto disk.
  writeFileSync(
    settingsPath,
    JSON.stringify({ apiKeyHelper: `printf '%s' "$ANTHROPIC_AUTH_TOKEN"` }),
    { mode: 0o600 },
  )
  let advisorHomeDir: string | null = null
  let advisorConfigDir: string | null = null
  if (isAdvisorHermetic) {
    const homeDir = resolve(sessionDir, 'home')
    const configDir = resolve(sessionDir, 'claude-config')
    mkdirSync(homeDir, { recursive: true, mode: 0o700 })
    mkdirSync(configDir, { recursive: true, mode: 0o700 })
    mkdirSync(resolve(homeDir, '.config'), { recursive: true, mode: 0o700 })
    mkdirSync(resolve(homeDir, '.cache'), { recursive: true, mode: 0o700 })
    advisorHomeDir = homeDir
    advisorConfigDir = configDir
  }
  return {
    result: {
      mcpConfigFile: mcpPath,
      settingsFile: settingsPath,
      workingDir: sessionDir,
    },
    advisorHomeDir,
    advisorConfigDir,
  }
}

/**
 * Resolve provider/toolset-scoped MCP availability before building the prompt,
 * so provider hints only mention tools that will actually exist.
 */
export function collectConfiguredMcpTools(input: {
  config: OpenClaudeConfig
  effectiveProvider: string | undefined
  agentToolsets?: string[]
  agentMcpServers?: McpServerConfig[]
  readOnly: boolean
  assistantOrchestrator?: boolean
}): LearningMcpCollection {
  const toolsetDefs = input.config.toolsets
  const agentToolsets = input.agentToolsets
  let allowedMcpIds: Set<string> | null = null
  if (agentToolsets && agentToolsets.length > 0 && toolsetDefs) {
    allowedMcpIds = new Set<string>()
    for (const ts of agentToolsets) {
      const ids = toolsetDefs[ts]
      if (ids) for (const id of ids) allowedMcpIds.add(id)
    }
    // Built-in platform MCPs are always exempt from toolset filtering (each has its own gating).
    allowedMcpIds.add('openclaude-memory')
    allowedMcpIds.add(OPENCLAUDE_REMOTE_MCP_SERVER_ID)
  }
  const availableMcpTools = new Set<string>()
  const addTools = (tools?: readonly string[]) => {
    for (const tool of tools ?? []) availableMcpTools.add(tool)
  }
  for (const srv of input.config.mcpServers ?? []) {
    if (input.readOnly || input.assistantOrchestrator || srv.enabled === false) continue
    if (srv.provider && srv.provider !== input.effectiveProvider) continue
    if (allowedMcpIds && !allowedMcpIds.has(srv.id)) continue
    addTools(srv.tools)
  }
  for (const srv of input.agentMcpServers ?? []) {
    if (input.readOnly || input.assistantOrchestrator || srv.enabled === false) continue
    addTools(srv.tools)
  }
  return { allowedMcpIds, configuredTools: [...availableMcpTools] }
}

/**
 * OCV5-755: resolve the platform prompt this spawn runs with (see `promptFreeze.ts`).
 * Freezing is an optimization: any failure falls back to the fresh build.
 */
export function applySessionPromptFreeze(input: {
  sessionKey: string
  agentId: string
  fresh: FrozenPromptBuild
  freezeInputs: PromptFreezeInputs
  log: LearningContextLogger
}): SessionPromptFreezeOutcome {
  try {
    const home = storagePaths.home
    const mode = resolvePromptFreezeMode(home)
    if (mode === 'off') {
      return {
        chosen: input.fresh,
        ccbContextFreezeFile: '',
        promptFreezeActive: false,
        promptFreezeTouchedAt: 0,
      }
    }
    const outcome = applyPromptFreeze({
      home,
      sessionKey: input.sessionKey,
      mode,
      inputsKey: promptFreezeInputsKey(input.freezeInputs),
      fresh: input.fresh,
    })
    const touchedAt = Date.now()
    input.log.info('prompt_freeze', {
      sessionKey: input.sessionKey,
      mode,
      decision: outcome.decision,
      reused: outcome.reused,
      same_content: outcome.sameContent,
      changed_slots: outcome.changedSlots,
      age_min: outcome.ageMs === null ? null : Math.round(outcome.ageMs / 60_000),
    })
    recordPromptFreezeEvalEvent({
      sessionKey: input.sessionKey,
      agentId: input.agentId,
      inputs: input.freezeInputs,
      outcome,
    })
    return {
      chosen: outcome.chosen,
      ccbContextFreezeFile: outcome.ccbContextFile,
      promptFreezeActive: true,
      promptFreezeTouchedAt: touchedAt,
    }
  } catch (err) {
    input.log.warn('prompt_freeze failed; using fresh prompt', { sessionKey: input.sessionKey }, err)
    return {
      chosen: input.fresh,
      ccbContextFreezeFile: '',
      promptFreezeActive: false,
      promptFreezeTouchedAt: 0,
    }
  }
}

export async function finalizeExtraPromptArtifact(input: {
  sessionDir: string
  opts: SubprocessRunnerOpts
  effectiveProvider: string | undefined
  harness: 'ccb' | 'official-cc'
  projectedMcpTools: readonly string[]
  repoSnapshot: RepoSnapshot | null
  modelSupportsVision?: boolean
  platformGoal: GoalStateSnapshot | null
  promptResult: Awaited<ReturnType<typeof buildPromptContext>>
  log: LearningContextLogger
}): Promise<{
  extraPromptFile?: string
  workingDir: string
  freeze: SessionPromptFreezeOutcome
}> {
  const { opts, promptResult } = input
  const cwdDecision = decideEngineCwd({
    agentBaseDir: opts.agentBaseDir,
    repoSnapshot: input.repoSnapshot,
    projectBound: Boolean(opts.projectId),
    desktopWorkspaceDir: resolveDesktopWorkspaceDir(desktopWorkspaceSettings(), process.platform, opts.agentBaseDir),
  })
  const freshPrompt: FrozenPromptBuild = {
    content: promptResult.content,
    contentSha256: promptResult.contentSha256,
    applied: promptResult.applied,
    ...(promptResult.frozenProjectContext
      ? { frozenProjectContext: promptResult.frozenProjectContext }
      : {}),
  }
  const freeze = applySessionPromptFreeze({
    sessionKey: opts.sessionKey,
    agentId: opts.agentId,
    fresh: freshPrompt,
    freezeInputs: {
      agentId: opts.agentId,
      model: opts.model,
      effortLevel: opts.effortLevel,
      // Do not reuse a previously frozen host-only prompt on the new model path.
      provider: toolPolicyProfile(opts) ?? promptProvider(input.effectiveProvider),
      cacheLayout: usesStaticFirstPromptLayout(input.harness, opts.boxResidentCc)
        ? 'static-first'
        : 'legacy',
      modelSupportsVision: input.modelSupportsVision,
      availableMcpTools: [...input.projectedMcpTools],
      projectId: opts.projectId ?? null,
      sessionId: opts.sessionId,
      cwd: cwdDecision.cwd,
      persona: opts.persona,
      identityProfile: opts.identityCompat?.fingerprint ?? opts.identityCompat?.assets?.profile,
      repoSnapshot: input.repoSnapshot,
      skillEval: [opts.skillEvalExclude ?? null, opts.skillEvalDraft ?? null],
      intelligentUi: promptResult.intelligentUi ?? false,
      promptPolicyFingerprint: promptResult.promptPolicyFingerprint,
      assistantOrchestrator: isRegisteredAssistantOrchestrator(opts.sessionKey),
    },
    log: input.log,
  })
  // Hermetic or standalone tool contexts without a descriptor have no
  // snapshot. Never silently drop a run because its writer was not wired.
  if (opts.runContext?.persistSnapshot && opts.runContext.boardProjectId) {
    const { persistRunContextSnapshot } = opts
    if (!persistRunContextSnapshot) throw new Error('RUN_CONTEXT_WRITER_REQUIRED')
    await persistRunContextSnapshot({
      descriptor: opts.runContext,
      applied: freeze.chosen.applied,
      promptContentSha256: freeze.chosen.contentSha256,
      frozen: freeze.chosen.frozenProjectContext,
      cwd: cwdDecision.cwd,
      cwdSource: cwdDecision.source,
      sessionRepoOverlay: cwdDecision.sessionRepoOverlay,
    })
  }
  const goalPrompt = renderCcbGoalPrompt(input.platformGoal)
  const mergedPrompt = [freeze.chosen.content, goalPrompt].filter(Boolean).join('\n\n')
  let extraPromptFile: string | undefined
  if (mergedPrompt) {
    const promptPath = resolve(input.sessionDir, 'extra-prompt.md')
    writeFileSync(promptPath, mergedPrompt)
    extraPromptFile = promptPath
  }
  const mergedPromptSha256 = createHash('sha256').update(mergedPrompt).digest('hex')
  input.log.info('prompt_context_built', {
    sessionKey: opts.sessionKey,
    agentId: opts.agentId,
    backend: 'ccb',
    ...(contextFeature('accounting') ? launchLedger(promptResult.content, freeze.chosen.content, mergedPrompt) : {}),
    prompt_bytes: Buffer.byteLength(mergedPrompt, 'utf8'),
    prompt_sha256: mergedPromptSha256.slice(0, 12),
    board_project_id: opts.runContext?.boardProjectId ?? opts.projectId ?? null,
  })
  // Only canonical model_id from provider enters metrics/logs (never raw user input).
  const hint = freeze.chosen.applied.find((s) => s.name === 'MODEL_HINT')
  const canonicalModelId = hint?.meta?.model_id
  if (hint && canonicalModelId) {
    input.log.info('model_hint_applied', {
      sessionKey: opts.sessionKey,
      agentId: opts.agentId,
      model_id: canonicalModelId,
      backend: 'ccb',
      hint_bytes: hint.bytes,
      hint_sha256: hint.sha256.slice(0, 8),
    })
    modelHintAppliedTotal.inc({ model_id: canonicalModelId, backend: 'ccb' })
  }
  return { extraPromptFile, workingDir: cwdDecision.cwd, freeze }
}

function toMcpConfigEntry(srv: McpServerConfig): McpConfigEntry {
  if ((srv.type === 'http' || srv.type === 'sse') && srv.url) {
    return {
      type: srv.type,
      url: srv.url,
      ...(srv.headers && Object.keys(srv.headers).length > 0 ? { headers: srv.headers } : {}),
    }
  }
  return {
    type: 'stdio',
    command: srv.command ?? '',
    args: srv.args ?? [],
    env: srv.env ?? {},
  }
}

/** Only remote tool lanes on the desktop have a built-in Node host instead of container MCPs. */
export function isDesktopNativeToolContext(toolOnly: boolean): boolean {
  return toolOnly && isDesktopExecEnvEnabled(desktopWorkspaceSettings())
}

/**
 * Write `mcp-config.json` with built-in `openclaude-memory`, optional
 * credential-isolated `openclaude-remote-mcp`, and 3-layer merged user MCPs.
 */
export function writeLearningMcpConfig(input: {
  sessionDir: string
  opts: SubprocessRunnerOpts
  effectiveProvider: string | undefined
  allowedMcpIds: Set<string> | null
  mcpLaunch: ReturnType<typeof resolveMcpMemoryLaunch>
  readOnly: boolean
  assistantOrchestrator?: boolean
  toolOnly: boolean
  engineEnv: Record<string, string>
  log: LearningContextLogger
}): { mcpConfigFile?: string; delegateContextFile: string | null } {
  const { sessionDir, opts } = input
  const nativeDesktop = isDesktopNativeToolContext(input.toolOnly)
  const mcpLaunch = nativeDesktop ? null : input.mcpLaunch
  const assistantOrchestrator =
    input.assistantOrchestrator ?? isRegisteredAssistantOrchestrator(opts.sessionKey)
  let delegateContextFile: string | null = null
  const mcpServers: Record<string, McpConfigEntry> = {}

  if (mcpLaunch) {
    delegateContextFile = resolve(sessionDir, 'delegate-context')
    writeFileSync(
      delegateContextFile,
      `${issueDelegateContextToken({
        agentId: opts.agentId,
        sessionKey: opts.sessionKey,
        depth: opts.delegationDepth ?? 0,
      })}\n`,
      { mode: 0o600 },
    )
    const home = platformHome()
    mcpServers['openclaude-memory'] = {
      type: 'stdio',
      command: mcpLaunch.command,
      args: mcpLaunch.args,
      env: {
        ...ccbDelegateMcpBudgetEnvironment(ccbMcpDeadlineSettings(), { toolOnly: input.toolOnly }),
        OPENCLAUDE_AGENT_ID: opts.agentId,
        OPENCLAUDE_ADVISOR_READ_ONLY: input.readOnly ? '1' : '0',
        ...(assistantOrchestrator ? { OPENCLAUDE_ASSISTANT_ORCHESTRATOR: '1' } : {}),
        OC_AGENT_ID: opts.agentId,
        ...identityCompatEnvironment(opts.identityCompat),
        ...(opts.projectId ? { OPENCLAUDE_PROJECT_ID: opts.projectId } : {}),
        ...(isProjectSearchEnabled()
          ? { OC_PROJECT_CONTEXT: '1', OC_P5_PROJECT_SEARCH: '1' }
          : {}),
        ...(home ? { OPENCLAUDE_HOME: home } : {}),
        OPENCLAUDE_SESSION_KEY: opts.sessionKey,
        ...(opts.systemHelpContextFile
          ? { OPENCLAUDE_SYSTEM_HELP_CONTEXT_FILE: opts.systemHelpContextFile }
          : {}),
        OPENCLAUDE_GATEWAY_PORT: String(opts.config.gateway.port),
        OPENCLAUDE_GATEWAY_TOKEN: opts.config.gateway.accessToken,
        OPENCLAUDE_DELEGATE_CONTEXT_FILE: delegateContextFile,
        OPENCLAUDE_DELEGATION_DEPTH: String(opts.delegationDepth ?? 0),
        ...input.engineEnv,
        ...baselineSkillsEnv(),
        ...(opts.skillEvalMode ? { OPENCLAUDE_SKILL_EVAL_MODE: '1' } : {}),
        ...(opts.skillEvalExclude ? { OPENCLAUDE_SKILL_EVAL_EXCLUDE: opts.skillEvalExclude } : {}),
        ...(opts.skillEvalDraft
          ? {
              OPENCLAUDE_SKILL_EVAL_DRAFT_NAME: opts.skillEvalDraft.name,
              OPENCLAUDE_SKILL_EVAL_DRAFT_DIR: opts.skillEvalDraft.dir,
            }
          : {}),
        ...(opts.skillTrainRunId ? { OPENCLAUDE_SKILL_TRAIN_RUN_ID: opts.skillTrainRunId } : {}),
      },
    }
  } else if (!nativeDesktop) {
    input.log.warn('mcp-memory entry not found, skipping built-in MCP', {
      sessionKey: opts.sessionKey,
    })
  }

  // Built-in: openclaude-remote-mcp (credential-isolated Remote MCP bridge)
  if (!nativeDesktop && !input.readOnly && !assistantOrchestrator && !opts.skillEvalMode && hasRemoteMcpBridgeEndpoint()) {
    try {
      const remoteMcpLaunch = resolveMcpRemoteBridgeLaunch(opts.config.auth.claudeCodePath, {
        fallback: input.toolOnly ? 'node-tsx' : 'npx-tsx',
      })
      if (remoteMcpLaunch) {
        mcpServers[OPENCLAUDE_REMOTE_MCP_SERVER_ID] = {
          type: 'stdio',
          command: remoteMcpLaunch.command,
          args: remoteMcpLaunch.args,
          env: buildRemoteMcpBridgeEnv({ openclaudeHome: platformHome() }),
        }
      }
    } catch (err) {
      input.log.warn(
        'failed to resolve remote MCP bridge launch, skipping',
        { sessionKey: opts.sessionKey, agentId: opts.agentId },
        err,
      )
    }
  }

  // Layer 1 + 2: Global MCPs (provider-scoped + toolset filtered)
  for (const srv of opts.config.mcpServers ?? []) {
    if (input.readOnly || assistantOrchestrator || srv.enabled === false) continue
    if (srv.provider && srv.provider !== input.effectiveProvider) continue
    if (input.allowedMcpIds && !input.allowedMcpIds.has(srv.id)) continue
    mcpServers[srv.id] = toMcpConfigEntry(srv)
  }

  // Layer 3: Agent-specific MCPs (override same id, bypass toolset filter)
  for (const srv of opts.agentMcpServers ?? []) {
    if (input.readOnly || assistantOrchestrator || srv.enabled === false) continue
    mcpServers[srv.id] = toMcpConfigEntry(srv)
  }

  // DesktopNodeToolHost supplies native tools without an installed MCP sidecar.
  // Give prepareRemoteToolContext a real manifest even when the server list is empty.
  if (Object.keys(mcpServers).length > 0 || nativeDesktop) {
    const mcpPath = resolve(sessionDir, 'mcp-config.json')
    writeFileSync(mcpPath, JSON.stringify({ mcpServers }, null, 2), { mode: 0o600 })
    return { mcpConfigFile: mcpPath, delegateContextFile }
  }
  return { delegateContextFile }
}

/**
 * Desktop entrypoint only, before createGateway. Exercise the same manifest and settings
 * writers as a turn, without creating a session, issuing credentials, or contacting a model.
 * A read-only manifest excludes private MCP configuration from the disposable probe.
 */
export async function verifyDesktopNativeToolContext(input: {
  workspaceDir: string
  config: OpenClaudeConfig
}): Promise<void> {
  await probeDesktopNativeContext({
    env: desktopNativeProbeSettings(),
    workspaceDir: input.workspaceDir,
    disallowedTools: CCB_PLATFORM_DISALLOWED_TOOLS,
    prepare: async (sessionDir, cwd) => {
      const log = { info() {}, warn() {} }
      const sessionKey = 'desktop:local:preflight'
      const agentId = 'main'
      const { config } = input
      const manifest = writeLearningMcpConfig({
        sessionDir, opts: { config, agentId, sessionKey, agentBaseDir: cwd },
        effectiveProvider: config.provider, allowedMcpIds: null, mcpLaunch: null,
        readOnly: true, toolOnly: true, engineEnv: {}, log,
      })
      // No registered session broker may be invoked for this synthetic context.
      if (isEfficiencyBrokerHookRequired()) throw new Error('DESKTOP_PREFLIGHT_AFTER_START')
      const settings = await setupCcbBrokerHookAndSettings({
        sessionDir, sessionKey, agentId, getGatewayPort: () => config.gateway.port,
        readOnly: true, hermeticNoTools: false, workspaceCwd: cwd,
        prevSlotPath: null, revokePrev() {}, buildSessionSettings: buildCcbSessionSettings, log,
      })
      if (!manifest.mcpConfigFile || !settings.settingsFile) throw new Error('CC5_TOOL_CONTEXT_UNAVAILABLE')
      return { mcpConfigPath: manifest.mcpConfigFile, settingsPath: settings.settingsFile }
    },
  })
}

export async function setupCcbBrokerHookAndSettings(input: {
  sessionDir: string
  sessionKey: string
  agentId: string
  getGatewayPort: () => number
  readOnly: boolean
  hermeticNoTools: boolean
  workspaceCwd: string
  prevSlotPath: string | null
  revokePrev: () => void
  buildSessionSettings: (efficiency: Record<string, unknown> | null) => Record<string, unknown>
  log: LearningContextLogger
}): Promise<{
  settingsFile?: string
  revoke: (() => void) | null
  slotPath: string | null
  fresh: boolean
}> {
  const brokerRequired = isEfficiencyBrokerHookRequired()
  let brokerHook: Awaited<ReturnType<typeof resolveActiveEfficiencyBrokerHook>> = null
  try {
    brokerHook = await resolveActiveEfficiencyBrokerHook({
      protocol: 'ccb',
      sessionKey: input.sessionKey,
      gatewayPort: input.getGatewayPort(),
      readOnly: input.readOnly,
      hermeticNoTools: input.hermeticNoTools,
      workspaceCwd: input.workspaceCwd,
      ...(input.prevSlotPath ? { tokenFilePath: input.prevSlotPath } : {}),
    })
    if (brokerRequired && !brokerHook) throw new Error('missing selfhost broker hook binding')
    input.revokePrev()
    const settingsPath = resolve(input.sessionDir, 'settings.json')
    const assistantOrchestrator = isRegisteredAssistantOrchestrator(input.sessionKey)
    atomicWriteJsonFile(
      settingsPath,
      input.buildSessionSettings(
        buildCcbEfficiencySettings(undefined, undefined, {
          ...(brokerHook ? { brokerApprovalActive: true, brokerHook } : {}),
          assistantOrchestrator,
          sessionKey: input.sessionKey,
        }),
      ),
      0o600,
    )
    return {
      settingsFile: settingsPath,
      revoke: brokerHook?.revoke ?? null,
      slotPath: brokerHook?.hookTokenFile ?? null,
      fresh: Boolean(brokerHook),
    }
  } catch (err) {
    brokerHook?.revoke()
    input.revokePrev()
    if (brokerRequired) {
      throw new Error(
        `TOOL_BROKER_HOOK_SETUP_FAILED: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    input.log.warn(
      'failed to write CCB session settings',
      { sessionKey: input.sessionKey, agentId: input.agentId },
      err,
    )
    return { revoke: null, slotPath: input.prevSlotPath, fresh: false }
  }
}

export async function refreshCcbBrokerHookSettings(input: {
  sessionDir: string | null
  sessionKey: string
  getGatewayPort: () => number
  readOnly: boolean
  hermeticNoTools: boolean
  workspaceCwd: string
  slotPath: string | null
  prevRevoke: (() => void) | null
  revokeAll: () => void
  buildSessionSettings: (efficiency: Record<string, unknown> | null) => Record<string, unknown>
}): Promise<{ revoke: (() => void) | null; slotPath: string | null }> {
  const brokerRequired = isEfficiencyBrokerHookRequired()
  if (!brokerRequired && !input.slotPath) {
    return { revoke: input.prevRevoke, slotPath: input.slotPath }
  }
  let next: Awaited<ReturnType<typeof resolveActiveEfficiencyBrokerHook>> = null
  try {
    next = await resolveActiveEfficiencyBrokerHook({
      protocol: 'ccb',
      sessionKey: input.sessionKey,
      gatewayPort: input.getGatewayPort(),
      readOnly: input.readOnly,
      hermeticNoTools: input.hermeticNoTools,
      workspaceCwd: input.workspaceCwd,
      ...(input.slotPath ? { tokenFilePath: input.slotPath } : {}),
    })
    if (brokerRequired && !next) throw new Error('missing selfhost broker hook binding')
    input.prevRevoke?.()
    let slotPath = input.slotPath
    if (next && input.sessionDir && next.hookTokenFile !== slotPath) {
      slotPath = next.hookTokenFile
      atomicWriteJsonFile(
        resolve(input.sessionDir, 'settings.json'),
        input.buildSessionSettings(
          buildCcbEfficiencySettings(undefined, undefined, {
            brokerApprovalActive: true,
            brokerHook: next,
            assistantOrchestrator: isRegisteredAssistantOrchestrator(input.sessionKey),
            sessionKey: input.sessionKey,
          }),
        ),
        0o600,
      )
    }
    return { revoke: next?.revoke ?? null, slotPath }
  } catch (err) {
    next?.revoke()
    input.prevRevoke?.()
    input.revokeAll()
    if (brokerRequired) {
      throw new Error(
        `TOOL_BROKER_HOOK_SETUP_FAILED: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    return { revoke: null, slotPath: input.slotPath }
  }
}

export function writeDelegateContextTokenFile(input: {
  delegateContextFile: string
  agentId: string
  sessionKey: string
  delegationDepth: number
  traceId?: string
  consult?: { turnKey: string; turnIndex: number; configVersion: string }
  existingReceipt?: string
}): string | undefined {
  const token = input.consult
    ? issueConsultTurnToken({
        agentId: input.agentId,
        sessionKey: input.sessionKey,
        depth: input.delegationDepth,
        traceId: input.traceId,
        turnKey: input.consult.turnKey,
        turnIndex: input.consult.turnIndex,
        collabMode: 'advisor',
        configVersion: input.consult.configVersion,
        ...(input.existingReceipt ? { receipt: input.existingReceipt } : {}),
      })
    : issueMcpCallerToken({
        agentId: input.agentId,
        sessionKey: input.sessionKey,
        depth: input.delegationDepth,
        traceId: input.traceId,
      })
  const receipt =
    input.consult && !input.existingReceipt ? hashConsultTurnToken(token) : input.existingReceipt
  writeFileSync(input.delegateContextFile, `${token}\n`, { mode: 0o600 })
  return receipt
}
