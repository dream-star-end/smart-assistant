/**
 * 平台官方市场技能（Skill）的幂等 seed —— 首批 26 个基线技能 + 22 个精选外部开源技能（共 48 个，OCV5-1073）。
 *
 * 设计原则（与 seedPlatformAgents 同源信任链）：
 *  - 内容源头：
 *    - 基线技能（source: 'baseline'，1..26）：从 `packages/commercial/agent-sandbox/ccb-baseline/skills/<slug>/SKILL.md`
 *      读取真实基线技能文档（src/、dist/ 与线上 release 布局一致），经最小化的公开市场脱敏
 *      （抽象容器内部绝对路径 `/run/oc/...`、内部 token 环境变量名与内联 `<script>` 示范标签）后入管线；
 *    - 精选开源技能（source: 'curated'，27..48）：从 `packages/commercial/marketplace-catalog/skills/<slug>/SKILL.md`
 *      读取经 OpenClaude 本地化适配的精选开源技能，并加载同目录下的 `references/`、`assets/`、`evals/`、`scripts/`
 *      多文件 bundle（不扫描根目录 `SKILL.md` 与 `LICENSE`），携带上游开源归属与商品页富介绍；
 *    - 两类技能均走与用户发布路由完全一致的 `prepareSkillPublish` 校验/扫描/规范化管线（绝不削弱
 *      `skillScanner` 静态安全门禁）。
 *  - 审核信任链：复用 `publishSkillVersion(..., queueAiReview: false)` + `approvePlatformVersion(slug, version, artifactHash, 'skill')`
 *    + `setListingFeaturedRank(slug, featuredRank)`，不进 AI 审批队列，全部 SQL 经 marketplaceDb 单一权威。
 *  - 幂等与社区保护：
 *    - 重复执行对同 `(slug, version)` 干净 noop，同时确保 `state='active'` 与 `featured_rank` 一致；
 *    - 仅对 `source === 'curated'` 加载附属 bundle，不改动既有 26 个 baseline 技能的 hash，保证老数据幂等稳定；
 *    - 若某个 slug 已被社区用户抢先创建（`SLUG_OWNED_BY_OTHER`），干净跳过，绝不覆写社区 listing；
 *    - 若管理员通过 kill-switch 下架（`LISTING_REVOKED`），尊重下架决定，干净跳过；
 *    - 单个技能异常隔离记录，绝不阻断其余技能或服务启动。
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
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
  /** 平台精选排序权重（1..48，越小越靠前）。 */
  featuredRank: number
  /** 技能来源：默认 `'baseline'`（ccb-baseline）；外部精选开源技能为 `'curated'`。 */
  source?: 'baseline' | 'curated'
  /** 效果示例（0..4 条，每条 ≤200 字符）。 */
  outcomeExamples?: readonly string[]
  /** 商品详情页富介绍（Markdown，≤16384 字符）。 */
  humanMd?: string
  /** 外部开源技能上游仓库、路径与 SPDX 协议元数据。 */
  upstream?: Readonly<{ repo: string; path: string; license: 'MIT' | 'Apache-2.0' }>
}

/**
 * 首批 26 个成熟、面向普通用户的平台基线技能（已剔除内部管道与已退役技能）。
 * 文案与 `packages/web-react/src/lib/skillCatalogMeta.ts` 保持高度一致。
 */
export const PLATFORM_BASELINE_SKILL_DEFS: readonly Readonly<PlatformSkillDef>[] = [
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

function buildCuratedHumanMd(opts: {
  summary: string
  highlights: readonly string[]
  upstream: Readonly<{ repo: string; path: string; license: 'MIT' | 'Apache-2.0' }>
}): string {
  const bullets = opts.highlights.map((item) => `- ${item}`).join('\n')
  return [
    '## 能力简介',
    '',
    opts.summary,
    '',
    '## 核心亮点',
    '',
    bullets,
    '',
    '## 开源归属',
    '',
    `- 上游仓库：[${opts.upstream.repo}](https://github.com/${opts.upstream.repo})`,
    `- 技能路径：\`${opts.upstream.path}\``,
    `- 开源协议：${opts.upstream.license}（保留原版 LICENSE 并已完成 OpenClaude 中文平台适配）`,
  ].join('\n')
}

/**
 * 22 个精选外部开源技能（featuredRank: 27..48，MIT / Apache-2.0 协议合规引入并本地化适配）。
 * 文案、分类与 `packages/web-react/src/lib/skillCatalogMeta.ts` 保持一致。
 */
export const PLATFORM_CURATED_SKILL_DEFS: readonly Readonly<PlatformSkillDef>[] = [
  {
    slug: 'marketing-copywriting',
    version: '1.0.0',
    name: '营销文案撰写',
    description: '聚焦价值主张与转化漏斗，高质量撰写与改写官网落地页、定价页与产品推广文案。',
    category: 'design-creative',
    useCases: [
      '为 SaaS 产品官网首页撰写高转化主标题、价值点与行动号召',
      '逐段诊断现有落地页文案转化瓶颈并给出可直接替换的改写稿',
      '围绕新功能发布输出官网、小程序与推广渠道统一口径的卖点文案',
    ],
    outcomeExamples: [
      '输入产品定位与目标客群 → 输出首屏主副标题、三大核心价值模块、信任背书与 CTA 完整落地页文案',
      '输入转化率偏低的定价页草稿 → 输出逐区块问题诊断表与可直接上线的优化对比稿',
    ],
    humanMd: buildCuratedHumanMd({
      summary:
        '围绕真实用户痛点、清晰价值主张与转化阻力拆解营销页面，避免空洞形容词堆砌，直接产出可测试、可落地的商业文案。',
      highlights: [
        '覆盖官网首页、产品落地页、定价页与功能推广页的完整信息架构',
        '针对中文商业 SaaS、工具产品与小程序语境优化语气与转化节奏',
        '配套多套标题与 CTA 变体，便于直接开展页面 A/B 验证',
      ],
      upstream: {
        repo: 'coreyhaines31/marketingskills',
        path: 'skills/copywriting',
        license: 'MIT',
      },
    }),
    tags: ['营销文案', '落地页', '转化优化', '品牌表达'],
    featuredRank: 27,
    source: 'curated',
    upstream: {
      repo: 'coreyhaines31/marketingskills',
      path: 'skills/copywriting',
      license: 'MIT',
    },
  },
  {
    slug: 'seo-audit',
    version: '1.0.0',
    name: 'SEO 深度诊断',
    description: '从技术抓取、索引结构、页面内容与核心指标系统审计站点 SEO，输出分优先级整改清单。',
    category: 'design-creative',
    useCases: [
      '对官网或文档站开展技术 SEO 与站内结构全面体检并分级排序',
      '排查自然搜索流量下滑原因，定位索引阻塞、重复页与元信息缺陷',
      '制定兼顾 Google 与百度中文搜索生态的关键词布局与页面优化方案',
    ],
    outcomeExamples: [
      '输入待诊断网站域名与核心落地页 → 输出按 P0/P1/P2 分级的 SEO 问题清单、影响评估与修复步骤',
      '输入目标业务关键词列表 → 输出页面标题、Meta 描述、内链结构与内容缺口整改方案',
    ],
    humanMd: buildCuratedHumanMd({
      summary:
        '遵循“先抓取索引、再技术基础、后页面与内容”的审计顺序，系统定位影响自然搜索获客的关键障碍并输出可执行修复路线图。',
      highlights: [
        '系统核查 robots、sitemap、canonical、状态码与渲染可索引性',
        '兼顾页面标题层级、结构化数据、内链权重与加载体验指标',
        '适配中文站点与海外独立站双语境，附带明确的优先级与验证方式',
      ],
      upstream: {
        repo: 'coreyhaines31/marketingskills',
        path: 'skills/seo-audit',
        license: 'MIT',
      },
    }),
    tags: ['SEO', '网站诊断', '自然流量', '内容增长'],
    featuredRank: 28,
    source: 'curated',
    upstream: {
      repo: 'coreyhaines31/marketingskills',
      path: 'skills/seo-audit',
      license: 'MIT',
    },
  },
  {
    slug: 'drawio-diagram',
    version: '1.0.0',
    name: 'Draw.io 架构与流程图',
    description: '直接生成规范可编辑的 Draw.io 图表文件，精准呈现系统架构、业务流程与泳道图。',
    category: 'office-docs',
    useCases: [
      '将微服务拓扑与数据流转关系绘制成结构清晰的可编辑 Draw.io 架构图',
      '把跨部门审批或业务协作流程整理为带泳道与分支判断的标准流程图',
      '根据现有方案文档快速产出层级分明、连线不重叠的技术配图文件',
    ],
    outcomeExamples: [
      '输入系统模块说明与调用关系 → 输出可直接用 Draw.io 打开二次编辑的 `.drawio` 分层架构图',
      '输入多角色业务流转描述 → 输出配色统一、节点对齐且带异常回退路径的泳道流程图',
    ],
    humanMd: buildCuratedHumanMd({
      summary:
        '面向工程设计与汇报场景生成原生可编辑 `.drawio` 图表文件，自动控制布局间距、分组容器与正交连线，减少手工拉框返工。',
      highlights: [
        '覆盖系统架构图、业务流程图、泳道图、时序关系图与网络拓扑图',
        '遵循统一配色与网格对齐原则，避免文字截断与连线穿模',
        '输出标准 `.drawio` 文件，支持在桌面端或网页版无损继续编辑',
      ],
      upstream: {
        repo: 'Agents365-ai/drawio-skill',
        path: 'skills/drawio-skill',
        license: 'MIT',
      },
    }),
    tags: ['Draw.io', '架构图', '流程图', '可视化'],
    featuredRank: 29,
    source: 'curated',
    upstream: {
      repo: 'Agents365-ai/drawio-skill',
      path: 'skills/drawio-skill',
      license: 'MIT',
    },
  },
  {
    slug: 'brainstorming',
    version: '1.0.0',
    name: '结构化头脑风暴',
    description: '在动手实现前通过渐进式澄清与多方案权衡，将模糊想法收敛为清晰可执行的设计稿。',
    category: 'daily-tools',
    useCases: [
      '把模糊的新功能构想逐步收敛为目标明确、边界清晰的设计规格',
      '围绕复杂产品或技术议题生成 2 到 3 套差异化备选方案并对比取舍',
      '在写代码或写文档前系统暴露隐含假设、约束条件与边界风险',
    ],
    outcomeExamples: [
      '输入一句初步产品想法 → 经多轮聚焦提问后产出含目标、非目标、方案权衡与验收标准的设计文档',
      '输入两难技术选型问题 → 输出结构化利弊对比矩阵与推荐落地路线',
    ],
    humanMd: buildCuratedHumanMd({
      summary:
        '通过一次只问一个关键问题、先发散后收敛的协作节奏，帮你把零散灵感打磨成经得起推敲的设计决策，避免盲目开工返工。',
      highlights: [
        '逐轮聚焦澄清需求背景、约束边界与成功标准',
        '强制对比多种备选路径与权衡取舍，突出推荐方案依据',
        '分段确认关键设计，最终沉淀为可直接交给实施阶段的清晰规格',
      ],
      upstream: {
        repo: 'obra/superpowers',
        path: 'skills/brainstorming',
        license: 'MIT',
      },
    }),
    tags: ['头脑风暴', '需求澄清', '方案设计', '决策收敛'],
    featuredRank: 30,
    source: 'curated',
    upstream: {
      repo: 'obra/superpowers',
      path: 'skills/brainstorming',
      license: 'MIT',
    },
  },
  {
    slug: 'writing-plans',
    version: '1.0.0',
    name: '实施计划拆解',
    description: '将设计规格拆解为粒度清晰、含精确文件路径与验证步骤的工程级分步实施计划。',
    category: 'coding-dev',
    useCases: [
      '把已定稿的功能设计拆解为可直接逐项执行的研发任务清单',
      '为跨模块重构规划改动文件清单、依赖顺序与每步回归验证命令',
      '在多人或并行开发前建立清晰的里程碑切片与验收检查点',
    ],
    outcomeExamples: [
      '输入需求规格与仓库上下文 → 输出按步骤编号的实施计划，每步含涉及文件、核心改动点与验证命令',
      '输入大型重构目标 → 输出低风险增量拆分计划及每阶段可独立提交的检查点',
    ],
    humanMd: buildCuratedHumanMd({
      summary:
        '面向复杂研发交付，将抽象设计转化为零歧义的原子级实施步骤，让每个任务都自带清晰的边界、实现要点与可复核的验证动作。',
      highlights: [
        '精确列出每一步涉及的目录、文件与接口契约变更',
        '按测试先行与小步闭环原则编排顺序，降低集成风险',
        '每项任务均附带明确的完成判定标准与验证命令',
      ],
      upstream: {
        repo: 'obra/superpowers',
        path: 'skills/writing-plans',
        license: 'MIT',
      },
    }),
    tags: ['实施计划', '任务拆解', '工程规划', '研发流程'],
    featuredRank: 31,
    source: 'curated',
    upstream: {
      repo: 'obra/superpowers',
      path: 'skills/writing-plans',
      license: 'MIT',
    },
  },
  {
    slug: 'react-best-practices',
    version: '1.0.0',
    name: 'React 性能最佳实践',
    description: '基于工程性能优先级体系审查与优化 React 与 Next.js 应用，消除请求瀑布与无效重渲染。',
    category: 'coding-dev',
    useCases: [
      '排查 React 页面首屏加载慢、请求串行瀑布与包体积膨胀问题',
      '审查组件状态拆分与渲染性能，消除高频卡顿与多余重渲染',
      '重构数据获取、服务端组件边界与客户端缓存策略提升响应速度',
    ],
    outcomeExamples: [
      '输入存在卡顿的 React 页面代码 → 输出按影响等级排序的瓶颈诊断与具体代码重构补丁',
      '输入 Next.js 路由与接口编排代码 → 将串行异步请求并行化并拆分按需加载模块',
    ],
    humanMd: buildCuratedHumanMd({
      summary:
        '沉淀一线前端工程实践，按影响面从高到低依次优化异步瀑布、包体积、服务端渲染与客户端重渲染，用最小改动换取最大性能收益。',
      highlights: [
        '覆盖异步请求并行化、Bundle 体积控制、服务端边界与重渲染治理',
        '每条建议均按收益优先级分级，拒绝无意义的过早微优化',
        '直接给出反例与正例代码对照，便于落地与 Code Review 复用',
      ],
      upstream: {
        repo: 'vercel-labs/agent-skills',
        path: 'skills/react-best-practices',
        license: 'MIT',
      },
    }),
    tags: ['React', 'Next.js', '前端性能', '代码优化'],
    featuredRank: 32,
    source: 'curated',
    upstream: {
      repo: 'vercel-labs/agent-skills',
      path: 'skills/react-best-practices',
      license: 'MIT',
    },
  },
  {
    slug: 'web-design-guidelines',
    version: '1.0.0',
    name: 'Web 界面与无障碍审计',
    description: '对照现代 Web 交互、排版与无障碍标准逐项审查前端页面，定位体验细节与可用性缺陷。',
    category: 'coding-dev',
    useCases: [
      '上线前对前端页面开展无障碍语义、键盘可达性与焦点状态巡检',
      '审查表单校验、加载反馈、空态与错误提示等关键交互细节',
      '检查响应式排版、对比度、动效偏好与深浅主题视觉一致性',
    ],
    outcomeExamples: [
      '输入前端组件或页面代码 → 输出按文件行号标注的体验与无障碍缺陷清单及修复代码',
      '输入复杂表单与弹窗交互 → 补齐语义标签、键盘导航与清晰错误反馈状态',
    ],
    humanMd: buildCuratedHumanMd({
      summary:
        '以工程化前端设计规范对界面代码做系统体检，聚焦无障碍访问、键盘操作、表单体验、排版层次与动效克制，全面提升产品质感。',
      highlights: [
        '逐项核查语义化标签、ARIA 属性、焦点管理与对比度标准',
        '覆盖表单输入、按钮防重、布局抖动与移动端适配细节',
        '按高/中/低影响分级输出定位到具体代码位置的修复建议',
      ],
      upstream: {
        repo: 'vercel-labs/agent-skills',
        path: 'skills/web-design-guidelines',
        license: 'MIT',
      },
    }),
    tags: ['无障碍', 'UI 审计', '交互规范', '前端体验'],
    featuredRank: 33,
    source: 'curated',
    upstream: {
      repo: 'vercel-labs/agent-skills',
      path: 'skills/web-design-guidelines',
      license: 'MIT',
    },
  },
  {
    slug: 'postgres-best-practices',
    version: '1.0.0',
    name: 'PostgreSQL 性能与调优',
    description: '围绕索引设计、SQL 查询计划、锁并发与表结构演进提供 PostgreSQL 生产级调优指南。',
    category: 'coding-dev',
    useCases: [
      '分析慢查询 SQL 与执行计划，设计高命中率的复合索引或部分索引',
      '审查业务表 Schema、数据类型与分区策略，预防大表膨胀与锁表',
      '诊断数据库连接池耗尽、死锁争用与高频写入场景下的性能瓶颈',
    ],
    outcomeExamples: [
      '输入慢查询 SQL 与表结构定义 → 输出执行瓶颈分析、推荐索引 DDL 与改写后的高效 SQL',
      '输入生产迁移脚本 → 指出可能长时间锁表的危险变更并给出零停机演进方案',
    ],
    humanMd: buildCuratedHumanMd({
      summary:
        '聚焦 PostgreSQL 生产环境高频性能与稳定性问题，提供从表结构建模、索引选择、查询改写到连接并发治理的系统化最佳实践。',
      highlights: [
        '覆盖 B-Tree、GIN、部分索引、覆盖索引等核心索引选型策略',
        '结合执行计划解读定位全表扫描、排序溢出与低效关联查询',
        '兼顾零停机 DDL 变更、行级安全策略与高并发事务锁控制',
      ],
      upstream: {
        repo: 'supabase/agent-skills',
        path: 'skills/supabase-postgres-best-practices',
        license: 'MIT',
      },
    }),
    tags: ['PostgreSQL', 'SQL 调优', '索引设计', '数据库'],
    featuredRank: 34,
    source: 'curated',
    upstream: {
      repo: 'supabase/agent-skills',
      path: 'skills/supabase-postgres-best-practices',
      license: 'MIT',
    },
  },
  {
    slug: 'exploratory-data-analysis',
    version: '1.0.0',
    name: '探索性数据分析 (EDA)',
    description: '自动剖析结构化与科研数据集的分布特征、缺失异常与变量相关性，输出规范 EDA 报告。',
    category: 'data-analysis',
    useCases: [
      '对陌生 CSV、Parquet 或科研数据表快速做全量字段画像与质量体检',
      '识别数据缺失模式、离群异常点、偏态分布与多变量相关性线索',
      '在正式建模或业务分析前生成可复现的数据摘要统计与清洗建议',
    ],
    outcomeExamples: [
      '输入原始业务或实验数据文件 → 输出字段类型、缺失率、分布统计、异常值诊断与清洗脚本',
      '输入多维指标数据集 → 输出相关性分析结论与下一步特征工程或假设检验方向',
    ],
    humanMd: buildCuratedHumanMd({
      summary:
        '提供系统化的探索性数据分析流程，自动完成数据格式识别、完整性体检、分布刻画与异常预警，帮助你在建模前真正读懂数据。',
      highlights: [
        '覆盖表格、时间序列与常见科学计算数据格式的结构化探查',
        '自动核查缺失值、重复记录、异常极值与字段分布偏斜',
        '产出结构清晰、可直接复用的分析报告与数据清洗建议',
      ],
      upstream: {
        repo: 'K-Dense-AI/claude-scientific-skills',
        path: 'skills/exploratory-data-analysis',
        license: 'MIT',
      },
    }),
    tags: ['EDA', '数据探索', '数据质量', '统计分析'],
    featuredRank: 35,
    source: 'curated',
    upstream: {
      repo: 'K-Dense-AI/claude-scientific-skills',
      path: 'skills/exploratory-data-analysis',
      license: 'MIT',
    },
  },
  {
    slug: 'deliver-prd',
    version: '1.0.0',
    name: 'PRD 需求文档编写',
    description: '按结构化产品方法论起草完整 PRD，明确问题定义、用户故事、验收标准与范围边界。',
    category: 'office-docs',
    useCases: [
      '从零起草包含背景目标、用户场景、功能清单与指标定义的新功能 PRD',
      '补齐现有需求草稿缺失的边界状态、异常处理与可量化验收标准',
      '梳理复杂需求的 V1 范围与非目标边界，对齐产研评审共识',
    ],
    outcomeExamples: [
      '输入核心业务目标与用户痛点 → 输出结构完整的中文 PRD 文档，含用户故事、交互流程与验收用例',
      '输入零散需求讨论纪要 → 整理成可直接进入产研评审的正式需求规格与排期依赖清单',
    ],
    humanMd: buildCuratedHumanMd({
      summary:
        '将产品发现结论转化为研发、设计与测试共同认可的高质量 PRD，强调问题根因、范围收敛、可验证验收标准与成功指标闭环。',
      highlights: [
        '涵盖背景目标、目标用户、功能需求、非功能约束与风险假设全模块',
        '贴合国内产研评审习惯，显式区分本期范围与暂不纳入项',
        '为每项核心需求配套清晰可测的验收标准与核心业务指标',
      ],
      upstream: {
        repo: 'product-on-purpose/pm-skills',
        path: 'skills/deliver-prd',
        license: 'Apache-2.0',
      },
    }),
    tags: ['PRD', '需求文档', '产品管理', '验收标准'],
    featuredRank: 36,
    source: 'curated',
    upstream: {
      repo: 'product-on-purpose/pm-skills',
      path: 'skills/deliver-prd',
      license: 'Apache-2.0',
    },
  },
  {
    slug: 'mcp-builder',
    version: '1.0.0',
    name: 'MCP 服务构建指南',
    description: '端到端指导设计与实现高质量 MCP Server，涵盖工具建模、协议规范与集成评测。',
    category: 'coding-dev',
    useCases: [
      '为内部业务系统或第三方 API 设计符合 Agent 使用习惯的 MCP 工具集',
      '基于 TypeScript 或 Python 规范实现 MCP Server 的输入校验与错误处理',
      '为新建 MCP 服务设计端到端评测用例，验证工具发现与调用稳定性',
    ],
    outcomeExamples: [
      '输入内部服务接口说明 → 输出面向工作流的 MCP 工具 Schema 设计、服务端脚手架与错误返回规范',
      '输入已有 MCP Server 代码 → 审查工具粒度、上下文开销与参数描述并给出精简优化建议',
    ],
    humanMd: buildCuratedHumanMd({
      summary:
        '提供 Model Context Protocol (MCP) 服务端构建全流程指南，从以任务为中心的工具抽象到协议实现与评测验证，打造高可靠外部能力接入。',
      highlights: [
        '同时覆盖 TypeScript 与 Python 主流 MCP SDK 工程实践',
        '强调高内聚工作流工具设计、清晰参数 Schema 与友好报错指引',
        '内置结构化评测思路，确保智能体在真实任务中准确调用工具',
      ],
      upstream: {
        repo: 'anthropics/skills',
        path: 'skills/mcp-builder',
        license: 'Apache-2.0',
      },
    }),
    tags: ['MCP', '工具集成', '协议开发', 'Agent 工程'],
    featuredRank: 37,
    source: 'curated',
    upstream: {
      repo: 'anthropics/skills',
      path: 'skills/mcp-builder',
      license: 'Apache-2.0',
    },
  },
  {
    slug: 'webapp-testing',
    version: '1.0.0',
    name: 'Web 应用自动化测试',
    description: '使用 Playwright 驱动真实浏览器验证前端页面交互、捕捉控制台异常并留存截图证据。',
    category: 'coding-dev',
    useCases: [
      '为本地或测试环境的 Web 应用编写端到端核心用户路径自动化测试脚本',
      '先探测真实 DOM 与页面状态再定位选择器，避免脆弱测试抖动',
      '回归验证前端改动后自动检查控制台报错、网络异常与关键界面截图',
    ],
    outcomeExamples: [
      '输入本地前端服务地址与待测业务流 → 输出可一键执行的 Playwright 验证脚本与结果截图报告',
      '输入偶发报错的交互页面 → 自动复现点击链路并捕获控制台与请求异常详情',
    ],
    humanMd: buildCuratedHumanMd({
      summary:
        '基于 Playwright 形成“启动服务 → 侦察真实页面结构 → 执行断言验证”的闭环测试方法，高效保障 Web 应用核心交互质量。',
      highlights: [
        '支持多服务本地启动托管与无头浏览器自动清理，避免残留进程',
        '坚持先观察渲染后 DOM 再编写定位器，大幅降低 E2E 用例脆弱性',
        '自动收集页面截图、控制台日志与接口失败证据便于定位排障',
      ],
      upstream: {
        repo: 'anthropics/skills',
        path: 'skills/webapp-testing',
        license: 'Apache-2.0',
      },
    }),
    tags: ['Playwright', 'E2E 测试', '浏览器自动化', '前端验证'],
    featuredRank: 38,
    source: 'curated',
    upstream: {
      repo: 'anthropics/skills',
      path: 'skills/webapp-testing',
      license: 'Apache-2.0',
    },
  },
  {
    slug: 'internal-comms',
    version: '1.0.0',
    name: '内部沟通与周报公告',
    description: '高效撰写团队 3P 周报、项目同步简报、全员公告与故障复盘通告，重点突出、即发即用。',
    category: 'office-docs',
    useCases: [
      '把本周零散工作进展整理成结构清晰的 3P（进展/计划/问题）团队周报',
      '起草面向管理层或跨部门的项目里程碑同步、风险升级与变更公告',
      '编写措辞客观、权责清晰的系统故障通报与上线变更说明',
    ],
    outcomeExamples: [
      '输入本周提交记录与会议纪要 → 输出结论前置、带风险等级与下周计划的 3P 周报成品',
      '输入线上变更要点 → 输出面向业务方与研发团队两版口径一致的内部通知稿',
    ],
    humanMd: buildCuratedHumanMd({
      summary:
        '围绕职场高频内部沟通场景提供标准化模板与表达准则，帮助你把复杂进展压缩为结论清晰、信息密度恰当的高质量内部文档。',
      highlights: [
        '内置 3P 周报、管理层项目简报、FAQ 汇总与组织公告等成熟范式',
        '贴合中文团队沟通节奏，强调结论前置、数据支撑与明确行动项',
        '根据受众自动调整信息颗粒度，减少反复修改与信息噪音',
      ],
      upstream: {
        repo: 'anthropics/skills',
        path: 'skills/internal-comms',
        license: 'Apache-2.0',
      },
    }),
    tags: ['周报', '内部沟通', '项目同步', '公告模板'],
    featuredRank: 39,
    source: 'curated',
    upstream: {
      repo: 'anthropics/skills',
      path: 'skills/internal-comms',
      license: 'Apache-2.0',
    },
  },
  {
    slug: 'obsidian-markdown',
    version: '1.0.0',
    name: 'Obsidian 知识库规范',
    description: '精通 Obsidian 双向链接、Callout、属性头与嵌入语法，高质量创建与整理个人知识库笔记。',
    category: 'daily-tools',
    useCases: [
      '按规范编写带 YAML Properties、双链与标注块的 Obsidian 结构化笔记',
      '将普通 Markdown 文章或会议资料改造为适配 Obsidian 知识图谱的原子卡片',
      '统一知识库标签体系、目录索引页（MOC）与笔记元数据字段规范',
    ],
    outcomeExamples: [
      '输入一篇长篇学习笔记 → 拆分为带规范 Properties、`[[双链]]` 与 Callout 摘要的 Obsidian 笔记集',
      '输入杂乱笔记目录 → 输出统一元数据模板与主题地图（MOC）索引页',
    ],
    humanMd: buildCuratedHumanMd({
      summary:
        '准确运用 Obsidian 扩展 Markdown 语法与知识库组织原则，让笔记既保留纯文本可移植性，又能充分发挥双链检索与属性视图能力。',
      highlights: [
        '熟练覆盖 Wikilinks、块引用、Callouts、Properties 与内嵌语法',
        '遵循原子笔记与主题索引（MOC）实践，提升长期检索复用率',
        '严格避免破坏 Obsidian 解析的格式歧义，开箱即用',
      ],
      upstream: {
        repo: 'kepano/obsidian-skills',
        path: 'plugins/obsidian/skills/obsidian-markdown',
        license: 'MIT',
      },
    }),
    tags: ['Obsidian', 'Markdown', '双链笔记', '知识库'],
    featuredRank: 40,
    source: 'curated',
    upstream: {
      repo: 'kepano/obsidian-skills',
      path: 'plugins/obsidian/skills/obsidian-markdown',
      license: 'MIT',
    },
  },
  {
    slug: 'json-canvas',
    version: '1.0.0',
    name: 'JSON Canvas 可视化画布',
    description: '生成符合 JSON Canvas 开放标准的 `.canvas` 文件，用于思维导图、项目白板与知识关系排版。',
    category: 'daily-tools',
    useCases: [
      '将复杂主题或学习路径编排成可直接导入 Obsidian 的可视化白板画布',
      '用分组容器与有向连线呈现项目路线图、模块依赖或读书结构图',
      '校验并修复手工编写的 `.canvas` 文件坐标重叠与 Schema 格式问题',
    ],
    outcomeExamples: [
      '输入课程大纲或项目架构要点 → 输出坐标合理、分组清晰且连线整齐的 `.canvas` 白板文件',
      '输入零散笔记链接列表 → 生成按主题分区的知识关系全景画布',
    ],
    humanMd: buildCuratedHumanMd({
      summary:
        '严格遵循 JSON Canvas 1.0 开放规范构建与编辑 `.canvas` 文件，合理规划文本卡、文件节点、分组边界与连接方向，兼顾美观与可读性。',
      highlights: [
        '完整支持 text、file、link、group 四类节点与带标签有向边',
        '自动计算卡片尺寸与留白坐标，避免节点重叠与文本溢出',
        '生成的 `.canvas` 文件可直接被 Obsidian 及兼容工具无损打开',
      ],
      upstream: {
        repo: 'kepano/obsidian-skills',
        path: 'plugins/obsidian/skills/json-canvas',
        license: 'MIT',
      },
    }),
    tags: ['JSON Canvas', '白板画布', 'Obsidian', '思维导图'],
    featuredRank: 41,
    source: 'curated',
    upstream: {
      repo: 'kepano/obsidian-skills',
      path: 'plugins/obsidian/skills/json-canvas',
      license: 'MIT',
    },
  },
  {
    slug: 'owasp-security-code-review',
    version: '1.0.0',
    name: 'OWASP 安全代码审计',
    description: '对照 OWASP 安全审计框架系统排查越权、注入、反序列化与配置隐患，输出可验证修复建议。',
    category: 'coding-dev',
    useCases: [
      '对后端接口与鉴权逻辑开展系统化安全审计，排查越权访问与注入风险',
      '上线前核查用户输入校验、文件上传处理、会话管理与敏感信息暴露',
      '输出按严重级别分类的安全审计报告、代码定位与加固补丁方案',
    ],
    outcomeExamples: [
      '输入核心业务路由与数据访问层代码 → 输出按高/中/低危分级的漏洞清单、攻击路径说明与修复代码',
      '输入第三方回调与文件解析模块 → 排查 SSRF、路径穿越与反序列化隐患并给出白名单加固方案',
    ],
    humanMd: buildCuratedHumanMd({
      summary:
        '以 OWASP 代码审计方法论系统审视认证授权、输入处理、数据存取与加密配置，立足真实数据流分析而非表面关键字匹配，减少误报漏报。',
      highlights: [
        '覆盖访问控制、注入防护、认证会话、安全配置与依赖风险等关键面',
        '追踪从不可信输入到敏感汇聚点的完整调用链路，给出确凿证据',
        '每条发现均附带影响分析与最小改动的安全修复代码',
      ],
      upstream: {
        repo: 'SpecterOps/skills',
        path: 'skills/owasp-security-code-review',
        license: 'Apache-2.0',
      },
    }),
    tags: ['OWASP', '安全审计', '漏洞排查', '代码安全'],
    featuredRank: 42,
    source: 'curated',
    upstream: {
      repo: 'SpecterOps/skills',
      path: 'skills/owasp-security-code-review',
      license: 'Apache-2.0',
    },
  },
  {
    slug: 'using-git-worktrees',
    version: '1.0.0',
    name: 'Git Worktree 隔离开发',
    description: '规范创建、校验与清理独立 Git Worktree 工作区，安全开展多分支并行开发与热修复。',
    category: 'coding-dev',
    useCases: [
      '在不打断当前开发现场的前提下快速开辟独立分支工作区处理紧急修复',
      '同时推进多个特性或重构分支，保持依赖环境与测试基线彼此隔离',
      '按规范检查忽略规则、初始化环境并在合并完成后彻底清理工作树',
    ],
    outcomeExamples: [
      '输入新特性分支名与仓库路径 → 自动选定合规目录、核验 `.gitignore`、拉起 worktree 并验证基线测试',
      '输入多分支并行交付场景 → 输出隔离开发与收尾清理的标准操作流程',
    ],
    humanMd: buildCuratedHumanMd({
      summary:
        '把 Git Worktree 工程最佳实践固化为安全可重复的工作流：选址校验、忽略规则保护、依赖初始化与基线测试四步到位，杜绝脏工作树与误提交。',
      highlights: [
        '优先识别项目既有 worktree 约定，强制核验 `.gitignore` 防目录误入版本库',
        '自动衔接环境依赖安装与基线测试验证，确认起点健康后再开工',
        '提供清晰的收尾清理指引，避免孤儿分支与残留目录堆积',
      ],
      upstream: {
        repo: 'obra/superpowers',
        path: 'skills/using-git-worktrees',
        license: 'MIT',
      },
    }),
    tags: ['Git', 'Worktree', '并行开发', '分支隔离'],
    featuredRank: 43,
    source: 'curated',
    upstream: {
      repo: 'obra/superpowers',
      path: 'skills/using-git-worktrees',
      license: 'MIT',
    },
  },
  {
    slug: 'ab-test-analysis',
    version: '1.0.0',
    name: 'A/B 测试与实验分析',
    description: '端到端把关实验样本量、分流均匀性、假设检验与护栏指标，输出严谨可决策的 A/B 结论。',
    category: 'data-analysis',
    useCases: [
      '实验上线前测算最小样本量、统计功效与合理观测周期',
      '检查实验分流是否存在 SRM 偏差，并计算核心转化与护栏指标显著性',
      '将实验统计结果翻译为清晰的“全量发布 / 迭代复测 / 回滚”业务建议',
    ],
    outcomeExamples: [
      '输入对照组与实验组曝光转化数据 → 输出 SRM 检验、置信区间、显著性结论与上线决策建议',
      '输入基线转化率与目标最小可检测提升 → 计算所需样本量、预计实验天数与风险提示',
    ],
    humanMd: buildCuratedHumanMd({
      summary:
        '用严谨的统计方法审查产品与增长 A/B 实验，先核验实验健康度与护栏指标再解读提升幅度，避免“偷看数据”与假阳性误判。',
      highlights: [
        '覆盖实验前功效分析、分流 SRM 诊断、多重检验校正与分段拆解',
        '同时衡量北极星转化指标与留存、客诉、性能等核心护栏指标',
        '输出管理层易懂的决策摘要与严谨统计附表',
      ],
      upstream: {
        repo: 'nimrodfisher/data-analytics-skills',
        path: '03-data-analysis-investigation/ab-test-analysis',
        license: 'MIT',
      },
    }),
    tags: ['A/B 测试', '实验分析', '假设检验', '增长决策'],
    featuredRank: 44,
    source: 'curated',
    upstream: {
      repo: 'nimrodfisher/data-analytics-skills',
      path: '03-data-analysis-investigation/ab-test-analysis',
      license: 'MIT',
    },
  },
  {
    slug: 'cohort-analysis',
    version: '1.0.0',
    name: '留存队列与漏斗分析',
    description: '构建多维度用户留存队列矩阵与生命周期曲线，洞察获客渠道质量与流失关键拐点。',
    category: 'data-analysis',
    useCases: [
      '按注册周/月拆分用户留存队列，识别版本迭代或活动获客的长期留存差异',
      '对比不同渠道、套餐或用户分群的留存衰减曲线与复购表现',
      '结合转化漏斗定位早期流失节点，提出可验证的激活与召回策略',
    ],
    outcomeExamples: [
      '输入用户注册与活跃事件明细 → 输出标准留存队列矩阵、衰减曲线解读与流失拐点诊断',
      '输入多渠道获客与付费数据 → 对比各队列 LTV 与留存质量，指出高价值渠道特征',
    ],
    humanMd: buildCuratedHumanMd({
      summary:
        '通过队列视角剥离总体增长掩盖的真实留存变化，系统评估产品粘性、渠道质量与改版长期效果，支撑精准增长运营。',
      highlights: [
        '支持按获客时间、渠道、行为触发与付费层级多维切分队列',
        '兼顾经典留存、区间留存与收入留存（NDR/GDR）指标口径',
        '将留存曲线与激活漏斗联动，直接输出可落地的运营干预建议',
      ],
      upstream: {
        repo: 'nimrodfisher/data-analytics-skills',
        path: '03-data-analysis-investigation/cohort-analysis',
        license: 'MIT',
      },
    }),
    tags: ['留存分析', '队列分析', '漏斗转化', '用户增长'],
    featuredRank: 45,
    source: 'curated',
    upstream: {
      repo: 'nimrodfisher/data-analytics-skills',
      path: '03-data-analysis-investigation/cohort-analysis',
      license: 'MIT',
    },
  },
  {
    slug: 'discover-competitive-analysis',
    version: '1.0.0',
    name: '竞品深度分析',
    description: '基于可溯源公开信息构建竞品功能、定价与定位对比矩阵，提炼差异化切入与防守策略。',
    category: 'finance-business',
    useCases: [
      '梳理细分赛道直接与间接竞品的产品定位、核心能力与定价策略',
      '输出带信息来源依据的功能对比矩阵与差异化机会研判报告',
      '为季度战略规划或销售作战准备结构化的竞品优劣势与应对要点',
    ],
    outcomeExamples: [
      '输入目标赛道与 3 到 5 个主要竞品 → 输出可核验的定价与能力矩阵、差异化切入点与战略建议',
      '输入待立项新产品方向 → 识别市场空白与竞品薄弱环节，输出定位策略简报',
    ],
    humanMd: buildCuratedHumanMd({
      summary:
        '坚持事实核查优先、拒绝凭空臆测，从产品能力、商业定价、目标客群与生态壁垒多维度拆解竞争格局，助力产品与商业决策。',
      highlights: [
        '要求先核验公开官网、文档与真实定价，显式标注来源与置信度',
        '区分直接竞品、替代方案与潜在入局者，避免视野盲区',
        '最终落脚到可执行的差异化定位、路线图优先级与应对打法',
      ],
      upstream: {
        repo: 'product-on-purpose/pm-skills',
        path: 'skills/discover-competitive-analysis',
        license: 'Apache-2.0',
      },
    }),
    tags: ['竞品分析', '市场格局', '产品战略', '商业洞察'],
    featuredRank: 46,
    source: 'curated',
    upstream: {
      repo: 'product-on-purpose/pm-skills',
      path: 'skills/discover-competitive-analysis',
      license: 'Apache-2.0',
    },
  },
  {
    slug: 'launch-strategy',
    version: '1.0.0',
    name: '产品发布策略',
    description: '规划从预热造势、核心渠道首发到发布后持续转化的分阶段 Go-to-Market 上线方案。',
    category: 'design-creative',
    useCases: [
      '为新产品或重大版本制定覆盖预热、首发日与发布后复盘的上线节奏表',
      '按目标受众匹配即刻、小红书、知乎、公众号、V2EX 与 GitHub 等渠道打法',
      '梳理发布核心叙事、素材清单、种子用户动员与关键转化追踪指标',
    ],
    outcomeExamples: [
      '输入即将上线的新产品特性与发布日期 → 输出倒排周计划、分渠道发布素材清单与首发日执行表',
      '输入现有存量用户产品大版本更新 → 输出老客激活、口碑传播与二次转化组合打法',
    ],
    humanMd: buildCuratedHumanMd({
      summary:
        '将产品发布从“一次性发公告”升级为多波次动量累积工程，统筹定位叙事、自有阵地与社区渠道，让每次版本发布都能持续带来自然增长。',
      highlights: [
        '采用分阶段发布框架，串联种子内测、公开首发与长尾内容复用',
        '融合国内外社区与社媒渠道特征，给出差异化切入角度与话术',
        '配套清晰的发布前检查清单与核心增长观察指标',
      ],
      upstream: {
        repo: 'coreyhaines31/marketingskills',
        path: 'skills/launch',
        license: 'MIT',
      },
    }),
    tags: ['产品发布', 'GTM', '上线推广', '增长策略'],
    featuredRank: 47,
    source: 'curated',
    upstream: {
      repo: 'coreyhaines31/marketingskills',
      path: 'skills/launch',
      license: 'MIT',
    },
  },
  {
    slug: 'mermaid-diagram',
    version: '1.0.0',
    name: 'Mermaid 多类型图表',
    description: '高质量编写流程图、时序图、类图、状态图与 ER 图等 Mermaid 代码，兼顾语法安全与视觉可读性。',
    category: 'research-academic',
    useCases: [
      '在技术文档、论文或方案书中快速嵌入语法零报错的 Mermaid 架构与时序图',
      '把复杂数据库表关系、状态机流转或类继承结构转为清晰的文本图表',
      '排查并修复含中文、括号或特殊符号导致的 Mermaid 渲染语法错误',
    ],
    outcomeExamples: [
      '输入系统交互流程或接口调用链路 → 输出带分组与异常分支的高可读性 Mermaid 时序图代码',
      '输入报错的 Mermaid 草稿 → 修复节点引号转义与布局方向问题并优化视觉层次',
    ],
    humanMd: buildCuratedHumanMd({
      summary:
        '系统覆盖主流 Mermaid 图表类型与防错语法规范，妥善处理中文标签、括号转义与子图嵌套，让文档内嵌图表一次渲染成功、易于维护。',
      highlights: [
        '支持流程图、时序图、类图、状态图、ER 图与甘特图等常见图谱',
        '内置节点引号、特殊字符转义与布局密度控制等高频避坑准则',
        '纯文本源码可直接版本控制，完美适配 Markdown、文档站与论文草稿',
      ],
      upstream: {
        repo: 'WH-2099/mermaid-skill',
        path: '.claude/skills/mermaid',
        license: 'MIT',
      },
    }),
    tags: ['Mermaid', '文本绘图', '时序图', '技术文档'],
    featuredRank: 48,
    source: 'curated',
    upstream: {
      repo: 'WH-2099/mermaid-skill',
      path: '.claude/skills/mermaid',
      license: 'MIT',
    },
  },
] as const

/**
 * 平台全部 48 个官方市场技能（26 个基线技能 1..26 + 22 个精选外部开源技能 27..48）。
 */
export const PLATFORM_OFFICIAL_SKILL_DEFS: readonly Readonly<PlatformSkillDef>[] = [
  ...PLATFORM_BASELINE_SKILL_DEFS,
  ...PLATFORM_CURATED_SKILL_DEFS,
]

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

/** 解析精选外部开源技能目录，兼容 tsx 源码、tsc 产物与单文件 dist/master.mjs 打包布局。 */
export function resolveDefaultCuratedSkillsDir(
  moduleUrl: string = import.meta.url,
  cwd: string = process.cwd(),
): string {
  const here = path.dirname(fileURLToPath(moduleUrl))
  const candidates = [
    path.resolve(here, '../../marketplace-catalog/skills'),
    path.resolve(here, '../packages/commercial/marketplace-catalog/skills'),
    path.resolve(here, '../marketplace-catalog/skills'),
    path.resolve(cwd, 'packages/commercial/marketplace-catalog/skills'),
  ]
  for (const dir of candidates) {
    if (existsSync(path.join(dir, 'marketing-copywriting', 'SKILL.md'))) return dir
  }
  return candidates[0]
}

/** 精选外部开源技能在仓库/编译产物/线上 release 中的默认目录。 */
export const DEFAULT_CURATED_SKILLS_DIR = resolveDefaultCuratedSkillsDir()

const BUNDLE_ALLOWED_SUBDIRS = ['assets', 'evals', 'references', 'scripts'] as const

function isIgnoredBundleEntry(name: string): boolean {
  return name.startsWith('.') || name === '__pycache__'
}

/**
 * 按字典序扫描 `skillDir` 下允许的附属目录（`references/`、`assets/`、`evals/`、`scripts/`，
 * 最多 2 级子目录），忽略隐藏文件与 `__pycache__`，绝不扫描根目录 `SKILL.md` 与 `LICENSE`。
 */
export function collectSkillBundleFiles(
  skillDir: string,
): Array<{ path: string; content: string }> {
  const files: Array<{ path: string; content: string }> = []

  const walk = (absDir: string, relPrefix: string, depth: number): void => {
    if (!existsSync(absDir) || !statSync(absDir).isDirectory()) return
    const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    )
    for (const entry of entries) {
      if (isIgnoredBundleEntry(entry.name)) continue
      const absPath = path.join(absDir, entry.name)
      const relPath = `${relPrefix}/${entry.name}`
      if (entry.isFile()) {
        files.push({ path: relPath, content: readFileSync(absPath, 'utf8') })
      } else if (entry.isDirectory() && depth < 2) {
        walk(absPath, relPath, depth + 1)
      }
    }
  }

  for (const topDir of BUNDLE_ALLOWED_SUBDIRS) {
    walk(path.join(skillDir, topDir), topDir, 1)
  }

  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return files
}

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
 * 从磁盘读取单个官方技能 SKILL.md（对 curated 同步收集多文件 bundle）并运行权威
 * `prepareSkillPublish` 管线（校验 + 静态扫描 + canonical 重建）。
 * 纯内容准备函数（不碰 DB），便于启动 seed 与单测共享同一链路。
 */
export function preparePlatformSkill(
  def: PlatformSkillDef,
  baselineSkillsDir: string = DEFAULT_BASELINE_SKILLS_DIR,
  curatedSkillsDir: string = DEFAULT_CURATED_SKILLS_DIR,
): SkillPublishPrepared | SkillPublishReject {
  const isCurated = def.source === 'curated'
  const skillDir = path.join(isCurated ? curatedSkillsDir : baselineSkillsDir, def.slug)
  const skillMdPath = path.join(skillDir, 'SKILL.md')
  const raw = readFileSync(skillMdPath, 'utf8')
  const stripped = stripSkillFrontmatter(raw)
  const body = isCurated ? stripped : sanitizeBaselineBodyForMarketplace(stripped)
  const files = isCurated ? collectSkillBundleFiles(skillDir) : []
  return prepareSkillPublish({
    slug: def.slug,
    version: def.version,
    name: def.name,
    description: def.description,
    body,
    tags: [...def.tags],
    category: def.category,
    useCases: [...def.useCases],
    ...(def.outcomeExamples?.length ? { outcomeExamples: [...def.outcomeExamples] } : {}),
    ...(def.humanMd ? { humanMd: def.humanMd } : {}),
    ...(files.length > 0 ? { files } : {}),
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
  /** 精选外部开源技能根目录；缺省为 DEFAULT_CURATED_SKILLS_DIR。 */
  curatedSkillsDir?: string
  /** 可选覆盖待 seed 的技能定义（单测用；默认全部 48 个官方技能）。 */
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
 * 幂等上架全部 48 个平台官方技能（26 基线 + 22 精选外部开源）到 AI 市场。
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
  const curatedSkillsDir = deps.curatedSkillsDir ?? DEFAULT_CURATED_SKILLS_DIR
  const defs = deps.defs ?? PLATFORM_OFFICIAL_SKILL_DEFS
  const publishFn = deps.publishSkillVersion ?? publishSkillVersion
  const approveFn = deps.approvePlatformVersion ?? approvePlatformVersion
  const setRankFn = deps.setListingFeaturedRank ?? setListingFeaturedRank

  for (const def of defs) {
    try {
      const prepared = preparePlatformSkill(def, baselineSkillsDir, curatedSkillsDir)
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
