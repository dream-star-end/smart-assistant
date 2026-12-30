import { assemblyLedger, launchLedger } from './contracts/contextAccounting.js'
import { contextFeature } from './settings/contextGovernance.js'
import { mapProjectIndex } from './contracts/promptBudgetSections.js'
import { createHash } from 'node:crypto'
import {
  DEFAULT_PROMPT_PRIVACY,
  PLATFORM_PROMPT_SLOTS_PATH,
  type PromptPrivacyPolicy,
  effectivePromptPrivacy,
} from '@openclaude/protocol'
import * as storage from '@openclaude/storage'
import {
  type FrozenProjectContext,
  type ProjectAsset,
  frozenProjectDigests,
  isProjectContextEnabled,
} from '@openclaude/storage'
import {
  isRegisteredAssistantOrchestrator,
  registerAssistantOrchestratorChecker,
} from './engine/assistantOrchestratorHook.js'
import { supportsLiteratureSkillSlot } from './engine/engineAdapter.js'
import { createLogger } from './logger.js'
import { bindPromptProjects, SPAWN_REUSE_TURN_READ_MS } from './context/projectResolution.js'
import { writeSelectedProjectRun, type LaunchRunTarget } from './context/projectSnapshot.js'
import { runtimeConfigClient } from './runtimeConfigClient.js'
import { selectLaunchPrompt, type LaunchSelection } from './promptLaunchSelection.js'
import { promptContentMetrics } from './promptContentMetrics.js'
import { buildEnvSlot } from './promptEnvProbe.js'
import { promptPrivacyFingerprint } from './promptPrivacyPolicy.js'
import {
  buildAgentsSlotPartsWithBudget,
  buildSkillsSlotWithBudget,
  resetPromptSlotAssetCachesForTests,
  truncateCollaboratorSummary,
} from './promptSlotAgentsAndSkills.js'
import {
  _memoryInternals,
  _platformPromptFallbacks,
  buildMemorySlot,
  buildMemorySlotParts,
  buildProjectMemorySlotWithLedger,
  buildSoulSlot,
  buildUserSlot,
  memoryInstructionsFingerprint,
  renderProjectWorldStateProjection,
} from './promptSlotIdentityAndMemory.js'
import {
  buildProjectAssetsSectionWithBudget,
  buildProjectSlotWithBudget,
} from './promptSlotProject.js'
import { fetchPlatformSlotsFromMasterDetailed } from './engine/platformPromptRead.js'
export { fetchPlatformSlotsFromMasterDetailed }
import {
  type AssistantPromptProjection,
  type AssistantPromptProjector,
  BASELINE_RESTRICT_END,
  BASELINE_RESTRICT_START,
  CURSOR_SKILLS_COMPACT,
  type FetchPlatformSlotsDeps,
  INTELLIGENT_UI_SLOT,
  type IntelligentUiApplied,
  MEMORY_INDEX_INJECT_MAX_CHARS,
  MEMORY_INDEX_INJECT_MAX_LINES,
  MEMORY_INDEX_MAX_BYTES,
  PROJECT_ASSETS_ADAPTIVE_MAX_CHARS,
  PROJECT_ASSETS_END,
  PROJECT_ASSETS_INJECT_MAX_CHARS,
  PROJECT_ASSETS_SEARCH_HINT,
  PROJECT_ASSETS_START,
  PROJECT_INSTRUCTIONS_END,
  PROJECT_INSTRUCTIONS_START,
  PROJECT_MEMORY_MAX_BYTES,
  PROJECT_MEMORY_MAX_LINES,
  PROJECT_SESSION_CORE_MEMORY_MAX_BYTES,
  PROJECT_WORLD_STATE_MAX_BYTES,
  PROMPT_SESSION_CONTEXT_MARKER,
  PROMPT_TOTAL_MAX_BYTES,
  type ProjectAssetsSectionOpts,
  type PromptContextResult,
  type PromptEngine,
  type PromptSlot,
  type PromptSlotApplied,
  type PromptSlotBreakdown,
  type PromptSlotContext,
  type RemotePlatformSlot,
  SEPARATOR,
  SKILLS_DESCRIPTION_MAX_CHARS,
  SKILLS_SLOT_MAX_BYTES,
  SOUL_INJECT_MAX_BYTES,
  SOUL_INJECT_SOFT_BYTES,
  SWARM_MEMORY_INDEX_MAX_BYTES,
  SWARM_PROJECT_MEMORY_MAX_BYTES,
  USER_PROFILE_INJECT_MAX_CHARS,
  enforceGlobalPromptBudget,
  intelligentUiFingerprint,
  isSwarmWorkerSessionKey,
  isWebRenderedIuiSessionKey,
  isWebchatSessionKey,
  rankAndTrimMemoryIndex,
  resolvePromptUserRole,
  selectPromptBlocks,
  staticFirstSlots,
  stripBaselineRestrictions,
  summarizePromptSlotBreakdown,
} from './promptSlotTypesAndBudget.js'
import {
  type LiteratureSkillProvider,
  type ModelHintProvider,
  type ModelHintResult,
  type ModelHintSlot,
  PLATFORM_MCP_TOOL_NAMES,
  buildLiteratureSkillSlot,
  buildModelHintSlot,
  buildRepoSlot,
  buildResearchSlot,
  buildToolsSlot,
  createMcpClaimSanitizer,
  sanitizeUnavailableMcpClaims,
  setLiteratureSkillProvider,
  setModelHintProvider,
} from './promptSupplementalSlots.js'
import type { FrozenProjectContextDigests } from './runContextPersist.js'

/**
 * Prompt Slots — structured system prompt assembly for OpenClaude agents.
 *
 * Each slot has a fixed role, source, and priority. The slots are assembled
 * in cache-friendly order: static content first (rarely changes), dynamic last.
 *
 * Slot order(实际生效顺序;按 cache-friendly 静态在前、动态在后排):
 *   1. SOUL              — Agent persona (CLAUDE.md / SOUL.md), rarely changes
 *   2. USER              — Explicit per-conversation nickname consent; no automatic user.md read
 *   2b. PROJECT          — 当前会话所属聊天项目的用户指令 + pinned 参考资料索引(有才出现)
 *   3. AGENTS            — Platform capabilities, agent list, provider tips (semi-static)
 *   4. SKILLS            — Agent 自有 skill summaries (semi-static)
 *   5. SKILLS_LITERATURE — 平台供给文献检索能力 (personal: commercial 反向钩子;v3 容器: master GET fetch;两条路径互斥;none 时不出现)
 *   6. MEMORY            — Agent notes (MEMORY.md), changes frequently
 *   6b. PROJECT_MEMORY   — Bound project official index (ledger-gated, bounded by lines and UTF-8 bytes)
 *   7. TOOLS             — Tool usage hints, learning system instructions (static reference)
 *   8. MODEL_HINT        — per-model 行为补丁 (personal: commercial 反向钩子;v3 容器: master GET fetch;两条路径互斥;none 时不出现)
 *   9. RESEARCH          — 用户显式选中的科研模式守则 (effortLevel='max')
 *   10. REPO             — 当前会话 GitHub repo 绑定快照
 *   11. ENV              — 当轮实测环境事实(uid/实例/宿主通道/发版快照/时区偏移),置尾保持前缀跨发版字节稳定
 */

export {
  promptPrivacyFingerprint,
  PLATFORM_MCP_TOOL_NAMES,
  createMcpClaimSanitizer,
  sanitizeUnavailableMcpClaims,
  buildToolsSlot,
  buildResearchSlot,
  buildRepoSlot,
  buildModelHintSlot,
  buildLiteratureSkillSlot,
  setModelHintProvider,
  setLiteratureSkillProvider,
  isRegisteredAssistantOrchestrator,
  _platformPromptFallbacks,
  BASELINE_RESTRICT_START,
  BASELINE_RESTRICT_END,
  resolvePromptUserRole,
  stripBaselineRestrictions,
  SOUL_INJECT_SOFT_BYTES,
  SOUL_INJECT_MAX_BYTES,
  MEMORY_INDEX_MAX_BYTES,
  MEMORY_INDEX_INJECT_MAX_CHARS,
  MEMORY_INDEX_INJECT_MAX_LINES,
  PROJECT_MEMORY_MAX_BYTES,
  PROJECT_MEMORY_MAX_LINES,
  PROJECT_SESSION_CORE_MEMORY_MAX_BYTES,
  PROJECT_WORLD_STATE_MAX_BYTES,
  SWARM_MEMORY_INDEX_MAX_BYTES,
  SWARM_PROJECT_MEMORY_MAX_BYTES,
  SKILLS_DESCRIPTION_MAX_CHARS,
  SKILLS_SLOT_MAX_BYTES,
  PROMPT_TOTAL_MAX_BYTES,
  USER_PROFILE_INJECT_MAX_CHARS,
  PROJECT_INSTRUCTIONS_START,
  PROJECT_INSTRUCTIONS_END,
  PROJECT_ASSETS_START,
  PROJECT_ASSETS_END,
  PROJECT_ASSETS_INJECT_MAX_CHARS,
  PROJECT_ASSETS_ADAPTIVE_MAX_CHARS,
  PROJECT_ASSETS_SEARCH_HINT,
  buildSoulSlot,
  buildUserSlot,
  selectPromptBlocks,
  truncateCollaboratorSummary,
  resetPromptSlotAssetCachesForTests,
  CURSOR_SKILLS_COMPACT,
  memoryInstructionsFingerprint,
  buildMemorySlot,
  renderProjectWorldStateProjection,
  _memoryInternals,
  PLATFORM_PROMPT_SLOTS_PATH,
  INTELLIGENT_UI_SLOT,
  intelligentUiFingerprint,
  isSwarmWorkerSessionKey,
  isWebchatSessionKey,
  isWebRenderedIuiSessionKey,
  rankAndTrimMemoryIndex,
  PROMPT_SESSION_CONTEXT_MARKER,
  summarizePromptSlotBreakdown,
  enforceGlobalPromptBudget,
}

export type {
  LiteratureSkillProvider,
  ModelHintResult,
  ModelHintProvider,
  ModelHintSlot,
  PromptSlotContext,
  PromptSlot,
  ProjectAssetsSectionOpts,
  PromptEngine,
  IntelligentUiApplied,
  RemotePlatformSlot,
  FetchPlatformSlotsDeps,
  PromptSlotApplied,
  PromptSlotBreakdown,
  FrozenProjectContextDigests,
  PromptContextResult,
  AssistantPromptProjection,
  AssistantPromptProjector,
}

const promptTimingLog = createLogger({ module: 'promptTiming' })
const slotsLog = createLogger({ module: 'promptSlots' })
const promptProjects = bindPromptProjects(storage, runtimeConfigClient)

// ── Baselined per-slot limit constants (stay in promptSlots.ts for hard-limit baseline stability) ──
export const SKILLS_PLATFORM_BUCKET_MAX = 12
export const SKILLS_PROJECT_BUCKET_MAX = 4
export const SKILLS_USER_BUCKET_MAX = 6
export const PROJECT_ASSETS_INJECT_EXCERPT_MAX = 200
const COLLAB_CAPABILITY_CACHE_MAX = 256

const SKILLS_BUCKET_LIMITS = {
  platform: SKILLS_PLATFORM_BUCKET_MAX,
  project: SKILLS_PROJECT_BUCKET_MAX,
  user: SKILLS_USER_BUCKET_MAX,
} as const

export function buildProjectAssetsSection(
  assets: readonly ProjectAsset[],
  opts: ProjectAssetsSectionOpts = {},
): string | null {
  return buildProjectAssetsSectionWithBudget(assets, opts, PROJECT_ASSETS_INJECT_EXCERPT_MAX)
}

// Only live reads open the board; frozen prompts must not read a newer ledger.
export function buildProjectMemorySlot(ctx: PromptSlotContext): Promise<PromptSlot | null> {
  return buildProjectMemorySlotWithLedger(ctx, promptProjects.listOfficial)
}

export async function buildProjectSlot(ctx: PromptSlotContext): Promise<PromptSlot | null> {
  return buildProjectSlotWithBudget(ctx, PROJECT_ASSETS_INJECT_EXCERPT_MAX)
}

export async function buildAgentsSlot(ctx: PromptSlotContext): Promise<PromptSlot> {
  const parts = await buildAgentsSlotPartsWithBudget(ctx, COLLAB_CAPABILITY_CACHE_MAX)
  return { name: 'AGENTS', content: [parts.header, ...parts.dynamic, ...parts.tips].join('\n') }
}

export async function buildSkillsSlot(ctx: PromptSlotContext): Promise<PromptSlot | null> {
  return buildSkillsSlotWithBudget(ctx, SKILLS_BUCKET_LIMITS)
}

/**
 * 从 master 拉取平台级 prompt slot。
 *
 * 返回语义:
 *   - `null`         → env 不齐,personal 场景,**走 provider hook 路径**
 *   - `[]`           → env 齐但 fetch / 解析失败,**跳过两个 slot**(不回退 hook)
 *   - `[{name,..}]`  → master 返回的(已 trim、已过滤白名单)slot 列表
 */
export async function fetchPlatformSlotsFromMaster(
  ctx: PromptSlotContext,
  deps: FetchPlatformSlotsDeps = {},
): Promise<RemotePlatformSlot[] | null> {
  const r = await fetchPlatformSlotsFromMasterDetailed(ctx, deps)
  return r === null ? null : r.slots
}

let activeAssistantPromptProjector: AssistantPromptProjector | null = null

export function registerAssistantPromptProjector(fn: AssistantPromptProjector | null): void {
  activeAssistantPromptProjector = fn
  registerAssistantOrchestratorChecker(
    fn ? (sessionKey) => fn(sessionKey)?.enabled === true : null,
  )
}

function resolveAssistantPromptProjection(
  sessionKey: string | undefined,
): AssistantPromptProjection | null {
  if (!sessionKey || !activeAssistantPromptProjector) return null
  try {
    const projected = activeAssistantPromptProjector(sessionKey)
    if (projected?.enabled && projected.systemPrompt.trim() !== '') {
      return projected
    }
  } catch {
    return null
  }
  return null
}

async function finalizePromptSlotsResult(args: {
  ctx: PromptSlotContext
  slots: PromptSlot[]
  agentsParts: { header: string; dynamic: string[]; tips: string[] }
  memoryParts: { instructions: string; index: string | null }
  policy: PromptPrivacyPolicy
  intelligentUi: IntelligentUiApplied
  frozenProjectContext?: FrozenProjectContext | null
  contextStartedAt: number
}): Promise<PromptContextResult> {
  const {
    ctx,
    slots,
    agentsParts,
    memoryParts,
    policy,
    intelligentUi,
    frozenProjectContext,
    contextStartedAt,
  } = args
  const ordered =
    ctx.cacheLayout === 'static-first'
      ? staticFirstSlots(slots, agentsParts, memoryParts)
      : { slots, staticCount: -1 }
  const sanitizeMcpClaims = createMcpClaimSanitizer(ctx.availableMcpTools)
  const sanitizedSlots = ordered.slots.map((slot) => ({
    ...slot,
    content: sanitizeMcpClaims(slot.content),
  }))
  const agentsStaticSanitized = sanitizeMcpClaims(
    [agentsParts.header, ...agentsParts.tips].join('\n'),
  )
  const agentsStaticSha256 = createHash('sha256')
    .update(agentsStaticSanitized, 'utf8')
    .digest('hex')
  const maxTotalBytes =
    typeof ctx.maxTotalBytes === 'number' &&
    Number.isSafeInteger(ctx.maxTotalBytes) &&
    ctx.maxTotalBytes > 0
      ? ctx.maxTotalBytes
      : PROMPT_TOTAL_MAX_BYTES
  const initialContent =
    ordered.staticCount < 0
      ? sanitizedSlots.map((s) => s.content).join(SEPARATOR)
      : [
          ...sanitizedSlots.slice(0, ordered.staticCount).map((s) => s.content),
          PROMPT_SESSION_CONTEXT_MARKER,
          ...sanitizedSlots.slice(ordered.staticCount).map((s) => s.content),
        ].join(SEPARATOR)
  const beforeBudgetBytes = Buffer.byteLength(initialContent, 'utf8')
  const budgeted =
    beforeBudgetBytes <= maxTotalBytes
      ? { slots: sanitizedSlots, staticCount: ordered.staticCount, degradedSteps: [] as string[] }
      : enforceGlobalPromptBudget(sanitizedSlots, ordered.staticCount, maxTotalBytes, ctx.availableMcpTools)
  // The fitter may create new text. Never rely on scrubbing only its inputs.
  const effectiveSlots = budgeted.degradedSteps.length && contextFeature('toolClaims')
    ? budgeted.slots.map(slot => ({ ...slot, content: sanitizeMcpClaims(slot.content) }))
    : budgeted.slots
  let content =
    budgeted.degradedSteps.length === 0
      ? initialContent
      : budgeted.staticCount < 0
        ? effectiveSlots.map((s) => s.content).join(SEPARATOR)
        : [
            ...effectiveSlots.slice(0, budgeted.staticCount).map((s) => s.content),
            PROMPT_SESSION_CONTEXT_MARKER,
            ...effectiveSlots.slice(budgeted.staticCount).map((s) => s.content),
          ].join(SEPARATOR)
  if (budgeted.degradedSteps.length > 0) {
    slotsLog.warn('prompt_total_budget_degraded', {
      agentId: ctx.agentId,
      sessionKey: ctx.sessionKey,
      beforeBytes: beforeBudgetBytes,
      afterBytes: Buffer.byteLength(content, 'utf8'),
      maxTotalBytes,
      steps: budgeted.degradedSteps,
    })
  }
  const fittedBytes = budgeted.degradedSteps.length ? Buffer.byteLength(content) : beforeBudgetBytes
  if (resolvePromptUserRole(ctx) === 'admin') {
    content = stripBaselineRestrictions(content)
  }
  const metrics = effectiveSlots.map((slot) => promptContentMetrics.get(slot.content))
  const applied: PromptSlotApplied[] = await Promise.all(
    effectiveSlots.map(async (s, index) => {
      const metric = metrics[index]!
      const base: PromptSlotApplied = {
        name: s.name,
        bytes: metric.bytes,
        sha256: await metric.sha256,
      }
      if ((s as ModelHintSlot).canonicalId !== undefined) {
        base.meta = { model_id: (s as ModelHintSlot).canonicalId }
      }
      if (s.name === 'SKILLS' && s.skillAuthoritySha256) {
        base.meta = { authority_sha256: s.skillAuthoritySha256 }
      }
      if (s.name === 'PROJECT_MEMORY' && contextFeature('freezeRefresh')) {
        // Changes to official facts/withdrawals invalidate cross-turn reuse.
        // Reordering the flat search index alone is deliberately ignored.
        const stable = mapProjectIndex(s.content, () => '')
        base.meta = { state_sha256: createHash('sha256').update(stable).digest('hex') }
      }
      if (s.name === 'AGENTS') {
        base.meta = { ...(base.meta ?? {}), static_sha256: agentsStaticSha256 }
      }
      return base
    }),
  )
  const contentMetrics = promptContentMetrics.get(content)
  const slotTokensEstimate = Object.fromEntries(
    [
      'ENV',
      'SOUL',
      'USER',
      'PROJECT',
      'INTELLIGENT_UI',
      'AGENTS',
      'AGENTS_DYNAMIC',
      'SKILLS',
      'SKILLS_LITERATURE',
      'MEMORY',
      'MEMORY_INDEX',
      'PROJECT_MEMORY',
      'TOOLS',
      'MODEL_HINT',
      'RESEARCH',
      'REPO',
    ].map((name) => [
      name,
      effectiveSlots.reduce(
        (sum, slot, index) => sum + (slot.name === name ? metrics[index]!.tokensEstimate : 0),
        0,
      ),
    ]),
  )
  promptTimingLog.info('prompt_context_timing', {
    sessionKey: ctx.sessionKey,
    elapsedMs: performance.now() - contextStartedAt,
    tokensEstimate: contentMetrics.tokensEstimate,
    ...(contextFeature('accounting') ? assemblyLedger(beforeBudgetBytes, fittedBytes, applied, content, maxTotalBytes) : {}),
    slotTokensEstimate,
  })
  return {
    content,
    contentSha256: await contentMetrics.sha256,
    ...(ctx.deferSkills
      ? { boundProjectId: frozenProjectContext?.boardProjectId ?? ctx.projectId }
      : {}),
    applied,
    intelligentUi,
    promptPolicyFingerprint: promptPrivacyFingerprint(policy, ctx.sessionId),
    frozenProjectContext: frozenProjectContext?.bound
      ? frozenProjectDigests(frozenProjectContext)
      : undefined,
  }
}

export async function buildPromptContext(ctx: PromptSlotContext): Promise<PromptContextResult> {
  const contextStartedAt = performance.now()
  const assistantProjection = resolveAssistantPromptProjection(ctx.sessionKey)
  const slots: PromptSlot[] = []
  if (assistantProjection !== null) {
    const remotePlatformSlotsPromise = fetchPlatformSlotsFromMasterDetailed(ctx)
    void remotePlatformSlotsPromise.catch(() => {})
    slots.push({ name: 'SOUL', content: assistantProjection.systemPrompt })
    const [remoteResult, memoryParts] = await Promise.all([
      remotePlatformSlotsPromise,
      buildMemorySlotParts(ctx, assistantProjection.topicIndex),
    ])
    const policy = effectivePromptPrivacy(
      ctx.promptPolicy ?? remoteResult?.promptPolicy ?? DEFAULT_PROMPT_PRIVACY,
      ctx.sessionId,
    )
    ctx = { ...ctx, promptPolicy: policy }
    const user = await buildUserSlot(ctx)
    const memorySlot: PromptSlot = {
      name: 'MEMORY',
      content: memoryParts.index
        ? `${memoryParts.instructions}\n\n${memoryParts.index}`
        : memoryParts.instructions,
    }
    // Keep the static prefix byte-stable across deploys and DST transitions:
    // ENV includes the release stamp (`snap=`) and UTC offset, so it always goes last.
    if (assistantProjection.topicIndex) {
      slots.push(memorySlot)
      if (user) slots.push(user)
    } else {
      if (user) slots.push(user)
      slots.push(memorySlot)
    }
    try {
      const envSlot = buildEnvSlot(ctx)
      if (envSlot) slots.push(envSlot)
    } catch {
      /* 探针异常不能拖垮系统提示构建 */
    }
    return finalizePromptSlotsResult({
      ctx,
      slots,
      agentsParts: { header: '', dynamic: [], tips: [] },
      memoryParts,
      policy,
      intelligentUi: false,
      contextStartedAt,
    })
  }

  // 在 resolveTurnProjectContext / loadFrozenProjectContext 之前立即并发触发 master
  // platform-slots 拉取（它只读 ctx.model / ctx.sessionId / ctx.sessionKey，不依赖 projectId），
  // 让最多 5s 的 HTTP 延迟与本地项目上下文读取及其他静态 slot 计算完全重叠。
  const remotePlatformSlotsPromise = fetchPlatformSlotsFromMasterDetailed(ctx)
  void remotePlatformSlotsPromise.catch(() => {})

  let resolved = ctx.projectContext
  if (resolved === undefined && isProjectContextEnabled()) {
    resolved = await promptProjects.resolveTurnProjectContext({
      sessionId: ctx.sessionId,
      boardProjectId: ctx.projectId,
      // The turn already passed server.ts's read (or was held there): use it
      // while recent; if a spawn-time read is needed and fails, build from it
      // rather than without the project.
      reuseRecentMs: SPAWN_REUSE_TURN_READ_MS,
      reuseLastOnFailure: true,
    })
  }
  if (resolved !== undefined) {
    ctx = {
      ...ctx,
      projectContext: resolved,
      projectId: ctx.projectId ?? resolved?.boardProjectId ?? undefined,
    }
  }

  let frozenProjectContext = ctx.frozenProjectContext
  if (frozenProjectContext === undefined && resolved?.bound && resolved.boardProjectId) {
    frozenProjectContext = await promptProjects.freeze({
      boardProjectId: resolved.boardProjectId,
      assets: resolved.assets,
      assetsRevision: resolved.assetsRevision,
      ...(resolved.unwrittenSeed ? { unwrittenSeed: resolved.unwrittenSeed } : {}),
    })
  }
  if (frozenProjectContext !== undefined) {
    ctx = { ...ctx, frozenProjectContext }
  }

  // Layer 1: Static identity (synchronous; also enforces identityCompat execution guard)
  const soul = buildSoulSlot(ctx)
  if (soul) slots.push(soul)

  // Run independent local slot builders (PROJECT, AGENTS, SKILLS, MEMORY, PROJECT_MEMORY)
  // concurrently with the master platform-slots HTTP fetch so local disk/SQLite I/O overlaps
  // network latency. Only USER depends on `remoteResult.promptPolicy`.
  const [remoteResult, project, agentsParts, skills, memoryParts, projectMemory] =
    await Promise.all([
      remotePlatformSlotsPromise,
      buildProjectSlot(ctx),
      buildAgentsSlotPartsWithBudget(ctx, COLLAB_CAPABILITY_CACHE_MAX),
      buildSkillsSlot(ctx),
      buildMemorySlotParts(ctx, Boolean(ctx.deferCollaborators)),
      buildProjectMemorySlot(ctx),
    ])
  const policy = effectivePromptPrivacy(
    ctx.promptPolicy ?? remoteResult?.promptPolicy ?? DEFAULT_PROMPT_PRIVACY,
    ctx.sessionId,
  )
  ctx = { ...ctx, promptPolicy: policy }
  const user = await buildUserSlot(ctx)
  if (user) slots.push(user)

  if (project) slots.push(project)

  // INTELLIGENT_UI 的插入点(OCV5-361):身份 / 项目之后、AGENTS(平台能力,含 htmlpreview 段)之前。
  const iuiInsertAt = slots.length

  // Layer 2: Semi-static capabilities
  slots.push({
    name: 'AGENTS',
    content: [agentsParts.header, ...agentsParts.dynamic, ...agentsParts.tips].join('\n'),
  })

  if (skills) slots.push(skills)

  // 等 remote 决策。null = personal 路径,数组 = v3 路径(可空)。
  const remotePlatformSlots = remoteResult === null ? null : remoteResult.slots
  let intelligentUi: IntelligentUiApplied = false

  // Intelligent UI(OCV5-361)回答组件协议。
  if (remotePlatformSlots !== null && isWebRenderedIuiSessionKey(ctx.sessionKey)) {
    const iui = remotePlatformSlots.find((s) => s.name === INTELLIGENT_UI_SLOT)
    if (iui) {
      slots.splice(iuiInsertAt, 0, { name: INTELLIGENT_UI_SLOT, content: iui.content })
      intelligentUi = intelligentUiFingerprint(iui.content)
    }
  }

  // 平台级技能(SKILLS_LITERATURE):SKILLS 之后、MEMORY 之前。
  // M1a 安全 gate: codex 路径不注入 SKILLS_LITERATURE。
  if (supportsLiteratureSkillSlot(ctx.provider, ctx.capabilities)) {
    if (remotePlatformSlots === null) {
      const literature = await buildLiteratureSkillSlot()
      if (literature) slots.push(literature)
    } else {
      const literature = remotePlatformSlots.find((s) => s.name === 'SKILLS_LITERATURE')
      if (literature) {
        slots.push({ name: 'SKILLS_LITERATURE', content: literature.content })
      }
    }
  }

  // Layer 3: Dynamic context
  slots.push({
    name: 'MEMORY',
    content: memoryParts.index
      ? `${memoryParts.instructions}\n\n${memoryParts.index}`
      : memoryParts.instructions,
  })

  if (projectMemory) slots.push(projectMemory)

  const tools = buildToolsSlot(ctx)
  slots.push(tools)

  // Layer 4: per-model 行为补丁。位于 TOOLS 之后、RESEARCH 之前。
  let modelHint: ModelHintSlot | null
  if (remotePlatformSlots === null) {
    modelHint = buildModelHintSlot(ctx)
  } else {
    const remote = remotePlatformSlots.find((s) => s.name === 'MODEL_HINT')
    modelHint = remote?.canonicalModelId
      ? {
          name: 'MODEL_HINT',
          canonicalId: remote.canonicalModelId,
          content: remote.content,
        }
      : null
  }
  if (modelHint) slots.push(modelHint)

  // Layer 5: 用户显式选中的模式(科研模式等)。
  const research = buildResearchSlot(ctx)
  if (research) slots.push(research)

  // Layer 6(Phase 5): 当前会话的 GitHub repo 绑定状态。
  const repo = buildRepoSlot(ctx)
  if (repo) slots.push(repo)

  // Layer 7: 当轮实测环境事实(uid/实例身份/宿主通道/发版快照/时区偏移)。
  // 置尾以保持 SOUL/AGENTS/SKILLS/MEMORY/TOOLS 前缀跨发版与 DST 变更 100% 字节稳定
  // （同时在近尾 recency 位置覆盖基线 CLAUDE.md 的商业版自述）。失败则整段省略。
  try {
    const envSlot = buildEnvSlot(ctx)
    if (envSlot) slots.push(envSlot)
  } catch {
    /* 探针异常不能拖垮系统提示构建 */
  }

  return finalizePromptSlotsResult({
    ctx,
    slots,
    agentsParts,
    memoryParts,
    policy,
    intelligentUi,
    frozenProjectContext,
    contextStartedAt,
  })
}

/** Keep the snapshot writer outside the serializable prompt and freeze record.
 * Selecting a prompt is synchronous. Adapters retain the original pre-spawn
 * commit point, including Antigravity's per-turn duplicate suppression. */
export function bindLaunchPrompt(fresh: PromptContextResult, selection?: LaunchSelection) {
  const { platform, preamble } = selectLaunchPrompt(fresh, selection)
  if (selection && contextFeature('accounting')) {
    promptTimingLog.info('prompt_launch_ledger', {
      sessionKey: selection.ctx.sessionKey,
      backend: 'codex',
      ...launchLedger(fresh.content, platform.content, preamble + platform.content),
    })
  }
  return {
    platform,
    preamble,
    persistRunContextSnapshot: (target: LaunchRunTarget) => writeSelectedProjectRun(storage, target, platform),
  }
}

/** The preview port receives only metadata, even if the builder gains more diagnostics later. */
export async function readProjectPromptSlots(input: { agentId: string; projectId: string }) {
  const { applied } = await buildPromptContext(input)
  return applied.map(({ name, bytes, sha256 }) => ({ name, bytes, sha256 }))
}
