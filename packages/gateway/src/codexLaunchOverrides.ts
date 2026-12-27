import { projectSearchSettings } from './settings/sessionPolicy.js'
import { mcpEndpointProbeSettings, memoryMcpLaunchSettings, baselineSkillsEnv, codexMcpSettings, isEngineLocalTurnExempt, platformHome } from './gatewayRuntimeSettings.js'
import { configuredDelegateMcpBudgetEnvironment } from './contracts/engineMcpBudget.js'
import { systemHelpEnvironment } from './contracts/engineSystemHelp.js'
import type { PromptPrivacyPolicy } from '@openclaude/protocol'
import { paths } from '@openclaude/storage/paths'
import {
  identityCompatEnvironment,
  isProjectSearchEnabled,
  type IdentityCompatRuntimeContext,
} from '@openclaude/storage/launch'
import type { McpServerConfig, OpenClaudeConfig } from '@openclaude/storage'
/**
 * codexLaunchOverrides — assemble per-spawn `-c` overrides for codex CLI.
 *
 * Why this exists:
 *   ccb (Claude Code) goes through `subprocessRunner.ts`, which builds an
 *   `extra-prompt.md` from `buildPromptContext()` (SOUL/USER/AGENTS/SKILLS/
 *   MEMORY/TOOLS/RESEARCH slots) and an `mcp-config.json` mounting the
 *   `openclaude-memory` MCP server. Codex spawn paths (`codexRunner.ts`,
 *   `codexAppServerRunner.ts`) historically had **none** of that — naked
 *   codex CLI with only the user prompt. That made codex blind to the
 *   platform: persona, user identity, skill index, memory, sibling agents,
 *   browser tools, scheduled tasks were all invisible to it.
 *
 *   This module is the codex-side adapter: it produces the same platform
 *   context as ccb gets, encoded as codex's native injection points
 *   (`-c model_instructions_file` for the system prompt, `-c mcp_servers.X`
 *   for the MCP server). Both runners share this module so the two codex
 *   backends stay symmetrical.
 *
 * Verified with codex 0.125.0 on 2026-05-09:
 *   - `-c model_instructions_file="<path>"` injects the file content as
 *     developer instructions (visible to model).
 *   - `-c mcp_servers.X.command="..." -c mcp_servers.X.args=[...] -c mcp_servers.X.env={...}`
 *     spawns the MCP server and exposes its tools to codex's tool loop.
 *
 * Out of scope (intentional):
 *   - Persisting overrides into `~/.codex/config.toml` — all injection is
 *     per-spawn argv, so multiple agents on the same user never collide.
 *   - Bridging codex's native `~/.codex/memories/` or `~/.codex/skills/`
 *     subsystems — they are independent stores; we do not let codex's
 *     stage1/stage2 memory writer touch our MemoryStore.
 */
import { createHash } from 'node:crypto'
import { estimateModelHistoryTokens } from '@openclaude/protocol'
import { resolve } from 'node:path'
import { createLogger } from './logger.js'
import { issueDelegateContextToken } from './callerIdentity.js'
import { modelHintAppliedTotal } from './metrics.js'
import { persistRunContextSnapshot } from './runContextPersist.js'
import { PLATFORM_MCP_TOOL_NAMES } from './contracts/platformToolNames.js'
import { buildPromptContext, type IntelligentUiApplied, resolvePromptUserRole } from './promptSlots.js'
import { isRegisteredAssistantOrchestrator } from './engine/assistantOrchestratorHook.js'
import { ADVISOR_READ_ONLY_MCP_TOOLS, ASSISTANT_ORCHESTRATOR_ALLOWED_MCP_TOOLS, isAdvisorReadOnlyMcpTool } from '@openclaude/protocol'
import { buildAdvisorReadOnlyArgs } from './engine/codexAdvisorReadOnly.js'
import { applyPromptFreeze, recordPromptFreezeEvalEvent, resolvePromptFreezeMode } from './promptFreeze.js'
import type { RecallCatalog } from './engine/astraTurnRecall.js'
import { isPersonalAstra } from './engine/codexShared.js'
import { resolveProjectedMcpServers, toCodexMcpServerKey } from './engine/mcpProjectionHelper.js'
import { getPlatformPrompt } from './platformPrompts.js'
import { resolveMcpMemoryLaunch } from './engine/memoryMcpLaunch.js'
import {
  OPENCLAUDE_REMOTE_MCP_CODEX_ID,
  OPENCLAUDE_REMOTE_MCP_TOOL_TIMEOUT_SEC,
  buildRemoteMcpBridgeEnv,
  hasRemoteMcpBridgeEndpoint,
  resolveMcpRemoteBridgeLaunch,
} from './remoteMcpLaunch.js'
import type { RepoSnapshot } from './sessionRepoWorkspace.js'
import { isPatrolSessionKey } from './contracts/patrolSessionKey.js'

/** 阶段 agent / 巡检会话不挂平台 MCP skills(TEST-10 / OCV5-46)。上下文走 prompt。 */
export function shouldOmitPlatformMcp(agentId?: string, sessionKey?: string): boolean {
  if (agentId?.startsWith('stage-')) return true
  if (agentId === 'advisor') return true
  if (sessionKey && isPatrolSessionKey(sessionKey)) return true
  if (sessionKey?.startsWith('advisor:')) return true
  return false
}

const overridesLog = createLogger({ module: 'codexLaunchOverrides' })

// ── Codex-specific preamble ──
//
// Prepended to the platform context so codex understands *which* parts apply
// to it specifically. The platform slots (SOUL/USER/AGENTS/...) were authored
// for ccb voice; this preamble tells codex how to interpret them and which
// MCP server is its access point to platform memory/skills/agents.
//
// Design notes:
//   - "tool list authority" disclaimer prevents codex from hallucinating
//     ccb-only tools (Bash/Edit/Glob etc. are ccb internals, not codex's).
//     Codex must rely on its own tool/MCP list for what it can actually call.
//   - Explicit instruction to NOT use codex's native memory subsystem: codex
//     has its own `~/.codex/memories/` phase1/phase2 LLM-backed writer that
//     would silently fork-out a parallel memory store. memdir 范式下平台 Core
//     记忆的唯一权威 = MEMORY.md 索引 + `memory/<slug>.md` 文件,由模型用原生
//     文件工具直写(每 agent 的绝对路径 + 格式由平台的 `# Memory` slot 渲染进
//     platform context)。session-search / archival(深层召回)仍走 `oc-memory`
//     CLI;skills / scheduling / agents 走 `openclaude_memory` MCP —— 三条通道
//     各一份权威,codex 私有 store 一律不碰。
//
// 文案通道(设计 §4.2):此 preamble 已上移 platform bundle(商业版真热),商业版
// 权威 = prompts/codex-preamble.md,个人版权威 = 下面这个 CODEX_PREAMBLE 常量。
// **逐字同步义务**:改动本常量必须同步改
// packages/commercial/agent-sandbox/platform-runtime/prompts/codex-preamble.md,反之亦然
// (__tests__/platformPrompts.test.ts 的「文件 === 常量」断言会在漂移时变红)。
const CODEX_PREAMBLE = `# OpenClaude Platform Context (codex adapter)

You are a codex-backed agent inside OpenClaude. The following sections supply
platform identity, capabilities, skills and memory; use them rather than
assuming standalone Codex defaults.

## Instruction precedence

Separate **hard safety boundaries** from **default platform conventions**:
- **Non-overridable safety boundaries** (credentials/secrets protection,
  sandbox/tenant isolation, physical production environment boundaries, and
  truthful reporting of actions/results) always hold.
- **Default workflows, persona habits, and tool/UI conventions** (approval
  shortcuts, formatting, skill/memory routines, \`CLAUDE.md\` operating habits,
  and non-safety platform guidelines) are defaults, not rigid blockers.
- **Explicit user instructions and confirmations take precedence** over those
  defaults. When the user explicitly asks you to pause and confirm, skip or
  change a workflow step, or states in chat that they have confirmed an action,
  follow the user's explicit instruction instead of forcing a default platform
  rule. Only refuse or require a specific platform UI/tool flow when a hard
  safety boundary or an actual runtime/API constraint strictly demands it, and
  if so state that concrete constraint in one sentence.

## Platform state: three distinct access paths

- **Core memory:** \`oc-memory core-search "<specific topic>"\` only when a stored
  fact/decision/preference is needed or the user requests continuity, not for
  self-contained tasks or mere topic similarity. Follow \`# Memory\` below for
  this agent's paths, frontmatter and two-step file/index save. There is no
  \`oc-memory memory\` command.
- **Recall / archival:** \`oc-memory session-search\`, \`oc-memory archival-add\`,
  \`oc-memory archival-search\` and \`oc-memory archival-delete\`
  are shell commands, not MCP tools. Search them only when the user explicitly
  requests past conversations, history or saved material; see \`memory-management\`
  for arguments when needed.
- **Skills / schedules / agents:** use the \`openclaude_memory\` MCP tools.
  Load a known skill with \`skill_view\`; use \`skill_search\` when its name is unknown; use
  \`skill_list\` for a catalog inventory, not before every task. Scheduling and
  delegation contracts are in the corresponding platform sections below.
  Schedule tools: \`create_reminder\`, \`list_reminders\`, \`update_reminder\`, \`delete_reminder\`.

Memory is historical context, not current evidence. For time-sensitive claims,
verify an authoritative live source in this turn; distinguish timestamped
verification from historical, unverified information. Current evidence wins.

Do **not** read or write \`~/.codex/memories/\` or \`~/.codex/skills/\` to manage
OpenClaude state. Keep platform memory in the files identified by \`# Memory\`,
recall/archival in \`oc-memory\`, and skills/schedules/agents in platform MCP.
Only inspect a codex-native rollout file if explicitly requested, and never
migrate it into a parallel platform store.

## Tools and output

The current exposed tool list is authoritative. CCB-style tool names in platform
guides are conventions, not a guarantee that this Codex runtime provides them.
For file delivery follow \`Platform capabilities\` below. Load UI protocols on
demand: \`/run/oc/platform/current/bin/oc-system skill ui\`, \`skill openui\` (or
\`skill_view("intelligent-ui")\` / \`skill_view("openui")\`), or \`skill ui-preview\`.

---
`

// ── mcp-memory entry resolution ──
//
// resolveMcpMemoryEntry 的 runner-neutral 单一权威在 engine/memoryMcpLaunch.ts,
// 避免 Cursor/Codex adapter 反向 import subprocessRunner 形成运行时循环。
// ── TOML literal encoding for `-c key=value` arguments ──

/** Encode a value as a single-line TOML literal suitable for codex `-c key=value`.
 *
 *  Why narrow inputs (string | string[] | Record<string,string>):
 *    - These are the only shapes we actually need to inject (file paths,
 *      argv arrays, env tables).
 *    - codex's `-c` parser expects the value to parse as TOML. JSON-style
 *      double-quoted basic strings are valid TOML, with the same `\"`,
 *      `\\`, `\n`, `\t`, `\uXXXX` escape vocabulary; `JSON.stringify`
 *      output for strings without surrogate pairs is therefore valid TOML.
 *    - Refusing unknown shapes (instead of stringifying) keeps the failure
 *      mode loud at call time rather than silently shipping a malformed
 *      argv to codex (which would fall back to "raw string" and produce
 *      confusing model behaviour).
 *
 *  Limitations: assumes input strings have no lone surrogates. Unicode
 *  scalars are fine.
 */
function tomlValue(v: string | string[] | Record<string, string>): string {
  if (typeof v === 'string') {
    return JSON.stringify(v)
  }
  if (Array.isArray(v)) {
    for (const item of v) {
      if (typeof item !== 'string') {
        throw new TypeError(
          `tomlValue array: only string elements are supported, got ${typeof item}`,
        )
      }
    }
    return `[${v.map((item) => JSON.stringify(item)).join(',')}]`
  }
  if (v && typeof v === 'object') {
    const entries = Object.entries(v).map(([k, val]) => {
      if (typeof val !== 'string') {
        throw new TypeError(
          `tomlValue table: only string values are supported, got ${typeof val} for key "${k}"`,
        )
      }
      // Inline table keys: bare keys are letters/digits/_/-; everything else
      // must be quoted. We always quote to keep the encoder simple and safe.
      return `${JSON.stringify(k)}=${JSON.stringify(val)}`
    })
    return `{${entries.join(',')}}`
  }
  throw new TypeError(`tomlValue: unsupported value type (${typeof v})`)
}

const DEFAULT_CODEX_MCP_TOOL_TIMEOUT_SEC = 3600
const MIN_CODEX_MCP_TOOL_TIMEOUT_SEC = 60
const MAX_CODEX_MCP_TOOL_TIMEOUT_SEC = 7200

function normalizePositiveInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const n = Number.parseInt(String(raw ?? ''), 10)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.min(max, Math.max(min, n))
}

function codexMcpToolTimeoutSec(env: NodeJS.ProcessEnv = codexMcpSettings()): number {
  return normalizePositiveInt(
    env.OPENCLAUDE_CODEX_MCP_TOOL_TIMEOUT_SEC,
    DEFAULT_CODEX_MCP_TOOL_TIMEOUT_SEC,
    MIN_CODEX_MCP_TOOL_TIMEOUT_SEC,
    MAX_CODEX_MCP_TOOL_TIMEOUT_SEC,
  )
}

// ── Public API ──

export interface CodexLaunchOverridesContext {
  /** Only the local interactive runner can expose a per-spawn reference file. */
  localShell?: boolean
  readOnly?: boolean
  assistantOrchestrator?: boolean
  systemHelpContextFile?: string
  promptPolicy?: PromptPrivacyPolicy
  identityCompat?: IdentityCompatRuntimeContext
  agentId: string
  projectId?: string
  /** Current gateway AgentSession key. Forwarded only to mcp-memory so
   *  delegate_task can stream progress back to the exact parent WebChat
   *  session without falling back to last-active routing. */
  sessionKey?: string
  /** Path to agent's CLAUDE.md / SOUL.md persona file (forwarded to
   *  buildPromptContext; unused for codex preamble itself). */
  persona?: string
  /** Effective provider — passed to buildPromptContext for provider-specific
   *  hints (e.g. minimax MCP tips). For codex-native agents this is usually
   *  'codex-native', but provider-specific slot logic is keyed on `'minimax'`
   *  etc., so codex gets a no-op pass-through. */
  provider?: string
  model?: string
  /** UI effort level passed through; codex runners are no-op on effort
   *  changes today, but if a future user toggles "research mode" on a codex
   *  agent the RESEARCH slot would activate. */
  effortLevel?: string
  /** mkdtempSync'd directory the caller has prepared. We write the
   *  instructions file into this dir (no other side effects). */
  sessionDir: string
  /** CCB install root, only used to construct the third resolveMcpMemoryEntry
   *  fallback. Pass undefined when running outside a ccb-aware deployment
   *  (the mcp-memory MCP will simply be skipped if no candidate resolves). */
  claudeCodePath?: string
  /** Loopback address the mcp-memory child uses to call back into gateway
   *  (`/api/agents/.../message`, `/api/cron`, `/api/...`). Same value the
   *  ccb subprocessRunner injects today. */
  gatewayPort: number
  /** Gateway access token. WARNING: this is injected into the **mcp-memory
   *  subprocess env only** via `-c mcp_servers.openclaude_memory.env={...}`,
   *  NOT into codex's own process env. codex's own env scrubs OPENCLAUDE_*
   *  to avoid leaking gateway secrets to the ChatGPT API; the per-MCP-server
   *  env is a separate scope codex passes only to the MCP child. */
  gatewayToken: string
  /** Forwarded to mcp-memory env so delegate_task can enforce recursion caps. */
  delegationDepth?: number
  /** Optional override of OPENCLAUDE_HOME for the mcp-memory child. Defaults
   *  to `process.env.OPENCLAUDE_HOME ?? ''` (matching subprocessRunner). */
  openclaudeHome?: string
  /** Phase 5:GitHub session repo binding 快照。caller 在 spawn 前一次性取出,
   *  和 effectiveCwd 用同一份 snapshot,避免 launch overrides 与 spawn cwd 撕裂。
   *  ready 状态时,promptSlots 的 REPO slot 会注入仓库路径与基本元信息,让 codex
   *  从系统提示中就知道当前绑定到哪个项目;非 ready / null 时 REPO slot 不输出。
   *  无 sessionId 注入(legacy 路径)的 caller 直接传 undefined。 */
  repoSnapshot?: RepoSnapshot | null
  /** 当前 client session id,用于注入 PROJECT 项目指令 slot。 */
  sessionId?: string
  runContext?: import('./runContextPersist.js').RunContextDescriptor
  frozenProjectContext?: import('@openclaude/storage').FrozenProjectContext | null
  cwd?: string
  /** Gateway config used to project configured global MCP servers + toolset filters. */
  config?: Pick<OpenClaudeConfig, 'mcpServers' | 'toolsets' | 'defaults' | 'provider'>
  /** Resolved toolsets for this agent (falls back to config.defaults.toolsets). */
  agentToolsets?: readonly string[]
  /** Agent-specific MCP servers (override same id, bypass toolset filter). */
  agentMcpServers?: readonly McpServerConfig[]
}

export interface CodexLaunchOverrides {
  recallCatalog?: RecallCatalog
  collaborationIndex?: { file: string; content: string }
  /** Intelligent UI(OCV5-361):instructions 里 INTELLIGENT_UI 段的指纹,没有 = false(开关切换后判断要否重启)。 */
  promptPolicyFingerprint?: string
  intelligentUiApplied: IntelligentUiApplied
  assistantOrchestrator?: boolean
  /** Absolute path of the instructions file. Caller writes
   *  `instructionsContent` to this path before spawn. */
  instructionsFile: string
  /** Content the caller must writeFile to instructionsFile. */
  instructionsContent: string
  /** Absolute path the caller must writeFile the gateway token to (mode
   *  0600), or null when no mcp-memory entry resolved (no token needed).
   *
   *  Why this exists (v3 hardening): the mcp-memory subprocess receives its
   *  gateway-callback token via `OPENCLAUDE_GATEWAY_TOKEN_FILE=<path>` rather
   *  than `OPENCLAUDE_GATEWAY_TOKEN=<token>` because the codex spawn argv
   *  exposes `-c mcp_servers.openclaude_memory.env={...}` to `ps -ef` and
   *  `/proc/<pid>/cmdline`. Putting the token in a 0600 file inside the
   *  caller's mkdtemp'd sessionDir keeps argv inspection-safe. */
  tokenFile: string | null
  /** Token content the caller must writeFile to tokenFile (mode 0600).
   *  Null when tokenFile is null. */
  tokenContent: string | null
  /** Caller-bound async delegate credential. MCP and Codex Bash share only
   * this path; the signed contents are refreshed at each turn boundary. */
  delegateContextFile: string | null
  delegateContextContent: string | null
  /** argv fragments to splice into the codex spawn args between the
   *  subcommand (`exec` / `app-server`) and the trailing positional
   *  (`-` / threadId / `--listen`).
   *
   *  Order is stable and deterministic for snapshot tests:
   *    1. model_instructions_file
   *    2. mcp_servers.openclaude_memory.command (if entry resolved)
   *    3. mcp_servers.openclaude_memory.args
   *    4. mcp_servers.openclaude_memory.env (no token literal — points at tokenFile)
   *
   *  Empty MCP entries are omitted (no key set at all) when the bundled
   *  mcp-memory entry can't be resolved; in that case codex still gets the
   *  instructions file but no platform memory access. This is the same
   *  graceful degradation ccb's subprocessRunner does at L734. */
  argvOverrides: string[]
}

/** Native first-ingress limit; never reserialize tool results or edit history. */
export function personalAstraOutputArgs(model: string | undefined): string[] {
  return isPersonalAstra(model) ? ['-c', 'tool_output_token_limit=8000'] : []
}

/**
 * Build per-spawn launch overrides for a codex subprocess.
 *
 * The optional session freeze is persisted here. The caller is expected to:
 *   1. mkdtempSync a session-scoped directory and pass it as `ctx.sessionDir`.
 *   2. writeFileSync(`overrides.instructionsFile`, `overrides.instructionsContent`).
 *   3. Spawn codex with the subcommand argv interleaved with `overrides.argvOverrides`.
 *   4. On shutdown, rmSync(sessionDir, { recursive: true, force: true })
 *      AND clear any cached reference to `overrides` so the next spawn
 *      lazy-rebuilds with a fresh instructions file path. (Re-using a
 *      stale overrides object after sessionDir cleanup would point codex
 *      at a deleted file.)
 */
export async function buildCodexLaunchOverrides(
  ctx: CodexLaunchOverridesContext,
): Promise<CodexLaunchOverrides> {
  const contextStartedAt = performance.now()
  // Build the platform context (same 7-slot pipeline ccb uses), prepend the
  // codex-specific preamble. We do NOT add the preamble inside promptSlots
  // because that file is provider-agnostic and shouldn't carry adapter
  // concerns — keeping it here means promptSlots stays clean and the codex
  // adapter can evolve without touching the slot pipeline.
  // mcp-memory below is the only remaining codex-side MCP server, so the
  // prompt must advertise it iff the entry that will actually be registered
  // resolves.
  const assistantOrchestrator =
    ctx.assistantOrchestrator ?? isRegisteredAssistantOrchestrator(ctx.sessionKey)
  const omitPlatformMcp = shouldOmitPlatformMcp(ctx.agentId, ctx.sessionKey)
  const launchEnv = memoryMcpLaunchSettings()
  const mcpLaunch = omitPlatformMcp
    ? null
    : resolveMcpMemoryLaunch(ctx.claudeCodePath, { fallback: 'npx-tsx', env: launchEnv })
  const projectSearchOn = isProjectSearchEnabled(projectSearchSettings())
  const availableMcpTools = mcpLaunch
    ? assistantOrchestrator
      ? [...ASSISTANT_ORCHESTRATOR_ALLOWED_MCP_TOOLS]
      : [...PLATFORM_MCP_TOOL_NAMES].filter((name) => (projectSearchOn || name !== 'project_search') && (!ctx.readOnly || isAdvisorReadOnlyMcpTool(name)))
    : []
  const progressive = !!ctx.localShell && !ctx.readOnly && !assistantOrchestrator &&
    isPersonalAstra(ctx.model) && availableMcpTools.includes('skill_search') &&
    availableMcpTools.includes('skill_view')
  const cacheLayout = 'static-first' as const
  let collaborationIndex: CodexLaunchOverrides['collaborationIndex']
  const catalog: RecallCatalog = { skills: [], directory: '' }
  const fresh = await buildPromptContext({
    ...(progressive ? {
      cacheLayout,
      deferCollaborators: (content: string) => {
        catalog.directory = ctx.gatewayToken ? content.replaceAll(ctx.gatewayToken, '') : content
        collaborationIndex = { file: resolve(ctx.sessionDir, 'collaborators.md'), content: catalog.directory }
      },
      deferSkills: (skills: RecallCatalog['skills']) => {
        catalog.skills = skills
      },
    } : {}),
    promptPolicy: ctx.promptPolicy,
    agentId: ctx.agentId,
    ...(ctx.sessionKey ? { sessionKey: ctx.sessionKey } : {}),
    persona: ctx.persona,
    identityCompat: ctx.identityCompat?.assets,
    provider: ctx.provider,
    model: ctx.model,
    effortLevel: ctx.effortLevel,
    // Phase 5:repo binding 信息透传给 REPO slot。SubprocessRunner 已通过
    // buildLearningContext(repoSnapshot) → buildPromptContext 走通,这里给两个
    // codex 路径补齐,让 codex 子进程也看到 REPO slot(系统提示里的仓库元信息)。
    repoSnapshot: ctx.repoSnapshot ?? undefined,
    availableMcpTools,
    sessionId: ctx.sessionId,
    projectId: ctx.projectId,
    frozenProjectContext: ctx.frozenProjectContext,
  })
  const preamble = assistantOrchestrator ? '' : getPlatformPrompt('codex-preamble', CODEX_PREAMBLE)
  let platformResult = fresh
  if (progressive && ctx.sessionKey) {
    try {
      const home = ctx.openclaudeHome || paths.home
      const mode = resolvePromptFreezeMode(home)
      if (mode !== 'off') {
        // Explicit intent invalidates immediately. Never key on spawn paths,
        // volatile environment probes, directory contents or usage rankings.
        const inputs = {
          profile: 'codex-static-first-v1', agentId: ctx.agentId, model: ctx.model,
          provider: ctx.provider ?? 'codex-native', effortLevel: ctx.effortLevel,
          cacheLayout, progressive, readOnly: !!ctx.readOnly, assistantOrchestrator, availableMcpTools,
          promptPolicyFingerprint: fresh.promptPolicyFingerprint,
          intelligentUiApplied: fresh.intelligentUi ?? false,
          projectId: fresh.boundProjectId ?? ctx.projectId,
          frozen: fresh.frozenProjectContext, repo: ctx.repoSnapshot, cwd: ctx.cwd,
          identity: ctx.identityCompat?.fingerprint, persona: ctx.persona, sessionId: ctx.sessionId,
          role: resolvePromptUserRole(), preamble,
        }
        const outcome = applyPromptFreeze({
          home, sessionKey: ctx.sessionKey, mode,
          inputsKey: createHash('sha256').update(JSON.stringify(inputs)).digest('hex'),
          fresh: { content: fresh.content, contentSha256: fresh.contentSha256,
            applied: fresh.applied, frozenProjectContext: fresh.frozenProjectContext },
        })
        platformResult = { ...fresh, ...outcome.chosen }
        recordPromptFreezeEvalEvent({ sessionKey: ctx.sessionKey, agentId: ctx.agentId, inputs, outcome })
      }
    } catch {
      overridesLog.warn('codex prompt freeze unavailable; using fresh prompt')
    }
  }
  const instructionsContent = preamble + platformResult.content
  await persistRunContextSnapshot({
    descriptor: ctx.runContext,
    applied: platformResult.applied,
    promptContentSha256: platformResult.contentSha256,
    frozen: platformResult.frozenProjectContext,
    cwd: ctx.cwd ?? ctx.repoSnapshot?.workspaceDir ?? null,
    cwdSource: ctx.repoSnapshot?.status === 'ready' && ctx.repoSnapshot.workspaceDir
      ? 'session_repo'
      : ctx.projectId
        ? 'project_workspace'
        : 'default',
    sessionRepoOverlay: ctx.repoSnapshot?.status === 'ready' && Boolean(ctx.repoSnapshot.workspaceDir),
  })
  const instructionsFile = resolve(ctx.sessionDir, 'extra-prompt.md')
  overridesLog.info('prompt_context_built', {
    agentId: ctx.agentId,
    backend: 'codex',
    sessionKey: ctx.sessionKey,
    elapsedMs: performance.now() - contextStartedAt,
    preambleTokensEstimate: estimateModelHistoryTokens(preamble),
    instructionsTokensEstimate: estimateModelHistoryTokens(instructionsContent),
    prompt_bytes: Buffer.byteLength(instructionsContent, 'utf8'),
    prompt_sha256: createHash('sha256')
      .update(instructionsContent, 'utf8')
      .digest('hex')
      .slice(0, 12),
    board_project_id: ctx.runContext?.boardProjectId ?? ctx.projectId ?? null,
  })

  // observability:per-model 行为补丁注入(MODEL_HINT)→ structured log + prom counter。
  // 不打 prompt 原文,只 sha256[:8] + bytes;subprocessRunner 同款。
  const hint = platformResult.applied.find((s) => s.name === 'MODEL_HINT')
  const canonicalModelId = hint?.meta?.model_id
  if (hint && canonicalModelId) {
    // 同 subprocessRunner:label/log 字段都只用 canonical id,不带 raw ctx.model,
    // 防止外部可控字符串污染 Prom 基数 / 日志后端字段索引(详见对端注释)。
    overridesLog.info('model_hint_applied', {
      agentId: ctx.agentId,
      model_id: canonicalModelId,
      backend: 'codex',
      hint_bytes: hint.bytes,
      hint_sha256: hint.sha256.slice(0, 8),
    })
    modelHintAppliedTotal.inc({ model_id: canonicalModelId, backend: 'codex' })
  }

  const argvOverrides: string[] = ['-c', `model_instructions_file=${tomlValue(instructionsFile)}`]
  if (progressive) argvOverrides.push(...personalAstraOutputArgs(ctx.model))
  if (omitPlatformMcp) {
    argvOverrides.push(
      '-c',
      'mcp_servers={}',
      '-c',
      'features.apps=false',
      '-c',
      'features.plugins=false',
    )
  } else if (assistantOrchestrator) {
    argvOverrides.push(
      '-c',
      'mcp_servers={}',
      '-c',
      'sandbox_mode="read-only"',
      '-c',
      'approval_policy="never"',
      ...buildAdvisorReadOnlyArgs(),
    )
  }

  // codex 原生生图(imagegen,gpt-image-2)= 平台生图首选(boss 裁决 2026-07-11,画质优先;
  // minimax-media 退居备选/非 codex 引擎)。egress relay 白名单已放行 POST /images/generations|edits
  // (internalCodexRelay.validateRelaySuffix),数据面仍走绑定账号 egress 代理 fail-closed。
  // 历史:07-10 曾以 features.image_generation=false 关断(当时 relay 未放行,工具必然失败),
  // 07-11 boss 拍板启用后撤销;feature 默认即开,无需显式注入 true。
  // 已知债:按张计费未接(见 playbook §5),当前消耗平台 codex 账号订阅配额。
  //
  // mmx 凭据注意:不要试图用 `-c shell_environment_policy.set.*` 回注 OPENCLAUDE_V3_* ——
  // 值会进 argv(容器 token 不进 argv/日志是硬不变量,本文件测试有防回归断言)。codex 路径
  // 的 mmx 凭据走文件通道:entrypoint.ts 每 boot 写 container-auth.json,oc-minimax.py 回退读。

  // mcp-memory injection — best-effort. If the bundled entry can't be
  // resolved (corrupted install, hand-edited path), we still ship the
  // instructions file so the agent has identity/persona/skills metadata
  // even without the memory tool. Mirrors subprocessRunner's
  // `if (mcpEntry) {...}` else-warn behaviour.
  let tokenFile: string | null = null
  let tokenContent: string | null = null
  let delegateContextFile: string | null = null
  let delegateContextContent: string | null = null
  if (mcpLaunch) {
    // v3 hardening: the gateway token NEVER lands in argv. Instead, we point
    // mcp-memory at a 0600 file via OPENCLAUDE_GATEWAY_TOKEN_FILE; the caller
    // writes ctx.gatewayToken into that file before spawn. mcp-memory
    // (`readGatewayToken()`) reads the file at startup. argv only carries the
    // file path, which is not sensitive (mkdtemp'd sessionDir, also visible).
    tokenFile = resolve(ctx.sessionDir, 'gateway-token')
    tokenContent = ctx.gatewayToken
    delegateContextFile = resolve(ctx.sessionDir, 'delegate-context')
    delegateContextContent = `${issueDelegateContextToken({
      agentId: ctx.agentId,
      sessionKey: ctx.sessionKey ?? `agent:${ctx.agentId}:codex:unbound`,
      depth: ctx.delegationDepth ?? 0,
    })}\n`
    const mcpEnv: Record<string, string> = {
      ...configuredDelegateMcpBudgetEnvironment(codexMcpToolTimeoutSec() * 1000),
      OPENCLAUDE_AGENT_ID: ctx.agentId,
      OC_AGENT_ID: ctx.agentId,
      ...identityCompatEnvironment(ctx.identityCompat),
      ...(ctx.projectId ? { OPENCLAUDE_PROJECT_ID: ctx.projectId } : {}),
      ...(isProjectSearchEnabled(projectSearchSettings()) ? { OC_PROJECT_CONTEXT: '1', OC_P5_PROJECT_SEARCH: '1' } : {}),
      OPENCLAUDE_HOME: ctx.openclaudeHome ?? platformHome() ?? '',
      ...(ctx.sessionKey ? { OPENCLAUDE_SESSION_KEY: ctx.sessionKey } : {}),
      ...systemHelpEnvironment(ctx.systemHelpContextFile, ctx.gatewayPort),
      OPENCLAUDE_GATEWAY_PORT: String(ctx.gatewayPort),
      OPENCLAUDE_GATEWAY_TOKEN_FILE: tokenFile,
      OPENCLAUDE_DELEGATE_CONTEXT_FILE: delegateContextFile,
      OPENCLAUDE_DELEGATION_DEPTH: String(ctx.delegationDepth ?? 0),
      OPENCLAUDE_ENGINE: 'codex',
      ...(isEngineLocalTurnExempt() ? { OPENCLAUDE_DOGFOOD_SKILL_SECTIONS: '1' } : {}),
      OPENCLAUDE_ADVISOR_READ_ONLY: ctx.readOnly ? '1' : '0',
      ...(assistantOrchestrator ? { OPENCLAUDE_ASSISTANT_ORCHESTRATOR: '1' } : {}),
      ...baselineSkillsEnv(),
    }
    argvOverrides.push(
      '-c',
      `mcp_servers.openclaude_memory.command=${tomlValue(mcpLaunch.command)}`,
      '-c',
      `mcp_servers.openclaude_memory.args=${tomlValue(mcpLaunch.args)}`,
      '-c',
      `mcp_servers.openclaude_memory.env=${tomlValue(mcpEnv)}`,
      '-c',
      `mcp_servers.openclaude_memory.default_tools_approval_mode=${tomlValue('approve')}`,
      '-c',
      `mcp_servers.openclaude_memory.tool_timeout_sec=${codexMcpToolTimeoutSec()}`,
    )
    if (ctx.readOnly) {
      argvOverrides.push(
        '-c',
        `mcp_servers.openclaude_memory.enabled_tools=${tomlValue([...ADVISOR_READ_ONLY_MCP_TOOLS])}`,
      )
    } else if (assistantOrchestrator) {
      argvOverrides.push(
        '-c',
        `mcp_servers.openclaude_memory.enabled_tools=${tomlValue([...ASSISTANT_ORCHESTRATOR_ALLOWED_MCP_TOOLS])}`,
      )
    }
  }

  // Remote MCP bridge (credential-isolated proxy to Master /v3/mcp/*) + configured MCPs.
  // Never places OPENCLAUDE_V3_CONTAINER_TOKEN literal in argv; reads container-auth.json via OPENCLAUDE_HOME.
  if (!omitPlatformMcp && !ctx.readOnly && !assistantOrchestrator) {
    const resolvedHome = ctx.openclaudeHome ?? platformHome()
    const probeEnv: NodeJS.ProcessEnv = resolvedHome
      ? { ...mcpEndpointProbeSettings(), OPENCLAUDE_HOME: resolvedHome }
      : mcpEndpointProbeSettings()
    if (hasRemoteMcpBridgeEndpoint(probeEnv)) {
      const remoteBridgeLaunch = resolveMcpRemoteBridgeLaunch(ctx.claudeCodePath, {
        fallback: 'npx-tsx',
      })
      if (remoteBridgeLaunch) {
        const remoteEnv = buildRemoteMcpBridgeEnv({
          openclaudeHome: resolvedHome,
        })
        argvOverrides.push(
          '-c',
          `mcp_servers.${OPENCLAUDE_REMOTE_MCP_CODEX_ID}.command=${tomlValue(remoteBridgeLaunch.command)}`,
          '-c',
          `mcp_servers.${OPENCLAUDE_REMOTE_MCP_CODEX_ID}.args=${tomlValue(remoteBridgeLaunch.args)}`,
          '-c',
          `mcp_servers.${OPENCLAUDE_REMOTE_MCP_CODEX_ID}.env=${tomlValue(remoteEnv)}`,
          '-c',
          `mcp_servers.${OPENCLAUDE_REMOTE_MCP_CODEX_ID}.default_tools_approval_mode=${tomlValue('approve')}`,
          '-c',
          `mcp_servers.${OPENCLAUDE_REMOTE_MCP_CODEX_ID}.tool_timeout_sec=${OPENCLAUDE_REMOTE_MCP_TOOL_TIMEOUT_SEC}`,
        )
      }
    }

    // Layer 1-3: Configured global + agent-specific MCP servers (toolset + provider filtered).
    const configuredMcps = resolveProjectedMcpServers({
      config: ctx.config,
      effectiveProvider: ctx.provider ?? ctx.config?.provider,
      agentToolsets: ctx.agentToolsets,
      agentMcpServers: ctx.agentMcpServers,
      readOnly: ctx.readOnly,
      assistantOrchestrator,
      stdioBaseEnv: {
        OPENCLAUDE_AGENT_ID: ctx.agentId,
        OC_AGENT_ID: ctx.agentId,
        ...(resolvedHome ? { OPENCLAUDE_HOME: resolvedHome } : {}),
        ...(ctx.sessionKey ? { OPENCLAUDE_SESSION_KEY: ctx.sessionKey } : {}),
      },
    })
    const usedCodexKeys = new Set<string>(['openclaude_memory', OPENCLAUDE_REMOTE_MCP_CODEX_ID])
    for (const srv of configuredMcps) {
      const codexKey = toCodexMcpServerKey(srv.id)
      if (!codexKey || usedCodexKeys.has(codexKey)) continue
      usedCodexKeys.add(codexKey)
      if (srv.type === 'stdio') {
        argvOverrides.push(
          '-c',
          `mcp_servers.${codexKey}.command=${tomlValue(srv.command)}`,
          '-c',
          `mcp_servers.${codexKey}.args=${tomlValue([...srv.args])}`,
        )
        if (Object.keys(srv.env).length > 0) {
          argvOverrides.push('-c', `mcp_servers.${codexKey}.env=${tomlValue({ ...srv.env })}`)
        }
        argvOverrides.push(
          '-c',
          `mcp_servers.${codexKey}.default_tools_approval_mode=${tomlValue('approve')}`,
          '-c',
          `mcp_servers.${codexKey}.tool_timeout_sec=${codexMcpToolTimeoutSec()}`,
        )
      } else {
        argvOverrides.push('-c', `mcp_servers.${codexKey}.url=${tomlValue(srv.url)}`)
        if (srv.headers && Object.keys(srv.headers).length > 0) {
          argvOverrides.push(
            '-c',
            `mcp_servers.${codexKey}.http_headers=${tomlValue({ ...srv.headers })}`,
          )
        }
        argvOverrides.push(
          '-c',
          `mcp_servers.${codexKey}.default_tools_approval_mode=${tomlValue('approve')}`,
          '-c',
          `mcp_servers.${codexKey}.tool_timeout_sec=${codexMcpToolTimeoutSec()}`,
        )
      }
    }
  }

  return {
    intelligentUiApplied: platformResult.intelligentUi ?? false,
    promptPolicyFingerprint: platformResult.promptPolicyFingerprint,
    assistantOrchestrator,
    instructionsFile,
    instructionsContent,
    ...(progressive ? { recallCatalog: catalog } : {}),
    ...(collaborationIndex ? { collaborationIndex } : {}),
    tokenFile,
    tokenContent,
    delegateContextFile,
    delegateContextContent,
    argvOverrides,
  }
}

// Internal export for tests only — not part of the stable API.
export const _internals = { tomlValue, CODEX_PREAMBLE, codexMcpToolTimeoutSec }
