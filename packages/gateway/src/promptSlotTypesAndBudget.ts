import type { RecallSkill } from './contracts/engineRecallTopic.js'
import type { PromptSlot } from './contracts/platformPrompt.js'
import { compactSkillsHint, mapProjectIndex } from './contracts/promptBudgetSections.js'
import { promptAudience } from './gatewayRuntimeSettings.js'
import { contextFeature } from './settings/contextGovernance.js'
import { createHash } from 'node:crypto'
import { EXPERIENCE_DEFAULTS, type PromptPrivacyPolicy } from '@openclaude/protocol'
import {
  type FrozenProjectContext,
  type IdentityCompatAssets,
  PROJECT_MEMORY_INDEX_MAX_LINES,
  type ProjectAsset,
} from '@openclaude/storage'
import type { request as undiciRequest } from 'undici'
import { matchTopic } from './execEnv/contextPolicy.js'
import type { DelegateModelSectionInput } from './promptDelegateModelCatalog.js'
import {
  type EngineCapabilities,
  type PromptSlotProfile,
  matchesPromptEngineBlock,
  resolvePromptSlotProfile,
} from './engine/engineAdapter.js'
import type { ResolvedTurnProjectContext } from './projectContextRuntime.js'
import type { FrozenProjectContextDigests } from './runContextPersist.js'
import type { RepoSnapshot } from './sessionRepoWorkspace.js'

export const BASELINE_RESTRICT_START = '<!-- oc-baseline-restrict:start -->'
export const BASELINE_RESTRICT_END = '<!-- oc-baseline-restrict:end -->'

/** 只认显式 admin。缺省 / 非法 / 查询失败一律 user,避免角色不明时摘掉租户守则。 */
export function resolvePromptUserRole(ctx?: { userRole?: string }): 'user' | 'admin' {
  if (ctx?.userRole === 'admin') return 'admin'
  return promptAudience()
}

function stripTrailingHorizontalWhitespacePerLine(text: string): string {
  // Linear O(n) replacement for `/[^\S\n]+$/gm` (eliminates quadratic V8 backtracking on wide space-padded lines).
  const parts = text.split(/([\n\r\u2028\u2029])/)
  for (let i = 0; i < parts.length; i += 2) {
    const seg = parts[i]!
    let end = seg.length
    while (end > 0) {
      const ch = seg[end - 1]!
      if (ch === '\n' || !/\s/.test(ch)) break
      end -= 1
    }
    if (end !== seg.length) parts[i] = seg.slice(0, end)
  }
  return parts.join('')
}

export function stripBaselineRestrictions(text: string): string {
  if (!text.includes(BASELINE_RESTRICT_START) && !text.includes(BASELINE_RESTRICT_END)) {
    return text
  }
  const startCount = text.split(BASELINE_RESTRICT_START).length - 1
  const endCount = text.split(BASELINE_RESTRICT_END).length - 1
  if (startCount !== endCount || startCount === 0) return text
  const stripped = text.replace(
    /<!-- oc-baseline-restrict:start -->[\s\S]*?<!-- oc-baseline-restrict:end -->/g,
    '',
  )
  return (
    stripTrailingHorizontalWhitespacePerLine(stripped.replace(/\n{3,}/g, '\n\n')).trimEnd() +
    (text.endsWith('\n') ? '\n' : '')
  )
}

export interface PromptSlotContext {
  /** Optional on-demand directory for local, tool-enabled shells. Never carry
   * the roster itself (or a random session path) in the reusable prefix. */
  deferCollaborators?: (directory: string) => void
  deferSkills?: (skills: RecallSkill[], topics?: RecallSkill[]) => void
  /** Frozen by the submit lock; profile consent is independent of IUI switches. */
  promptPolicy?: PromptPrivacyPolicy

  agentId: string
  /** Logical session key for privacy-safe memory injection observability. */
  sessionKey?: string
  /** 连接用户角色。缺省读容器 env OC_USER_ROLE。 */
  userRole?: 'user' | 'admin'
  persona?: string // path to CLAUDE.md / SOUL.md
  provider?: string
  /** Policy for the model when the tool host uses a different provider's vocabulary. */
  toolPolicyProfile?: PromptSlotProfile
  /** Resolved engine capabilities (optional; falls back to capability registry by provider). */
  capabilities?: Partial<EngineCapabilities>
  model?: string
  /** catalog/签名 descriptor 的视觉能力；存在时覆盖 baked 静态表。 */
  modelSupportsVision?: boolean
  /** CCB effort level — 'xhigh' / 'max' 触发科研守则 slot,其它值(含 undefined)不触发。
   *  仅在 Opus 4.7 + 用户在"思考深度"菜单里选到 xhigh/max 档位时才会是这两个值。 */
  effortLevel?: string
  /** Phase 5 — 当前会话的 GitHub repo 绑定快照(来自 SessionRepoWorkspaceManager.getRepoSnapshot(sessionId))。
   *  null = 没绑定;否则按 status 三态生成 repo slot。 */
  repoSnapshot?: RepoSnapshot | null
  /** MCP tools that will actually be registered for this runner. Provider
   *  hints must not advertise tools that are disabled by env/toolset/entry
   *  resolution, or the model will try to call a non-existent tool. */
  availableMcpTools?: string[]
  /** Skill-eval 'without' arm:该技能对本会话完全不可见(与 mcp-memory 的
   *  OPENCLAUDE_SKILL_EVAL_EXCLUDE 配对;SKILLS 摘要漏滤会造成假基线)。 */
  skillEvalExclude?: string
  /** Skill-eval 'draft' arm:该技能在 SKILLS 摘要里用草稿描述(view 由 mcp 侧接管)。 */
  skillEvalDraft?: { name: string; dir: string }
  /** 当前 client session id;有则查找所属项目指令注入 PROJECT slot。 */
  sessionId?: string
  /** tb_project.id when the run is a taskboard stage (no client session). */
  projectId?: string
  /** 测试可直接注入,跳过存储查找。 */
  projectInstructions?: string | null
  /** 测试可直接注入 pinned 资产索引;undefined 时按 sessionId 查找。 */
  projectAssets?: ProjectAsset[] | null
  /** P5a override (tests). undefined = OC_P5_PROJECT_SEARCH (with OC_PROJECT_CONTEXT) from env. */
  projectSearch?: boolean
  /** Pre-resolved context. undefined = resolve; null = none. */
  projectContext?: ResolvedTurnProjectContext | null
  /** Immutable snapshot. If set, PROJECT/SKILLS/PROJECT_MEMORY must not re-read. */
  frozenProjectContext?: FrozenProjectContext | null
  /**
   * 「委派可用型号」段的数据源覆盖(测试用)。undefined = 只读窥视 ModelCatalogClient
   * (内存快照 → LKG 文件);null = 明确无投影(渲染「拿不到投影」提示行);
   * false = 整段不注入。
   */
  delegateModelCatalog?: DelegateModelSectionInput | null | false
  /**
   * OCV5-383: 'static-first' puts the slots that are the same for every session
   * first and the per-user/per-session ones after PROMPT_SESSION_CONTEXT_MARKER,
   * so provider prompt caches can share the static prefix across sessions. Only the
   * CCB runner sets it (CCB moves the static half before its own dynamic sections).
   */
  cacheLayout?: 'static-first' | 'legacy'
  /**
   * A4 identity-compat assets: the master-resolver-validated profile resolved
   * into local assets by resolveIdentityCompatAssets() at a safe boundary.
   * Presence switches THIS context's SOUL assembly and skill store to the
   * registered compat projection (persona decided by the profile, not by
   * requestedId; private skill assets from the registered legacy namespace).
   * Absent = pre-A4 behavior, byte-for-byte — normal and hermetic default
   * paths are unchanged. Structural conflicts throw (fail-closed), they are
   * never silently downgraded to a single-source persona.
   */
  identityCompat?: IdentityCompatAssets
  /** OCV5-840: Optional local skill usage map for Frecency-ranked user skill bucket (fail-open). */
  skillUsageMap?: ReadonlyMap<
    string,
    {
      useCount?: number
      searchHitCount?: number
      lastUsedAt?: number | null
      lastSearchHitAt?: number | null
    }
  > | null
  /** OCV5-840: Optional override for global assembled UTF-8 byte budget (default PROMPT_TOTAL_MAX_BYTES). */
  maxTotalBytes?: number
  /** Optional current task/topic hint used to relevance-rank budgeted memory index lines. */
  taskQueryHint?: string
  /** Test seam: override OCP-07 world-state/dual-temporal SQLite DB path for read-only projection. */
  ocp07DbPath?: string
}

export type { PromptSlot } from './contracts/platformPrompt.js'

// ── 记忆与槽位注入预算(OCV5-840:按 UTF-8 字节限流,消除中文 3 倍膨胀)──
export const SOUL_INJECT_SOFT_BYTES = EXPERIENCE_DEFAULTS.soulSoftBytes.value
export const SOUL_INJECT_MAX_BYTES = EXPERIENCE_DEFAULTS.soulBytes.value
export const MEMORY_INDEX_MAX_BYTES = EXPERIENCE_DEFAULTS.coreMemoryBytes.value
export const MEMORY_INDEX_INJECT_MAX_CHARS = MEMORY_INDEX_MAX_BYTES
export const MEMORY_INDEX_INJECT_MAX_LINES = EXPERIENCE_DEFAULTS.coreMemoryLines.value
export const PROJECT_MEMORY_MAX_BYTES = EXPERIENCE_DEFAULTS.projectMemoryBytes.value
export const PROJECT_MEMORY_MAX_LINES = PROJECT_MEMORY_INDEX_MAX_LINES
/** Workers still get shorter indexes; a project no longer halves the regular Core index. */
export const SWARM_MEMORY_INDEX_MAX_BYTES = EXPERIENCE_DEFAULTS.swarmCoreMemoryBytes.value
export const SWARM_PROJECT_MEMORY_MAX_BYTES = EXPERIENCE_DEFAULTS.swarmProjectMemoryBytes.value
export const PROJECT_SESSION_CORE_MEMORY_MAX_BYTES = MEMORY_INDEX_MAX_BYTES
export const PROJECT_WORLD_STATE_MAX_BYTES = EXPERIENCE_DEFAULTS.projectStateBytes.value
export const SKILLS_DESCRIPTION_MAX_CHARS = EXPERIENCE_DEFAULTS.skillDescriptionChars.value
// Room for the full 12/4/6 selection even with CJK descriptions and long names.
export const SKILLS_SLOT_MAX_BYTES = EXPERIENCE_DEFAULTS.skillsSlotBytes.value
// Leave room below the 96 KiB argv transport for the current input or its reference.
export const PROMPT_TOTAL_MAX_BYTES = EXPERIENCE_DEFAULTS.promptTotalBytes.value
export { USER_PROFILE_INJECT_MAX_CHARS } from './contracts/platformPrompt.js'
export const PROJECT_INSTRUCTIONS_START = '<!-- oc-project-instructions:start -->'
export const PROJECT_INSTRUCTIONS_END = '<!-- oc-project-instructions:end -->'
export const PROJECT_ASSETS_START = '<!-- oc-project-assets:start -->'
export const PROJECT_ASSETS_END = '<!-- oc-project-assets:end -->'
export const PROJECT_ASSETS_INJECT_MAX_CHARS = EXPERIENCE_DEFAULTS.projectAssetsChars.value
/**
 * P5a adaptive budget (OC_P5_PROJECT_SEARCH): pinned files carry their whole
 * stored excerpt (up to PROJECT_ASSET_EXCERPT_MAX) while the section stays
 * within this many chars; the rest fall back to the 200-char index form.
 */
export const PROJECT_ASSETS_ADAPTIVE_MAX_CHARS = EXPERIENCE_DEFAULTS.projectAssetsAdaptiveChars.value
export const PROJECT_ASSETS_SEARCH_HINT =
  '这里只列出了常用(置顶)文件;要找本项目里其它文件或产出,调用 `project_search` 按关键词搜索(只搜本项目)。'

/** Cursor L0 compact SKILLS: retrieval contract only. No count, no top-15. 132B utf8. */
export const CURSOR_SKILLS_COMPACT =
  '# Skills\n\n技能不在本信封展开。相关任务先 `skill_search` 再 `skill_view`。不要假设未 view 的技能不存在。'

/** Intelligent UI(OCV5-361)组件协议 slot 名;master 按总开关 + 用户偏好决定是否下发。 */
import { INTELLIGENT_UI_SLOT } from './contracts/platformPrompt.js'
export { INTELLIGENT_UI_SLOT }

export const SEPARATOR = '\n\n---\n\n'

/**
 * OCV5-383: line between the static and the per-session part of the prompt
 * (cacheLayout 'static-first'). CCB splits the appended prompt here; the Box
 * route keeps the text before it as the shared system prompt.
 */
import { PROMPT_SESSION_CONTEXT_MARKER } from './contracts/platformPrompt.js'
export { PROMPT_SESSION_CONTEXT_MARKER }

const USER_ALWAYS_START = '<!-- oc-user-always:start -->'
const USER_ALWAYS_END = '<!-- oc-user-always:end -->'

const STATIC_FIRST_STATIC_SLOTS = new Set([
  'INTELLIGENT_UI',
  'AGENTS',
  'SKILLS_LITERATURE',
  'MEMORY',
  'TOOLS',
])

export type PromptEngine = PromptSlotProfile

export interface ProjectAssetsSectionOpts {
  /** P5a: inline whole excerpts up to PROJECT_ASSETS_ADAPTIVE_MAX_CHARS, then the index form. */
  adaptive?: boolean
  /** P5a: tell the agent project_search can find files beyond this list. */
  searchHint?: boolean
}

/**
 * 本次提示里的 INTELLIGENT_UI 段:master 原文的 sha256;没注入 = false。
 * 这一段由几个开关拼成(组件协议、输入预测 OCV5-375),只比「有没有」会漏掉其中一个开关的切换,
 * 所以 spawn 时写死提示的引擎(CCB / Codex)按内容比对(intelligentUiDesired.ts)。
 */
export type IntelligentUiApplied = string | false

/**
 * 容器从 master fetch 回来的单个 slot。`canonicalModelId` 仅 MODEL_HINT 出现,
 * gateway 把它透传到 PromptSlotApplied.meta.model_id —— 保持
 * modelHintAppliedTotal 的 cardinality 受 master pricing 表行数约束这条不变量。
 */
export interface RemotePlatformSlot {
  name: string
  content: string
  canonicalModelId?: string
}

export interface FetchPlatformSlotsDeps {
  /** Authenticated pre-submit read; never share a deadline with optional prompt rendering. */
  privacyOnly?: boolean
  /** 测试用:覆盖 undici.request。生产走默认。 */
  fetcher?: typeof undiciRequest
  /** 测试用:覆盖 process.env。生产走默认。 */
  env?: NodeJS.ProcessEnv
  /** 测试用:覆盖超时。生产用 PLATFORM_SLOTS_TIMEOUT_MS。 */
  timeoutMs?: number
}

export type PlatformSlotsDetailedResult = {
  ok: boolean
  slots: RemotePlatformSlot[]
  promptPolicy?: PromptPrivacyPolicy
}

/**
 * 一个 slot 的"应用"摘要,供 caller 用作 observability(打 metric/log)。
 * 不包含原文 — 防止把可能的敏感引导写到日志里。
 */
export interface PromptSlotApplied {
  name: string
  /** UTF-8 字节长度 */
  bytes: number
  /** content 的 sha256(完整十六进制),caller 可截短 */
  sha256: string
  /**
   * 可选:供 caller 打 metric/log 用的 bounded label 集合。
   * 目前只 MODEL_HINT 用,带 `model_id`(canonical id,基数受 model_pricing 表行数约束),
   * 防止 raw 入参 model 被外部污染后撑爆 Prom counter cardinality。
   */
  meta?: Record<string, string>
}

export { type PromptSlotBreakdown, summarizePromptSlotBreakdown } from './contracts/promptSlotBreakdown.js'

export interface PromptContextResult {
  boundProjectId?: string
  /** 拼好的 prompt 文本(写到 extra-prompt.md 的内容) */
  content: string
  /** Exact sha256 of `content`, for cache-prefix observability without logging it. */
  contentSha256: string
  /** 命中的 slot 列表(按拼装顺序) */
  applied: PromptSlotApplied[]
  /** INTELLIGENT_UI 段的 master 原文指纹(intelligentUiFingerprint);没注入 = false。省略视同 false。 */
  intelligentUi?: IntelligentUiApplied
  promptPolicyFingerprint?: string
  /** Frozen at build time. persist writer must not re-read project meta/ledger. */
  frozenProjectContext?: FrozenProjectContextDigests
}

export interface AssistantPromptProjection {
  readonly topicIndex?: boolean
  readonly enabled: boolean
  readonly systemPrompt: string
}

export type AssistantPromptProjector = (
  sessionKey: string | undefined,
) => AssistantPromptProjection | null

/** UTF-8 byte-safe prefix slice (never splits a multi-byte character). */
export function utf8Head(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= maxBytes) return text
  let end = maxBytes
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--
  return buf.subarray(0, end).toString('utf8')
}

/** UTF-8 byte-safe suffix slice (never splits a multi-byte character). */
export function utf8Tail(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= maxBytes) return text
  let start = buf.length - maxBytes
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++
  return buf.subarray(start).toString('utf8')
}

/** Line-boundary UTF-8 byte cap for memory / project-memory index sections. */
export function trimIndexToUtf8Bytes(
  index: string,
  maxBytes: number,
  searchCmd: string,
): string {
  if (Buffer.byteLength(index, 'utf8') <= maxBytes) return index
  const lines = index.split('\n')
  const suffix = `\n> 索引已截断（超出 ${maxBytes}B UTF-8 预算），其余条目请用 \`${searchCmd}\` 按需检索。`
  const budget = maxBytes - Buffer.byteLength(suffix, 'utf8')
  if (budget <= 0) return utf8Head(index, maxBytes)
  const kept: string[] = []
  let used = 0
  for (const line of lines) {
    // Avoid duplicating an existing truncation notice line from storage layer.
    if (line.startsWith('> 索引已截断') || line.startsWith('- ...')) continue
    const cost = Buffer.byteLength(line, 'utf8') + (kept.length > 0 ? 1 : 0)
    if (used + cost > budget) break
    kept.push(line)
    used += cost
  }
  if (kept.length === 0) return utf8Head(index, maxBytes)
  return `${kept.join('\n')}${suffix}`
}

/**
 * Unified budgeted memory index selector:
 * - Optionally ranks lines by deterministic local relevance (`matchTopic`) against
 *   the current task/project context while preserving relative order on ties.
 * - Strictly enforces `maxBytes` UTF-8 budget with an explicit on-demand search hint.
 */
export function rankAndTrimMemoryIndex(input: {
  index: string
  maxBytes: number
  searchCmd: string
  relevanceQuery?: string
}): string {
  const query = input.relevanceQuery?.trim()
  if (!query) {
    return trimIndexToUtf8Bytes(input.index, input.maxBytes, input.searchCmd)
  }
  const scorer = matchTopic(query)
  const rawLines = input.index
    .split('\n')
    .filter((line) => line.trim() !== '' && !line.startsWith('> 索引已截断') && !line.startsWith('…（索引已截断'))
  if (rawLines.length <= 1) {
    return trimIndexToUtf8Bytes(input.index, input.maxBytes, input.searchCmd)
  }
  const scored = rawLines.map((line, idx) => ({ line, idx, score: scorer(line) }))
  const hasMatch = scored.some((item) => item.score > 0)
  if (!hasMatch) {
    return trimIndexToUtf8Bytes(input.index, input.maxBytes, input.searchCmd)
  }
  scored.sort((a, b) => b.score - a.score || a.idx - b.idx)
  return trimIndexToUtf8Bytes(
    scored.map((item) => item.line).join('\n'),
    input.maxBytes,
    input.searchCmd,
  )
}

/** True for remote/local swarm worker sessions (`agent:<id>:swarm:...`). */
export function isSwarmWorkerSessionKey(sessionKey: string | undefined): boolean {
  if (!sessionKey) return false
  const parts = sessionKey.split(':')
  return parts[0] === 'agent' && parts[2] === 'swarm'
}

/** Bounded head+tail clip for SOUL persona when exceeding SOUL_INJECT_MAX_BYTES. */
export function clipSoulContent(fullContent: string, sourcePath: string | null): string {
  const totalBytes = Buffer.byteLength(fullContent, 'utf8')
  if (totalBytes <= SOUL_INJECT_MAX_BYTES) return fullContent
  const hint = sourcePath
    ? `\n\n[... 人格定义已按 ${SOUL_INJECT_MAX_BYTES}B UTF-8 预算截断（原长 ${totalBytes}B），完整内容请按需 Read \`${sourcePath}\` ...]\n\n`
    : `\n\n[... 人格定义已按 ${SOUL_INJECT_MAX_BYTES}B UTF-8 预算截断（原长 ${totalBytes}B） ...]\n\n`
  const hintBytes = Buffer.byteLength(hint, 'utf8')
  const avail = Math.max(0, SOUL_INJECT_MAX_BYTES - hintBytes)
  const headBudget = Math.floor(avail * 0.7)
  const tailBudget = avail - headBudget
  const head = utf8Head(fullContent, headBudget).trimEnd()
  const tail = utf8Tail(fullContent, tailBudget).trimStart()
  return `${head}${hint}${tail}`
}

export function extractUserAlwaysBlock(text: string): string | null {
  if (text.split(USER_ALWAYS_START).length - 1 !== 1) return null
  if (text.split(USER_ALWAYS_END).length - 1 !== 1) return null
  const start = text.indexOf(USER_ALWAYS_START)
  const end = text.indexOf(USER_ALWAYS_END)
  if (start < 0 || end <= start) return null
  const body = text.slice(start + USER_ALWAYS_START.length, end)
  if (body.includes(USER_ALWAYS_START) || body.includes(USER_ALWAYS_END)) return null
  return body.trim() || null
}

export function intelligentUiFingerprint(content: string | undefined): IntelligentUiApplied {
  return content === undefined ? false : createHash('sha256').update(content, 'utf8').digest('hex')
}

import { isWebchatSessionKey } from './contracts/sessionChannels.js'
export { isWebchatSessionKey, isWebRenderedIuiSessionKey } from './contracts/sessionChannels.js'

/** OCV5-382 / OCV5-1149: capability-driven prompt slot profile; null keeps every engine's lines. */
export function promptEngineOf(
  provider: string | undefined,
  capabilities?: Partial<EngineCapabilities>,
): PromptEngine | null {
  return resolvePromptSlotProfile(provider, capabilities)
}

/** OCV5-382: 'webchat' drops the WeChat-only rules; anything else keeps them. */
export function promptChannelOf(sessionKey: string | undefined): 'webchat' | null {
  return sessionKey && isWebchatSessionKey(sessionKey) ? 'webchat' : null
}

/**
 * OCV5-382: platform text marks engine- and channel-specific rules with
 * <!-- oc-engine:<a,b>:start/end --> and <!-- oc-channel:wechat:start/end -->.
 * Keep the blocks that apply (all of them when the engine/channel is unknown)
 * and drop the marker lines.
 */
export function selectPromptBlocks(
  text: string,
  engine: PromptEngine | string | null,
  channel: 'webchat' | null,
): string {
  return text
    .replace(
      /<!-- oc-engine:([a-z,]+):start -->\n([\s\S]*?)<!-- oc-engine:\1:end -->\n/g,
      (_all, engines: string, body: string) =>
        matchesPromptEngineBlock(engines.split(','), engine) ? body : '',
    )
    .replace(
      /<!-- oc-channel:wechat:start -->\n([\s\S]*?)<!-- oc-channel:wechat:end -->\n\n?/g,
      (_all, body: string) => (channel === 'webchat' ? '' : `${body}\n`),
    )
}

/**
 * OCV5-383 'static-first': slots that are the same for every session first
 * (legacy relative order), then the per-user/per-session ones. AGENTS and
 * MEMORY keep their static text up front; the roster/delegate models and the
 * memory index move to the dynamic part.
 */
export function staticFirstSlots(
  slots: PromptSlot[],
  agents: { header: string; dynamic: string[]; tips: string[] },
  memory: { instructions: string; index: string | null },
): { slots: PromptSlot[]; staticCount: number } {
  const staticPart: PromptSlot[] = []
  const dynamicPart: PromptSlot[] = []
  for (const slot of slots) {
    if (slot.name === 'AGENTS') {
      staticPart.push({ name: 'AGENTS', content: [agents.header, ...agents.tips].join('\n') })
      const roster = agents.dynamic.join('\n').trim()
      if (roster) dynamicPart.push({ name: 'AGENTS_DYNAMIC', content: roster })
    } else if (slot.name === 'MEMORY') {
      staticPart.push({ name: 'MEMORY', content: memory.instructions })
      if (memory.index) dynamicPart.push({ name: 'MEMORY_INDEX', content: memory.index })
    } else if (STATIC_FIRST_STATIC_SLOTS.has(slot.name)) {
      staticPart.push(slot)
    } else {
      dynamicPart.push(slot)
    }
  }
  return { slots: [...staticPart, ...dynamicPart], staticCount: staticPart.length }
}

/**
 * OCV5-840: Global prompt budget arbiter.
 * When assembled UTF-8 bytes exceed `maxTotalBytes`, degrade low-priority dynamic
 * slots in strict deterministic order:
 *   SKILLS -> L0 compact
 *   MEMORY_INDEX / MEMORY index -> half bytes
 *   PROJECT_MEMORY index -> half bytes
 *   PROJECT assets -> compact notice
 *   AGENTS_DYNAMIC / AGENTS dynamic tail -> compact / drop
 *   Remaining MEMORY/PROJECT_MEMORY index bodies -> drop (rules kept)
 */
export function enforceGlobalPromptBudget(
  slots: readonly PromptSlot[],
  staticCount: number,
  maxTotalBytes: number,
  availableMcpTools?: string[],
): { slots: PromptSlot[]; staticCount: number; degradedSteps: string[] } {
  const assemble = (list: readonly PromptSlot[], sc: number): string =>
    sc < 0
      ? list.map((s) => s.content).join(SEPARATOR)
      : [
          ...list.slice(0, sc).map((s) => s.content),
          PROMPT_SESSION_CONTEXT_MARKER,
          ...list.slice(sc).map((s) => s.content),
        ].join(SEPARATOR)

  const out = slots.map((s) => ({ ...s }))
  let sc = staticCount
  const curBytes = () => Buffer.byteLength(assemble(out, sc), 'utf8')
  if (curBytes() <= maxTotalBytes) return { slots: out, staticCount: sc, degradedSteps: [] }

  const degradedSteps: string[] = []
  const protectState = contextFeature('projectState')
  const tools = contextFeature('toolClaims') ? availableMcpTools : undefined
  // Undefined is the legacy unknown-availability contract; [] means none.
  const hasTool = (name: string) => tools === undefined || tools.includes(name)
  const halveIndex = (content: string, heading: string, searchCmd: string): string => {
    const idx = content.indexOf(heading)
    if (idx < 0) return content
    const before = content.slice(0, idx).trimEnd()
    const body = content.slice(idx + heading.length).trim()
    const bodyBytes = Buffer.byteLength(body, 'utf8')
    if (bodyBytes <= 256) return content
    const half = Math.max(256, Math.floor(bodyBytes / 2))
    const trimmed = trimIndexToUtf8Bytes(body, half, searchCmd)
    return before ? `${before}\n\n${heading}\n\n${trimmed}` : `${heading}\n\n${trimmed}`
  }

  // 1. SKILLS -> L0 compact
  const compactSkills = compactSkillsHint(hasTool, CURSOR_SKILLS_COMPACT)
  for (const slot of out) {
    if (curBytes() <= maxTotalBytes) break
    if (slot.name === 'SKILLS' && slot.content !== compactSkills) {
      slot.content = compactSkills
      degradedSteps.push('skills_l0')
    }
  }

  // 2. MEMORY_INDEX / MEMORY index -> halve
  for (const slot of out) {
    if (curBytes() <= maxTotalBytes) break
    if (slot.name === 'MEMORY_INDEX' || slot.name === 'MEMORY') {
      const trimmed = halveIndex(slot.content, '## 当前索引', 'oc-memory core-search')
      if (trimmed !== slot.content) {
        slot.content = trimmed
        degradedSteps.push('memory_index_half')
      }
    }
  }

  // 3. PROJECT_MEMORY index -> halve
  for (const slot of out) {
    if (curBytes() <= maxTotalBytes) break
    if (slot.name === 'PROJECT_MEMORY') {
      const halve = (index: string) => halveIndex(index, '## 项目索引', 'oc-memory project-search')
      const trimmed = protectState ? mapProjectIndex(slot.content, halve) : halve(slot.content)
      if (trimmed !== slot.content) {
        slot.content = trimmed
        degradedSteps.push('project_memory_half')
      }
    }
  }

  // 4. PROJECT assets -> compact index-only notice
  for (const slot of out) {
    if (curBytes() <= maxTotalBytes) break
    if (slot.name === 'PROJECT') {
      const start = slot.content.indexOf(PROJECT_ASSETS_START)
      const end = slot.content.indexOf(PROJECT_ASSETS_END)
      if (start >= 0 && end > start) {
        const before = slot.content.slice(0, start).trimEnd()
        const after = slot.content.slice(end + PROJECT_ASSETS_END.length).trimStart()
        const compact = [
          PROJECT_ASSETS_START,
          hasTool('project_search')
            ? '参考资料清单已因总提示预算折叠；请用 `project_search` 或直接 Read 项目文件。'
            : '参考资料清单已因总提示预算折叠；按需查阅本项目内可访问的文件。',
          PROJECT_ASSETS_END,
        ].join('\n')
        slot.content = [before, compact, after].filter(Boolean).join('\n\n')
        degradedSteps.push('project_assets_compact')
      }
    }
  }

  // 5. AGENTS_DYNAMIC / AGENTS dynamic tail -> slim
  for (let i = out.length - 1; i >= 0 && curBytes() > maxTotalBytes; i--) {
    const slot = out[i]!
    if (slot.name === 'AGENTS_DYNAMIC') {
      out.splice(i, 1)
      if (sc >= 0 && i < sc) sc--
      degradedSteps.push('agents_dynamic_dropped')
    } else if (slot.name === 'AGENTS') {
      let cut = -1
      for (const h of ['\n## 多 Agent 协作', '\n## 委派可用型号']) {
        const pos = slot.content.indexOf(h)
        if (pos >= 0 && (cut < 0 || pos < cut)) cut = pos
      }
      if (cut >= 0) {
        slot.content = slot.content.slice(0, cut).trimEnd()
        degradedSteps.push('agents_dynamic_trimmed')
      }
    }
  }

  // 6. Final fallback: drop remaining index bodies (keeping rule headers intact)
  for (let i = out.length - 1; i >= 0 && curBytes() > maxTotalBytes; i--) {
    const slot = out[i]!
    if (slot.name === 'MEMORY_INDEX') {
      out.splice(i, 1)
      if (sc >= 0 && i < sc) sc--
      degradedSteps.push('memory_index_dropped')
    } else if (slot.name === 'MEMORY' && slot.content.includes('## 当前索引')) {
      slot.content = slot.content.slice(0, slot.content.indexOf('## 当前索引')).trimEnd()
      degradedSteps.push('memory_index_dropped')
    } else if (slot.name === 'PROJECT_MEMORY' && slot.content.includes('## 项目索引')) {
      const trimmed = protectState
        ? mapProjectIndex(slot.content, () => '')
        : slot.content.slice(0, slot.content.indexOf('## 项目索引')).trimEnd()
      if (trimmed !== slot.content) {
        slot.content = trimmed
        degradedSteps.push('project_memory_dropped')
      }
    }
  }

  // A best-effort target, not permission to slice through rules or project facts.
  if (protectState && curBytes() > maxTotalBytes) degradedSteps.push('protected_over_budget')
  return { slots: out, staticCount: sc, degradedSteps }
}
