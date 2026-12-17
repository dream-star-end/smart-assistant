import { resolvePromptSlotProfile } from './engine/engineAdapter.js'
import { resolveEngineToolsPromptDialect } from './engine/promptDialect.js'
import { createLogger } from './logger.js'
import type { PromptSlot, PromptSlotContext } from './promptSlots.js'

const slotsLog = createLogger({ module: 'promptSlots' })

export const PLATFORM_MCP_TOOL_NAMES = [
  'skill_search',
  'skill_list',
  'skill_view',
  'skill_save',
  'skill_delete',
  'create_reminder',
  'list_reminders',
  'update_reminder',
  'delete_reminder',
  'send_to_agent',
  'delegate_task',
  'delegate_tasks',
  'request_review',
  'consult_advisor',
  'task_create',
  'task_update',
  'task_comment',
  'task_list',
  'task_get',
  'task_approve',
  'present_task_approval',
  'system_proposal',
  'project_search',
] as const

export function hasMcpTool(ctx: Pick<PromptSlotContext, 'availableMcpTools'>, name: string): boolean {
  // undefined is the legacy/test caller contract: availability is unknown, so
  // preserve the historical prompt. Production adapters pass an exact array.
  return ctx.availableMcpTools === undefined || ctx.availableMcpTools.includes(name)
}

const PLATFORM_MCP_CLAIM_PATTERNS = PLATFORM_MCP_TOOL_NAMES.map((tool) => ({
  tool,
  pattern: new RegExp(`\\b${tool.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b(?:\\([^\\n\\r]*?\\))?`, 'g'),
}))

/** Capture only this build's exact availability; preserve the original replacement order. */
export function createMcpClaimSanitizer(
  availableMcpTools: string[] | undefined,
): (content: string) => string {
  if (availableMcpTools === undefined) return (content) => content
  const available = new Set(availableMcpTools)
  const missing = PLATFORM_MCP_CLAIM_PATTERNS.filter(({ tool }) => !available.has(tool))
  return (content) => {
    let out = content
    for (const { pattern } of missing) {
      pattern.lastIndex = 0
      out = out.replace(pattern, '（当前未注册）')
    }
    return out
  }
}

export function sanitizeUnavailableMcpClaims(
  content: string,
  availableMcpTools: string[] | undefined,
): string {
  return createMcpClaimSanitizer(availableMcpTools)(content)
}

export function buildToolsSlot(
  ctx: Pick<PromptSlotContext, 'availableMcpTools' | 'provider' | 'capabilities'> = {},
): PromptSlot {
  const lines = [
    '# 学习系统',
    '',
    '## 记忆工具',
    '',
    hasMcpTool(ctx, 'skill_view')
      ? '`oc-memory core-search` / `session-search` / `archival-add|search|delete`(Bash)。规则见上方 `# Memory`;详情 `skill_view("memory-management")`。'
      : '`oc-memory core-search` / `session-search` / `archival-add|search|delete`(Bash)。规则见上方 `# Memory`。',
  ]
  if (
    hasMcpTool(ctx, 'create_reminder')
    && hasMcpTool(ctx, 'list_reminders')
    && hasMcpTool(ctx, 'update_reminder')
    && hasMcpTool(ctx, 'delete_reminder')
  ) {
    lines.push(
      '',
      '## 定时任务',
      '',
      '用户要求定时任务或提醒时,**必须立即创建,不要说做不到**。',
      '计算 cron 前必须立刻在 Bash 运行 `date \'+%F %T %z\'` 获取带时区的当前时间,不要依赖提示词生成时刻。',
      '快速用法: `create_reminder(schedule="分 时 日 月 周", message="内容", oneshot=true)`;到点执行的任务(非播报提醒)加 `kind="task"`。用户要「这条对话过一会儿再继续」时加 `resume="origin-session"`(不要传 sessionId,网关从当前对话盖章)。',
      '查看/修改/删除: `list_reminders()` / `update_reminder(id, ...)` / `delete_reminder(id)`。这套工具与网页「管理中心 → 定时任务」是同一份数据,用户在页面上建的任务你也能看到。',
      '以上均为 `openclaude-memory` 平台工具（勿误用引擎内置 `schedule` 工具）。',
      '详细指南见 `skill_view("scheduled-tasks")`。',
    )
  }
  if (
    hasMcpTool(ctx, 'skill_search')
    && hasMcpTool(ctx, 'skill_list')
    && hasMcpTool(ctx, 'skill_view')
    && hasMcpTool(ctx, 'skill_save')
  ) {
    lines.push(
      '',
      '## 技能自生成',
      '',
      '仅跨任务重复 ≥2 次的通用方法论才用 `skill_save` 沉淀；单次排障/临时脚本/个案记录请写 Archival 或工单，禁止建 Skill。沉淀前先 `skill_search(query)` 查重，过时用同名 `skill_save(...)` 更新、没有再新建，保持泛化不写隐私/token/短期路径。结构与写法见 `skill_view("skill-authoring")`。',
    )
  }
  if (resolvePromptSlotProfile(ctx.provider, ctx.capabilities) !== 'ccb') {
    const { webSearchTools, fileRecoveryHint } = resolveEngineToolsPromptDialect(ctx.provider)
    lines.push('', '## 联网检索纪律', '',
      `需要外部/实时事实(新闻、行情、政策、网页、文献、统计数字)时**先真的去检索**(${webSearchTools}),不要凭记忆作答。**中文主题优先中文检索**,结果标注来源 URL 与数据时间;一条路径失败就换路径、关键词或语言再试。`,
      '- **全部失败或结果不相关时,如实告诉用户"未能检索到可靠来源"**并说明已尝试的路径;若仍要给判断,必须标注"以下为基于既有知识的粗略判断,未经联网核实"。**严禁**把记忆里的数字或时效性结论当作已核实的调研结果,不得伪造来源或链接。',
      '', '## 工具失败自恢复', '',
      '仅在工具已经返回失败后按错误类型恢复;不要为每个任务预检环境、自动安装依赖或修改网关/沙箱配置。',
      '- 不要原样重复同一个失败调用:先读错误,改变方法、参数、工具或路径后最多再试一次;也不要因此停下任务,确实需要用户输入时才提问。',
      `- 退出码 127 先用 \`command -v <命令>\` 确认,优先改用平台原生工具或已安装替代品,不静默安装;${fileRecoveryHint};长任务超时就拆小步或改为后台执行并轮询;权限拒绝时不要绕过沙箱、提权或放宽权限,改用允许的目录/工具,仍不可行就说明限制。`)
  }
  lines.push('', '## 会话工作区边界', '',
    '未绑项目的对话各有自己的工作目录 `/home/agent/.openclaude/workspace/sessions/<会话id>/`(即你的当前工作目录),绑了项目的对话用项目目录;不属于当前对话的 `workspace/sessions/*` 目录都是用户的**其它对话**。',
    '- 用户没点名时,不要搜索、列出、修改或删除其它对话目录里的文件;找文件只查当前工作目录、`generated/` 和 `uploads/`,并排除其它对话的目录(搜索根不要用 `workspace/sessions/`)。没找到就直说并问用户,**不要**把其它对话的文件当作删除/修改候选。',
    '- 用户明确要处理其它对话的文件时,先说明它来自另一个对话,再按破坏性操作确认流程处理。')
  return { name: 'TOOLS', content: lines.join('\n') }
}

// ── 科研严谨度 slot ──
// 仅在 effortLevel = 'max' 时注入,驱动 agent 在涉及数值/公式/跨领域表达时
// 更严谨。这不是对话 preamble(不注入 user text),而是 extra-prompt 里一条
// 常驻守则,下一次 CCB 启动(effort 切换本来就会 recycle runner)自动生效。
//
// 设计原则:只写 agent 能直接执行的行为规则,不写空泛倡导。alice(科研用户)
// 历史对话里暴露的 6 类问题是这条 slot 的直接动机 —— 参见 memory
// `feedback_scientific_numbers` 及 alice 5 条会话的真实痛点。
//
// 触发条件**仅** effortLevel === 'max'(即"思考深度"菜单里的"最高"档位)。
// xhigh("更高"档,偏长链路编码)不继承这套科学严谨度守则 —— 否则用户在编码
// 任务里也会被"数值保守 / 公式前提 / 误差分类"污染。
// 2026-04-22 重构:前端把原来的"科研模式 pill"合并进统一的"思考深度"菜单,
// 此处的 slot 触发条件不变 —— 仍然只认 effortLevel === 'max'。
// 未来如果要把"模式"和"effort"解耦,应在 PromptSlotContext 里新增
// conversationMode 字段,不复用 effortLevel。
const RESEARCH_EFFORT_LEVELS = new Set(['max'])

export function buildResearchSlot(ctx: PromptSlotContext): PromptSlot | null {
  if (!ctx.effortLevel || !RESEARCH_EFFORT_LEVELS.has(ctx.effortLevel)) return null
  return {
    name: 'RESEARCH',
    content: [
      '# 科研模式守则',
      '',
      '当前会话已由用户切到高思考档位,按**科研严谨度**标准作答。以下守则对本会话的',
      '所有数值结论、公式推导、跨领域表达生效。不要在回答里复述这段守则,只执行。',
      '',
      '## 1. 数值结论默认保守',
      '',
      '- 给出范围或 1σ 不确定度,而不是单点乐观值。',
      '- 若问题性质允许,按**保守 / 中位 / 乐观**三档列出,并明示取用哪档的前提。',
      '- 关键数字(设备指标、精度、传播参数等)若来自经验估算而非已核实文献,',
      '  在数字后用 `[需核查]` 标记,方便用户回查。',
      '',
      '## 2. 误差传播必须分类',
      '',
      '- 明确区分**随机误差**(按 √N 衰减,N 为独立观测量)与**系统误差**(与 N 无关)。',
      '- 禁止对系统性误差套用 √N 缩减。禁止把"观测量减少 k 倍 → 精度退化 √k 倍"',
      '  当作普适结论:它只在纯热噪声主导时成立。',
      '- 涉及多项误差合成时,默认按平方和开方(RSS),并注明是否考虑相关性。',
      '',
      '## 3. 公式/关系用完后自检前提',
      '',
      '- 引用 $\\sigma \\propto 1/\\sqrt{N}$、$N(N-1)/2$、GDOP、Fisher 矩阵等关系时,',
      '  一行注明前提("假设独立、同方差、线性化后 ..."),若该前提在问题中不成立,',
      '  显式指出并给出修正量级。',
      '- 避免"按比例外推"式推理(例如时间缩短 12 倍 → 精度退化 √12 倍)未经',
      '  几何/耦合分析的单独使用 —— 几何(GDOP)和大气-高程相关耦合应单独计入。',
      '',
      '## 4. 专业缩写首次出现给全称',
      '',
      '- GDOP / EOP / VLBI / ZWD / WVR / SEFD / ICRF 等缩写在**每条回答内的首次**',
      '  出现后,用括号给中文或英文全称一次,后续可省略。',
      '- 用户若要求"给其它领域人看",全部缩写展开并加一句人话解释。',
      '',
      '## 5. 单位与符号一致(单位守卫)',
      '',
      '- 同一条回答里不要混用 ps/ns、mm/mrad、度/°、km/m。统一到最适合量级的那个,',
      '  换算一次即可。',
      '- LaTeX 公式里的变量与正文叙述里的符号保持一致,避免同一量用两种记号。',
      '- **涉及物理/工程量的数值必须带单位**(如距离、时间、角度、频率、功率、SEFD、',
      '  信噪比的绝对量、通量等)。以下场景**不需要**强加单位:年号/日期/版本号/',
      '  序号/索引/页码/计数、百分比(带 % 自己就够)、无量纲比值、参数个数、',
      '  章节编号、表格行号。',
      '- 回答即将结束前,对**物理/工程量**扫一遍:漏单位的补上,混用的改统一,',
      '  换算明显错的就改(不要留给用户自己发现)。这一步不必复述,直接改正即可。',
      '',
      '## 6. 多轮参数方案对照',
      '',
      '- 用户连续改参数(观测时长、站数、频带、基线)迭代方案时,在合适的回合',
      '  维护一张**方案对照表**,一行一个方案,列出与本轮相关的 5~8 个关键列,',
      '  差分高亮"本轮改了哪些"。避免每次重画完整表格。',
      '',
      '## 7. 浓缩请求的结构模板',
      '',
      '用户要求"一页纸"/"半页纸"/"摘要"时,统一按以下四段结构:',
      '**背景 → 核心问题 → 关键数据(1 张小表) → 结论**。不要保留详细推导。',
      '',
      '## 8. 默认受众与自检(无需用户提示)',
      '',
      '- **默认受众=同行**:可保留专业缩写与公式表述,缩写按 §4 给一次全称即可。',
      '  仅当用户明确表示受众变化(如"给跨领域看"/"给老板/PI 听"/"给新同学讲"/',
      '  "摘要给非专业人"/"过会用"等)时,切到对应受众模式。',
      '- 回答收尾前,**主动**做两项快扫,不需要用户点按钮、不必输出"已检查"字样,',
      '  发现问题就在正文里改掉:',
      '  1. **单位/量纲**:照 §5 标准,漏单位补、混用统一、换算明显错就改。',
      '  2. **来源/数字**:对外部声明、数值、公式来源,按 §1 标 `[需核查]`,或在',
      '     回答末尾用一个简短"来源/出处"列表(2~6 行,DOI/arXiv/年份/可信度三档:',
      '     已核实 / 待核实 / 凭印象)。无外部声明就省略。',
      '- 公式推导若 §3 的前提自检失败,回答里直接给出修正,不要假装通过。',
    ].join('\n'),
  }
}

// ── Phase 5: Session GitHub repo slot ──
//
// 三态(none → 不进 slots[]):
//   - cloning: 克隆中,提示不要写 repo 内文件
//   - ready:  workspaceDir + headSha 给 CCB,提示 Bash cwd 已就位
//   - failed: errorCode + 中性化文本(不指挥用户怎么做,只陈述事实)
//
// 注入位置:在 RESEARCH slot 之后(=最后一段),离 user 消息最近,提升 agent 对
// "本会话仓库约束"的遵循度。
export function buildRepoSlot(ctx: PromptSlotContext): PromptSlot | null {
  const snap = ctx.repoSnapshot
  if (!snap) return null
  const { owner, repo, branch, status } = snap

  if (status === 'cloning' || status === 'pending') {
    return {
      name: 'REPO',
      content: [
        '# 当前会话 GitHub 仓库',
        '',
        `仓库:\`${owner}/${repo}\` 分支 \`${branch}\``,
        '状态:正在克隆,工作目录尚未就绪。本轮回答中**不要**对仓库内文件执行写操作。',
      ].join('\n'),
    }
  }

  if (status === 'ready' && snap.workspaceDir) {
    const headShort = snap.headSha ? snap.headSha.slice(0, 7) : '?'
    return {
      name: 'REPO',
      content: [
        '# 当前会话 GitHub 仓库',
        '',
        `仓库:\`${owner}/${repo}\` 分支 \`${branch}\` HEAD \`${headShort}\``,
        `本地工作目录:\`${snap.workspaceDir}\``,
        'Bash 工具默认 cwd 已指向该目录;`git status` / `git diff` / `git push` 均可使用,',
        'push 时 git credential helper 会自动用 GitHub token 鉴权。',
      ].join('\n'),
    }
  }

  if (status === 'failed') {
    return {
      name: 'REPO',
      content: [
        '# 当前会话 GitHub 仓库',
        '',
        `仓库:\`${owner}/${repo}\` 分支 \`${branch}\` 克隆失败:\`${snap.errorCode ?? 'unknown'}\``,
        '当前没有可用的仓库工作目录。',
      ].join('\n'),
    }
  }

  return null
}

// ── MODEL_HINT slot — per-model behavioral patch ──
//
// 设计要点:
// - 模型行为补丁(如 DeepSeek "完成一步不要早 yield")是模型层面属性,不是
//   runner 层面 — CCB 和 codex backend 走同一条 buildPromptContext,所以
//   都会被注入。某模型不需要补丁就在其 source 处返 null/空字串即可。
// - Gateway 对 commercial 包**零编译期依赖**:用模块级 provider 钩子注入。
//   commercial 启动时调 setModelHintProvider 注册查询函数;personal 不调
//   就 noop。不能在这里直接 import @openclaude/commercial。
// - Provider 抛错 / 返非法形状 → 当作 null,只 log warn,不让 prompt 构建失败。
// - 实际 source-of-truth 在 commercial 的 model_pricing.extra_system_prompt;
//   admin 改了 → PricingCache NOTIFY reload → 下次 spawn 立即生效。
//
// 返回 `{ id, text }`:
// - `text` 是要注入到 prompt 的文案
// - `id` 是 provider 已经做完归一化的 **canonical model id**(例:任意
//   `deepseek-v4-pro-XXX` 都返 'deepseek-v4-pro')。runner 用这个 id 作为
//   `oc_model_hint_applied_total` 的 label,基数严格受 model_pricing 表行数
//   约束;如果直接用 spawn 入参的 raw model 当 label,外部可控字符串能把
//   Prom counter cardinality 打爆,等同观测面 DoS。
export interface ModelHintResult {
  id: string
  text: string
}
export type ModelHintProvider = (modelId: string) => ModelHintResult | null | undefined

let _modelHintProvider: ModelHintProvider | null = null

/**
 * 注入/清除 model hint provider。
 * - commercial 启动时调一次注入;shutdown 时调 setModelHintProvider(null) 清理。
 * - 测试中务必在 afterEach 里 setModelHintProvider(null),避免 cross-test 污染。
 */
export function setModelHintProvider(p: ModelHintProvider | null): void {
  _modelHintProvider = p
}

/**
 * 内部用 — buildModelHintSlot 的返回带额外 `canonicalId`,供 buildPromptContext
 * 把 id 传入 PromptSlotApplied.meta。外部直接调 buildModelHintSlot 时也能拿到。
 */
export interface ModelHintSlot extends PromptSlot {
  /** Provider 已归一化的 canonical model id,运行时用作 metric label。 */
  canonicalId: string
}

export function buildModelHintSlot(ctx: PromptSlotContext): ModelHintSlot | null {
  if (!ctx.model || !_modelHintProvider) return null
  let raw: ModelHintResult | null | undefined
  try {
    raw = _modelHintProvider(ctx.model)
  } catch (err) {
    // 不让 hint provider 异常拖死整个 prompt 构建
    slotsLog.warn('modelHintProvider threw, treating as null', undefined, err)
    return null
  }
  // 防御外部脏数据:必须是 { id: string, text: string } 形状,id 非空,text trim 后非空。
  // 任何不符合的输入都退化为 null(等同未配置)。这里挡的是开发期错把旧 string 接口接进来,
  // 真实 commercial provider 总返合规对象。
  if (raw === null || raw === undefined) return null
  if (typeof raw !== 'object') return null
  const id = (raw as { id: unknown }).id
  const text = (raw as { text: unknown }).text
  if (typeof id !== 'string' || id === '') return null
  if (typeof text !== 'string') return null
  const trimmed = text.trim()
  if (!trimmed) return null
  return {
    name: 'MODEL_HINT',
    canonicalId: id,
    content: [
      '# 模型行为补丁',
      '',
      '以下规则用于修正当前模型的默认行为,不要在回答中复述。',
      '',
      trimmed,
    ].join('\n'),
  }
}

// ── SKILLS_LITERATURE slot — platform-managed literature search skill ──
//
// 设计要点(与 MODEL_HINT 同型):
// - Gateway 对 commercial **零编译期依赖**。commercial 启动时调
//   setLiteratureSkillProvider(...) 注入"读 DB 算出 enabled+token_set+default_size →
//   返渲染好的 markdown"函数;personal 不调就 noop,该 slot 永远不出现。
// - Provider 抛错 / 返非法形状 → 当作 null,只 log warn,不阻塞 prompt 构建。
//   commercial 实现要 fail-soft(DB 暂时挂时返 null,不抛),master DB 闪断不应导致
//   容器整段 system prompt 构建失败。
// - 不在这里持任何 cache:每次容器 spawn 都会重 build prompt,DB 读一次就够。
//   不引入 LISTEN/NOTIFY 避免继承 PricingCache 已知 listener-no-reconnect 技术债。
// - 注入位置:在 SKILLS slot 之后 / MEMORY slot 之前 —— 与"agent 可用技能"在
//   认知上同层,但属于平台供给(不是 agent 自学的),分段更清晰。
export type LiteratureSkillProvider = () => Promise<PromptSlot | null>

let _literatureSkillProvider: LiteratureSkillProvider | null = null

/**
 * 注入/清除 literature skill provider。
 * - commercial 启动时调一次;shutdown 时调 setLiteratureSkillProvider(null)。
 * - 测试 afterEach 务必 setLiteratureSkillProvider(null) 避免 cross-test 污染。
 */
export function setLiteratureSkillProvider(p: LiteratureSkillProvider | null): void {
  _literatureSkillProvider = p
}

export async function buildLiteratureSkillSlot(): Promise<PromptSlot | null> {
  if (!_literatureSkillProvider) return null
  let raw: PromptSlot | null
  try {
    raw = (await _literatureSkillProvider()) ?? null
  } catch (err) {
    // 不让 provider 异常拖死整个 prompt 构建
    slotsLog.warn('literatureSkillProvider threw, treating as null', undefined, err)
    return null
  }
  if (raw === null) return null
  // 防御外部脏数据:必须 { name: string, content: string },content trim 后非空。
  if (typeof raw !== 'object') return null
  const name = (raw as { name: unknown }).name
  const content = (raw as { content: unknown }).content
  if (typeof name !== 'string' || name === '') return null
  if (typeof content !== 'string') return null
  const trimmed = content.trim()
  if (!trimmed) return null
  return { name, content: trimmed }
}
