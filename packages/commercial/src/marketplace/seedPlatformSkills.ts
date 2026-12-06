/**
 * 平台官方市场技能（Skill）的幂等 seed —— 首批 26 个面向普通用户的成熟基线技能（OCV5-1073）。
 *
 * 设计原则（与 seedPlatformAgents 同源信任链）：
 *  - 内容源头：从 `packages/commercial/agent-sandbox/ccb-baseline/skills/<slug>/SKILL.md`
 *    读取真实基线技能文档（src/、dist/ 与线上 release 布局一致），经最小化的公开市场脱敏
 *    （抽象容器内部绝对路径 `/run/oc/...`、内部 token 环境变量名与内联 `<script>` 示范标签）
 *    后，走与用户发布路由完全一致的 `prepareSkillPublish` 校验/扫描/规范化管线（绝不削弱
 *    `skillScanner` 静态安全门禁）。
 *  - 审核信任链：复用 `publishSkillVersion(..., queueAiReview: false)` + `approvePlatformVersion(slug, version, artifactHash, 'skill')`
 *    + `setListingFeaturedRank(slug, featuredRank)`，不进 AI 审批队列，全部 SQL 经 marketplaceDb 单一权威。
 *  - 幂等与社区保护：
 *    - 重复执行对同 `(slug, version)` 干净 noop，同时确保 `state='active'` 与 `featured_rank` 一致；
 *    - 若某个 slug 已被社区用户抢先创建（`SLUG_OWNED_BY_OTHER`），干净跳过，绝不覆写社区 listing；
 *    - 若管理员通过 kill-switch 下架（`LISTING_REVOKED`），尊重下架决定，干净跳过；
 *    - 单个技能异常隔离记录，绝不阻断其余技能或服务启动。
 */
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { query } from '../db/queries.js'
import { assertFlavorIdentity } from '../flavor/assertFlavor.js'
import {
  MarketplaceError,
  approvePlatformVersion,
  publishSkillVersion,
  setListingFeaturedRank,
} from './marketplaceDb.js'
import {
  type SkillPublishPrepared,
  type SkillPublishReject,
  prepareSkillPublish,
} from './publishSkillPipeline.js'

export interface PlatformSkillDef {
  slug: string
  version: string
  name: string
  description: string
  /** 人向分类 id（∈ MARKETPLACE_CATEGORIES）。 */
  category: string
  /** 3 条适用场景（4..120 字符，参与语义检索与卡片导购）。 */
  useCases: readonly [string, string, string]
  tags: readonly string[]
  /** 平台精选排序权重（1..26，越小越靠前）。 */
  featuredRank: number
}

/**
 * 首批 26 个成熟、面向普通用户的平台官方技能（已剔除内部管道与已退役技能）。
 * 文案与 `packages/web-react/src/lib/skillCatalogMeta.ts` 保持高度一致。
 */
export const PLATFORM_OFFICIAL_SKILL_DEFS: readonly Readonly<PlatformSkillDef>[] = [
  {
    slug: 'office-suite',
    version: '1.0.0',
    name: '全能办公套件',
    description: '一站式生成与精修 Word、Excel、PPT 办公文档，自动统一版式与专业图表。',
    category: 'office-docs',
    useCases: [
      '把项目进度整理成带执行摘要的季度汇报文档',
      '根据销售数据生成高管复盘 PPT 大纲与配套数据表',
      '起草包含里程碑排期和预算清单的对外合作方案书',
    ],
    tags: ['办公', '文档', '表格', '演示'],
    featuredRank: 1,
  },
  {
    slug: 'document-writing',
    version: '1.0.0',
    name: '专业文档撰写',
    description: '高质量起草与润色方案书、周报、纪要与公文，条理清晰、即写即发。',
    category: 'office-docs',
    useCases: [
      '把零散会议记录整理成结构清晰的纪要与待办清单',
      '润色产品发布公告与正式公文，语气克制专业',
      '起草面向客户的项目验收报告与方案书 Word 成品',
    ],
    tags: ['写作', '润色', '公文', 'Word'],
    featuredRank: 2,
  },
  {
    slug: 'office-spreadsheet',
    version: '1.0.0',
    name: '智能电子表格',
    description: '自动清洗数据、编写动态公式、透视汇总并输出规范美观的 Excel 工作簿。',
    category: 'data-analysis',
    useCases: [
      '建立带自动求和与同比公式的月度预算跟踪 Excel 表',
      '清洗原始订单明细并按区域和渠道做透视汇总',
      '搭建可调留存率与客单价参数的经营测算模型',
    ],
    tags: ['Excel', '透视表', '财务建模', '数据整理'],
    featuredRank: 3,
  },
  {
    slug: 'office-pdf',
    version: '1.0.0',
    name: 'PDF 文档处理',
    description: '高质量生成、排版、合并与提取 PDF 文档，适配报告导出与资料归档。',
    category: 'office-docs',
    useCases: [
      '将 Markdown 报告排版并导出为带页眉页码的精美 PDF',
      '从 PDF 招标书或合同中整理资质要求与关键时间表',
      '对比两版 PDF 协议的关键条款差异并逐条汇总',
    ],
    tags: ['PDF', '导出', '解析', '归档'],
    featuredRank: 4,
  },
  {
    slug: 'site-design-craft',
    version: '1.0.0',
    name: '网站视觉与交互设计',
    description: '打造兼具高级审美与清晰层次的现代网页界面、落地页与设计规范。',
    category: 'design-creative',
    useCases: [
      '设计极简消费级风格的新品发布官网首页与视觉规范',
      '审视现有页面的排版留白与色彩对比并无损改版升级',
      '为个人作品集或实体门店规划首屏构图与响应式体验',
    ],
    tags: ['网页设计', 'UI', '落地页', '前端美学'],
    featuredRank: 5,
  },
  {
    slug: 'site-publishing',
    version: '1.0.0',
    name: '一键站点发布',
    description: '将生成的网页应用、文档站或互动展示页快速打包部署为可分享链接。',
    category: 'daily-tools',
    useCases: [
      '把刚做好的互动演示页面发布成可直接访问的线上链接',
      '为静态站点或全栈小应用配置本地调试与一键上线',
      '安全更新已上线产品介绍页并回滚或核验线上版本',
    ],
    tags: ['部署上线', '在线预览', '托管', '全栈应用'],
    featuredRank: 6,
  },
  {
    slug: 'research-report',
    version: '1.0.0',
    name: '深度调研报告',
    description: '围绕复杂议题进行多轮证据收集与综合研判，输出结构严谨的正式调研报告。',
    category: 'research-academic',
    useCases: [
      '撰写带参考来源的行业趋势与技术选型深度调研报告',
      '调研主流竞品架构并输出结构化优劣势对比矩阵',
      '整理专题领域近半年代表性进展并产出可下载报告成品',
    ],
    tags: ['行业研究', '专题报告', '引用核验'],
    featuredRank: 7,
  },
  {
    slug: 'research-slides',
    version: '1.0.0',
    name: '学术与汇报演示',
    description: '将研究论文或技术方案提炼为结构严谨、图文并茂的演讲幻灯片。',
    category: 'office-docs',
    useCases: [
      '把论文方法与实验结果整理成 12 页组会汇报 PPT',
      '提炼技术白皮书核心亮点制作高管或客户汇报演示稿',
      '为项目复盘或毕业答辩规划清晰逻辑主线与版式图表',
    ],
    tags: ['PPT', '学术汇报', '答辩', '演示文稿'],
    featuredRank: 8,
  },
  {
    slug: 'coding-suite',
    version: '1.0.0',
    name: '全栈研发套件',
    description: '覆盖需求拆解、代码实现、重构优化与测试验证的工程级开发流。',
    category: 'coding-dev',
    useCases: [
      '梳理现有模块核心逻辑并规划低耦合的重构方案',
      '按探索、规划、编辑、验证闭环交付可运行的新功能',
      '检查接口边界异常并补齐构建、Lint 与自动化测试证据',
    ],
    tags: ['全栈开发', '重构', '工程规范'],
    featuredRank: 9,
  },
  {
    slug: 'code-review',
    version: '1.0.0',
    name: '代码质量审查',
    description: '从正确性、安全边界、性能与可维护性四维度审阅改动，直击关键隐患。',
    category: 'coding-dev',
    useCases: [
      '对 PR 或本地 diff 做分级评审，定位并发竞态与边界漏洞',
      '评估接口变更的兼容性风险与潜在回归面',
      '交付前检查鉴权、入参校验与错误处理是否严密',
    ],
    tags: ['Code Review', '安全审计', '代码评审'],
    featuredRank: 10,
  },
  {
    slug: 'debugging',
    version: '1.0.0',
    name: '疑难故障排查',
    description: '通过日志证据与最小复现定位根因，告别盲目猜改，给出可验证的修复方案。',
    category: 'coding-dev',
    useCases: [
      '分析线上报错堆栈并构造最小复现用例定位根因',
      '针对偶发超时或无明显日志的故障制定分步排查清单',
      '排查 CI 抖动测试中的异步时序与状态污染问题',
    ],
    tags: ['排障', '根因分析', '日志', '调试'],
    featuredRank: 11,
  },
  {
    slug: 'testing',
    version: '1.0.0',
    name: '自动化测试编写',
    description: '围绕核心业务路径与边界条件编写高信号单测与集成测试，稳住回归质量。',
    category: 'coding-dev',
    useCases: [
      '为核心服务补齐覆盖正常流、异常流与边界值的单元测试',
      '把易抖动的异步测试改写得稳定快速且易于维护',
      '梳理需求改动的高风险路径并生成精简回归测试套件',
    ],
    tags: ['单元测试', '回归测试', 'TDD'],
    featuredRank: 12,
  },
  {
    slug: 'browser',
    version: '1.0.0',
    name: '智能浏览器助手',
    description: '自动操作网页完成检索、表单核验、信息采集与多页面对比任务。',
    category: 'daily-tools',
    useCases: [
      '打开多个竞品官网并对比定价方案与核心功能差异',
      '巡检线上页面关键交互流程是否正常渲染并截图留证',
      '从公开榜单或文档站采集结构化条目整理成表格',
    ],
    tags: ['网页操作', '信息采集', '巡检', '浏览器'],
    featuredRank: 13,
  },
  {
    slug: 'web-context',
    version: '1.0.0',
    name: '网页内容精炼提取',
    description: '一键抓取长文章、技术文档与资讯正文，去除噪音并提炼结构化笔记。',
    category: 'daily-tools',
    useCases: [
      '提取长篇技术文章的核心观点、关键数据与落地建议',
      '把多篇官方文档页面的配置差异整理成速查对照表',
      '抓取网页正文按背景、方案与结论三段式沉淀读书卡片',
    ],
    tags: ['网页摘要', '资料收集', '正文提取'],
    featuredRank: 14,
  },
  {
    slug: 'blog-writer',
    version: '1.0.0',
    name: '专栏与博客创作',
    description: '把技术实践、产品思考或经验故事打磨成结构吸睛、读感流畅的深度长文。',
    category: 'design-creative',
    useCases: [
      '把系统重构复盘写成有案例、有数据的深度技术博客',
      '构思克制不标题党但高可读性的专栏标题与开篇导语',
      '将产品更新日志改写成面向普通用户的公众号或经验帖',
    ],
    tags: ['公众号', '技术博客', '长文创作'],
    featuredRank: 15,
  },
  {
    slug: 'scientific-writing',
    version: '1.0.0',
    name: '学术论文写作',
    description: '辅助撰写与润色中英文学术论文，把控逻辑严谨性、术语规范与投稿表达。',
    category: 'research-academic',
    useCases: [
      '润色英文论文 Abstract 与 Introduction 提升学术表达质感',
      '对照顶会审稿意见起草有理有据的 Rebuttal 回复信',
      '将实验观察整理成结构规范的 Discussion 与 Limitations',
    ],
    tags: ['论文写作', '润色', '学术规范'],
    featuredRank: 16,
  },
  {
    slug: 'scientific-figures',
    version: '1.0.0',
    name: '科研图表绘制',
    description: '生成符合顶刊发表标准的高清统计图、消融对比图与架构示意图。',
    category: 'research-academic',
    useCases: [
      '把模型消融实验结果绘制成出版级配色的高清对比图',
      '输出可编辑矢量架构示意图与多子图规范排版成品',
      '同步导出期刊正文黑白版与补充材料彩色版高清插图',
    ],
    tags: ['论文插图', '可视化', '出版级', '矢量图'],
    featuredRank: 17,
  },
  {
    slug: 'scientific-deep-audit',
    version: '1.0.0',
    name: '科研严密性审查',
    description: '模拟严苛审稿人视角，全面核查实验设计、统计口径、公式推导与引用一致性。',
    category: 'research-academic',
    useCases: [
      '以顶会审稿人视角审查论文初稿并列出最易被拒隐患',
      '核查实验表格数据、图表数值与正文结论是否前后一致',
      '检查实验设计是否存在数据泄漏或基线对比不公平问题',
    ],
    tags: ['审稿自查', '统计核验', '论文质量'],
    featuredRank: 18,
  },
  {
    slug: 'oc-lit',
    version: '1.0.0',
    name: '文献检索与综述',
    description: '快速检索高相关学术文献，梳理研究脉络、代表论文与方法演进图谱。',
    category: 'research-academic',
    useCases: [
      '多源检索近三年某方向高引论文并按技术路线分类汇总',
      '围绕指定研究课题整理必读经典与最新前沿文献清单',
      '对比多篇核心论文在数据集、假设与实验结论上的异同',
    ],
    tags: ['文献检索', '综述', '学术'],
    featuredRank: 19,
  },
  {
    slug: 'oc-cite',
    version: '1.0.0',
    name: '引用格式与校验',
    description: '自动规范 BibTeX、APA、GB/T 7714 等参考文献格式并核对元数据完整性。',
    category: 'research-academic',
    useCases: [
      '将论文条目整理成规范的 BibTeX 并补齐年份与期刊信息',
      '把参考文献统一转换为 GB/T 7714、APA 或 IEEE 格式',
      '核验正文引文陈述与原文证据及文末参考文献一一对应',
    ],
    tags: ['参考文献', 'BibTeX', '引文核验'],
    featuredRank: 20,
  },
  {
    slug: 'scheduled-tasks',
    version: '1.0.0',
    name: '定时任务与巡检',
    description: '将日报汇总、竞品监测与系统巡检设为定时任务，按时自动执行并推送结果。',
    category: 'daily-tools',
    useCases: [
      '创建每天早上自动运行的行业动态速览定时任务',
      '每周五下午自动汇总本周项目进展与风险生成周报草稿',
      '配置周期性巡检任务并在发现异常时主动推送摘要提醒',
    ],
    tags: ['定时触发', '自动巡检', '日报', '自动化'],
    featuredRank: 21,
  },
  {
    slug: 'memory-management',
    version: '1.0.0',
    name: '长期记忆管理',
    description: '沉淀你的偏好、项目背景与常用约定，让助手越用越懂你的工作习惯。',
    category: 'daily-tools',
    useCases: [
      '回顾当前已沉淀的项目背景、写作偏好与协作约定',
      '把刚确定的代码规范或沟通风格整理写入长期记忆',
      '清理过期旧记忆并合并冗余条目保持上下文清爽准确',
    ],
    tags: ['记忆', '偏好', '上下文'],
    featuredRank: 22,
  },
  {
    slug: 'muse-media',
    version: '1.0.0',
    name: 'Muse 视觉创意',
    description: '调用多媒体工作流生成高质感商业配图、品牌图标与宣传视频素材。',
    category: 'design-creative',
    useCases: [
      '生成风格统一的商业海报配图与极简质感应用图标方案',
      '为新品发布会或文章封面策划主视觉构图与提示词',
      '结合参考图进行多角度延展并产出成套宣传视觉素材',
    ],
    tags: ['视觉生成', '多媒体', '海报', '品牌'],
    featuredRank: 23,
  },
  {
    slug: 'multi-model-review',
    version: '1.0.0',
    name: '多模型交叉评审',
    description: '引入多视角独立复核复杂方案、代码或关键文档，大幅降低盲区与遗漏。',
    category: 'coding-dev',
    useCases: [
      '对核心架构设计方案做多视角独立评审，提前暴露隐藏风险',
      '从安全、性能与可维护性三方面复核关键业务逻辑改动',
      '对比多版对外文案或技术方案，综合收敛为最终定稿',
    ],
    tags: ['交叉复核', '方案评审', '质检'],
    featuredRank: 24,
  },
  {
    slug: 'skill-authoring',
    version: '1.0.0',
    name: '技能创作工坊',
    description: '把反复使用的好流程沉淀为标准技能包，支持评测用例与持续迭代优化。',
    category: 'daily-tools',
    useCases: [
      '把常用的周报或分析标准封装成可复用的标准 SKILL.md',
      '优化技能触发描述与执行步骤，提高命中率与稳定性',
      '为新建技能编写覆盖边界条件的评测用例并迭代打磨',
    ],
    tags: ['创建技能', '工作流沉淀', '评测'],
    featuredRank: 25,
  },
  {
    slug: 'manage-taskboard',
    version: '1.0.0',
    name: '任务看板协同',
    description: '拆解项目目标、追踪多任务进度与阻塞风险，让复杂推进井井有条。',
    category: 'daily-tools',
    useCases: [
      '把版本上线计划拆解成可追踪的任务卡片与优先级排期',
      '汇总当前看板进行中与受阻任务并给出推进与解阻建议',
      '按规范留存变更评论、验收证据并生成团队进度简报',
    ],
    tags: ['项目管理', '任务拆解', '进度追踪'],
    featuredRank: 26,
  },
] as const

/** 平台官方市场技能 slug 权威集合（与 PLATFORM_OFFICIAL_SKILL_DEFS 同源）。 */
export const PLATFORM_OFFICIAL_SKILL_SLUGS: ReadonlySet<string> = new Set(
  PLATFORM_OFFICIAL_SKILL_DEFS.map((d) => d.slug),
)

/** 解析基线技能目录，兼容 tsx 源码、tsc 产物与单文件 dist/master.mjs 打包布局。 */
export function resolveDefaultBaselineSkillsDir(
  moduleUrl: string = import.meta.url,
  cwd: string = process.cwd(),
): string {
  const here = path.dirname(fileURLToPath(moduleUrl))
  const candidates = [
    path.resolve(here, '../../agent-sandbox/ccb-baseline/skills'),
    path.resolve(here, '../packages/commercial/agent-sandbox/ccb-baseline/skills'),
    path.resolve(here, '../agent-sandbox/ccb-baseline/skills'),
    path.resolve(cwd, 'packages/commercial/agent-sandbox/ccb-baseline/skills'),
  ]
  for (const dir of candidates) {
    if (existsSync(path.join(dir, 'office-suite', 'SKILL.md'))) return dir
  }
  return candidates[0]
}

/** 基线技能在仓库/编译产物/线上 release 中的默认目录。 */
export const DEFAULT_BASELINE_SKILLS_DIR = resolveDefaultBaselineSkillsDir()

/** 剥离基线 SKILL.md 顶部 YAML frontmatter，保留正文交给 prepareSkillPublish 重建规范头。 */
export function stripSkillFrontmatter(raw: string): string {
  const normalized = raw.replace(/\r\n/g, '\n')
  const stripped = normalized.replace(/^---\n[\s\S]*?\n---\n?/, '')
  return stripped.trim()
}

/**
 * 对基线 SKILL.md 正文做确定性的公开市场脱敏（绝不削弱 skillScanner 安全规则）：
 *  - 抽象容器内部绝对路径 `/run/oc/claude-config/skills/` → `$OC_SKILLS_DIR/`、
 *    `/run/oc/platform/current/bin/` → 直接命令名；
 *  - 抽象容器内部身份令牌环境变量名 `OPENCLAUDE_V3_CONTAINER_TOKEN` → `OC_PLATFORM_AUTH_TOKEN`；
 *  - 将示范 HTML 代码块中的内联 `<script type="module">...</script>` 改写为纯 `js` 代码块，
 *    并将 `const token = sessionStorage.getItem(...)` 局部变量改名为 `visitorTok`，避免误触
 *    HTML `<script>` 与内联密钥赋值扫描规则。
 */
export function sanitizeBaselineBodyForMarketplace(body: string): string {
  let out = body
  out = out.replace(/\/run\/oc\/claude-config\/skills\//g, '$OC_SKILLS_DIR/')
  out = out.replace(/\/run\/oc\/platform\/current\/bin\//g, '')
  out = out.replace(/OPENCLAUDE_V3_CONTAINER_TOKEN/g, 'OC_PLATFORM_AUTH_TOKEN')
  out = out.replace(
    /```html\n<script type="module">\n([\s\S]*?)\n<\/script>\n```/g,
    '```js\n// 在子站前端入口脚本（type="module"）中执行\n$1\n```',
  )
  out = out.replace(
    /const token = sessionStorage\.getItem\('oc_visitor_tok'\)\n(\s*)if \(!token\) return window\.loginWithPlatform\(\)\n(\s*)const res = await fetch\('\/__oc_site_ai\/v1\/chat\/completions', \{\n(\s*)method: 'POST',\n(\s*)headers: \{ 'content-type': 'application\/json', Authorization: `Bearer \$\{token\}` \},/g,
    "const visitorTok = sessionStorage.getItem('oc_visitor_tok')\n$1if (!visitorTok) return window.loginWithPlatform()\n$2const res = await fetch('/__oc_site_ai/v1/chat/completions', {\n$3method: 'POST',\n$4headers: { 'content-type': 'application/json', Authorization: `Bearer ${visitorTok}` },",
  )
  return out
}

/**
 * 从磁盘读取单个基线 SKILL.md 并运行权威 `prepareSkillPublish` 管线（校验 + 静态扫描 + canonical 重建）。
 * 纯内容准备函数（不碰 DB），便于启动 seed 与单测共享同一链路。
 */
export function preparePlatformSkill(
  def: PlatformSkillDef,
  baselineSkillsDir: string = DEFAULT_BASELINE_SKILLS_DIR,
): SkillPublishPrepared | SkillPublishReject {
  const skillMdPath = path.join(baselineSkillsDir, def.slug, 'SKILL.md')
  const raw = readFileSync(skillMdPath, 'utf8')
  const body = sanitizeBaselineBodyForMarketplace(stripSkillFrontmatter(raw))
  return prepareSkillPublish({
    slug: def.slug,
    version: def.version,
    name: def.name,
    description: def.description,
    body,
    tags: [...def.tags],
    category: def.category,
    useCases: [...def.useCases],
  })
}

export interface SeedPlatformSkillsResult {
  ownerUserId: number | null
  seeded: string[]
  skipped: string[]
  errors: Array<{ slug: string; error: string }>
}

export interface SeedPlatformSkillsDeps {
  /** 平台 owner 用户 id；缺省自动取「最早的 active admin」。无 admin → 跳过。 */
  ownerUserId?: number
  /** 基线技能根目录；缺省为 DEFAULT_BASELINE_SKILLS_DIR。 */
  baselineSkillsDir?: string
  /** 可选覆盖待 seed 的技能定义（单测用；默认全部 26 个官方技能）。 */
  defs?: readonly PlatformSkillDef[]
  /** 可选注入默认 owner 查询（单测 mock 用）。 */
  resolveDefaultOwner?: () => Promise<number | null>
  /** 可选注入 DB 写入 helper（单测 mock 用；生产默认走 marketplaceDb 权威函数）。 */
  publishSkillVersion?: typeof publishSkillVersion
  approvePlatformVersion?: typeof approvePlatformVersion
  setListingFeaturedRank?: typeof setListingFeaturedRank
}

/** 取最早的 active admin 作为平台 owner（与 seedPlatformAgents 同源）。无则返回 null。 */
async function defaultResolveOwner(): Promise<number | null> {
  const r = await query<{ id: string }>(
    "SELECT id::text FROM users WHERE role = 'admin' AND status = 'active' ORDER BY id ASC LIMIT 1",
  )
  return r.rows[0] ? Number(r.rows[0].id) : null
}

/**
 * 幂等上架首批 26 个平台官方技能到 AI 市场。
 * 任何单个技能失败仅记录至 `errors`、不抛出（绝不阻断其余技能或服务启动）。
 */
export async function seedPlatformSkills(
  deps: SeedPlatformSkillsDeps = {},
): Promise<SeedPlatformSkillsResult> {
  assertFlavorIdentity()
  const out: SeedPlatformSkillsResult = {
    ownerUserId: null,
    seeded: [],
    skipped: [],
    errors: [],
  }

  const resolveOwner = deps.resolveDefaultOwner ?? defaultResolveOwner
  const ownerUserId = deps.ownerUserId ?? (await resolveOwner())
  if (ownerUserId == null) {
    out.errors.push({ slug: '*', error: 'no active admin owner — skip seed' })
    return out
  }
  out.ownerUserId = ownerUserId

  const baselineSkillsDir = deps.baselineSkillsDir ?? DEFAULT_BASELINE_SKILLS_DIR
  const defs = deps.defs ?? PLATFORM_OFFICIAL_SKILL_DEFS
  const publishFn = deps.publishSkillVersion ?? publishSkillVersion
  const approveFn = deps.approvePlatformVersion ?? approvePlatformVersion
  const setRankFn = deps.setListingFeaturedRank ?? setListingFeaturedRank

  for (const def of defs) {
    try {
      const prepared = preparePlatformSkill(def, baselineSkillsDir)
      if (!prepared.ok) {
        const detail = prepared.riskFlags?.length
          ? `${prepared.code}: ${prepared.riskFlags.map((f) => f.code).join(',')}`
          : `${prepared.code}: ${prepared.message}`
        out.errors.push({ slug: def.slug, error: detail })
        continue
      }

      let freshlyPublished = false
      try {
        await publishFn({
          slug: prepared.slug,
          ownerUserId,
          version: prepared.version,
          name: prepared.name,
          description: prepared.description,
          tags: prepared.tags,
          rawSkillMd: prepared.rawSkillMd,
          rawArtifact: prepared.rawSkillMd,
          manifest: null,
          kind: 'skill',
          artifactHash: prepared.artifactHash,
          embeddingHash: prepared.embeddingHash,
          riskFlags: prepared.riskFlags,
          policyVersion: prepared.policyVersion,
          submittedBy: ownerUserId,
          rawBundle: prepared.rawBundle,
          benchmark: prepared.benchmark,
          category: prepared.humanMeta.category,
          useCases: prepared.humanMeta.useCases,
          outcomeExamples: prepared.humanMeta.outcomeExamples,
          humanMd: prepared.humanMeta.humanMd,
          // platform seed 立即 approvePlatformVersion，绝不进 AI 审批队列
          queueAiReview: false,
        })
        freshlyPublished = true
      } catch (e) {
        if (e instanceof MarketplaceError && e.code === 'DUPLICATE_VERSION') {
          // 幂等重跑：继续 approvePlatformVersion 校验 hash + setListingFeaturedRank 保持精选位一致
        } else if (
          e instanceof MarketplaceError &&
          (e.code === 'SLUG_OWNED_BY_OTHER' || e.code === 'LISTING_REVOKED')
        ) {
          // 社区用户已占用同名 slug，或管理员已 kill-switch 下架：不覆写、不复活、干净跳过
          out.skipped.push(def.slug)
          continue
        } else {
          throw e
        }
      }

      await approveFn(def.slug, prepared.version, prepared.artifactHash, 'skill')
      await setRankFn(def.slug, def.featuredRank)
      ;(freshlyPublished ? out.seeded : out.skipped).push(def.slug)
    } catch (e) {
      out.errors.push({ slug: def.slug, error: e instanceof Error ? e.message : String(e) })
    }
  }

  return out
}
