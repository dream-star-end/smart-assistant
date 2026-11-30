/**
 * Antigravity native & remote Swarm Playbook expansion bridge (OCV5-945).
 *
 * Bridges `/swarm-playbook <id|alias> <task>` in normal user chat turns
 * (`applyAntigravitySwarmTurnDirective`) directly to the 7 authoritative
 * backend Playbook templates (`expandSwarmPlaybook`), while adapting `#channel`
 * instructions between:
 *   - Local native Antigravity CLI (`swarm` supports only `status|models|add|model|kill|title`;
 *     `#channel` steps are converted into `[stage]` role-prefix + `#seq` isolation without
 *     calling unsupported `swarm{action:"channel"}`), and
 *   - Remote Antigravity Swarm (preserves `#channel` creation & subscription without
 *     promising local-only `fork:"coordinator"`).
 */
import type { SwarmMemberRole } from '@openclaude/protocol'

export type SwarmPlaybookRuntimeMode = 'local' | 'remote' | 'universal'

export interface PlaybookChannelSpec {
  readonly name: string
  readonly topic: string
}

export interface PlaybookRoleInput {
  readonly name: string
  readonly role: SwarmMemberRole
  readonly workspace: 'inherit' | 'share' | 'branch'
  readonly responsibility: string
  readonly readOnly?: boolean
}

export interface PlaybookTemplateLike<Id extends string = string> {
  readonly id: Id
  readonly title: string
  readonly aliases: readonly string[]
  readonly category: 'engineering' | 'research' | 'decision'
  readonly summary: string
  readonly channels: readonly PlaybookChannelSpec[]
  readonly roles: readonly PlaybookRoleInput[]
  readonly workflow: readonly string[]
  readonly guardrails: readonly string[]
}

export interface RenderExpandedPlaybookOptions {
  readonly constraints?: readonly string[]
  readonly extraContext?: string
  readonly runtimeMode?: SwarmPlaybookRuntimeMode
}

export interface RenderedExpandedPlaybook<T extends PlaybookTemplateLike> {
  readonly template: T
  readonly task: string
  readonly roles: readonly PlaybookRoleInput[]
  readonly channels: readonly PlaybookChannelSpec[]
  readonly kickoffBoardMessage: string
  readonly prompt: string
}

export interface TrustedSwarmPlaybookPolicy {
  readonly playbookId: string
  readonly coordinatorReadOnly?: boolean
  readonly allWorkersReadOnly: boolean
  readonly readOnlyRoles: readonly string[]
  readonly readOnly?: boolean
}

export const CANONICAL_TRUSTED_PLAYBOOK_POLICIES: Readonly<
  Record<string, TrustedSwarmPlaybookPolicy>
> = Object.freeze({
  'parallel-impl-verify': {
    playbookId: 'parallel-impl-verify',
    allWorkersReadOnly: false,
    readOnlyRoles: ['verifier'],
  },
  'multi-source-lit-verify': {
    playbookId: 'multi-source-lit-verify',
    allWorkersReadOnly: true,
    readOnlyRoles: ['lit-scout', 'evidence-analyst', 'fact-verifier'],
  },
  'arch-deep-audit': {
    playbookId: 'arch-deep-audit',
    coordinatorReadOnly: true,
    allWorkersReadOnly: true,
    readOnlyRoles: ['boundary-auditor', 'security-auditor', 'perf-auditor'],
  },
  'multi-option-review': {
    playbookId: 'multi-option-review',
    coordinatorReadOnly: true,
    allWorkersReadOnly: true,
    readOnlyRoles: ['proposer-conservative', 'proposer-radical', 'devil-advocate'],
  },
  'research-write-review-revise': {
    playbookId: 'research-write-review-revise',
    allWorkersReadOnly: false,
    readOnlyRoles: ['blind-reviewer'],
  },
  'research-controlled-exp-loop': {
    playbookId: 'research-controlled-exp-loop',
    allWorkersReadOnly: false,
    readOnlyRoles: ['eval-guardian', 'ablation-analyst'],
  },
  'scientific-deep-audit': {
    playbookId: 'scientific-deep-audit',
    allWorkersReadOnly: true,
    readOnlyRoles: [
      'cleanroom-verifier',
      'physics-slice-auditor',
      'math-code-parity-auditor',
      'impact-regression-guard',
    ],
  },
})

export function resolveCanonicalPlaybookPolicyFloor(
  playbookId: string,
): TrustedSwarmPlaybookPolicy | null {
  const key = playbookId.trim().toLowerCase()
  return key ? (CANONICAL_TRUSTED_PLAYBOOK_POLICIES[key] ?? null) : null
}

export function enforceCanonicalPlaybookPolicyFloor(
  stored: TrustedSwarmPlaybookPolicy,
): TrustedSwarmPlaybookPolicy | null {
  const floor = resolveCanonicalPlaybookPolicyFloor(stored.playbookId)
  if (!floor) return null
  const coordinatorReadOnly = Boolean(floor.coordinatorReadOnly || stored.coordinatorReadOnly)
  const allWorkersReadOnly = Boolean(
    floor.allWorkersReadOnly || stored.allWorkersReadOnly || stored.readOnly,
  )
  const roleSet = new Set<string>(floor.readOnlyRoles)
  for (const r of stored.readOnlyRoles) {
    const clean = r.trim().toLowerCase()
    if (clean) roleSet.add(clean)
  }
  return {
    playbookId: floor.playbookId,
    ...(coordinatorReadOnly ? { coordinatorReadOnly: true } : {}),
    allWorkersReadOnly,
    readOnlyRoles: [...roleSet],
    ...(stored.readOnly ? { readOnly: true } : {}),
  }
}

export function buildTrustedSwarmPlaybookPolicy(
  template: PlaybookTemplateLike,
): TrustedSwarmPlaybookPolicy {
  const coordinatorReadOnly = template.roles.some(
    (r) => (r.name.trim().toLowerCase() === 'coordinator' || r.role === 'coordinator') && r.readOnly === true,
  )
  const workerRoles = template.roles.filter(
    (r) => r.name.trim().toLowerCase() !== 'coordinator' && r.role !== 'coordinator',
  )
  const readOnlyRoles = workerRoles
    .filter((r) => r.readOnly === true)
    .map((r) => r.name.trim().toLowerCase())
    .filter(Boolean)
  const allWorkersReadOnly =
    workerRoles.length > 0 && workerRoles.every((r) => r.readOnly === true)
  return {
    playbookId: template.id,
    ...(coordinatorReadOnly ? { coordinatorReadOnly: true } : {}),
    allWorkersReadOnly,
    readOnlyRoles,
  }
}

function adaptChannelTokensForLocal(text: string, channelNames: ReadonlySet<string>): string {
  const adaptedFork = text.replace(
    /（本地原生蜂群需复用已读上下文可传 fork:"coordinator"，远端蜂群用自包含 brief \+ 贴号 #seq）/g,
    '（需继承协调者已读热上下文时可传 fork:"coordinator"，提醒该 worker 仅有原生工具、勿调 oc_bash/oc_grep/skill_view）',
  )
  return adaptedFork.replace(/#([A-Za-z0-9_-]+)/g, (full, rawName: string) => {
    const lower = rawName.toLowerCase()
    if (lower === 'seq' || !channelNames.has(lower)) return full
    return lower === 'main' ? '[主阶段]' : `[${rawName} 阶段]`
  })
}

function adaptForkNotesForRemote(text: string): string {
  return text.replace(
    /（本地原生蜂群需复用已读上下文可传 fork:"coordinator"，远端蜂群用自包含 brief \+ 贴号 #seq）/g,
    '（远端蜂群用自包含 brief + 贴号 #seq 传递上下文）',
  )
}

export function renderExpandedSwarmPlaybook<T extends PlaybookTemplateLike>(
  template: T,
  task: string,
  opts: RenderExpandedPlaybookOptions = {},
): RenderedExpandedPlaybook<T> | null {
  const cleanTask = task.trim()
  if (!cleanTask) return null

  const mode: SwarmPlaybookRuntimeMode = opts.runtimeMode ?? 'universal'
  const channelNames = new Set(template.channels.map((c) => c.name.toLowerCase()))
  const adaptLine = (line: string): string => {
    if (mode === 'local') return adaptChannelTokensForLocal(line, channelNames)
    if (mode === 'remote') return adaptForkNotesForRemote(line)
    return line
  }

  const roleLines = template.roles
    .map(
      (r) =>
        `- **${r.name}** (${r.role}, workspace=${r.workspace}${r.readOnly ? ', read_only=true, 只读' : ''}): ${adaptLine(r.responsibility)}`,
    )
    .join('\n')

  const stageSection =
    mode === 'local'
      ? [
          '阶段与话题隔离（本地原生蜂群模式 — 按角色前缀与贴号 `#seq` 隔离，严禁调用本地不支持的 `swarm{action:"channel"}`）：',
          ...template.channels.map((c) => `- [${c.name} 阶段]: ${adaptLine(c.topic)}`),
        ].join('\n')
      : [
          mode === 'remote'
            ? '频道规划（远端蜂群可用 `swarm{action:"channel", op:"create"}` 创建独立 `#channel` 并在 `add` 时传 `channels` 订阅）：'
            : '频道规划：',
          ...template.channels.map((c) => `- #${c.name}: ${c.topic}`),
        ].join('\n')

  const workflowLines = template.workflow.map(adaptLine).join('\n')
  const guardrailLines = [
    ...template.guardrails.map(adaptLine),
    ...(opts.constraints ?? []).map((c) => c.trim()).filter(Boolean),
  ]
    .map((g) => `- ${g}`)
    .join('\n')

  const coordinationLines =
    mode === 'local'
      ? [
          '- **P2P 交接防瓶颈**：`@name` 是唤醒门铃而非抄送（CC），上下游直接 `@下一环节负责人` 闭环交接与返修，仅在最终 `[done]` 交付、需要拍板或遇阻塞时唤醒 `@coordinator`。',
          '- **按角色前缀与 `#seq` 隔离（禁调 `channel`）**：本地原生 `swarm` 工具仅支持 `status|models|add|model|kill|title`，严禁调用 `swarm{action:"channel"}`；跨成员引用前文汇报一律写贴号 `#seq`（禁整段复制转述），非 `brief` 讨论贴严格 `≤1,500` 字（长报告落文件传路径）；需继承协调者已读热上下文时可传 `fork:"coordinator"`（必须在 `brief` 提醒该 worker 仅有原生工具，勿调 `oc_bash`/`oc_grep`/`skill_view`）。',
          '- **收口与显式快慢分层选模**：只读侦察/审查（`scout`/`verifier`/`integrator`）默认显式指定放行列表中的轻量快档（如 `hydrogen-medium`/`low` 或当前家族 `medium`），仅核心复杂写手用 `high`/`xhigh`；多 `share` 写手收口可派专职 `integrator` 预合并跑完单测再交 `@coordinator` 终审。',
        ].join('\n')
      : mode === 'remote'
        ? [
            '- **P2P 交接防瓶颈**：`@name` 是唤醒门铃而非抄送（CC），上下游直接 `@下一环节负责人` 闭环交接与返修，仅在最终 `[done]` 交付、需要拍板或遇阻塞时唤醒 `@coordinator`。',
            '- **频道与 `#seq` 降噪**：过程讨论留在对应 `#channel`，`#main` 只发跨区契约与终态；引用前文汇报一律写贴号 `#seq`（可用 `read_board({seqs:[...]})` 按贴号直读且不推进游标），非 `brief` 讨论贴严格 `≤1,500` 字（长报告落文件传路径），靠自包含 `brief` + 贴号 `#seq` 传递上下文。',
            '- **收口与显式快慢分层选模**：只读侦察/审查（`scout`/`verifier`/`integrator`）优先选用已放行轻量快档，核心复杂写手用高档；多 `share` 写手收口可派专职 `integrator` 预合并并跑完单测再交 `@coordinator` 终审。',
          ].join('\n')
        : [
            '- **P2P 交接防瓶颈**：`@name` 是唤醒门铃而非抄送（CC），上下游直接 `@下一环节负责人` 闭环交接与返修，仅在最终 `[done]` 交付、需要拍板或遇阻塞时唤醒 `@coordinator`。',
            '- **频道与引用降噪**：过程讨论留在对应 `#channel`（本地原生蜂群按角色前缀与贴号 `#seq` 隔离，勿调不支持的 `swarm{action:"channel"}`），`#main` 只发跨区契约与终态；引用前文汇报一律写贴号 `#seq`，禁整段复制转述；本地原生蜂群需复用已读上下文可传 `fork:"coordinator"`（远端蜂群靠自包含 `brief` + 贴号 `#seq` 传递上下文）。',
            '- **收口与分层选模**：多 `share` 写手收口可派专职 `integrator` 预合并并跑完单测再交 `@coordinator` 终审 push；只读侦察/快验默认显式指定已放行轻量快档，核心复杂写手用高档。',
          ].join('\n')

  const prompt = [
    `【Swarm 剧本：${template.title} (${template.id})】`,
    `目标任务：${cleanTask}`,
    opts.extraContext?.trim() ? `补充上下文：\n${opts.extraContext.trim()}` : '',
    `角色编排：\n${roleLines}`,
    stageSection,
    `执行流程：\n${workflowLines}`,
    `去中心化协作约定：\n${coordinationLines}`,
    `硬约束与红线：\n${guardrailLines}`,
  ]
    .filter(Boolean)
    .join('\n\n')

  const kickoffBoardMessage =
    mode === 'local'
      ? `@all 启动剧本「${template.title}」：${cleanTask}。请按各自角色边界推进，阶段交接直接 @下一环节负责人并引用贴号 #seq（勿 CC @coordinator，勿调本地不支持的 swarm{action:"channel"}）。`
      : `@all 启动剧本「${template.title}」：${cleanTask}。请按各自角色与频道推进，阶段交接直接 @下一环节负责人（勿 CC @coordinator，引用前文写 #seq）。`

  return {
    template,
    task: cleanTask,
    roles: template.roles,
    channels: template.channels,
    kickoffBoardMessage,
    prompt,
  }
}

const SLASH_PLAYBOOK_RE = /^\/swarm-playbook(?:\s+(\S+)(?:\s+([\s\S]*))?)?$/i
const PLACEHOLDER_TASK_RE = /^\[请填写[^\]]*\]$/

export function resolveSlashPlaybookPolicy<T extends PlaybookTemplateLike>(
  rawUserText: string,
  lookupTemplate: (idOrAlias: string) => T | null,
): TrustedSwarmPlaybookPolicy | null {
  const match = SLASH_PLAYBOOK_RE.exec(rawUserText.trim())
  const rawId = (match?.[1] ?? '').trim()
  if (!rawId) return null
  const matched = lookupTemplate(rawId)
  return matched ? buildTrustedSwarmPlaybookPolicy(matched) : null
}

/**
 * Resolve a user's `/swarm-playbook ...` slash message into an expanded Playbook SOP
 * prompt for `applyAntigravitySwarmTurnDirective`, returning `null` if `rawUserText`
 * is not a `/swarm-playbook` invocation.
 */
export function resolveSlashPlaybookPrompt<T extends PlaybookTemplateLike>(
  rawUserText: string,
  templates: readonly T[],
  lookupTemplate: (idOrAlias: string) => T | null,
  opts: { isRemoteAntigravity: boolean },
): string | null {
  const match = SLASH_PLAYBOOK_RE.exec(rawUserText.trim())
  if (!match) return null

  const rawId = (match[1] ?? '').trim()
  const rawTask = (match[2] ?? '').trim()
  if (!rawId) {
    const catalogLines = templates.map((t) => `- \`${t.id}\`（${t.title}）：${t.summary}`).join('\n')
    return `用户触发了 \`/swarm-playbook\` 但尚未指定剧本与目标任务。请简要展示以下可用剧本并询问用户希望执行哪一套及具体任务对象（无需在本轮提前招募蜂群成员）：\n${catalogLines}`
  }

  const matchedTemplate = lookupTemplate(rawId)
  if (!matchedTemplate) {
    const fallbackTask = rawTask ? `${rawId} ${rawTask}` : rawId
    return fallbackTask
  }

  const effectiveTask =
    !rawTask || PLACEHOLDER_TASK_RE.test(rawTask)
      ? '请结合当前工作区或附带文档按本剧本评估执行；若目标对象不明确，请先向用户简要确认范围再启动蜂群。'
      : rawTask

  const expanded = renderExpandedSwarmPlaybook(matchedTemplate, effectiveTask, {
    runtimeMode: opts.isRemoteAntigravity ? 'remote' : 'local',
  })
  return expanded ? expanded.prompt : effectiveTask
}

/**
 * Replace `rawUserText` inside `finalText` whether `rawUserText` sits at the end
 * (standard turn) or immediately before `\n\n---\n` (turn with uploaded attachments).
 */
export function replaceSlashBodyInFinalText(
  finalText: string,
  rawUserText: string,
  replacementBody: string,
): string {
  if (!rawUserText) return finalText
  if (finalText.endsWith(rawUserText)) {
    const prefix = finalText.slice(0, finalText.length - rawUserText.length)
    return `${prefix}${replacementBody}`
  }
  const attachSep = '\n\n---\n'
  const sepIdx = finalText.indexOf(attachSep)
  if (sepIdx >= rawUserText.length) {
    const head = finalText.slice(0, sepIdx)
    if (head.endsWith(rawUserText)) {
      const prefix = head.slice(0, head.length - rawUserText.length)
      return `${prefix}${replacementBody}${finalText.slice(sepIdx)}`
    }
  }
  return finalText
}
