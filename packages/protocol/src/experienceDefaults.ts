// Browser-safe, code-bound budgets. This module does not read settings or infer
// what a running container loaded. Keep client and gateway scopes distinct.
type ExperienceDefault = {
  readonly id: string
  readonly label: string
  readonly group: '上下文' | '附件与预览' | '输入与草稿' | '工具与检索' | '项目资产'
  readonly unit: 'B' | 'ms' | '字符' | '页' | '行' | '列' | '张' | '格' | '件' | '条'
  readonly value: number
  readonly scope: 'gateway' | 'web' | 'tool' | 'shared'
  readonly description: string
}

// The chat client needs just this scalar; do not bundle the admin catalogue in its hot path.
export const COMPOSER_DRAFT_BYTES = 20 * 1024

export const EXPERIENCE_DEFAULTS = {
  promptTotalBytes: {
    id: 'prompt.total_bytes', label: '提示词总目标', group: '上下文',
    unit: 'B', value: 80 * 1024, scope: 'gateway',
    description: '按 UTF-8 计算。组装时可压缩索引等内容，受保护规则可能使结果超过目标，不是模型窗口。',
  },
  soulSoftBytes: {
    id: 'prompt.soul_soft_bytes', label: '人格定义提醒阈值', group: '上下文',
    unit: 'B', value: 8 * 1024, scope: 'gateway',
    description: '超出时记录提示，不在此处截断。',
  },
  soulBytes: {
    id: 'prompt.soul_bytes', label: '人格定义注入', group: '上下文',
    unit: 'B', value: 16 * 1024, scope: 'gateway',
    description: '超出时保留首尾和原文路径，不改写源文件。',
  },
  coreMemoryBytes: {
    id: 'prompt.core_memory_bytes', label: '个人记忆索引', group: '上下文',
    unit: 'B', value: 16 * 1024, scope: 'gateway',
    description: '普通及项目会话的个人记忆索引预算；不等于可存储的记忆总量。',
  },
  coreMemoryLines: {
    id: 'prompt.core_memory_lines', label: '个人记忆索引行数', group: '上下文',
    unit: '行', value: 150, scope: 'gateway',
    description: '索引还受字节预算和提示词总目标影响。',
  },
  projectMemoryBytes: {
    id: 'prompt.project_memory_bytes', label: '项目记忆索引', group: '上下文',
    unit: 'B', value: 24 * 1024, scope: 'gateway',
    description: '非协作子会话的项目索引预算，未列出的条目仍可按需检索。',
  },
  swarmCoreMemoryBytes: {
    id: 'prompt.swarm_core_memory_bytes', label: '协作子会话 · 个人记忆', group: '上下文',
    unit: 'B', value: 8 * 1024, scope: 'gateway',
    description: '仅适用于 Swarm 工作会话，不改变主会话的个人记忆预算。',
  },
  swarmProjectMemoryBytes: {
    id: 'prompt.swarm_project_memory_bytes', label: '协作子会话 · 项目记忆', group: '上下文',
    unit: 'B', value: 8 * 1024, scope: 'gateway',
    description: '仅适用于 Swarm 工作会话，不改变主会话的项目记忆预算。',
  },
  projectStateBytes: {
    id: 'prompt.project_state_bytes', label: '项目状态摘要', group: '上下文',
    unit: 'B', value: 4 * 1024, scope: 'gateway',
    description: '组装项目记忆时为项目当前状态分配的默认摘要预算。',
  },
  skillsSlotBytes: {
    id: 'prompt.skills_slot_bytes', label: '技能目录注入', group: '上下文',
    unit: 'B', value: 24 * 1024, scope: 'gateway',
    description: '展开技能目录时使用，按需检索的简化提示另计。',
  },
  skillDescriptionChars: {
    id: 'prompt.skill_description_chars', label: '单条技能说明', group: '上下文',
    unit: '字符', value: 320, scope: 'gateway',
    description: '技能目录里的说明按 UTF-16 代码单元截取，不是技能正文长度。',
  },
  projectAssetsChars: {
    id: 'prompt.project_assets_chars', label: '项目资产索引', group: '项目资产',
    unit: '字符', value: 2_000, scope: 'gateway',
    description: '项目文件索引的基础提示预算，不是文件数或容量限制。',
  },
  projectAssetsAdaptiveChars: {
    id: 'prompt.project_assets_adaptive_chars', label: '项目资产自适应摘录', group: '项目资产',
    unit: '字符', value: 8_000, scope: 'gateway',
    description: '启用项目检索时优先放置置顶文件摘录，不足时退回索引。',
  },
  projectAssetTurnItems: {
    id: 'project.asset_turn_items', label: '单轮自动归集候选', group: '项目资产',
    unit: '件', value: 5, scope: 'gateway',
    description: '按路径收集候选后再验证文件；实际登记数量可能更少。',
  },
  composerDraftBytes: {
    id: 'composer.draft_bytes', label: '浏览器草稿保存', group: '输入与草稿',
    unit: 'B', value: COMPOSER_DRAFT_BYTES, scope: 'web',
    description: '按 UTF-8 计算。超大草稿只在当前页内存中，刷新无法恢复；浏览器存储配额另计。',
  },
  documentChars: {
    id: 'document.parsed_chars', label: '单个文档预解析文本', group: '附件与预览',
    unit: '字符', value: 200_000, scope: 'gateway',
    description: 'DOCX、PDF 和纯文本的解析结果按 UTF-16 代码单元截取，整轮注入另有预算。',
  },
  pdfPages: {
    id: 'document.pdf_pages', label: 'PDF 自动解析页数', group: '附件与预览',
    unit: '页', value: 60, scope: 'gateway',
    description: '只自动提取文件开头的页面，后续页需另读原件。',
  },
  pdfTimeoutMs: {
    id: 'document.pdf_timeout_ms', label: 'PDF 文本提取等待', group: '附件与预览',
    unit: 'ms', value: 30_000, scope: 'gateway',
    description: '单文件文本提取等待时限，不含上传；超时后回退到原文件路径。',
  },
  docxTimeoutMs: {
    id: 'document.docx_timeout_ms', label: 'DOCX 文本提取等待', group: '附件与预览',
    unit: 'ms', value: 30_000, scope: 'gateway',
    description: '单文件文本提取等待时限，不含上传；超时后回退到原文件路径。',
  },
  xlsxRows: {
    id: 'gateway.office_preview.max_xlsx_rows_per_sheet', label: '单张表预览行数', group: '附件与预览',
    unit: '行', value: 500, scope: 'gateway',
    description: '每张表可请求的最大行数，还受工作簿总格数限制。',
  },
  xlsxCols: {
    id: 'gateway.office_preview.max_xlsx_cols_per_sheet', label: '单张表预览列数', group: '附件与预览',
    unit: '列', value: 100, scope: 'gateway',
    description: '超出的列不在预览中展示，原始文件不受影响。',
  },
  xlsxSheets: {
    id: 'gateway.office_preview.max_xlsx_sheets', label: '工作簿预览表数', group: '附件与预览',
    unit: '张', value: 32, scope: 'gateway',
    description: '按工作簿顺序选取开头的工作表，不代表原始表数。',
  },
  xlsxCells: {
    id: 'gateway.office_preview.max_xlsx_total_cells', label: '工作簿预览总格数', group: '附件与预览',
    unit: '格', value: 50_000, scope: 'gateway',
    description: '所有工作表共享的渲染预算，避免大表耗尽预览内存。',
  },
  grepDefault: {
    id: 'tools.grep.default', label: '内容搜索默认条数', group: '工具与检索',
    unit: '条', value: 80, scope: 'shared',
    description: 'oc_grep 默认参数。底层按文件限制匹配行，独立执行还会裁剪总输出。',
  },
  grepMax: {
    id: 'tools.grep.max', label: '内容搜索参数上限', group: '工具与检索',
    unit: '条', value: 200, scope: 'shared',
    description: 'oc_grep 可申请的最大匹配参数，不代表每次搜索实际返回条数。',
  },
  grepLineChars: {
    id: 'tools.grep.line_chars', label: '内容搜索单行长度', group: '工具与检索',
    unit: '字符', value: 2_000, scope: 'tool',
    description: 'oc_grep 独立执行路径的单行正文预算，不含省略标记。',
  },
  globDefault: {
    id: 'tools.glob.default', label: '文件名搜索默认条数', group: '工具与检索',
    unit: '条', value: 200, scope: 'shared',
    description: 'oc_glob 在未指定数量时使用的结果条数。',
  },
  globMax: {
    id: 'tools.glob.max', label: '文件名搜索参数上限', group: '工具与检索',
    unit: '条', value: 500, scope: 'shared',
    description: 'oc_glob 可申请的最多文件数，结果还受传输字节限制。',
  },
} as const satisfies Record<string, ExperienceDefault>
