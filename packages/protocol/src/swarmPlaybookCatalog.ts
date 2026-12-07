/**
 * Single-source-of-truth catalog for canonical Swarm Playbooks unified with Expert Teams (OCV5-1098).
 *
 * Consumers:
 *   - `@openclaude/protocol` (`expertTeam.ts` allowlist validation)
 *   - `@openclaude/gateway` (`swarmCommand.ts`, `swarmPlaybookExpand.ts`, `teamMode.ts`)
 *   - `@openclaude/web-react` (`wave4Api.ts`, `expertCatalog.ts`, `SwarmPlaybookPopover.tsx`, `ExpertTeamsGrid.tsx`)
 *
 * Node-free by contract (re-exported by both `@openclaude/protocol` and `@openclaude/protocol/browser`).
 */

export const SWARM_PLAYBOOK_IDS = [
  'parallel-impl-verify',
  'multi-source-lit-verify',
  'arch-deep-audit',
  'multi-option-review',
  'research-write-review-revise',
  'research-controlled-exp-loop',
  'scientific-deep-audit',
  'product-discovery-prd',
] as const

export type SwarmPlaybookId = (typeof SWARM_PLAYBOOK_IDS)[number]

export const SWARM_PLAYBOOK_ID_SET: ReadonlySet<string> = new Set<string>(SWARM_PLAYBOOK_IDS)

export function isSwarmPlaybookId(raw: unknown): raw is SwarmPlaybookId {
  return typeof raw === 'string' && SWARM_PLAYBOOK_ID_SET.has(raw)
}

export const SWARM_PLAYBOOK_CATEGORIES = ['engineering', 'research', 'decision', 'product'] as const

export type SwarmPlaybookCategory = (typeof SWARM_PLAYBOOK_CATEGORIES)[number]

export const EXPERT_TEAM_EXECUTION_MODES = ['swarm_playbook', 'council', 'team_crew'] as const

export type ExpertTeamExecutionMode = (typeof EXPERT_TEAM_EXECUTION_MODES)[number]

export function isExpertTeamExecutionMode(raw: unknown): raw is ExpertTeamExecutionMode {
  return raw === 'swarm_playbook' || raw === 'council' || raw === 'team_crew'
}

export interface SwarmPlaybookCatalogEntry {
  readonly id: SwarmPlaybookId
  readonly title: string
  readonly aliases: readonly string[]
  readonly category: SwarmPlaybookCategory
  readonly categoryLabel: string
  readonly executionMode: 'swarm_playbook' | 'council'
  readonly summary: string
  readonly roles: readonly string[]
  readonly readOnlyRoles: readonly string[]
  readonly allWorkersReadOnly: boolean
  readonly coordinatorReadOnly: boolean
  readonly defaultTaskHint: string
  readonly guardrailSummary: string
  readonly guardrailBadges: readonly string[]
  readonly expertTeamId: string
}

export const SWARM_PLAYBOOK_CATALOG: readonly SwarmPlaybookCatalogEntry[] = Object.freeze([
  {
    id: 'parallel-impl-verify',
    title: '并行实现+验收',
    aliases: ['并行实现', 'impl-verify', 'parallel-impl', '并行开发验收'],
    category: 'engineering',
    categoryLabel: '工程交付',
    executionMode: 'swarm_playbook',
    summary:
      '按零冲突文件所有权并行拆解实现切片，P2P 直接交接验收与预整合闭环，避免协调者单点阻塞。',
    roles: ['coordinator', 'worker-a', 'worker-b', 'verifier'],
    readOnlyRoles: ['verifier'],
    allWorkersReadOnly: false,
    coordinatorReadOnly: false,
    defaultTaskHint: '请填写要并行开发的功能需求、目标模块与验收标准',
    guardrailSummary: '严格文件所有权隔离，P2P 直交 @verifier（勿 CC @coordinator），引前文写 #seq',
    guardrailBadges: ['独立 Worktree', '只读验收员'],
    expertTeamId: 'team-engineering',
  },
  {
    id: 'multi-source-lit-verify',
    title: '多源文献深研+核验',
    aliases: ['文献深研', 'lit-verify', 'research-lit', '多源文献核验'],
    category: 'research',
    categoryLabel: '科研综述',
    executionMode: 'swarm_playbook',
    summary: '多库并行检索去重、原文 Span 逐字证据抽取与 fail-closed 引用防幻觉核验。',
    roles: ['coordinator', 'lit-scout', 'evidence-analyst', 'fact-verifier'],
    readOnlyRoles: ['lit-scout', 'evidence-analyst', 'fact-verifier'],
    allWorkersReadOnly: true,
    coordinatorReadOnly: false,
    defaultTaskHint: '请填写研究主题、时间范围与核心对比问题',
    guardrailSummary: '遵循 quote-first 红线，未验证标识符或撤稿文献必须显式标出',
    guardrailBadges: ['硬件只读守卫', '引用接地'],
    expertTeamId: 'team-research',
  },
  {
    id: 'arch-deep-audit',
    title: '架构深度体检',
    aliases: ['架构体检', 'arch-audit', 'deep-audit', '架构审查'],
    category: 'engineering',
    categoryLabel: '架构审计',
    executionMode: 'swarm_playbook',
    summary: '全员只读三线并行审计：模块边界与债、鉴权安全与越界、性能热路径与泄漏。',
    roles: ['coordinator', 'boundary-auditor', 'security-auditor', 'perf-auditor'],
    readOnlyRoles: ['boundary-auditor', 'security-auditor', 'perf-auditor'],
    allWorkersReadOnly: true,
    coordinatorReadOnly: true,
    defaultTaskHint: '请填写要体检的子系统路径、关注风险与基线分支',
    guardrailSummary: '全员严格只读，每条 P0/P1/P2 发现必须附具体文件路径与行号',
    guardrailBadges: ['全员硬件只读', '行号举证'],
    expertTeamId: 'team-review',
  },
  {
    id: 'multi-option-review',
    title: '多方案对抗与圆桌评审',
    aliases: ['方案评审', '多方案评审', 'option-review', 'rfc-review', '架构选型', 'council', '圆桌评审'],
    category: 'decision',
    categoryLabel: '圆桌决策',
    executionMode: 'council',
    summary:
      '稳健渐进派、架构重构派与红队反方独立盲答对抗，结合跨家族五段分歧对比产出量化决策矩阵与回滚预案。',
    roles: ['coordinator', 'proposer-conservative', 'proposer-radical', 'devil-advocate'],
    readOnlyRoles: ['proposer-conservative', 'proposer-radical', 'devil-advocate'],
    allWorkersReadOnly: true,
    coordinatorReadOnly: true,
    defaultTaskHint: '请填写待决策的技术/产品问题、核心约束与评估维度',
    guardrailSummary: '双提案独立盲答防锚定，跨家族五段对比分歧，最终结论须附明确回滚路径',
    guardrailBadges: ['全员硬件只读', '跨家族五段对比', '强制回滚预案'],
    expertTeamId: 'team-council-review',
  },
  {
    id: 'research-write-review-revise',
    title: '论文写作+盲审+批判修订',
    aliases: ['写审修', 'write-review-revise', '论文盲审修订', '科研双版修订'],
    category: 'research',
    categoryLabel: '科研写作',
    executionMode: 'swarm_playbook',
    summary:
      '跨强模型写稿、独立盲审与批判修订闭环，输出干净版 + Word 标黄 Diff 双版与去 AI 味报告。',
    roles: ['coordinator', 'author-writer', 'blind-reviewer', 'revision-editor'],
    readOnlyRoles: ['blind-reviewer'],
    allWorkersReadOnly: false,
    coordinatorReadOnly: false,
    defaultTaskHint: '请填写论文题目/草稿路径、目标期刊引用规范与修订重点',
    guardrailSummary: '盲审员严格只读，终稿必过 oc-cite A/B 分级、oc-docx diff 双版与 oc-stylecheck',
    guardrailBadges: ['只读盲审', '裁决账本防翻案'],
    expertTeamId: 'team-paper-revise',
  },
  {
    id: 'research-controlled-exp-loop',
    title: '受控实验循环（防刷分）',
    aliases: ['受控实验', 'controlled-exp', 'exp-loop', '防刷分实验循环'],
    category: 'research',
    categoryLabel: '受控实验',
    executionMode: 'swarm_playbook',
    summary: '锁评测脚本与测试集防 Reward Hacking，按单变量假设、复现验证与消融分析闭环迭代。',
    roles: ['coordinator', 'exp-engineer', 'eval-guardian', 'ablation-analyst'],
    readOnlyRoles: ['eval-guardian', 'ablation-analyst'],
    allWorkersReadOnly: false,
    coordinatorReadOnly: false,
    defaultTaskHint: '请填写实验目标、锁定评测脚本路径、基线指标与核心假设',
    guardrailSummary: '严禁改动锁定评测与测试集，每轮单变量改动须经独立守护员复现核验',
    guardrailBadges: ['防刷分锁集', '只读守护员'],
    expertTeamId: 'team-controlled-exp',
  },
  {
    id: 'scientific-deep-audit',
    title: '科研深度审计（四层正交+反例法庭）',
    aliases: ['零硬伤深审', '物理硬伤审查', 'scientific-deep-audit', 'paper-deep-audit', '科研深审'],
    category: 'research',
    categoryLabel: '科研深审',
    executionMode: 'swarm_playbook',
    summary:
      '净室确定性验证、物理/公式代码/影响面正交切片、跨家族强模盲审与机器反例法庭闭环。',
    roles: [
      'coordinator',
      'cleanroom-verifier',
      'physics-slice-auditor',
      'math-code-parity-auditor',
      'impact-regression-guard',
    ],
    readOnlyRoles: [
      'cleanroom-verifier',
      'physics-slice-auditor',
      'math-code-parity-auditor',
      'impact-regression-guard',
    ],
    allWorkersReadOnly: true,
    coordinatorReadOnly: false,
    defaultTaskHint: '请填写待深审论文/代码路径、核心公式范围与放行基线',
    guardrailSummary:
      '全体审计员严格只读，零反例不立项，必过跨家族盲审与 oc-review --scientific-gate',
    guardrailBadges: ['硬件只读守卫', '跨家族盲审', '反例法庭'],
    expertTeamId: 'team-scientific-audit',
  },
  {
    id: 'product-discovery-prd',
    title: '新产品调研与 PRD 策划',
    aliases: ['产品调研', 'product-discovery', 'prd-discovery', '需求策划', '竞品PRD'],
    category: 'product',
    categoryLabel: '产品策划',
    executionMode: 'swarm_playbook',
    summary:
      '竞品侦察与用户痛点取证、技术与商业可行性评估、产品经理收敛输出结构化 PRD、竞品矩阵与分期路线图。',
    roles: ['coordinator', 'market-scout', 'feasibility-analyst', 'prd-architect'],
    readOnlyRoles: ['market-scout', 'feasibility-analyst'],
    allWorkersReadOnly: false,
    coordinatorReadOnly: false,
    defaultTaskHint: '请填写产品方向、目标用户群体、核心假设与参考竞品',
    guardrailSummary: '竞品与市场数据必须标注来源与时间，禁止臆造指标；侦察与评估角色严格只读',
    guardrailBadges: ['只读侦察评估', '来源可溯源'],
    expertTeamId: 'team-product-discovery',
  },
])

export function getSwarmPlaybookCatalogEntry(
  idOrAlias: string,
): SwarmPlaybookCatalogEntry | undefined {
  const key = idOrAlias.trim().toLowerCase()
  if (!key) return undefined
  for (const item of SWARM_PLAYBOOK_CATALOG) {
    if (item.id === key || item.title.toLowerCase() === key) return item
    if (item.aliases.some((alias) => alias.toLowerCase() === key)) return item
  }
  return undefined
}
