import { readFileSync, statSync } from 'node:fs'
import { AGENT_MODEL_AUTO } from '@openclaude/protocol'
import {
  type SkillMetadata,
  type SkillStore,
  type SkillStoreCompatOptions,
  buildAgentSkillStore,
  buildRunSkillStore,
  getLocalSkillUsageMap,
  formatSkillDeliveryHint,
  groupSkillDirectory,
  skillDeliveryHint,
  paths,
  readAgentsConfig,
} from '@openclaude/storage'
import { listCollaboratorAgents } from './contracts/visibleCollaborators.js'
import {
  DELEGATE_MODEL_SECTION_UNAVAILABLE,
  renderDelegateModelSection,
} from './promptDelegateModelCatalog.js'
import { isMinimaxPromptProvider } from './contracts/engineProfiles.js'
import { supportsCompactPersonalGuide } from './engine/codexShared.js'
import { getModelCatalogClient } from './modelCatalogClient.js'
import { getPlatformPrompt } from './promptPlatformBundle.js'
import { type EnvFacts, probeEnvFacts } from './promptEnvProbe.js'
import { createMcpClaimSanitizer, hasMcpTool } from './promptSupplementalSlots.js'
import { createHash } from 'node:crypto'
import { contextFeature } from './settings/contextGovernance.js'
import {
  PLATFORM_CAPABILITIES_FALLBACK,
  WECHAT_VISION_HINT_NATIVE,
  WECHAT_VISION_HINT_PLACEHOLDER,
} from './promptSlotIdentityAndMemory.js'
import {
  type PromptSlot,
  type PromptSlotContext,
  SKILLS_DESCRIPTION_MAX_CHARS,
  SKILLS_SLOT_MAX_BYTES,
  promptChannelOf,
  promptEngineOf,
  selectPromptBlocks,
  utf8Head,
} from './promptSlotTypesAndBudget.js'

const COLLAB_SUMMARY_MAX_CHARS = 80
const COLLAB_DANGLING_TAIL_RE = /(?:[\s,，、:：;；→\-—]|->)+$/u
const COLLAB_SENTENCE_END_RE = /[。！？][」』”’"')]*/gu
const COLLAB_TRUNCATED_SENTENCE_END_RE = /(?:[。！？；]|\.(?=\s|$))[」』”’"')]*/gu
const COLLAB_NATURAL_BREAK_RE = /[，,、:：\s→—]/gu
const collabCapabilityCache = new Map<string, { fingerprint: string; summary: string }>()

function trimTrailingHighSurrogate(text: string): string {
  if (!text) return text
  const last = text.charCodeAt(text.length - 1)
  return last >= 0xd800 && last <= 0xdbff ? text.slice(0, -1) : text
}

function stripDanglingTail(text: string): string {
  return trimTrailingHighSurrogate(text).replace(COLLAB_DANGLING_TAIL_RE, '').trimEnd()
}

function lastRegexEndIndex(text: string, re: RegExp): number {
  re.lastIndex = 0
  let lastEnd = -1
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    lastEnd = m.index + m[0].length
  }
  return lastEnd
}

/**
 * Truncates a collaborator intro line at natural sentence or clause boundaries
 * without leaving dangling punctuation, arrows, or wrapped partial sentences.
 */
export function truncateCollaboratorSummary(
  line: string,
  maxChars = COLLAB_SUMMARY_MAX_CHARS,
): string {
  const trimmed = line.trim()
  if (!trimmed) return ''

  const minSentenceChars = Math.min(8, Math.floor(maxChars / 4))
  const window = trimTrailingHighSurrogate(trimmed.slice(0, maxChars))

  if (trimmed.length <= maxChars) {
    // Hard-wrapped CLAUDE.md intros often end a sentence mid-line and start the next (e.g. "…。真实编程").
    const sentenceEnd = lastRegexEndIndex(window, COLLAB_SENTENCE_END_RE)
    if (sentenceEnd >= minSentenceChars) {
      return window.slice(0, sentenceEnd)
    }
    if (COLLAB_DANGLING_TAIL_RE.test(trimmed)) {
      const cleaned = stripDanglingTail(trimmed)
      return cleaned ? `${cleaned}…` : ''
    }
    return trimmed
  }

  const sentenceEnd = lastRegexEndIndex(window, COLLAB_TRUNCATED_SENTENCE_END_RE)
  if (sentenceEnd >= minSentenceChars) {
    return window.slice(0, sentenceEnd)
  }

  const prefixLimit = Math.max(1, maxChars - 1)
  let bestBreak = -1
  COLLAB_NATURAL_BREAK_RE.lastIndex = 0
  for (
    let m = COLLAB_NATURAL_BREAK_RE.exec(window);
    m !== null;
    m = COLLAB_NATURAL_BREAK_RE.exec(window)
  ) {
    if (m.index <= prefixLimit) bestBreak = m.index
  }
  if (bestBreak >= Math.min(16, Math.floor(maxChars / 4))) {
    const cleaned = stripDanglingTail(window.slice(0, bestBreak))
    if (cleaned) return `${cleaned}…`
  }

  const fallback = stripDanglingTail(trimTrailingHighSurrogate(trimmed.slice(0, prefixLimit)))
  return fallback ? `${fallback}…` : ''
}

/** Test helper: clears the mtime+size cache for collaborator persona capability summaries. */
export function resetPromptSlotAssetCachesForTests(): void {
  collabCapabilityCache.clear()
}

function readCollaboratorCapabilitySummary(personaPath: string, cacheLimit: number): string {
  let fingerprint: string
  try {
    const st = statSync(personaPath, { bigint: true })
    if (!st.isFile()) return ''
    fingerprint = `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`
  } catch {
    collabCapabilityCache.delete(personaPath)
    return ''
  }
  const cached = collabCapabilityCache.get(personaPath)
  if (cached && cached.fingerprint === fingerprint) {
    return cached.summary
  }
  let summary = ''
  try {
    const raw = readFileSync(personaPath, 'utf-8')
    const capLines = raw
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'))
    if (capLines[0]) {
      const truncated = truncateCollaboratorSummary(capLines[0])
      if (truncated) summary = ` — ${truncated}`
    }
  } catch {
    return ''
  }
  if (collabCapabilityCache.size >= cacheLimit) {
    const oldest = collabCapabilityCache.keys().next().value
    if (oldest !== undefined) collabCapabilityCache.delete(oldest)
  }
  collabCapabilityCache.set(personaPath, { fingerprint, summary })
  return summary
}

/**
 * 「委派可用型号」段:ctx 覆盖优先;否则只读窥视 catalog 客户端。任何异常 → 视为无投影
 * (给提示行,不让 prompt 组装失败)。返回 null 表示调用方要求整段不注入。
 */
function renderDelegateModelSectionForCtx(ctx: PromptSlotContext): string | null {
  if (ctx.delegateModelCatalog === false) return null
  if (ctx.delegateModelCatalog === null) return DELEGATE_MODEL_SECTION_UNAVAILABLE
  if (ctx.delegateModelCatalog) {
    return renderDelegateModelSection(ctx.delegateModelCatalog)
  }
  try {
    const peek = getModelCatalogClient().peekView()
    if (!peek) return DELEGATE_MODEL_SECTION_UNAVAILABLE
    return renderDelegateModelSection(
      {
        models: peek.view.models,
        projectionRevision: peek.view.projectionRevision,
        verifiedAt: peek.verifiedAt,
      },
    )
  } catch {
    return DELEGATE_MODEL_SECTION_UNAVAILABLE
  }
}

// Visibility only. The CLI independently checks the local flavor and uses
// the operator's existing host channel; a prompt is never an access grant.
export function ownerSoundHint(
  ctx: Pick<PromptSlotContext, 'agentId' | 'sessionKey'>,
  facts: Pick<EnvFacts, 'instance' | 'uid' | 'hostBin'>,
): string {
  if (facts.instance !== 'v5-selfhost' || facts.uid !== '3' || !facts.hostBin ||
      ctx.agentId !== 'main' || !/^agent:main:webchat:dm:[^:]+$/.test(ctx.sessionKey ?? '')) return ''
  return '仅用户明确要求生成非音乐音效时，使用官方 Sound 插件：`/run/oc/platform/current/bin/oc-sound sfx --seconds 2 "轻柔的窗外雨声"`（1–10 秒，消耗本人订阅额度，仅传音效描述）。成功返回 WAV 绝对路径；同会话同描述和时长复用成品，用户明确要另一版才加 `--take 2`。查询用 `/run/oc/platform/current/bin/oc-sound status`。失败如实说明，禁止自动重试、换账号或换引擎。'
}

// Remove only reviewed, literal examples from the built-in guide. Never
// summarize a section or reconstruct a second copy of the policy. The CLI
// routes, skill names, minimal goal example and all surrounding rules stay.
function compactGuideExamples(header: string): string {
  return header
    .replace('（DAG 画布/图/视频/配音/配乐/音效/字幕/导出）', '')
    .replace('图生加 `--image <图片路径>`，', '')
    .replace('(goal, agentId?, model?, context?, effort?, allowSelf?)', '')
    .replace(' → `click/fill/press`', '')
}

/** AGENTS as static text (platform capabilities header, per-model tips) plus
 *  the per-user lines (collaborator roster, delegate models). OCV5-383. */
export async function buildAgentsSlotPartsWithBudget(
  ctx: PromptSlotContext,
  collabCacheLimit: number,
): Promise<{ header: string; dynamic: string[]; tips: string[] }> {
  const provider = ctx.provider
  // 平台静态能力文案(`# Platform capabilities` 头部 + 多媒体/微信/富内容/子 Agent/
  // 浏览器/网页提取诸段)已上移 platform bundle(商业版真热),商业版权威 =
  // prompts/platform-capabilities.md,个人版权威 = 下方 PLATFORM_CAPABILITIES_FALLBACK。
  // 不再提供 OCR/识图 CLI 兜底,微信/图片提示只剩原生读图一种形态。
  const source = getPlatformPrompt('platform-capabilities', PLATFORM_CAPABILITIES_FALLBACK)
  const engine = promptEngineOf(provider, ctx.capabilities)
  const header = selectPromptBlocks(
    source.replaceAll(WECHAT_VISION_HINT_PLACEHOLDER, WECHAT_VISION_HINT_NATIVE),
    engine,
    promptChannelOf(ctx.sessionKey),
  )
  // Both callbacks come from a progressive launch. Unknown tools, skill
  // evaluation and a different hot-loaded guide retain the original bytes.
  const compact =
    ctx.deferSkills &&
    ctx.deferCollaborators &&
    contextFeature('compactGuide') &&
    ctx.cacheLayout === 'static-first' &&
    supportsCompactPersonalGuide(engine, ctx.model) &&
    !ctx.skillEvalDraft &&
    !ctx.skillEvalExclude &&
    ctx.availableMcpTools !== undefined &&
    ['skill_view', 'skill_search', 'delegate_task'].every((tool) => hasMcpTool(ctx, tool)) &&
    source === PLATFORM_CAPABILITIES_FALLBACK
  const lines = [compact ? compactGuideExamples(header) : header]
  const sound = ownerSoundHint(ctx, probeEnvFacts())
  if (sound) lines.push(sound)
  const dynamic: string[] = []

  // Dynamically inject available agents list
  try {
    const agentsCfg = await readAgentsConfig()
    // 只列市场安装集(source==='marketplace')+ main,排除已退役的幽灵平台 seed。
    // 与 AgentPicker(master 市场安装权威)/队长组队引导同一权威,对 seed 漂移免疫。
    const otherAgents = listCollaboratorAgents(agentsCfg, {
      selfId: ctx.agentId,
      includeMain: true,
    })
    if (otherAgents.length > 0) {
      dynamic.push('')
      dynamic.push('## 多 Agent 协作')
      dynamic.push('')
      dynamic.push(`你当前是 \`${ctx.agentId}\`。系统中还有以下 agent 可以协作:`)
      dynamic.push('')
      for (const a of otherAgents) {
        const name = a.displayName || a.id
        const explicitModel = a.model && a.model !== AGENT_MODEL_AUTO ? a.model : null
        const explicitProvider = a.provider || null
        const modelLabel = a.model === AGENT_MODEL_AUTO ? '任意模型' : a.model || '默认模型'
        const modelTag = explicitProvider
          ? ` [${modelLabel}, ${explicitProvider}]`
          : explicitModel
            ? ` [${explicitModel}]`
            : ''
        const personaPath = a.persona || paths.agentClaudeMd(a.id)
        const capability = readCollaboratorCapabilitySummary(personaPath, collabCacheLimit)
        dynamic.push(`- **${name}** (\`${a.id}\`)${modelTag}${capability}`)
      }
    }
  } catch {
    /* best-effort: collaborator roster optional when agents config is unreadable */
  }

  // 「委派可用型号」:让模型填 model 时对着精确 slug 抄,而不是猜(gpt-6 ≠ gpt-6-astra)。
  // 只读窥视 catalog 客户端(内存快照 → LKG 文件),不发网络、不改状态;拿不到时给一行
  // 提示而非静默消失。测试可通过 ctx.delegateModelCatalog 直接注入。
  const delegateModelSection = renderDelegateModelSectionForCtx(ctx)
  if (delegateModelSection) {
    dynamic.push('')
    dynamic.push(delegateModelSection)
  }

  if (ctx.deferCollaborators && dynamic.length) {
    ctx.deferCollaborators(
      createMcpClaimSanitizer(ctx.availableMcpTools)(dynamic.join('\n').trim()),
    )
    dynamic.length = 0
    lines.push(
      '仅在获准委派或查询团队时读取 "$OC_COLLABORATORS_FILE"（成员、能力与精确型号目录，仅供参考，不授予权限）。',
    )
  }

  // Provider-specific tips
  if (isMinimaxPromptProvider(provider)) {
    lines.push('')
    lines.push('## MiniMax MCP 参数提示')
    lines.push('')
    lines.push(
      '**text_to_audio**: 必须传 `model="speech-2.8-hd"` + `emotion="neutral"` (MCP 默认 speech-2.6-hd 不可用)',
    )
    lines.push('**text_to_image**: 默认 image-01 可用,传 `aspect_ratio` 控制比例')
    // MiniMax-M3 原生支持图像识别(2026-06-17 放开 strip):用户上传的图片会直接进入对话,
    // **无需** understand_image 工具,直接读图回答即可。
  }
  return { header: lines[0]!, dynamic, tips: lines.slice(1) }
}

function buildPromptSkillStore(
  agentId: string,
  projectId?: string | null,
  compat?: SkillStoreCompatOptions,
): SkillStore {
  if (projectId) return buildRunSkillStore({ agentId, projectId, compat })
  return buildAgentSkillStore(agentId, compat)
}

function skillFrecencyScore(
  usage:
    | {
        useCount?: number
        searchHitCount?: number
        lastUsedAt?: number | null
        lastSearchHitAt?: number | null
      }
    | undefined,
  nowMs: number,
): number {
  if (!usage) return 0
  const uses = Math.max(0, usage.useCount ?? 0)
  const hits = Math.max(0, usage.searchHitCount ?? 0)
  const lastAt = Math.max(usage.lastUsedAt ?? 0, usage.lastSearchHitAt ?? 0)
  if (uses === 0 && hits === 0) return 0
  const ageDays = lastAt > 0 ? Math.max(0, (nowMs - lastAt) / 86_400_000) : 365
  // Half-life ~14 days: recent active skills rank clearly ahead of stale ones.
  const recencyWeight = 1 / (1 + ageDays / 14)
  return (uses * 4 + hits) * recencyWeight
}

function truncateSkillDescription(raw: string): string {
  const clean = raw.replace(/\s+/g, ' ').trim()
  if (clean.length <= SKILLS_DESCRIPTION_MAX_CHARS) return clean
  return `${trimTrailingHighSurrogate(clean.slice(0, SKILLS_DESCRIPTION_MAX_CHARS - 1)).trimEnd()}…`
}

async function readLocalSkillUsageMapBestEffort() {
  try {
    return await getLocalSkillUsageMap()
  } catch {
    /* best-effort: skill usage heat map optional */
    return null
  }
}

export interface SkillsBucketLimits {
  platform: number
  project: number
  user: number
}

function promptDirectory(skillList: SkillMetadata[], ctx: PromptSlotContext) {
  const frozenSkills = ctx.frozenProjectContext?.skills
  if (frozenSkills) {
    const overlay = new Set(frozenSkills.map((s) => s.name))
    skillList = skillList.filter((s) => !overlay.has(s.name))
    for (const s of frozenSkills) {
      skillList.push({
        name: s.name,
        description: s.description,
        path: `${paths.projectSkillsDir(ctx.frozenProjectContext!.boardProjectId)}/${s.name}`,
        source: 'user',
        layer: 'project',
        writable: false,
        agentIds: [ctx.agentId],
      })
    }
  }
  if (ctx.skillEvalExclude) skillList = skillList.filter((s) => s.name !== ctx.skillEvalExclude)
  // Project overlays and the evaluated arm have to agree with skill_list.
  // Inline menus only show top-level roots; deferred turn recall indexes all
  // authorized roots and folded reference topics without a secondary whitelist.
  const { roots, parentByName } = groupSkillDirectory(skillList, ctx.skillEvalDraft?.name)
  const topics = skillList.filter((s) => parentByName.has(s.name))
  return { roots, topics }
}

// Cues live only on the local runner's catalog. Never put them in the
// frozen SKILLS slot, tool schemas or ranking descriptions.
function deferredSkillRows(skills: SkillMetadata[], ctx: PromptSlotContext) {
  const sanitize = createMcpClaimSanitizer(ctx.availableMcpTools)
  return skills.map(row => {
    const hint = skillDeliveryHint(row)
    return {
      name: row.name,
      description: sanitize(row.description),
      ...(row.tags?.includes('auto-maintained') ? { learned: true } : {}),
      ...(hint ? { deliveryHint: formatSkillDeliveryHint(hint) } : {}),
    }
  })
}

export async function buildSkillsSlotWithBudget(
  ctx: PromptSlotContext,
  bucketLimits: SkillsBucketLimits,
): Promise<PromptSlot | null> {
  const defer =
    !ctx.skillEvalDraft &&
    !ctx.skillEvalExclude &&
    hasMcpTool(ctx, 'skill_search') &&
    hasMcpTool(ctx, 'skill_view')
      ? ctx.deferSkills
      : undefined
  // A4 identity-compat: explicit opt-in only — the store keeps canonical as the
  // authorization identity and reads/writes private skills from the registered
  // legacy namespace. Structural conflicts throw (fail-closed).
  const compat: SkillStoreCompatOptions | undefined = ctx.identityCompat
    ? { profile: ctx.identityCompat.profile }
    : undefined
  const frozenSkills = ctx.frozenProjectContext?.skills
  const skillStore = frozenSkills
    ? buildAgentSkillStore(ctx.agentId, compat)
    : buildPromptSkillStore(
        ctx.agentId,
        ctx.projectId ?? ctx.projectContext?.boardProjectId,
        compat,
      )
  const [initialSkillList, usageMap] = await Promise.all([
    skillStore.list(),
    defer
      ? null
      : ctx.skillUsageMap !== undefined
        ? Promise.resolve(ctx.skillUsageMap)
        : readLocalSkillUsageMapBestEffort(),
  ])
  const { roots, topics } = promptDirectory(initialSkillList, ctx)
  if (defer) {
    // Keep the authorized project overlay + all folded topics without altering frozen prefix.
    defer(deferredSkillRows(roots, ctx), deferredSkillRows(topics, ctx))
    return {
      name: 'SKILLS',
      content: '# Skills\n按任务用 skill_search(query) 查找、skill_view(name) 加载；已知技能直接加载。',
    }
  }
  let skillList = roots
  // Skill-eval arm 控制:exclude 滤掉;draft 用草稿描述替换(内容 view 由 mcp 侧接管)。
  if (ctx.skillEvalDraft) {
    try {
      const raw = readFileSync(`${ctx.skillEvalDraft.dir}/SKILL.md`, 'utf-8')
      const m = raw.match(/^description:\s*(.+)$/m)
      const desc = m ? m[1].trim().replace(/^"|"$/g, '') : null
      if (desc) {
        skillList = skillList.map((s) =>
          s.name === ctx.skillEvalDraft?.name ? { ...s, description: desc } : s,
        )
      }
    } catch {
      /* 草稿读不到 → 保持现版描述 */
    }
  }
  if (skillList.length === 0) return null

  // OCV5-840 三桶热度配额(根治用户技能过多挤出平台核心技能的 bug):
  //   1. 平台核心桶 (<=12): 按 priority 降序、字母序稳排
  //   2. 当前绑定项目桶 (<=4): 按 priority + 本地热度 Frecency 降序
  //   3. 用户热技能桶 (<=6): 按 priority + 本地热度 Frecency 降序(skillEvalDraft 优先保留)
  const nowMs = Date.now()
  const draftName = ctx.skillEvalDraft?.name
  const priorityOf = (s: (typeof skillList)[number]) => s.priority ?? 0
  const usageOf = (s: (typeof skillList)[number]) => {
    if (!usageMap) return undefined
    const lower = s.name.toLowerCase()
    const layer = s.layer ?? s.source
    return (
      usageMap.get(lower) ??
      usageMap.get(s.name) ??
      usageMap.get(`${layer}:${lower}`) ??
      usageMap.get(`${layer}:${s.name}`)
    )
  }
  const frecencyOf = (s: (typeof skillList)[number]) => skillFrecencyScore(usageOf(s), nowMs)

  const projectAll = skillList.filter((s) => s.layer === 'project')
  const platformAll = skillList.filter((s) => s.layer !== 'project' && s.source === 'platform')
  const userAll = skillList.filter((s) => s.layer !== 'project' && s.source !== 'platform')

  const sortByPriorityAndHeat = (
    a: (typeof skillList)[number],
    b: (typeof skillList)[number],
  ) => {
    if (draftName) {
      if (a.name === draftName && b.name !== draftName) return -1
      if (b.name === draftName && a.name !== draftName) return 1
    }
    const scoreA = priorityOf(a) * 10 + frecencyOf(a)
    const scoreB = priorityOf(b) * 10 + frecencyOf(b)
    if (scoreA !== scoreB) return scoreB - scoreA
    return a.name.localeCompare(b.name)
  }

  const platformBucket = [...platformAll]
    .sort((a, b) => {
      if (draftName) {
        if (a.name === draftName && b.name !== draftName) return -1
        if (b.name === draftName && a.name !== draftName) return 1
      }
      if (priorityOf(a) !== priorityOf(b)) return priorityOf(b) - priorityOf(a)
      return a.name.localeCompare(b.name)
    })
    .slice(0, bucketLimits.platform)

  const projectBucket = [...projectAll]
    .sort(sortByPriorityAndHeat)
    .slice(0, bucketLimits.project)

  const userBucket = [...userAll].sort(sortByPriorityAndHeat).slice(0, bucketLimits.user)

  // Emit project -> platform -> user so platform & project buckets are never evicted by user skills
  // if the UTF-8 slot cap is reached.
  const selected = [...projectBucket, ...platformBucket, ...userBucket]

  const canSearchSkills = hasMcpTool(ctx, 'skill_search') && hasMcpTool(ctx, 'skill_view')
  const headerLines = [
    `# Skills (${skillList.length})`,
    '',
    canSearchSkills
      ? '可用 `skill_search(query)` 查找相关 skill,再用 `skill_view(name)` 加载完整指令:'
      : '以下仅为本轮已注入的技能摘要;技能检索函数未注册,不要尝试调用。',
  ]
  const footerFor = (omitted: number): string | null => {
    if (omitted <= 0) return null
    return canSearchSkills
      ? `- ... 还有 ${omitted} 个 (用 skill_search/skill_list 查看全部)`
      : `- ... 还有 ${omitted} 个未在摘要中展开`
  }

  const itemLines: string[] = []
  for (const s of selected) {
    const source =
      s.layer === 'project' ? 'project' : s.source === 'platform' ? 'platform' : 'user'
    const desc = truncateSkillDescription(s.description)
    const line = `- **${s.name}** [${source}] — ${desc}`
    const nextOmitted = skillList.length - (itemLines.length + 1)
    const trialLines = [...headerLines, ...itemLines, line]
    const trialFooter = footerFor(nextOmitted)
    if (trialFooter) trialLines.push(trialFooter)
    if (Buffer.byteLength(trialLines.join('\n'), 'utf8') > SKILLS_SLOT_MAX_BYTES) {
      if (itemLines.length === 0) {
        itemLines.push(
          utf8Head(
            line,
            Math.max(
              80,
              SKILLS_SLOT_MAX_BYTES - Buffer.byteLength(headerLines.join('\n'), 'utf8') - 120,
            ),
          ),
        )
      }
      break
    }
    itemLines.push(line)
  }

  const omitted = skillList.length - itemLines.length
  const finalLines = [...headerLines, ...itemLines]
  const footer = footerFor(omitted)
  if (footer) finalLines.push(footer)
  // Inline summaries can outlive a revocation in a frozen prompt. Compare
  // authorized membership before the heat-based top-k, never its ordering.
  // Progressive launches re-project their deferred catalogue on every turn.
  const slot: PromptSlot = { name: 'SKILLS', content: finalLines.join('\n') }
  if (contextFeature('freezeRefresh')) {
    const allowed = skillList.map(s => JSON.stringify([s.layer ?? s.source, s.name, truncateSkillDescription(s.description)])).sort()
    slot.skillAuthoritySha256 = createHash('sha256').update(allowed.join('\n')).digest('hex')
  }
  return slot
}
