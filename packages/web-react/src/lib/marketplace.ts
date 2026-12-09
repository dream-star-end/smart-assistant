// 市场纯函数助手 —— 升级可见性、分区导航与发布校验的唯一权威（面板间共享，可测）。
import { MARKETPLACE_CATEGORIES, isMarketplaceCategoryId } from "@openclaude/protocol/marketplaceTaxonomy";
import { type MarketplaceArtifactKind, type MarketplacePluginType, marketplaceArtifactCompatibility } from "@openclaude/protocol/marketplaceArtifact";
import type { MarketplaceCard, MarketplaceInstalled } from './types'

/** New additive field first; old API/cache rows fall back to the legacy kind projection. */
export function marketplaceArtifactKind(row: {
  kind: 'skill' | 'agent' | 'connector'
  artifactKind?: MarketplaceArtifactKind
  pluginType?: MarketplacePluginType | null
}): MarketplaceArtifactKind {
  // Rolling-deploy compatibility only: an old API omitted pluginType because
  // every historical connector was declarative HTTP. New API rows are DB-driven.
  const pluginType = row.kind === 'connector' ? (row.pluginType ?? 'declarative-http') : null
  return row.artifactKind ?? marketplaceArtifactCompatibility(row.kind, pluginType).artifactKind
}

/**
 * 该安装是否有新版本可更新：listing 仍在架（active）、后端带回了当前上架版本、
 * 且与安装 pin 的版本不同。revoked（已下架）不算可更新——那是「已失效」态。
 */
export function updateAvailable(
  row: Pick<MarketplaceInstalled, 'listingState' | 'versionId' | 'latestVersionId'>,
): boolean {
  return (
    row.listingState === 'active' && !!row.latestVersionId && row.latestVersionId !== row.versionId
  )
}

/** 一个分类分区(浏览分区视图的一块)。 */
export type MarketplaceCategorySection = {
  id: string
  label: string
  blurb: string
  cards: MarketplaceCard[]
}

/** 分区视图的完整结构:平台精选 + 按 taxonomy 顺序的分类分区 + 未分类兜底。 */
export type MarketplaceGrouped = {
  /** featuredRank 非空的卡片(服务端已按 rank ASC 排;此处仅过滤,不重排)。 */
  featured: MarketplaceCard[]
  /** 按 MARKETPLACE_CATEGORIES 顺序的分区;空分区已剔除。 */
  categories: MarketplaceCategorySection[]
  /** 分类缺失/未知(存量 NULL)的卡片,兜底成「未分类」分区。 */
  uncategorized: MarketplaceCard[]
}

/**
 * 把目录卡片分区化(空查询浏览视图用)。**信任服务端顺序** —— 不再自行按热度重排,
 * 服务端已按 `featured_rank ASC NULLS LAST, installCount DESC, id DESC` 排好;这里
 * 只做纯分组,保持组内相对顺序不变。
 *
 * 设计:featured 是平台运维的少量精选高亮,与它所属分类**共存**(既出现在「平台精选」,
 * 也出现在自己的分类分区里),故分类计数如实反映该分类的真实成员数,不因精选而减少。
 */
export function groupCardsByCategory(cards: MarketplaceCard[]): MarketplaceGrouped {
  const featured = cards.filter((c) => c.featuredRank != null)
  const categories: MarketplaceCategorySection[] = []
  for (const cat of MARKETPLACE_CATEGORIES) {
    const inCat = cards.filter((c) => c.category === cat.id)
    if (inCat.length > 0)
      categories.push({ id: cat.id, label: cat.label, blurb: cat.blurb, cards: inCat })
  }
  const uncategorized = cards.filter((c) => !isMarketplaceCategoryId(c.category))
  return { featured, categories, uncategorized }
}

/** 「N 人在用」的紧凑显示（1200 → 1.2k）。 */
export function formatInstallCount(n: number | undefined): string | null {
  if (!n || n <= 0) return null
  if (n >= 1000) return `${(n / 1000).toFixed(n % 1000 === 0 ? 0 : 1)}k`
  return String(n)
}

/** 发布者自报评测摘要(聚合值)。—— 前端徽记与黄牌判定共用此形状。 */
export type MarketplaceBenchmark = {
  withPassRate: number;
  withoutPassRate: number;
  cases: number;
};

/**
 * 市场卡片评测徽记文案(仅聚合值)。无 benchmark 返 null —— 调用方据此
 * **完全不渲染该行**(无数据不占位不噪音)。title 恒标注"发布者提供·未经平台
 * 验证",不得当平台背书。百分比四舍五入到整数(与详情页 DetailModal 口径一致)。
 */
export function benchmarkBadgeLabel(
  b?: MarketplaceBenchmark | null,
): { label: string; title: string } | null {
  if (!b) return null;
  return {
    label: `实测 ${Math.round(b.withoutPassRate * 100)}%→${Math.round(b.withPassRate * 100)}%`,
    title: `发布者提供·${b.cases} 用例·未经平台验证`,
  };
}

/**
 * 审核黄牌判定:发布者自报评测「增益存疑」。命中即在审核队列打 warning 徽章,
 * 提示人审留意 —— 不阻断审核(数据为发布者自报、未经平台验证,仅作提示)。
 * 判定依据(任一命中):
 *   - withPassRate ≤ withoutPassRate:装了不比不装好(声称的增益 ≤ 0);
 *   - withPassRate < 0.5:绝对通过率过低(过半用例仍失败)。
 * 无 benchmark → 不判定(返 false,不渲染徽章)。
 */
export function benchmarkSuspect(b?: MarketplaceBenchmark | null): boolean {
  if (!b) return false;
  return b.withPassRate <= b.withoutPassRate || b.withPassRate < 0.5;
}

// ── 人向元数据发布校验（客户端 UX 预检；服务端 parseHumanMeta 为最终权威） ──
// 约束镜像发布契约(marketplaceMeta.ts):与既有 SLUG_RE/VERSION_RE 一样,前端只做
// 友好预检+禁用提交,后端仍会独立强校验。数值改动须与后端契约同步。
export const USE_CASE_MIN_LEN = 4
export const USE_CASE_MAX_LEN = 120
export const USE_CASES_MAX = 4
export const OUTCOME_MAX_LEN = 200
export const OUTCOMES_MAX = 4
export const HUMAN_MD_MAX_LEN = 16384

/** 发布表单里的人向元数据草稿(受控输入原样,含空串/未 trim)。 */
export type HumanMetaDraft = {
  category: string
  useCases: string[]
  outcomeExamples: string[]
  humanMd: string
}

/**
 * 校验人向元数据;返回**首个**错误的中文文案,全部通过返 null。发布表单据此
 * 阻断提交并展示提示 —— category 必填且合法、useCases 必填 1-4 条且每条 4-120 字、
 * outcomeExamples 选填 ≤4 条每条 ≤200 字、humanMd 选填 ≤16384 字。
 */
export function validateHumanMeta(d: HumanMetaDraft): string | null {
  if (!isMarketplaceCategoryId(d.category)) return '请为它选择一个分类'
  const uc = d.useCases.map((s) => s.trim()).filter(Boolean)
  if (uc.length < 1) return '请至少填写 1 条适用场景'
  if (uc.length > USE_CASES_MAX) return `适用场景最多 ${USE_CASES_MAX} 条`
  if (uc.some((s) => s.length < USE_CASE_MIN_LEN || s.length > USE_CASE_MAX_LEN))
    return `每条适用场景需 ${USE_CASE_MIN_LEN}–${USE_CASE_MAX_LEN} 字`
  const oc = d.outcomeExamples.map((s) => s.trim()).filter(Boolean)
  if (oc.length > OUTCOMES_MAX) return `效果示例最多 ${OUTCOMES_MAX} 条`
  if (oc.some((s) => s.length > OUTCOME_MAX_LEN)) return `每条效果示例不超过 ${OUTCOME_MAX_LEN} 字`
  if (d.humanMd.trim().length > HUMAN_MD_MAX_LEN) return `详细介绍不超过 ${HUMAN_MD_MAX_LEN} 字`
  return null
}

// ── 发布草稿落盘（K-01）────────────────────────────────────────────────────
// 发布表单里的内容（技能正文 / 附属文件 / 商品信息）此前只活在面板生命周期内：Esc、点遮罩、
// 切到别的中心都会无提示丢掉。草稿按发布类型各落一份 localStorage，下次打开「发布」原样恢复；
// 提交成功 / 用户主动丢弃时清掉。值里只有用户自己敲的表单内容，不含任何 token。

const PUBLISH_DRAFT_PREFIX = 'oc_v5_market_publish_draft:'

export function publishDraftStorageKey(kind: 'skill' | 'agent' | 'connector'): string {
  return `${PUBLISH_DRAFT_PREFIX}${kind}`
}

/**
 * 读回一份草稿：在 `create()` 的空表单之上覆盖已存字段（新增字段自动补默认值，旧草稿不会因
 * 表单结构演进而读崩）。存储不可用 / JSON 不合法 / 不是对象 → null。
 */
export function loadPublishDraft<T extends object>(key: string, create: () => T): T | null {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return null
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const base = create() as Record<string, unknown>
    const stored = parsed as Record<string, unknown>
    const next: Record<string, unknown> = { ...base }
    for (const k of Object.keys(base)) if (k in stored) next[k] = stored[k]
    return next as T
  } catch {
    return null
  }
}

export function savePublishDraft(key: string, draft: object): void {
  try {
    localStorage.setItem(key, JSON.stringify(draft))
  } catch {
    /* quota / private mode：落不了盘只影响恢复，不影响填写 */
  }
}

export function clearPublishDraft(key: string): void {
  try {
    localStorage.removeItem(key)
  } catch {
    /* best effort */
  }
}

/** 由显示名生成 slug 建议（发布表单联动；与后端 SLUG_RE 对齐）。 */
export function suggestSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
}

// ── AI 导购入口预填（批3） ─────────────────────────────────────────────
// 不建第二套导购机制:执行体=既有对话 + oc-market,市场页只把用户意图预填进输入框。
// 纯函数放这里(可单测),关模态/新会话/预填的编排在 App.tsx onAskAiInChat。

/**
 * 「让 AI 帮我找并装好」的对话预填:把用户在市场里的查询词交给 AI,由 oc-market
 * 现场对比适配度并在用户确认后安装。**不 autoSend**——预填后发送权仍在用户。
 */
export function marketAskAiPrefill(q: string): string {
  return `我想要:${q}\n请用 oc-market 在 AI 市场帮我找最适配的技能或专家,对比它们的分类、适用场景和近期使用情况,给出推荐理由;经我确认后再安装。`
}

/**
 * 详情页「在对话中试用」的对话预填:让 AI 安装指定市场技能并给出上手示例。
 * name 供人读、slug 是安装权威标识,两者都给 AI 以免同名歧义。
 */
export function marketTrySkillPrefill(name: string, slug: string): string {
  return `请帮我安装市场技能「${name}」(slug: ${slug}),装好后告诉我它能帮我做什么、给一个上手示例。`
}

// ── 市场卡片的一句人话（UI-5） ───────────────────────────────────────────

/** 插件说明里讲凭据的字眼。凭据怎么填是详情页 / 管理中心的事，卡片只说它能做什么。 */
const CREDENTIAL_TERMS = /app_?id|app_?secret|secret|token|令牌|密钥|凭据|授权码|密码|api[ _-]?key|创建集成/i
const CREDENTIAL_LEAD = /^(?:用|使用|通过)[^，,]*?(?:令牌|凭据|密钥|授权码|token|secret)\s*/i

/**
 * 卡片描述只放第一句话。插件再多做三件事：去掉冒号前的品类名（「飞书自建应用」「GitHub 集成」，
 * 卡片上已有名字）、去掉括注、去掉讲凭据的分句（「用 app_id/app_secret 换取租户凭据」）——
 * 体验官看到的卡片全是这类技术说明（UI-SPEC §1.3 M5）。完整说明和凭据要求留在详情页。
 * 全部被去掉时退回第一句原文，不出空卡。
 */
export function cardBlurb(description: string, plugin: boolean): string {
  const first = description.trim().split(/[。！？!?\n]/)[0]?.trim() ?? ''
  if (!plugin || !first) return first
  const plain = first.replace(/\s*[（(][^（）()]*[）)]/g, '')
  const colon = plain.search(/[：:]/)
  const body = colon >= 0 && plain.slice(colon + 1).trim() ? plain.slice(colon + 1) : plain
  const kept = body
    .split(/[，,；;]/)
    .map((part) => part.trim().replace(CREDENTIAL_LEAD, ''))
    .filter((part) => part && !CREDENTIAL_TERMS.test(part))
  return kept.length > 0 ? kept.join('，') : first
}

// ── API 插件详情的人向文案（K-19） ────────────────────────────────────────
// 签名契约（connectorContract）里的 authMode 是后端枚举（commercial/connectors/spec/types.ts 的
// 七种 + marketplaceDb 给受控浏览器 / 无认证插件的 managed_browser / none），动作 id 是发布者起的
// 机器名（create_post / listCustomers）。详情页此前把两者原样给用户；这里统一翻成人话，
// 没见过的值**原样返回、不猜**（后端新增枚举时用户看到的是原词而不是错译）。

const CONNECTOR_AUTH_MODE_LABEL: Record<string, string> = {
  'static-token': 'API 密钥（静态令牌）',
  'oauth2-auth-code': 'OAuth 授权登录',
  'token-exchange': '平台令牌交换',
  'hmac-signing': '请求签名（HMAC）',
  oauth1a: 'OAuth 1.0a 授权',
  'imap-smtp': '邮箱账号密码（IMAP / SMTP）',
  'webdav-basic': 'WebDAV 账号密码',
  managed_browser: '平台托管浏览器登录态',
  none: '无需认证',
}

/** authMode 枚举 → 用户能读懂的认证方式；未知值原样返回。 */
export function connectorAuthModeLabel(authMode: string): string {
  return CONNECTOR_AUTH_MODE_LABEL[authMode] ?? authMode
}

/**
 * 动作 id → 可读短语：`create_post` / `createFollowUp` / `pages.search` →
 * `create post` / `create follow up` / `pages search`。契约里没有 title/label 字段
 * （projection.ts 只投影 id + effect），只能从机器名整理；整理后为空时退回原 id。
 */
export function connectorActionLabel(id: string): string {
  const spaced = id
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_\-./:]+/g, ' ')
    .trim()
    .toLowerCase()
  return spaced || id
}

/** 动作 effect → 中文；未知值按最保守的「写入」对待（与详情页既有判定一致）。 */
export function connectorActionEffectLabel(effect: string): string {
  if (effect === 'read') return '读取'
  if (effect === 'send') return '发送'
  return '写入'
}

/**
 * bundle 是否附带 evals/ 评测用例(审核面「带 evals」中性徽章的判定)。
 * 供给信号:鼓励发布者随技能附评测;非阻断、不做质量背书(复跑管道是后续债)。
 */
export function bundleHasEvals(bundle?: Record<string, string> | null): boolean {
  if (!bundle) return false
  return Object.keys(bundle).some((p) => p === 'evals' || p.startsWith('evals/'))
}

/**
 * 精选管理列表排序(单一权威):精选项(featuredRank 非空)按 rank 升序在前,
 * 非精选项按近30天使用人数(users30d)降序在后;同权时以 slug 稳定兜底,保证
 * 渲染顺序确定(便于测试与用户预期一致)。**不修改入参**(返回新数组)。
 */
export function sortFeaturedListings<
  T extends { slug: string; featuredRank?: number | null; users30d?: number },
>(cards: T[]): T[] {
  return [...cards].sort((a, b) => {
    const ra = a.featuredRank ?? null
    const rb = b.featuredRank ?? null
    if (ra != null && rb != null) return ra - rb || a.slug.localeCompare(b.slug)
    if (ra != null) return -1
    if (rb != null) return 1
    const ua = a.users30d ?? 0
    const ub = b.users30d ?? 0
    return ub - ua || a.slug.localeCompare(b.slug)
  })
}

/** 服务端 /api/marketplace/search 单页硬上限（对齐 marketplaceSearch.ts limit<=50）。 */
export const MARKETPLACE_PAGE_SIZE = 50

/** 目录全量分页拉取安全上限（10 页 × 50 = 500，对齐后端 SEARCH_CATALOG_CAP）。 */
export const MARKETPLACE_CATALOG_MAX_PAGES = 10

export interface MarketplaceCatalogPage {
  results?: readonly MarketplaceCard[]
  hasMore?: boolean
  total?: number
}

/**
 * 按服务端 `hasMore` + `offset` 循环拉取某品类的全部市场目录，解决后端单页 50 条截断问题。
 * - 首屏出错时向上抛错，保持调用方既有降级/错误提示；
 * - 后续页出错时保留已拉回结果并标记 `hasMore: true`，避免整页白屏；
 * - 遇到未返回新 slug 或 mock 未传 `hasMore: true` 时立即停止，防死循环并兼容既有单测。
 */
export async function fetchAllMarketplaceCatalog(
  fetchPage: (offset: number, limit: number) => Promise<MarketplaceCatalogPage | null | undefined>,
  options?: { pageSize?: number; maxPages?: number },
): Promise<{ results: MarketplaceCard[]; hasMore: boolean }> {
  const pageSize = options?.pageSize ?? MARKETPLACE_PAGE_SIZE
  const maxPages = options?.maxPages ?? MARKETPLACE_CATALOG_MAX_PAGES
  const merged: MarketplaceCard[] = []
  const seen = new Set<string>()
  let offset = 0
  let hasMore = false

  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    let res: MarketplaceCatalogPage | null | undefined
    try {
      res = await fetchPage(offset, pageSize)
    } catch (err) {
      if (pageIndex === 0) throw err
      return { results: merged, hasMore: true }
    }
    const batch = Array.isArray(res?.results) ? res.results : []
    let added = 0
    for (const card of batch) {
      const key = card.slug.toLowerCase()
      if (!seen.has(key)) {
        seen.add(key)
        merged.push(card)
        added += 1
      }
    }
    hasMore = res?.hasMore === true
    if (!hasMore || batch.length === 0 || added === 0) {
      return { results: merged, hasMore: false }
    }
    offset += batch.length
  }

  return { results: merged, hasMore }
}
