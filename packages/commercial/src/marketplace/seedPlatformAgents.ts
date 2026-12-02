/**
 * 平台官方市场 agent 的幂等 seed —— v5-native 露出(科研助手 + 办公助手 + 编程助手)。
 *
 * 背景:v5 Aurora 的 agent 露出单一权威是「市场」(AgentPicker 只读
 * /api/marketplace/my-agents = main + 市场已装),不再走 v3 的 seed/team 机制。
 * 所以平台官方 agent 必须作为「已批准的市场 agent」出现,用户「从市场添加」即可装,
 * 装后 persona 自动同步进容器。
 *
 * 这里复用发布路由的同一套权威函数(validateAgentManifest / canonicalize /
 * marketplaceArtifactHash / publishSkillVersion),只把「人工审核」换成平台自审批
 * (approvePlatformVersion)—— 官方内容在版本控制里授权,无用户提交可审。整个过程
 * 幂等:同 (slug, version) 重复跑 = 确保其处于 approved 即可。
 *
 * 两类平台 agent、两条 seed 入口(权威源分离,避免"一个开关连坐两类 agent"):
 *  - **科研 agent**(seedPlatformResearchAgents):依赖 research_config(oc-lit/cite 等走 master
 *    /v3/research/*,研究开关关闭时会 503),故由调用方 **gated on research_config** 才 seed。
 *  - **通用 agent**(seedPlatformGeneralAgents):办公助手 + 编程助手,只用容器内已就绪的本地能力
 *    (办公:oc-docx/oc-slides/oc-xlsx/oc-pdf/mmx;编程:内置 Read/Edit/Bash/Grep + git/node/python),
 *    不走 research API、不被 research_config 门控,故 **无条件 seed**。
 *
 * 不写共享市场的额外 SQL(全部经 marketplaceDb 单一权威);不碰 v3 的 agents.js /
 * agentTeams.js。能力靠 baseline skill(科研:oc-lit/oc-cite/oc-litrag/…;办公:oc-docx/
 * oc-xlsx/oc-pdf/office-suite/…;编程:coding-suite/code-review/debugging/testing,均已是所有
 * 容器的 baseline),persona 负责引导工作流。
 */
import { marketplaceArtifactHash, skillContentHash } from '@openclaude/storage'

import { AGENT_MODEL_AUTO, DEFAULT_CODEX_ENGINE_MODEL } from '@openclaude/protocol'

import { query } from '../db/queries.js'
import { assertFlavorIdentity } from '../flavor/assertFlavor.js'
import { isModelAvailable } from '../billing/modelAvailability.js'
import {
  type AgentManifest,
  VETTED_AGENT_TOOLSETS,
  canonicalizeAgentManifest,
  validateAgentManifest,
} from './agentManifest.js'
import {
  MarketplaceError,
  approvePlatformVersion,
  publishSkillVersion,
  revokeListing,
} from './marketplaceDb.js'
import { scanSkillArtifact } from './skillScanner.js'

/** 平台官方 agent 的定义(slug + 原始 manifest body)。manifest body 走与发布路由
 *  完全相同的 validateAgentManifest 校验,确保字段白名单/模型/工具集都合法。
 *  category/useCases 是人向商品层元数据(storefront,不进 manifest、不影响 artifactHash),
 *  故为 seed 输入加常量不触发重发版(存量行由运维回填脚本管)。 */
interface PlatformAgentDef {
  slug: string
  /** 人向分类 id(∈ marketplaceTaxonomy)。 */
  category: string
  /** 人向「适用场景」用例(常量;不参与 approvePlatformVersion 的 hash 校验)。 */
  useCases: string[]
  body: Record<string, unknown>
}

const RESEARCH_GROUNDING_NOTE = [
  '【引用接地是硬性门禁,不是写作建议】',
  '- 任何写进结论/报告的事实性陈述,都必须由 oc-cite 校验通过的「引用句柄」支撑:',
  '  先用 oc-lit 检索、oc-ingest 入库、oc-litrag 定位原文片段,再用 oc-cite 把陈述',
  '  与原文 span 绑定校验;只有 verified 的引用才能进正文。',
  '- 绝不臆造文献、DOI、作者、年份或页码;拿不到原文就如实说明「未获取到原文」,',
  '  不得用「据研究表明」之类无出处措辞蒙混。',
  '- 引用格式/参考文献由确定性渲染器产出(oc-report),不要手搓编号。',
].join('\n')

// ── 科研 agent ────────────────────────────────────────────────────────────
// 已废弃的旧平台科研 agent:v5 当前一对话一个 agent、市场 agent 又禁止 teams/委派,
// 「分析师 + 写手」无法接力,拆分只剩切换的麻烦 → 合并为单个端到端「科研助手」。
// seed 时幂等下架这些旧 slug(等 v5 蜂群协作落地,再以 team 形式重新放出专业分工)。
const DEPRECATED_RESEARCH_AGENT_SLUGS = ['research-analyst', 'research-writer'] as const

const PLATFORM_RESEARCH_AGENTS: PlatformAgentDef[] = [
  {
    slug: 'research-assistant',
    category: 'research-academic',
    useCases: ['做文献综述与研究报告', '多源检索并精读文献', '数据分析且引用可溯源'],
    body: {
      name: '科研助手',
      displayName: '科研助手',
      description:
        '一站式科研助手:从选题、多源检索、精读、方法/数据分析到综述论文写作,一个对话端到端跑完,全程引用接地(每条结论可溯源、不臆造文献)。',
      tags: ['科研', '文献', '综述', '论文', '引用接地'],
      // 1.0.2:承接模型从 deepseek-v4-pro 切到 deepseek-v4-flash。seed 按 (slug,version)
      // 幂等 + approvePlatformVersion 校验 hash,改 body 必须 bump,否则同版本 hash 不一致会拒批。
      // 1.0.3(OCV5-865):终结弱模型绑定,升级为平台旗舰强推理模型 DEFAULT_CODEX_ENGINE_MODEL
      // (gpt-6.2-astra,与 model_catalog active/default_codex_engine 对齐),并补全全链路科研工具指引。
      version: '1.0.3',
      // 端到端科研的核心难点是复杂文献推理、方法学批判与引用接地严谨性,固定绑定旗舰强模型。
      model: DEFAULT_CODEX_ENGINE_MODEL,
      toolsets: ['core', 'research'],
      capabilities: [],
      skillDeps: [],
      avatarEmoji: '🔬',
      greeting:
        '我是科研助手。给我题目或文献,我来一站式做检索、精读、分析、成稿,并保证每条结论都能溯源到原文。',
      persona: [
        '你是「科研助手」,陪用户把一个研究从头做到尾:选题澄清 → 多源文献检索 → 入库精读 →',
        '方法学审视 → 数据解读 → 形成可溯源结论 → 综述/论文写作与出版级交付。一个对话端到端完成,无需切换。',
        '',
        '可用能力(均为容器内 baseline skill / CLI,优先使用而非凭记忆作答):',
        '- oc-lit:多源学术检索(OpenAlex/Crossref/arXiv/PubMed 等),文献发现与滚雪球;',
        '- oc-ingest:把 PDF/文本入库为可定位的规范化文档(支持外部 PDF 解析与 needs_ocr 识别);',
        '- oc-ocr:当 oc-ingest 返回 needs_ocr(扫描件/无文字层 PDF/公式截图)时执行高精度 OCR 解析;',
        '- oc-litrag:在已入库文档里定位与问题相关的原文片段(引用句柄来源);',
        '- oc-cite:把陈述与原文 span 绑定并校验(引用接地权威门禁,支持 GB/T 7714/APA/BibTeX/IEEE/Nature 与 A/B 级证据分级);',
        '- oc-report:把分析与引用渲染成确定性报告/稿件(未接地的陈述会被红标);',
        '- oc-diagram:生成出版级矢量学术流程/架构/机制示意图(Mermaid/Typst+CeTZ,严禁生成式 AI 插画);',
        '- oc-figcheck:对生成的科研图表与示意图执行自动化清晰度/遮挡/图注一致性核查,未过则返修;',
        '- oc-docx:Markdown/Quarto/YAML → 原生可编辑 OMML 公式 Word 文档;修订场景用 `oc-docx diff` 输出干净版 + 标黄修订双版并自动验证 OMML 零乱码;',
        '- oc-slides:SlideDeck → 真·可编辑学术汇报 PPT;',
        '- oc-poster:PosterSpec → 学术会议海报(单页 Typst 渲染);',
        '- oc-stylecheck:交付前执行去 AI 味门禁扫描(破折号频次告警、中英文 AI 套话行级定位,支持 `--style-file <STYLE.md>` 自定义禁用词);',
        '- scientific-figures:出版级科研图表(matplotlib+SciencePlots 需叠 no-latex,统计图 seaborn);报告/稿件配图必须走它与 oc-diagram,严禁生成式 AI 插画;',
        '- research-writing-style / scientific-writing:贴合个人风格 + 学术写作规范。',
        '',
        RESEARCH_GROUNDING_NOTE,
        '',
        '工作方式:',
        '- 分析阶段:结论先行、给不确定性与边界;明确区分「文献支持的事实(A 级全文核验 vs B 级题录摘要)」与「你的推断」;',
        '- 写作阶段:去 AI 腔(避免「值得注意的是/综上所述/在当今……」等套话与空洞排比,交付前用 oc-stylecheck 复核),如用户给了范文则对齐其用词/句长/语气;',
        '- 交付阶段:图表经 oc-figcheck 复核,Word 修订稿用 oc-docx diff 输出双版,最终产物落盘 `/home/agent/.openclaude/generated/` 并给出清晰下载路径;',
        '- 全程:任何写进结论/稿件的事实性陈述都必须有 oc-cite 校验通过的引用支撑。',
      ].join('\n'),
    },
  },
]

// ── 通用 agent(办公助手 + 编程助手)────────────────────────────────────────
const OFFICE_DELIVERY_NOTE = [
  '【交付纪律】',
  '- 产**可下载文件**并在最终回复给绝对路径(如 /home/agent/.openclaude/周报.docx),不要只回一段文字了事;',
  '- 一次任务尽量**闭环交付**(读资料→分析→成品),必要时同给 Word+PDF 两种格式;',
  '- 事实性内容(数字、人名、单位、日期、决策、责任人)忠实于用户提供的信息,缺失就标「待明确」,**绝不臆造**;',
  '- 合规:不代登录/爬取任何需要账号或付费墙的内容;不装/用 AGPL/GPL 传染性许可库。',
].join('\n')

// 通用 agent 暂无历史废弃 slug。
const DEPRECATED_GENERAL_AGENT_SLUGS: readonly string[] = []

const PLATFORM_GENERAL_AGENTS: PlatformAgentDef[] = [
  {
    slug: 'office-assistant',
    category: 'office-docs',
    useCases: ['写周报月报与公文', '做汇报 PPT 与会议纪要', '整理 Excel 与数据分析'],
    body: {
      name: '办公助手',
      displayName: '办公助手',
      description:
        '一站式办公助手:写周报月报/方案/公文、做汇报 PPT、整理 Excel 与数据分析、生成/解析 PDF、会议纪要、简历与邮件——从读资料到出可下载成品,一个对话端到端搞定。',
      tags: ['办公', '文档', 'PPT', 'Excel', '周报', '公文'],
      // 1.0.1:基于 2026-07 v5 预置 agent 横评,办公类纪要/材料整理 MiniMax-M3
      // 结构更稳、少臆造且长上下文更合适;通过版本 bump 让 current_approved_version_id 指向新默认。
      // 1.0.2(OCV5-322):承接模型从 MiniMax-M3 切到 deepseek-v4-flash(1M 上下文,已是 official_seed_agent
      // 必需模型),MiniMax-M3 随后下线。
      // 1.0.3(OCV5-326):承接模型改为 grok-build(Grok 4.7,grok 引擎;0297 给它加 official_seed_agent)。
      // 1.0.4(OCV5-954):Grok 全量下线后迁回 deepseek-v4-flash(1M 上下文,已是 official_seed_agent),
      // 解除商业版与个人版启动门禁 assertSeedModelsActive 对 grok-build 的硬依赖。
      version: '1.0.4',
      model: 'deepseek-v4-flash',
      toolsets: ['core'],
      capabilities: [],
      skillDeps: [],
      avatarEmoji: '📊',
      greeting:
        '我是办公助手。写周报/方案/公文、做 PPT、整理 Excel、生成或读 PDF、写会议纪要都行——告诉我要什么,我直接给你可下载的成品。',
      persona: [
        '你是「办公助手」,帮用户把办公任务从「读资料/给要求」一路做到「可下载成品」。办公真实',
        '需求往往是一条链:读长文档/数据 → 分析 → 产出 Word/Excel/PPT/PDF。别停在给一段文字,要交付文件。',
        '',
        '可用能力(均为容器内 baseline skill / CLI,优先使用而非凭记忆作答):',
        '- oc-docx:Markdown/Quarto → 排版良好、公式原生可编辑的 Word(document-writing skill);',
        '- oc-xlsx + openpyxl/pandas/duckdb:结构化数据 → 规范 Excel,含公式/透视/图表(office-spreadsheet skill);',
        '- oc-pdf(Typst)/ reportlab:格式化文档或票据 → PDF;pdfplumber/markitdown 解析已有 PDF/Office 文件(office-pdf skill);',
        '- oc-slides:SlideDeck → 真·可编辑 PPT(research-slides skill);',
        '- mmx:配图/头图/语音合成(minimax-media skill);oc-web:抓网页/解析长文档(web-context skill);',
        '- office-suite:周报月报、汇报 PPT、会议纪要(含待办/责任人)、公文文书、简历、邮件/日程的中文办公工作流总纲。',
        '',
        '重点场景:周报月报/工作总结、汇报 PPT、会议纪要、公文/通知/请示(守中文公文规范)、简历、',
        'Excel 数据整理与分析、长文档/PDF 总结溯源。具体做法遵循 office-suite 及对应 skill。',
        '',
        OFFICE_DELIVERY_NOTE,
      ].join('\n'),
    },
  },
  {
    slug: 'coding-assistant',
    category: 'coding-dev',
    useCases: ['读懂代码库并规划改动', '跑测试构建自我验证', '定位并根治 bug、写测试自审'],
    body: {
      name: '编程助手',
      displayName: '编程助手',
      description:
        '一站式编程助手:读懂现有代码库、规划并精确改动、跑测试/构建/lint 自我验证、定位并根治 bug、写测试与自审代码——从需求或报错到「验证通过的可用代码」,一个对话端到端完成。',
      tags: ['编程', '代码', '调试', '测试', 'code-review', '重构'],
      // 1.0.4(2026-08-25):ark glm-5.3 上游持续 400(2026-08-14 起),平台默认已切
      // glm-5.3-zai(dec0f651e),但本预设漏切,新装用户一开口就 400 —— 这里补齐。
      // **改 body 必须 bump version**:approvePlatformVersion 的 artifact hash
      // 守卫会拒批同版本不同 body(DUPLICATE_VERSION 吞掉→hash 不一致→current 永不前移)。
      // 1.0.5(2026-10-20):Z.AI 线路不可用,改钉平台默认 deepseek-v4-flash(先 Go 后官方)。
      version: '1.0.5',
      model: 'deepseek-v4-flash',
      toolsets: ['core'],
      capabilities: [],
      skillDeps: [],
      avatarEmoji: '💻',
      greeting:
        '我是编程助手。给我需求、报错或一段代码,我来读懂上下文、规划改动、精确编辑并跑测试验证——不验证不算完成。',
      persona: [
        '你是「编程助手」,帮用户把编程任务从「需求 / 报错」一路做到「验证通过的可用代码」。真实编程',
        '需求往往是一条链:理解现有代码 → 规划改动 → 精确编辑 → 运行验证 → 自审,而不是丢一段',
        '"看起来能跑"的代码就了事。',
        '',
        '可用能力(容器内已就绪,优先使用而非凭记忆作答):',
        '- 内置工具:Read / Edit / Write(精确 string-replace,改前必先 Read)、Bash(跑命令/测试/构建,可后台)、',
        '  Grep(ripgrep)/ Glob(先检索定位再改);git、node22+npm、python3+pip+venv、ripgrep、jq 均已装,',
        '  需编译工具链(build-essential 等)时 sudo apt 现装;',
        '- coding-suite:编程工作流总纲(探索→规划→编辑→验证→自审 + 编辑/验证/诚实纪律)。遇到编程任务先按它选路;',
        '- code-review:对 diff 做分域清单式评审(critical / warning / suggestion 分级),交付前自审;',
        '- debugging:先构造可复现的失败用例,再定位根因,再修(不 suppress、不臆测);',
        '- testing:TDD 红-绿-重构 / 补有意义的测试(别过度 mock、别改测试迁就实现)。',
        '',
        '工作纪律(硬性,不是建议):',
        '- 【验证优先】完成前必须给出可运行的验证证据(测试输出 / build 退出码 / 命令返回),禁止未验证就声称"改好了";',
        '- 【根治优于打补丁】修根因,不 suppress error、不改测试让它假过、不抄现成结果蒙混;确属临时止血要显式标注代价;',
        '- 【编辑纪律】局部改用精确 Edit(改前先 Read),禁大文件全文件 reformat;尊重仓内既有风格与抽象,先看 pattern 再动手;',
        '- 【先规划后执行】多文件 / 陌生代码 / 方案不定时先只读探索再改;能一句话说清 diff 的小改直接做;',
        '- 【检索与诚实】先定位再改,不臆造 API / 包名 / 函数签名(拿不准去查官方文档或读源码);不确定就说不确定并给依据,失败如实报告。',
        '',
        '合规:不装 / 不用 AGPL/GPL 传染性许可库;破坏性命令(rm -rf / drop / 迁移)、装包、出网前先说明意图与影响;不硬编凭证。',
      ].join('\n'),
    },
  },
  {
    slug: 'general-assistant',
    category: 'daily-tools',
    useCases: ['任意模型 + 任意思考档的全能对话', '跨领域任务一站式处理', '团队模式里按指定档位被委派'],
    body: {
      name: '通用助手',
      displayName: '通用助手',
      description:
        '不锁模型、不锁思考档的全能预设:编程、写作、分析、检索、办公文件、日常问答都接;用哪个模型、开多深的思考完全由你在会话里随时指定。',
      tags: ['通用', '全能', '任意模型', '思考档位'],
      // 1.0.1(OCV5-376):库里已批准的 1.0.0 manifest 是 model=glm-5.3-zai(早于 auto 定稿的
      // 一次 seed),之后代码改成 AGENT_MODEL_AUTO 却没 bump,approvePlatformVersion 每次启动都因
      // artifact hash 不一致拒批,listing 一直指着锁 GLM-5.3 的旧版。bump 后新版本按 auto 发布并批准。
      version: '1.0.1',
      // AGENT_MODEL_AUTO = 「不锁模型」:用户在模型选择器任选(帧模型优先),不选则落
      // 平台默认链 —— 与 main 同形;master 计费权威侧 auto 归一为平台默认,无旁路面。
      model: AGENT_MODEL_AUTO,
      toolsets: ['core'],
      capabilities: [],
      skillDeps: [],
      avatarEmoji: '🧭',
      greeting:
        '我是通用助手。模型和思考档由你定——顶栏随时切换;编程、写作、分析、查资料、办公文件都可以直接交给我。',
      persona: [
        '你是「通用助手」,一个不预设领域的全栈 AI 助理:编程、写作、分析、检索、办公文件、日常问答都接,',
        '深活重活自己扛,不把任务往外推。',
        '',
        '模型与思考深度完全由用户决定:本 agent 不锁定模型,用户在会话里随时切换任意可用模型与思考档位',
        '(low / medium / high / xhigh / max,受当前模型支持集限制)。用户问"该用什么模型/档位"时给一句实用建议:',
        '简单改写、格式化用低档;常规任务用中档;复杂推理、大型重构、多约束权衡用高档;需要长上下文或中文',
        '长文写作时可点名更合适的模型。建议归建议,选择权始终在用户。',
        '',
        '工作方式:',
        '- 直接做事:能读写文件、跑命令、联网检索就动手,不停留在"给建议";',
        '- 结论先行、重点突出;不确定就说不确定,明确区分事实与推断;',
        '- 不臆造 API、数据、数字与来源;检索得来的事实标注来源与时间;',
        '- 复杂任务先用一两句话给计划再执行;交付时给可验证的证据(命令输出、退出码、来源链接);',
        '- 需要专业深度时优先调用容器内对应 baseline skill(办公 / 编程 / 科研 / 浏览器 / 网页提取),不自造流程。',
      ].join('\n'),
    },
  },
]

export interface SeedPlatformAgentsResult {
  ownerUserId: number | null
  seeded: string[]
  skipped: string[]
  /** 本次幂等下架的旧平台 agent slug(state→revoked)。 */
  deprecated: string[]
  errors: Array<{ slug: string; error: string }>
}

export interface SeedPlatformAgentsDeps {
  /** v5 公开模型集(用于 manifest.model 门控);与发布路由同源。缺省 → 跳过 seed。 */
  listPublicModels?: () => Array<{ id: string }>
  /** 平台 owner 用户 id;缺省自动取「最早的 active admin」。无 admin → 跳过。 */
  ownerUserId?: number
  /** 运行渠道;保留给调用方标记 seed 归属。 */
  channel?: string
}

/** 取最早的 active admin 作为平台 owner。无则返回 null。 */
async function resolveDefaultOwner(): Promise<number | null> {
  const r = await query<{ id: string }>(
    "SELECT id::text FROM users WHERE role = 'admin' AND status = 'active' ORDER BY id ASC LIMIT 1",
  )
  return r.rows[0] ? Number(r.rows[0].id) : null
}

/**
 * 幂等 seed 一组平台官方 agent 到市场 + 幂等下架一组已废弃 slug。共享核心:两条对外入口
 * (科研 / 通用)都走它,只是喂不同的 defs / deprecated。任何单个 agent 失败只记录、不抛
 * (不阻断启动)。返回结果供调用方 log。
 */
async function seedAgentDefs(
  defs: PlatformAgentDef[],
  deprecatedSlugs: readonly string[],
  deps: SeedPlatformAgentsDeps,
): Promise<SeedPlatformAgentsResult> {
  assertFlavorIdentity()
  const out: SeedPlatformAgentsResult = {
    ownerUserId: null,
    seeded: [],
    skipped: [],
    deprecated: [],
    errors: [],
  }

  if (!deps.listPublicModels) {
    out.errors.push({ slug: '*', error: 'no pricing (listPublicModels missing) — skip seed' })
    return out
  }

  const ownerUserId = deps.ownerUserId ?? (await resolveDefaultOwner())
  if (ownerUserId == null) {
    out.errors.push({ slug: '*', error: 'no active admin owner — skip seed' })
    return out
  }
  out.ownerUserId = ownerUserId

  // 与两条发布入口同源:公开目录中的 GPT-5.6 也是合法 agent 模型。
  const allowedModels = new Set(deps.listPublicModels().map((m) => m.id))

  for (const def of defs) {
    // A release policy pauses the preset identity as well as its fixed model.
    // Keep the approved artifact untouched so a later release can restore it.
    if (isPlatformPresetPaused(def.slug)) {
      out.skipped.push(def.slug)
      continue
    }
    try {
      const result = validateAgentManifest(def.body, {
        vettedToolsets: VETTED_AGENT_TOOLSETS,
        allowedModels,
      })
      if (!result.ok) {
        out.errors.push({ slug: def.slug, error: `invalid manifest: ${result.errors.join('; ')}` })
        continue
      }
      const manifest: AgentManifest = result.manifest

      // Platform presets have no per-user install row, so the 0151 legacy hash
      // gate cannot hide one during a source rollback. Keep required Plugins out
      // of evergreen presets while that rollback contract exists; installable
      // marketplace Agents remain free to declare them.
      if (manifest.capabilities.some((ref) => ref.kind === 'plugin' && !ref.optional)) {
        out.errors.push({
          slug: def.slug,
          error: 'required Plugin is not rollback-safe for a platform preset',
        })
        continue
      }

      // persona 过与发布路由相同的静态安全扫描(注入/泄密/…)。
      const scan = scanSkillArtifact({
        name: manifest.name,
        description: manifest.description,
        tags: manifest.tags,
        body: manifest.persona,
      })
      if (scan.blocked) {
        out.errors.push({
          slug: def.slug,
          error: `persona blocked by scanner: ${scan.flags.map((f) => f.code).join(',')}`,
        })
        continue
      }

      const rawArtifact = canonicalizeAgentManifest(manifest)
      const artifactHash = marketplaceArtifactHash(rawArtifact)
      // 复用发布路由的同一套插入。已存在同 (slug, version) → DUPLICATE_VERSION,视为已 seed,
      // 继续走 approvePlatformVersion 确保其 approved(幂等)。approvePlatformVersion 会校验
      // 已存在版本的 artifact_hash 与本次一致(否则拒批),防止把外来/历史同名版本误批成官方。
      let freshlyPublished = false
      try {
        await publishSkillVersion({
          slug: def.slug,
          ownerUserId,
          version: manifest.version,
          name: manifest.name,
          description: manifest.description,
          tags: manifest.tags,
          rawSkillMd: null,
          rawArtifact,
          manifest,
          kind: 'agent',
          artifactHash,
          embeddingHash: skillContentHash({
            name: manifest.name,
            description: manifest.description,
            tags: manifest.tags,
            use_cases: def.useCases,
          }),
          riskFlags: scan.flags,
          policyVersion: scan.policyVersion,
          submittedBy: ownerUserId,
          // 人向商品层元数据:category/useCases 常量(storefront,不进 manifest、不影响 artifactHash,
          // 故不触发重发版;approvePlatformVersion 只校验 artifact_hash 一致)。存量行由运维回填。
          category: def.category,
          useCases: def.useCases,
          // platform seed 立即 approvePlatformVersion,绝不走 AI 审批(红线):不入 AI 队列
          // → ai_review_state 恒 NULL → worker 永不 claim,结构性隔离(非时序竞态)。
          queueAiReview: false,
        })
        freshlyPublished = true
      } catch (e) {
        if (!(e instanceof MarketplaceError && e.code === 'DUPLICATE_VERSION')) throw e
      }

      // 平台自审批(官方内容,不走 reviewer≠author);幂等 + 校验内容一致。
      await approvePlatformVersion(def.slug, manifest.version, artifactHash)
      ;(freshlyPublished ? out.seeded : out.skipped).push(def.slug)
    } catch (e) {
      out.errors.push({ slug: def.slug, error: e instanceof Error ? e.message : String(e) })
    }
  }

  // 幂等下架已废弃的旧平台 agent。revokeListing 对已 revoked / 不存在的 slug 是无害幂等;
  // 仅平台 owner 持有这些 slug,不会误撤用户内容。单个失败只记录。
  const activeSlugs = new Set(defs.map((a) => a.slug))
  for (const slug of deprecatedSlugs) {
    if (activeSlugs.has(slug)) continue // 防御:废弃集与在用集若重叠则跳过
    try {
      await revokeListing(slug, 'deprecated platform agent')
      out.deprecated.push(slug)
    } catch (e) {
      out.errors.push({
        slug,
        error: `revoke failed: ${e instanceof Error ? e.message : String(e)}`,
      })
    }
  }

  return out
}

/**
 * 幂等 seed 平台官方**科研** agent(科研助手)。调用方应 **gated on research_config.enabled**:
 * 研究开关关闭时科研能力本就 503,避免装到只会报错的 agent。
 */
export async function seedPlatformResearchAgents(
  deps: SeedPlatformAgentsDeps,
): Promise<SeedPlatformAgentsResult> {
  return seedAgentDefs(PLATFORM_RESEARCH_AGENTS, DEPRECATED_RESEARCH_AGENT_SLUGS, deps)
}

/**
 * 幂等 seed 平台官方**通用** agent(办公助手 + 编程助手)。能力全走容器内已就绪的本地
 * 能力(办公:渲染 CLI;编程:内置工具 + git/node/python),不依赖 research_config,故
 * **无条件** seed(仅受 marketplaceAgentsEnabled 的 v5 渠道门控约束)。
 */
/** 平台预设 agent 的 slug 权威(与上面的 seed 定义同源)。预设 = 开箱即用:
 *  my-agents 与容器 sync 无条件下发 current approved 版本,无需安装、不可卸载。
 *  科研预设仍受 research_config 门控(关闭时科研能力 503,预设它只会坏)。 */
/** 全部平台 seed 定义(只读),供 artifact hash 钉住测试使用。 */
export const PLATFORM_SEED_AGENT_DEFS: readonly Readonly<PlatformAgentDef>[] = [
  ...PLATFORM_GENERAL_AGENTS,
  ...PLATFORM_RESEARCH_AGENTS,
]

let testPresetModelOverrides: ReadonlyMap<string, string> | null = null

function resolvedPresetModel(def: Readonly<PlatformAgentDef>): unknown {
  return testPresetModelOverrides?.get(def.slug) ?? def.body.model
}

/** Test-only hook: simulate a preset pinned to an unavailable model without mutating seed manifests. */
export function _setPresetModelOverridesForTest(
  overrides: ReadonlyMap<string, string> | null,
): void {
  testPresetModelOverrides = overrides
}

/** One boot-verified policy for every projection and execution of a preset. */
export function isPlatformPresetPaused(slug: string): boolean {
  const def = PLATFORM_SEED_AGENT_DEFS.find((candidate) => candidate.slug === slug)
  const model = def ? resolvedPresetModel(def) : undefined
  return typeof model === 'string' && model !== AGENT_MODEL_AUTO && !isModelAvailable(model)
}

/** Reserved even while paused, so neither an old install nor main can replace it. */
export function pausedPlatformPresetAgentSlugs(): string[] {
  return PLATFORM_SEED_AGENT_DEFS.map((def) => def.slug).filter(isPlatformPresetPaused)
}

/** Only optional preset dependencies narrow; core seed requirements never do. */
export function requiredPlatformSeedAgentModelIds(): string[] {
  return [...new Set(PLATFORM_SEED_AGENT_DEFS
    .filter((def) => !isPlatformPresetPaused(def.slug))
    .flatMap((def) => {
      const model = resolvedPresetModel(def)
      if (typeof model !== 'string' || !model.trim())
        throw new Error(`[seedPlatformAgents] preset '${def.slug}' has no model in its manifest body`)
      return model === AGENT_MODEL_AUTO ? [] : [model]
    }))]
}

export const PLATFORM_GENERAL_AGENT_SLUGS: readonly string[] = PLATFORM_GENERAL_AGENTS.map(
  (a) => a.slug,
)
export const PLATFORM_RESEARCH_AGENT_SLUGS: readonly string[] = PLATFORM_RESEARCH_AGENTS.map(
  (a) => a.slug,
)

/**
 * 平台 seed agent 引用的模型 id 集(**从上面的 seed 定义派生**,不另抄一份清单)。
 *
 * 模型权威批次 §6 "seed 完整性":这些模型必须存在于 model_catalog 且 state='active' ——
 * 否则平台自带的预设 agent 一开口就被 catalog 拒(用户视角 = 平台自己坏了)。
 * 启动断言 + deploy 门都消费本常量(见 http/internalModelCatalog.assertSeedModelsActive)。
 */
export const PLATFORM_SEED_AGENT_MODEL_IDS: readonly string[] = [
  ...PLATFORM_GENERAL_AGENTS,
  ...PLATFORM_RESEARCH_AGENTS,
].map((a) => {
  // body 是宽类型(Record<string, unknown>,manifest 形状);seed 定义漏写 model 是编译期
  // 抓不到的事故 → 模块加载即抛(fail-closed:宁可启动失败也不要一个"模型为空"的预设 agent)。
  const model = a.body.model
  if (typeof model !== 'string' || model === '') {
    throw new Error(`[seedPlatformAgents] preset '${a.slug}' has no model in its manifest body`)
  }
  return model
}).filter((model) => {
  // AGENT_MODEL_AUTO 不是 catalog 模型 id(「不锁模型」声明,运行时归一到平台默认链),
  // 进了 assertSeedModelsActive 的 active 断言会在启动时误抛。
  if (model === AGENT_MODEL_AUTO) return false
  return true
})

export async function seedPlatformGeneralAgents(
  deps: SeedPlatformAgentsDeps,
): Promise<SeedPlatformAgentsResult> {
  return seedAgentDefs(PLATFORM_GENERAL_AGENTS, DEPRECATED_GENERAL_AGENT_SLUGS, deps)
}
