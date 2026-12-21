import { type Static, Type } from '@sinclair/typebox'

// ════════════════════════════════════════════════════════════════════════
// v5 商业版 · 科研 Agent 子系统 — 共享数据契约(前后端 + master + CLI 共用)
//
// 设计权威:docs/research-agent/IMPLEMENTATION_PLAN.md(经 3 轮 Codex 终审)。
//
// 核心不变量(引用接地红线):
//   - 证据权威 100% 由 master 从源字节铸造(NormalizedDocument / Span),
//     权威 span 文本存 master `research_documents`。
//   - QuoteHandle 由 master 服务端切片铸造(text = 权威 span 子串),容器/LLM
//     无法发明或篡改 quote 文本。
//   - Claim.status='verified' 只能由 master 的 oc-cite check 铸造;LLM/容器
//     提交的 status 一律忽略(见 ClaimStatus 注释)。
//   - fail-closed:未接地 claim 标 unsupported / unchecked(红标 / 移入未核查),
//     **不整篇拒答**。
// ════════════════════════════════════════════════════════════════════════

// ───────────────────────────────────────────────
// 0) 基础别名
// ───────────────────────────────────────────────

/** 文献语言。中文文献走"标题+作者+期刊+年"模糊匹配,不靠纯 DOI。 */
export const DocLang = Type.Union([
  Type.Literal('zh'),
  Type.Literal('en'),
  Type.Literal('other'),
])
export type DocLang = Static<typeof DocLang>

/** 引用格式样式。GB/T 7714-2015 / gb-t-7714 是中文国标;同时支持 APA / BibTeX / IEEE / Nature。 */
export const CitationStyle = Type.Union([
  Type.Literal('gb-t-7714-2015'),
  Type.Literal('gb-t-7714'),
  Type.Literal('apa'),
  Type.Literal('bibtex'),
  Type.Literal('ieee'),
  Type.Literal('nature'),
])
export type CitationStyle = Static<typeof CitationStyle>

/**
 * 证据来源分级:
 *   - 'A': 本地权威全文逐字核验(绑定本地 docId + spanId / quote-bound)
 *   - 'B': 仅摘要/题录元数据(未绑定本地原文 span)
 */
export const EvidenceGrade = Type.Union([
  Type.Literal('A'),
  Type.Literal('B'),
])
export type EvidenceGrade = Static<typeof EvidenceGrade>

export function resolveEvidenceGrade(input: {
  /** 调用方声明等级:仅允许显式降级为 'B',绝不凭自报提升为权威 'A'。 */
  evidenceGrade?: EvidenceGrade | null
  docId?: string | null
  spanId?: string | null
  quoteBound?: boolean
  /** 上层已完成本地库归属与引文绑定核验后的权威布尔信号。 */
  localEvidenceVerified?: boolean
}): EvidenceGrade {
  if (input.evidenceGrade === 'B') return 'B'
  if (typeof input.localEvidenceVerified === 'boolean') {
    return input.localEvidenceVerified ? 'A' : 'B'
  }
  if (input.quoteBound === true) return 'A'
  if (input.quoteBound === false) return 'B'
  const hasLocalSpan =
    typeof input.docId === 'string' &&
    input.docId.trim().length > 0 &&
    typeof input.spanId === 'string' &&
    input.spanId.trim().length > 0
  return hasLocalSpan ? 'A' : 'B'
}

// ───────────────────────────────────────────────
// 1) 文献元数据(oc-lit 多源检索产出)
// ───────────────────────────────────────────────

export const Author = Type.Object({
  name: Type.String(),
  /** 可选结构化名(Crossref given / PubMed initials),便于精确格式化 APA/IEEE/Nature。 */
  given: Type.Optional(Type.String()),
  /** 可选结构化姓(Crossref family / PubMed surname)。 */
  family: Type.Optional(Type.String()),
  /** OpenAlex / ORCID 作者 id,缺失常见(中文文献尤甚)。 */
  id: Type.Optional(Type.String()),
})
export type Author = Static<typeof Author>

/** 开放获取信息。OA 全文走 OA 源 + 用户自带文件,绝不代爬付费墙。 */
export const OpenAccess = Type.Object({
  isOA: Type.Boolean(),
  url: Type.Optional(Type.String()),
  license: Type.Optional(Type.String()),
  /** 'unpaywall' | 'openalex' | 'doaj' | 'ncpssd' | 'publisher' 等。 */
  source: Type.Optional(Type.String()),
})
export type OpenAccess = Static<typeof OpenAccess>

/**
 * 文献元数据记录。多源(OpenAlex/Crossref/S2/Unpaywall/arXiv/ncpssd)去重后的
 * 归一记录。`identifiersVerified` 仅在经 oc-cite verify 回查命中可信记录后为 true。
 */
export const SourceRecord = Type.Object({
  /** 稳定内部 id(DOI 优先;缺 DOI 用 标题+作者+年 归一 key 的 hash)。 */
  id: Type.String(),
  title: Type.String(),
  authors: Type.Array(Author),
  year: Type.Optional(Type.Integer()),
  venue: Type.Optional(Type.String()),
  volume: Type.Optional(Type.String()),
  issue: Type.Optional(Type.String()),
  pages: Type.Optional(Type.String()),
  publisher: Type.Optional(Type.String()),
  doi: Type.Optional(Type.String()),
  arxivId: Type.Optional(Type.String()),
  openalexId: Type.Optional(Type.String()),
  /** PubMed PMID(R5 Phase B:resolvePmid 铸造;additive optional,旧数据兼容)。 */
  pmid: Type.Optional(Type.String()),
  /** NASA ADS bibcode(R5 Phase B:resolveAds 铸造,19 字符形态)。 */
  adsBibcode: Type.Optional(Type.String()),
  crossrefType: Type.Optional(Type.String()),
  citationCount: Type.Optional(Type.Integer()),
  oa: Type.Optional(OpenAccess),
  lang: Type.Optional(DocLang),
  /** 是否被撤稿 / 关注(Retraction Watch via Crossref)。null=未查。 */
  retracted: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
  /** 经 oc-cite identifier 闸命中可信记录(DOI/arXiv/OpenAlex/Crossref ≥1)。 */
  identifiersVerified: Type.Optional(Type.Boolean()),
  /** 证据来源分级(A=本地全文逐字核验, B=仅摘要/题录元数据;缺省由调用方按本地绑定推导)。 */
  evidenceGrade: Type.Optional(EvidenceGrade),
})
export type SourceRecord = Static<typeof SourceRecord>

// ───────────────────────────────────────────────
// 2) 不可变解析文档(oc-ingest,master 从字节铸造 — 证据权威源)
// ───────────────────────────────────────────────

/** 归一化页面包围盒 [x0, y0, x1, y1]，每项范围 [0, 1]（左上角原点）。 */
export const NormalizedBbox = Type.Tuple([
  Type.Number({ minimum: 0, maximum: 1 }),
  Type.Number({ minimum: 0, maximum: 1 }),
  Type.Number({ minimum: 0, maximum: 1 }),
  Type.Number({ minimum: 0, maximum: 1 }),
])
export type NormalizedBbox = Static<typeof NormalizedBbox>

/**
 * 可寻址 span。`text` 是 master 从源字节解析出的**权威副本**;quote 校验靠
 * 回查本 span + [charStart,charEnd] range 子串(非 hash 相等)。
 */
export const Span = Type.Object({
  spanId: Type.String(),
  /** 章节路径,如 ["3", "3.2"];用于交叉引用与定位。 */
  sectionPath: Type.Array(Type.String()),
  charStart: Type.Integer(),
  charEnd: Type.Integer(),
  text: Type.String(),
  /** 可选 1-based 原文页码（由 PDF 版面提取器写入，供精确溯源与树索引使用）。 */
  page: Type.Optional(Type.Integer({ minimum: 1 })),
  /** 可选归一化页内包围盒 [x0, y0, x1, y1]（0..1，左上角原点）。 */
  bbox: Type.Optional(NormalizedBbox),
})
export type Span = Static<typeof Span>

/** 无向量树状目录索引节点（PageIndex 风格，缓存于 normalized_json.treeIndex，零 DDL）。 */
export const DocumentTreeNode = Type.Object({
  /** 节点 ID（如 "n0", "n1"）。 */
  nodeId: Type.String(),
  /** 父节点 ID（顶层节点省略）。 */
  parentId: Type.Optional(Type.String()),
  /** 子节点 ID 列表（有序）。 */
  childIds: Type.Array(Type.String()),
  /** 章节标题或页窗标题。 */
  title: Type.String(),
  /** 节点层级（1-based）。 */
  level: Type.Integer({ minimum: 1 }),
  /** 完整章节路径。 */
  sectionPath: Type.Array(Type.String()),
  /** 该节点直接归属的权威 spanId 列表。 */
  spanIds: Type.Array(Type.String()),
  /** 覆盖页码起始（1-based，可选）。 */
  startPage: Type.Optional(Type.Integer({ minimum: 1 })),
  /** 覆盖页码结束（1-based，可选）。 */
  endPage: Type.Optional(Type.Integer({ minimum: 1 })),
  /** 节点简明摘要（供无向量树状推理定位用）。 */
  summary: Type.String(),
})
export type DocumentTreeNode = Static<typeof DocumentTreeNode>

/** 文档无向量树状目录索引（缓存于 NormalizedDocument.treeIndex，零 DDL）。 */
export const DocumentTreeIndex = Type.Object({
  version: Type.Literal(1),
  builtAt: Type.String(),
  summarySource: Type.Union([Type.Literal('llm'), Type.Literal('extractive')]),
  rootIds: Type.Array(Type.String()),
  nodes: Type.Array(DocumentTreeNode),
})
export type DocumentTreeIndex = Static<typeof DocumentTreeIndex>

/** GROBID 抽出的参考文献题录。 */
export const ReferenceEntry = Type.Object({
  raw: Type.String(),
  title: Type.Optional(Type.String()),
  doi: Type.Optional(Type.String()),
  year: Type.Optional(Type.Integer()),
})
export type ReferenceEntry = Static<typeof ReferenceEntry>

/**
 * 归一文档。**只由 master 从源字节铸造**,存 `research_documents`。
 * `docId` 由内容派生(sha256 over 规范化 span 序列),容器无法冒名替换。
 */
export const NormalizedDocument = Type.Object({
  docId: Type.String(),
  contentSha256: Type.String(),
  sourceBlobId: Type.Optional(Type.String()),
  lang: DocLang,
  title: Type.Optional(Type.String()),
  spans: Type.Array(Span),
  references: Type.Array(ReferenceEntry),
  /** 可选无向量树状目录索引缓存（零 DDL，存 JSONB）。 */
  treeIndex: Type.Optional(DocumentTreeIndex),
  /**
   * **master 建立的**文档出版身份(含 DOI/arXiv 等)。只有 master 通过可信渠道确立
   * doc↔文献的对应(如 master 自己从 resolved DOI 的 OA 全文下载并解析)时才设。
   * 用户**上传**的文档此字段为空 —— 即"无可信出版身份",其 quote 只能 quote-bound,
   * 不能冒充某已发表文献(防"上传任意文本 + 挂真 DOI"伪造,见 oc-cite check)。
   */
  verifiedSource: Type.Optional(SourceRecord),
})
export type NormalizedDocument = Static<typeof NormalizedDocument>

/** 容器侧拿到的文档摘要(权威 span 文本留 master,这里只给大纲)。 */
export const DocumentOutline = Type.Object({
  docId: Type.String(),
  lang: DocLang,
  title: Type.Optional(Type.String()),
  /** 章节标题大纲(path + heading)。 */
  sections: Type.Array(
    Type.Object({
      path: Type.Array(Type.String()),
      heading: Type.String(),
    }),
  ),
  spanCount: Type.Integer(),
  /** 扫描件无文字层且未开 OCR 时,master 回 needs_ocr=true,不静默产空。 */
  needsOcr: Type.Optional(Type.Boolean()),
  /** 课题 chat_projects.id。可选:旧客户端忽略未知字段不崩。 */
  projectId: Type.Optional(Type.String()),
})
export type DocumentOutline = Static<typeof DocumentOutline>

// ───────────────────────────────────────────────
// 3) Quote handle — 唯一可写素材(master 服务端铸造)
// ───────────────────────────────────────────────

/**
 * verbatim quote 句柄。**master 铸造**:text = 权威 span.text[charStart:charEnd]。
 * 这是写作时**唯一可引用素材** —— LLM 只能引用既有 handle,无法发明 quote 文本。
 */
export const QuoteHandle = Type.Object({
  id: Type.String(),
  /** 关联的 SourceRecord.id(用于角标 → 文献映射)。 */
  sourceId: Type.String(),
  docId: Type.String(),
  spanId: Type.String(),
  charStart: Type.Integer(),
  charEnd: Type.Integer(),
  /** canonical quote 文本(master 取);渲染/展示直接用这个。 */
  text: Type.String(),
  /** 检索得分(召回排序用,非权威信号)。 */
  score: Type.Optional(Type.Number()),
  /** 证据分级(绑定本地 docId+spanId 默认为 'A')。 */
  evidenceGrade: Type.Optional(EvidenceGrade),
  /** 可选 1-based 原文页码。 */
  page: Type.Optional(Type.Integer({ minimum: 1 })),
  /** 可选归一化页内包围盒 [x0, y0, x1, y1]（0..1）。 */
  bbox: Type.Optional(NormalizedBbox),
  /** 可选章节路径（用于 UI 与长文档溯源）。 */
  sectionPath: Type.Optional(Type.Array(Type.String())),
})
export type QuoteHandle = Static<typeof QuoteHandle>

/** oc-litrag 检索模式：auto（按文档结构自适应）、hybrid（词面+向量）、tree（无向量树状推理）。 */
export const LitragQueryMode = Type.Union([
  Type.Literal('auto'),
  Type.Literal('hybrid'),
  Type.Literal('tree'),
])
export type LitragQueryMode = Static<typeof LitragQueryMode>

/** 树状推理轨迹条目（记录每篇文档选中的章节节点与简短理由）。 */
export const LitragTreeTraceEntry = Type.Object({
  docId: Type.String(),
  nodeIds: Type.Array(Type.String()),
  reason: Type.Optional(Type.String()),
})
export type LitragTreeTraceEntry = Static<typeof LitragTreeTraceEntry>

/** oc-litrag query 请求。docIds / projectId 均可选(flag 关时 proxy 仍要求 docIds)。 */
export const LitragQueryRequest = Type.Object({
  query: Type.String(),
  docIds: Type.Optional(Type.Array(Type.String())),
  projectId: Type.Optional(Type.String()),
  topK: Type.Optional(Type.Integer()),
  mode: Type.Optional(LitragQueryMode),
})
export type LitragQueryRequest = Static<typeof LitragQueryRequest>

/** oc-litrag query 响应。truncated/docCount/projectId 仅课题范围路径出现。 */
export const LitragQueryResult = Type.Object({
  quotes: Type.Array(QuoteHandle),
  missing: Type.Array(Type.String()),
  truncated: Type.Optional(Type.Boolean()),
  docCount: Type.Optional(Type.Integer()),
  projectId: Type.Optional(Type.String()),
  modeUsed: Type.Optional(
    Type.Union([Type.Literal('tree'), Type.Literal('hybrid'), Type.Literal('lexical')]),
  ),
  treeTrace: Type.Optional(Type.Array(LitragTreeTraceEntry)),
})
export type LitragQueryResult = Static<typeof LitragQueryResult>

/** oc-litrag tree 请求与响应。 */
export const LitragTreeRequest = Type.Object({
  docId: Type.String(),
  rebuild: Type.Optional(Type.Boolean()),
})
export type LitragTreeRequest = Static<typeof LitragTreeRequest>

export const LitragTreeResult = Type.Object({
  docId: Type.String(),
  title: Type.Optional(Type.String()),
  lang: DocLang,
  spanCount: Type.Integer(),
  treeIndex: DocumentTreeIndex,
})
export type LitragTreeResult = Static<typeof LitragTreeResult>

// ───────────────────────────────────────────────
// 4) Claim 与证据 manifest
// ───────────────────────────────────────────────

/**
 * claim 接地状态。**只能由 master oc-cite check 铸造**:
 *   - verified:**quote-bound**(quote ref 命中权威 span 且 range 合法)且其支撑文档
 *               若有 master 建立的出版身份(verifiedSource)则该身份 resolved 且未撤稿。
 *               用户上传文档无出版身份 → 仍可 verified(quote-bound),但此时
 *               `verdict.identifierVerified=false`(诚实:不冒充已发表文献,不附 DOI)。
 *               消费方(UI/渲染)须读 `verdict.identifierVerified` 区分"已发表文献接地"
 *               与"上传文档接地"。注意:verified ≠ 语义蕴含(真 quote 也可能被过度解读);
 *               P1.5 接 MiniCheck 后增 'supported'(蕴含)层。
 *   - unsupported:有 support 但校验未过(quote ref 不命中 / range 越界 / 出版身份撤稿 /
 *                  出版身份 identifier 未命中)→ 红标。
 *   - unchecked:尚未经 oc-cite(或无 support)→ 移入"未核查"。
 * LLM/容器在 manifest 里提交的任何 status / sourceId / sources 一律被 master 忽略/覆盖。
 */
export const ClaimStatus = Type.Union([
  Type.Literal('verified'),
  Type.Literal('unsupported'),
  Type.Literal('unchecked'),
])
export type ClaimStatus = Static<typeof ClaimStatus>

/** claim 对 quote 的引用(可带句内偏移,供 UI 高亮)。 */
export const QuoteRef = Type.Object({
  quoteId: Type.String(),
  /** 正文中角标落点的字符偏移(可选,UI 用)。 */
  offset: Type.Optional(Type.Integer()),
})
export type QuoteRef = Static<typeof QuoteRef>

/** master oc-cite check 对单条 claim 的判定明细。 */
export const ClaimVerdict = Type.Object({
  /** 'oc-cite' | 'minicheck'(P1.5)。 */
  verifier: Type.String(),
  /** quote-bound 是否成立(全部 quote ref 命中权威 span 且 range 合法)。 */
  quoteBound: Type.Boolean(),
  /** 引用文献 identifier 是否经回查命中可信记录。 */
  identifierVerified: Type.Boolean(),
  /** 是否命中撤稿/关注。 */
  retracted: Type.Boolean(),
  /** P1.5 MiniCheck 蕴含分(0~1),MVP 缺省。 */
  entailmentScore: Type.Optional(Type.Number()),
  /** 证据来源分级(A=本地全文逐字核验, B=仅摘要/题录元数据)。 */
  evidenceGrade: Type.Optional(EvidenceGrade),
  note: Type.Optional(Type.String()),
})
export type ClaimVerdict = Static<typeof ClaimVerdict>

/** 单条论断 MiniCheck 交互式核验分级。 */
export const ClaimEntailmentVerdict = Type.Union([
  Type.Literal('supported'),
  Type.Literal('weak'),
  Type.Literal('unsupported'),
  Type.Literal('unavailable'),
])
export type ClaimEntailmentVerdict = Static<typeof ClaimEntailmentVerdict>

/** POST /api/me/research/verify-claim 请求体。 */
export const VerifyClaimRequest = Type.Object({
  claim: Type.String(),
  docId: Type.Optional(Type.String()),
  spanId: Type.Optional(Type.String()),
  quotes: Type.Optional(Type.Array(Type.String())),
})
export type VerifyClaimRequest = Static<typeof VerifyClaimRequest>

/** POST /api/me/research/verify-claim 响应体。 */
export const VerifyClaimResponse = Type.Object({
  verdict: ClaimEntailmentVerdict,
  score: Type.Union([Type.Number(), Type.Null()]),
  threshold: Type.Number(),
  explanation: Type.String(),
  evidenceGrade: EvidenceGrade,
  backend: Type.Union([
    Type.Literal('http'),
    Type.Literal('llm'),
    Type.Literal('off'),
  ]),
  docId: Type.Optional(Type.String()),
  spanId: Type.Optional(Type.String()),
  page: Type.Optional(Type.Integer({ minimum: 1 })),
  retracted: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
})
export type VerifyClaimResponse = Static<typeof VerifyClaimResponse>

/** 正文论断。claim 文本由 LLM 自由产出,但 support 必须指向真实 QuoteHandle。 */
export const Claim = Type.Object({
  id: Type.String(),
  text: Type.String(),
  supports: Type.Array(QuoteRef),
  status: ClaimStatus,
  verdict: Type.Optional(ClaimVerdict),
  /** 证据来源分级(A=本地全文逐字核验, B=仅摘要/题录元数据;缺省按是否绑定本地 span 推导)。 */
  evidenceGrade: Type.Optional(EvidenceGrade),
})
export type Claim = Static<typeof Claim>

/** 五道闸单项结果(方案 §5)。 */
export const GateResult = Type.Object({
  passed: Type.Boolean(),
  /** 命中/未过的条目数,用于 UI 与验收统计。 */
  checked: Type.Integer(),
  failed: Type.Integer(),
  detail: Type.Optional(Type.String()),
})
export type GateResult = Static<typeof GateResult>

/**
 * 证据 manifest — researcher 产出 + master oc-cite check 回填。前后端引用接地的
 * 权威数据契约;UI 的角标、EvidencePopover、未核查段全部从这里渲染(非裸 markdown)。
 */
export const EvidenceManifest = Type.Object({
  sources: Type.Array(SourceRecord),
  quotes: Type.Array(QuoteHandle),
  claims: Type.Array(Claim),
  /** 接地覆盖率(验收硬指标:无"看起来合理的假引用"漏出)。 */
  coverage: Type.Object({
    verifiedClaims: Type.Integer(),
    totalClaims: Type.Integer(),
  }),
  /** 四道闸(MVP)/ 五~六道(P1.5+)结果。 */
  gates: Type.Object({
    quoteFirst: GateResult,
    claimBound: GateResult,
    identifier: GateResult,
    retraction: GateResult,
    /** P1.5 MiniCheck 支持判定。 */
    minicheck: Type.Optional(GateResult),
  }),
})
export type EvidenceManifest = Static<typeof EvidenceManifest>

// ───────────────────────────────────────────────
// 5) 报告结构(章节/编号/交叉引用由引擎保证,非 LLM 即兴)
// ───────────────────────────────────────────────

export const Figure = Type.Object({
  id: Type.String(),
  /** 产物相对路径(SciencePlots 出图;禁生成式插画)。 */
  path: Type.String(),
  caption: Type.String(),
  /** 'plot' | 'diagram'(Mermaid/TikZ);禁 'generated-illustration'。 */
  kind: Type.Union([Type.Literal('plot'), Type.Literal('diagram')]),
})
export type Figure = Static<typeof Figure>

export const ReportSection = Type.Object({
  id: Type.String(),
  heading: Type.String(),
  level: Type.Integer(),
  /** 正文 markdown;引用角标以 [[claim:<id>]] 占位,渲染时由引擎按 manifest 解析。 */
  bodyMd: Type.String(),
  claimRefs: Type.Array(Type.String()),
})
export type ReportSection = Static<typeof ReportSection>

/**
 * 报告 schema(确定性产物层输入)。Quarto/Typst 引擎据此管章节/编号/交叉引用/CSL,
 * LLM 不碰排版。
 */
export const ReportSchema = Type.Object({
  title: Type.String(),
  abstract: Type.Optional(Type.String()),
  sections: Type.Array(ReportSection),
  figures: Type.Array(Figure),
  /** 参考文献(SourceRecord.id 列表,按出现顺序)。 */
  bibliography: Type.Array(Type.String()),
  csl: CitationStyle,
})
export type ReportSchema = Static<typeof ReportSchema>

// ───────────────────────────────────────────────
// 5.5) 演示产物:slides / poster(确定性渲染输入)
// ───────────────────────────────────────────────

/** 单页幻灯。bullets 精简(每页 ≤ ~6 条);figure 走 SciencePlots/Mermaid 路径,禁生成式插画。 */
export const Slide = Type.Object({
  heading: Type.String(),
  bullets: Type.Array(Type.String()),
  /** 可选配图相对路径(已生成的图)。 */
  figure: Type.Optional(Type.String()),
  /** 可选讲稿备注(不上屏)。 */
  notes: Type.Optional(Type.String()),
})
export type Slide = Static<typeof Slide>

/** 幻灯片组(oc-slides 输入)。theme=design-token 主题名,引擎据此确定性排版。 */
export const SlideDeck = Type.Object({
  title: Type.String(),
  subtitle: Type.Optional(Type.String()),
  author: Type.Optional(Type.String()),
  /** 主题(design-token):default / nature / ieee / dark 等;引擎映射,LLM 不碰样式。 */
  theme: Type.Optional(Type.String()),
  slides: Type.Array(Slide),
})
export type SlideDeck = Static<typeof SlideDeck>

/** 海报单块(标题 + 内容 markdown,可带图)。 */
export const PosterSection = Type.Object({
  heading: Type.String(),
  bodyMd: Type.String(),
  figure: Type.Optional(Type.String()),
})
export type PosterSection = Static<typeof PosterSection>

/** 学术海报(oc-poster 输入,单页 Typst 渲染)。 */
export const PosterSpec = Type.Object({
  title: Type.String(),
  authors: Type.Optional(Type.String()),
  affiliation: Type.Optional(Type.String()),
  theme: Type.Optional(Type.String()),
  /** 列数(2~4,海报常用 3 列)。 */
  columns: Type.Optional(Type.Integer()),
  sections: Type.Array(PosterSection),
})
export type PosterSpec = Static<typeof PosterSpec>

// ───────────────────────────────────────────────
// 6) oc-cite 输出
// ───────────────────────────────────────────────

/** 单个 identifier 的回查 + 撤稿 + 格式化结果。 */
export const CitationVerdict = Type.Object({
  /** 输入 identifier(doi:/arxiv:/openalex: 前缀)。 */
  identifier: Type.String(),
  /** 是否命中可信记录(闸③)。 */
  resolved: Type.Boolean(),
  record: Type.Optional(SourceRecord),
  /** 是否撤稿/关注(闸④);null=未查。 */
  retracted: Type.Union([Type.Boolean(), Type.Null()]),
  bibtex: Type.Optional(Type.String()),
  gbt7714: Type.Optional(Type.String()),
  apa: Type.Optional(Type.String()),
  ieee: Type.Optional(Type.String()),
  nature: Type.Optional(Type.String()),
  /** 证据来源分级(A=本地全文逐字核验, B=仅摘要/题录元数据)。 */
  evidenceGrade: Type.Optional(EvidenceGrade),
  /** 未命中/不可用时的结构化原因(如 'ads_token_not_configured');R5 Phase B。 */
  reason: Type.Optional(Type.String()),
  /** 原因对应的上游获取指引(如 ADS token 生成路径)。 */
  hint: Type.Optional(Type.String()),
})
export type CitationVerdict = Static<typeof CitationVerdict>

// ───────────────────────────────────────────────
// 7) 产物交付
// ───────────────────────────────────────────────

export const ResearchArtifactKind = Type.Union([
  Type.Literal('report'),
  Type.Literal('slides'),
  Type.Literal('poster'),
  Type.Literal('bib'),
  Type.Literal('code'),
  Type.Literal('data'),
  Type.Literal('figure'),
])
export type ResearchArtifactKind = Static<typeof ResearchArtifactKind>

/** 产物索引项。容器路径经 /api/media-sign 签名交付(单一 artifact 权威)。 */
export const ResearchArtifact = Type.Object({
  kind: ResearchArtifactKind,
  path: Type.String(),
  mime: Type.Optional(Type.String()),
  sizeBytes: Type.Optional(Type.Integer()),
  sha256: Type.Optional(Type.String()),
  /** 临时签名 URL(5min TTL),由前端在展示时获取。 */
  signedUrl: Type.Optional(Type.String()),
})
export type ResearchArtifact = Static<typeof ResearchArtifact>

// ───────────────────────────────────────────────
// 8) durable job / phase checkpoint(状态镜像;权威在 master PG)
// ───────────────────────────────────────────────

/**
 * 相位级 checkpoint 粒度(方案 §8)。多小时科研任务可按相位恢复,中断不丢
 * 已完成相位。
 */
export const ResearchPhase = Type.Union([
  Type.Literal('search_plan'),
  Type.Literal('metadata_results'),
  Type.Literal('pdf_ingested'),
  Type.Literal('quote_indexed'),
  Type.Literal('claims_extracted'),
  Type.Literal('citations_verified'),
  Type.Literal('report_rendered'),
])
export type ResearchPhase = Static<typeof ResearchPhase>

export const ResearchJobKind = Type.Union([
  Type.Literal('ingest'),
  Type.Literal('index'),
  Type.Literal('cite_check'),
  Type.Literal('lit_search'),
  Type.Literal('render'),
  Type.Literal('research_task'),
])
export type ResearchJobKind = Static<typeof ResearchJobKind>

export const ResearchJobStatus = Type.Union([
  Type.Literal('queued'),
  Type.Literal('running'),
  Type.Literal('completed'),
  Type.Literal('failed'),
  Type.Literal('interrupted'),
])
export type ResearchJobStatus = Static<typeof ResearchJobStatus>

/** 容器轮询 /v3/research/job/poll 拿到的 job 状态视图。 */
export const ResearchJobView = Type.Object({
  requestId: Type.String(),
  kind: ResearchJobKind,
  status: ResearchJobStatus,
  phase: Type.Optional(ResearchPhase),
  /** 已完成相位(供 resume / 进度展示)。 */
  completedPhases: Type.Array(ResearchPhase),
  result: Type.Optional(Type.Unknown()),
  error: Type.Optional(Type.String()),
})
export type ResearchJobView = Static<typeof ResearchJobView>

// ───────────────────────────────────────────────
// 9) 纯结构不变量(master oc-cite check + 测试共用)
// ───────────────────────────────────────────────

/**
 * manifest 的**纯结构**不变量(不碰证据权威,只查引用闭合性)。master oc-cite
 * check 在做权威校验前先跑这一层快筛;前端也可用它判断是否可安全渲染角标。
 *
 * 不变量:
 *   I1. 每条 claim.supports 引用的 quoteId 必须存在于 manifest.quotes。
 *   I2. status='verified' 的 claim 必须有 ≥1 个 support(verified 不能凭空)。
 *   I3. 每个 quote.sourceId 必须存在于 manifest.sources。
 *   I4. coverage.verifiedClaims 必须 == 实际 status='verified' 的 claim 数。
 *
 * 注意:这些只保证"引用闭合"。"quote 文本是否真为权威 span 子串""identifier
 * 是否真命中"由 master oc-cite 用 research_documents + 外部回查铸造,**不在此层**。
 */
export function checkManifestStructuralInvariants(m: EvidenceManifest): {
  ok: boolean
  violations: string[]
} {
  const violations: string[] = []
  const quoteIds = new Set(m.quotes.map((q) => q.id))
  const sourceIds = new Set(m.sources.map((s) => s.id))

  for (const q of m.quotes) {
    if (!sourceIds.has(q.sourceId)) {
      violations.push(`I3: quote ${q.id} references missing source ${q.sourceId}`)
    }
  }

  let verifiedCount = 0
  for (const c of m.claims) {
    if (c.status === 'verified') {
      verifiedCount++
      if (c.supports.length === 0) {
        violations.push(`I2: verified claim ${c.id} has no supporting quotes`)
      }
    }
    for (const ref of c.supports) {
      if (!quoteIds.has(ref.quoteId)) {
        violations.push(
          `I1: claim ${c.id} references missing quote ${ref.quoteId}`,
        )
      }
    }
  }

  if (m.coverage.verifiedClaims !== verifiedCount) {
    violations.push(
      `I4: coverage.verifiedClaims=${m.coverage.verifiedClaims} but actual verified=${verifiedCount}`,
    )
  }

  return { ok: violations.length === 0, violations }
}

// ───────────────────────────────────────────────
// 10) 引用格式化(纯函数;master oc-cite + 容器 oc-report 共用,单一权威)
// ───────────────────────────────────────────────

function asciiCiteKey(rec: SourceRecord): string {
  const first = rec.authors[0]
  const surname = first ? splitAuthorParts(first).family : 'anon'
  const ascii = surname.replace(/[^A-Za-z]/g, '') || 'ref'
  return `${ascii.toLowerCase()}${rec.year ?? ''}`
}

function isConferenceRecord(rec: SourceRecord): boolean {
  const t = (rec.crossrefType ?? '').toLowerCase()
  return t === 'proceedings-article' || t === 'paper-conference' || t === 'conference-paper'
}

function isBookRecord(rec: SourceRecord): boolean {
  const t = (rec.crossrefType ?? '').toLowerCase()
  return t === 'book' || t === 'monograph' || t === 'edited-book'
}

function isCjkName(name: string): boolean {
  return /[\u3400-\u9fff]/.test(name)
}

function splitCompactInitials(token: string): string[] {
  const cleaned = token.replace(/\./g, '').trim()
  if (!cleaned) return []
  return cleaned
    .split('-')
    .filter(Boolean)
    .flatMap((seg) => (/^[A-Z]{2,4}$/.test(seg) ? seg.split('') : [seg]))
}

function extractInitials(given: string[]): string {
  const letters: string[] = []
  for (const part of given) {
    const pieces = part
      .split(/[\s.]+/)
      .map((p) => p.trim())
      .filter(Boolean)
    for (const piece of pieces) {
      if (/^[A-Z]{2,4}(?:-[A-Z]{1,2})*$/.test(piece)) {
        for (const ch of splitCompactInitials(piece)) {
          letters.push(`${ch[0]!.toUpperCase()}.`)
        }
      } else if (piece.includes('-')) {
        const hyph = piece
          .split('-')
          .filter(Boolean)
          .map((s) => `${s[0]!.toUpperCase()}.`)
          .join('-')
        if (hyph) letters.push(hyph)
      } else {
        letters.push(`${piece[0]!.toUpperCase()}.`)
      }
    }
  }
  return letters.join(' ')
}

function splitAuthorParts(author: Author | string): { given: string[]; family: string } {
  if (typeof author !== 'string' && author.family?.trim()) {
    return {
      family: author.family.trim(),
      given: (author.given ?? '').trim().split(/\s+/).filter(Boolean),
    }
  }
  const trimmed = (typeof author === 'string' ? author : author.name).trim()
  if (trimmed.includes(',')) {
    const [fam, rest] = trimmed.split(',', 2)
    return {
      family: (fam ?? '').trim(),
      given: (rest ?? '').trim().split(/\s+/).filter(Boolean),
    }
  }
  const parts = trimmed.split(/\s+/).filter(Boolean)
  if (parts.length <= 1) return { family: trimmed, given: [] }
  // PubMed / MEDLINE 题录形态: "<Family> <INITIALS>" (如 "Smith JA"、"van der Berg HM")
  const last = parts[parts.length - 1]!
  const prev = parts[parts.length - 2]!
  if (
    /^[A-Z]{1,4}(?:-[A-Z]{1,2})*$/.test(last) &&
    (/[a-z]/.test(prev) || (prev.length >= 2 && !/^[A-Z]\.?$/.test(prev)))
  ) {
    return {
      family: parts.slice(0, -1).join(' '),
      given: splitCompactInitials(last),
    }
  }
  return { family: parts[parts.length - 1]!, given: parts.slice(0, -1) }
}

function formatIeeeAuthor(author: Author | string): string {
  const rawName = (typeof author === 'string' ? author : author.name).trim()
  if (!rawName || isCjkName(rawName)) return rawName
  const { given, family } = splitAuthorParts(author)
  if (given.length === 0) return family
  const initials = extractInitials(given)
  return initials ? `${initials} ${family}`.trim() : family
}

function formatFamilyInitialsAuthor(author: Author | string): string {
  const rawName = (typeof author === 'string' ? author : author.name).trim()
  if (!rawName || isCjkName(rawName)) return rawName
  const { given, family } = splitAuthorParts(author)
  if (given.length === 0) return family
  const initials = extractInitials(given)
  return initials ? `${family}, ${initials}`.trim() : family
}

function formatNatureAuthor(author: Author | string): string {
  return formatFamilyInitialsAuthor(author)
}

function formatApaAuthors(authors: Author[]): string {
  const formatted = authors.map((a) => formatFamilyInitialsAuthor(a)).filter(Boolean)
  if (formatted.length === 0) return ''
  if (formatted.length === 1) return formatted[0]!
  if (formatted.length === 2) return `${formatted[0]}, & ${formatted[1]}`
  if (formatted.length <= 20) {
    return `${formatted.slice(0, -1).join(', ')}, & ${formatted[formatted.length - 1]}`
  }
  return `${formatted.slice(0, 19).join(', ')}, ... ${formatted[formatted.length - 1]}`
}

function normalizePagesDash(pages: string | undefined, dash: string): string | undefined {
  if (!pages) return undefined
  const clean = pages.trim().replace(/^[pP]{1,2}\.?\s*/, '')
  if (!clean) return undefined
  return clean.replace(/\s*[-–—]+\s*/g, dash)
}

/** BibTeX(按 crossrefType/arXiv 映射 article/inproceedings/book/misc, 含卷期页码与出版商)。 */
export function formatBibtex(rec: SourceRecord): string {
  const isConf = isConferenceRecord(rec)
  const isBook = isBookRecord(rec)
  const isArxivPreprint = Boolean(rec.arxivId && !rec.doi && !isConf && !isBook)
  const type = isArxivPreprint
    ? 'misc'
    : isConf
      ? 'inproceedings'
      : isBook
        ? 'book'
        : 'article'
  const fields: string[] = [`  title = {${rec.title}}`]
  if (rec.authors.length) fields.push(`  author = {${rec.authors.map((a) => a.name).join(' and ')}}`)
  if (rec.venue && !isArxivPreprint && !/^arxiv$/i.test(rec.venue.trim())) {
    fields.push(`  ${isConf ? 'booktitle' : 'journal'} = {${rec.venue}}`)
  }
  if (rec.year) fields.push(`  year = {${rec.year}}`)
  if (rec.volume) fields.push(`  volume = {${rec.volume}}`)
  if (rec.issue) fields.push(`  number = {${rec.issue}}`)
  const pages = normalizePagesDash(rec.pages, '--')
  if (pages) fields.push(`  pages = {${pages}}`)
  if (rec.publisher) fields.push(`  publisher = {${rec.publisher}}`)
  if (rec.doi) fields.push(`  doi = {${rec.doi}}`)
  if (rec.arxivId) {
    fields.push(`  eprint = {${rec.arxivId}}`)
    fields.push(`  archivePrefix = {arXiv}`)
  }
  if (rec.pmid) fields.push(`  pmid = {${rec.pmid}}`)
  return `@${type}{${asciiCiteKey(rec)},\n${fields.join(',\n')}\n}`
}

/** 作者列表(GB/T 7714-2015 §8.1.2:超 3 人取前 3, 中文含 CJK 接 ", 等", 西文/拉丁字母接 ", et al")。 */
function gbtAuthors(rec: SourceRecord): string {
  const names = rec.authors.map((a) => a.name.trim()).filter(Boolean)
  if (names.length === 0) return '佚名'
  if (names.length <= 3) return names.join(', ')
  const hasCjk = names.some((n) => isCjkName(n))
  return `${names.slice(0, 3).join(', ')}, ${hasCjk ? '等' : 'et al'}`
}

/**
 * GB/T 7714-2015(中文国标)。完整支持期刊[J](含卷/期/页码/DOI)、会议[C]、专著[M]、预印本[J/OL]。
 */
export function formatGbt7714(rec: SourceRecord): string {
  const authors = gbtAuthors(rec)
  const pages = normalizePagesDash(rec.pages, '-')
  if (rec.arxivId && !rec.doi && !isConferenceRecord(rec) && !isBookRecord(rec)) {
    return `${authors}. ${rec.title}[J/OL]. arXiv, ${rec.year ?? ''}. https://arxiv.org/abs/${rec.arxivId}.`.replace(
      /,\s*\./,
      '.',
    )
  }
  if (isConferenceRecord(rec)) {
    const body = [`${authors}. ${rec.title}[C]`]
    if (rec.venue) body.push(`//${rec.venue}`)
    else body.push('.')
    const tail: string[] = []
    if (rec.publisher) tail.push(rec.publisher)
    if (rec.year) tail.push(String(rec.year))
    if (tail.length > 0) {
      body.push(`${rec.venue ? '. ' : ' '}${tail.join(', ')}`)
    }
    if (pages) body.push(`: ${pages}`)
    body.push('.')
    if (rec.doi) body.push(` DOI: ${rec.doi}.`)
    return body.join('').replace(/\.\.+/g, '.').replace(/,\s*\./g, '.').trim()
  }
  if (isBookRecord(rec)) {
    const parts = [`${authors}. ${rec.title}[M].`]
    const pubYear = [rec.publisher, rec.year ? String(rec.year) : undefined].filter(Boolean).join(', ')
    if (pubYear) parts.push(` ${pubYear}`)
    if (pages) parts.push(`: ${pages}`)
    if (pubYear || pages) parts.push('.')
    if (rec.doi) parts.push(` DOI: ${rec.doi}.`)
    return parts.join('').replace(/\.\.+/g, '.').replace(/,\s*\./g, '.').trim()
  }
  const parts = [`${authors}. ${rec.title}[J].`]
  const pubMeta: string[] = []
  if (rec.venue) pubMeta.push(rec.venue)
  const yearVolIssue = (() => {
    const volIssue = rec.volume
      ? rec.issue
        ? `${rec.volume}(${rec.issue})`
        : rec.volume
      : rec.issue
        ? `(${rec.issue})`
        : ''
    if (rec.year && volIssue) return `${rec.year}, ${volIssue}`
    if (rec.year) return String(rec.year)
    return volIssue
  })()
  if (yearVolIssue) pubMeta.push(yearVolIssue)
  if (pubMeta.length > 0) {
    parts.push(` ${pubMeta.join(', ')}${pages ? `: ${pages}` : ''}.`)
  } else if (pages) {
    parts.push(` ${pages}.`)
  }
  if (rec.doi) parts.push(` DOI: ${rec.doi}.`)
  return parts.join('').replace(/,\s*\./g, '.').trim()
}

/** APA(7th)。支持规范作者(姓前名缩写 + 末作者 ", & ")、卷期页码、会议/期刊与 DOI/arXiv 链接。 */
export function formatApa(rec: SourceRecord): string {
  const authors = formatApaAuthors(rec.authors)
  const year = rec.year ? `(${rec.year}). ` : ''
  const pages = normalizePagesDash(rec.pages, '–')
  const venueParts: string[] = []
  if (rec.venue) venueParts.push(rec.venue)
  if (rec.volume) {
    venueParts.push(rec.issue ? `${rec.volume}(${rec.issue})` : rec.volume)
  } else if (rec.issue) {
    venueParts.push(`(${rec.issue})`)
  }
  if (pages) venueParts.push(pages)
  const venue = venueParts.length > 0 ? ` ${venueParts.join(', ')}.` : ''
  const doi = rec.doi
    ? ` https://doi.org/${rec.doi}`
    : rec.arxivId
      ? ` https://arxiv.org/abs/${rec.arxivId}`
      : ''
  return `${authors} ${year}${rec.title}.${venue}${doi}`.trim()
}

/** IEEE 引用格式。支持作者缩写、双引号题名、会议 in / 期刊、vol./no./pp./year/doi。 */
export function formatIeee(rec: SourceRecord): string {
  const formattedAuthors = rec.authors.map((a) => formatIeeeAuthor(a)).filter(Boolean)
  let authorStr = ''
  if (formattedAuthors.length === 1) {
    authorStr = formattedAuthors[0]!
  } else if (formattedAuthors.length === 2) {
    authorStr = `${formattedAuthors[0]} and ${formattedAuthors[1]}`
  } else if (formattedAuthors.length > 6) {
    authorStr = `${formattedAuthors[0]} et al.`
  } else if (formattedAuthors.length > 2) {
    authorStr = `${formattedAuthors.slice(0, -1).join(', ')}, and ${formattedAuthors[formattedAuthors.length - 1]}`
  }
  const parts: string[] = []
  if (authorStr) parts.push(authorStr)
  const details: string[] = []
  if (rec.venue) {
    details.push(isConferenceRecord(rec) ? `in ${rec.venue}` : rec.venue)
  }
  if (rec.volume) details.push(`vol. ${rec.volume}`)
  if (rec.issue) details.push(`no. ${rec.issue}`)
  const pages = normalizePagesDash(rec.pages, '–')
  if (pages) details.push(`pp. ${pages}`)
  if (rec.year) details.push(String(rec.year))
  const titleChunk = details.length > 0 ? `"${rec.title},"` : `"${rec.title}."`
  parts.push(titleChunk)
  let out = parts.join(', ')
  if (details.length > 0) out += ` ${details.join(', ')}.`
  if (rec.doi) out += ` doi: ${rec.doi}.`
  else if (rec.arxivId) out += ` arXiv:${rec.arxivId}.`
  return out.replace(/\.\.+/g, '.').trim()
}

/** Nature 引用格式。超过 5 位作者用首作者 et al., 含期刊、卷、页码、(年)与 DOI。 */
export function formatNature(rec: SourceRecord): string {
  const formattedAuthors = rec.authors.map((a) => formatNatureAuthor(a)).filter(Boolean)
  let authorStr = ''
  if (formattedAuthors.length === 1) {
    authorStr = formattedAuthors[0]!
  } else if (formattedAuthors.length === 2) {
    authorStr = `${formattedAuthors[0]} & ${formattedAuthors[1]}`
  } else if (formattedAuthors.length > 5) {
    authorStr = `${formattedAuthors[0]} et al.`
  } else if (formattedAuthors.length > 2) {
    authorStr = `${formattedAuthors.slice(0, -1).join(', ')} & ${formattedAuthors[formattedAuthors.length - 1]}`
  }
  const segments: string[] = []
  if (authorStr) segments.push(authorStr)
  segments.push(`${rec.title}.`)
  const pages = normalizePagesDash(rec.pages, '–')
  if (rec.arxivId && !rec.doi && !rec.venue) {
    segments.push(
      `Preprint at https://arxiv.org/abs/${rec.arxivId}${rec.year ? ` (${rec.year})` : ''}.`,
    )
    return segments.join(' ').replace(/\.\.+/g, '.').trim()
  }
  const pubBits: string[] = []
  if (rec.venue) pubBits.push(rec.venue)
  if (rec.volume) pubBits.push(rec.volume)
  let pub = pubBits.join(' ')
  if (pages) pub = pub ? `${pub}, ${pages}` : pages
  if (rec.year) pub = pub ? `${pub} (${rec.year})` : `(${rec.year})`
  if (pub) segments.push(`${pub}.`)
  if (rec.doi) segments.push(`https://doi.org/${rec.doi}`)
  else if (rec.arxivId) segments.push(`https://arxiv.org/abs/${rec.arxivId}`)
  return segments.join(' ').replace(/\.\.+/g, '.').trim()
}

export function formatCitation(rec: SourceRecord, style: CitationStyle): string {
  if (style === 'bibtex') return formatBibtex(rec)
  if (style === 'apa') return formatApa(rec)
  if (style === 'ieee') return formatIeee(rec)
  if (style === 'nature') return formatNature(rec)
  return formatGbt7714(rec)
}
