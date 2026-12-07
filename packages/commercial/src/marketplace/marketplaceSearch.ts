/**
 * GET /api/marketplace/search?q=…  — semantic search over the approved catalog.
 *
 * Reuses the live skill-embed infrastructure (same DashScope provider + the
 * shared skill_embedding_cache PG table + the storage ranking helpers). Runs
 * master-side (where the key + direct egress live). Fail-soft: any embedding
 * problem falls back to a deterministic keyword match so search never breaks.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Pool } from 'pg'

import { type MarketplacePluginType, marketplaceArtifactCompatibility } from '@openclaude/protocol'
import {
  cleanSkillQuery,
  cosineSim,
  getSkillEmbeddingProvider,
  skillEmbedText,
  skillEmbeddingBackendId,
} from '@openclaude/storage'

import { resolvePlatformSkillEmbeddingConfig } from '../openai/platformSkillEmbedding.js'

import { directEgressDispatcher } from '../account-pool/egressDispatcher.js'
import { isDefaultConnectorArtifact } from '../connectors/defaults/index.js'
import { authenticateActiveCommercialUser } from '../http/activeUserAuth.js'
import { makePgSkillEmbedCache } from '../http/skillEmbedCachePg.js'
import { sendJson } from '../http/util.js'
import {
  type ApprovedSearchRow,
  type ArtifactKind,
  marketplaceAgentsEnabled,
  marketplaceConnectorsEnabled,
  resolveCallerOrgId,
} from './marketplaceDb.js'
import { listMarketBrowseCatalog } from './platformPresets.js'

const cache = makePgSkillEmbedCache()

function toCard(c: ApprovedSearchRow): {
  slug: string
  kind: string
  name: string
  description: string
  tags: string[]
  installCount: number
  benchmark: { withPassRate: number; withoutPassRate: number; cases: number } | null
  category: string | null
  useCases: string[]
  featuredRank: number | null
  usage30d: number
  users30d: number
  rating: { up: number; down: number } | null
  artifactKind: 'skill' | 'agent' | 'plugin'
  pluginType?: MarketplacePluginType
  official?: boolean
  preinstalled?: boolean
} {
  // installCount 是加法字段(v3 vanilla UI 忽略);排序服务端权威(featured→30天使用人数→热度→新),前端信任此序。
  // 平台预设 agent 已在 handleMarketplaceSearch 收口剔除,不会走到这里,故无 preset 字段。
  // benchmark 仅透出聚合值(withPassRate/withoutPassRate/cases),不暴露逐用例明细;
  // 前端徽记须标注"发布者提供·未经平台验证"(v3 vanilla UI 忽略该加法字段)。
  // 人向导购字段(category/useCases/featuredRank)卡片透出;outcomeExamples/humanMd 仅 detail(卡片保持轻)。
  // 真实使用信号(usage30d/users30d/rating)卡片透出;rating 样本 <RATING_MIN_SAMPLE 时服务端已置 null。
  const preinstalled = c.kind === 'connector' && isDefaultConnectorArtifact(c.slug, c.artifactHash)
  const official = preinstalled || c.official === true
  return {
    slug: c.slug,
    kind: c.kind,
    name: c.name,
    description: c.description,
    tags: c.tags,
    installCount: c.installCount,
    benchmark: c.benchmark,
    category: c.category,
    useCases: c.useCases,
    featuredRank: c.featuredRank,
    usage30d: c.usage30d,
    users30d: c.users30d,
    rating: c.rating,
    ...marketplaceArtifactCompatibility(c.kind, c.pluginType),
    ...(official ? { official: true } : {}),
    ...(preinstalled ? { preinstalled: true } : {}),
  }
}

export async function handleMarketplaceSearch(
  req: IncomingMessage,
  res: ServerResponse,
  deps: {
    jwtSecret: string | Uint8Array
    v3Supervisor?: { pool?: Pool }
    verifyActiveAccount?: (userId: string) => Promise<boolean>
    skipDbActiveCheck?: boolean
  },
): Promise<void> {
  const user = await authenticateActiveCommercialUser(req, deps.jwtSecret, {
    pool: deps.v3Supervisor?.pool,
    verifyActiveAccount: deps.verifyActiveAccount,
    skipDbActiveCheck: deps.skipDbActiveCheck,
  })
  const callerOrgId = await resolveCallerOrgId(user.id)
  const url = new URL(req.url ?? '/', 'http://internal')
  const q = (url.searchParams.get('q') ?? '').trim().slice(0, 4000)
  const limit = Math.min(
    Math.max(Number.parseInt(url.searchParams.get('limit') ?? '20', 10) || 20, 1),
    50,
  )
  const offset = Math.max(Number.parseInt(url.searchParams.get('offset') ?? '0', 10) || 0, 0)
  const kindParam = url.searchParams.get('kind')
  // An explicit but unknown kind returns empty (not a silent fall-through to all).
  if (
    kindParam !== null &&
    kindParam !== 'skill' &&
    kindParam !== 'agent' &&
    kindParam !== 'connector'
  ) {
    sendJson(res, 200, { results: [], method: 'all', total: 0, offset, limit, hasMore: false })
    return
  }
  // 无 kind 参数 → 默认 'skill'(而非"全部")。市场起家是技能市场(0087),agent 是
  // 0092 才加的二级品类;v3 vanilla 的技能市场 UI 调 search 不带 kind,若 fall-through 到
  // "全部"会把 v5 专属 agent(如平台科研 agent)混进 v3 技能市场——而 v3 容器没有对应能力,
  // 装了即坏。v5 web-react BrowsePanel 每个分页都显式传 kind('skill'/'agent'),不受影响。
  // 共享 DB 下,这是"v5 专属 agent 不泄漏给 v3"收敛到单一权威的最小改。
  const kind: ArtifactKind =
    kindParam === 'agent' ? 'agent' : kindParam === 'connector' ? 'connector' : 'skill'
  // agent 类市场仅 v5 可用(共享 DB,v3 容器无对应能力)。v3 渠道上 agent 搜索一律返空。
  if (kind === 'agent' && !marketplaceAgentsEnabled()) {
    sendJson(res, 200, { results: [], method: 'all', total: 0, offset, limit, hasMore: false })
    return
  }
  if (kind === 'connector' && !marketplaceConnectorsEnabled()) {
    sendJson(res, 200, { results: [], method: 'all', total: 0, offset, limit, hasMore: false })
    return
  }

  // 市场浏览(空 q)+搜索的对外目录:去掉平台预设 agent(免安装,不在市场发现出现)。
  // 与容器 AI 的 agent 市场搜索共用同一权威 listMarketBrowseCatalog,一处收口不漏。
  // callerOrgId 收口 org 可见性:org-private 技能只对本 org 成员搜出。
  const catalog = await listMarketBrowseCatalog(kind, callerOrgId)
  if (catalog.length === 0 || !q) {
    const page = catalog.slice(offset, offset + limit).map((c) => toCard(c))
    sendJson(res, 200, {
      results: page,
      method: 'all',
      total: catalog.length,
      offset,
      limit,
      hasMore: offset + page.length < catalog.length,
    })
    return
  }

  const keyword = (): { results: unknown[]; total: number; hasMore: boolean } => {
    const ql = q.toLowerCase()
    const matched = catalog.filter(
      (s) =>
        s.name.toLowerCase().includes(ql) ||
        s.description.toLowerCase().includes(ql) ||
        s.tags.some((t) => t.toLowerCase().includes(ql)),
    )
    const page = matched.slice(offset, offset + limit).map((c) => toCard(c))
    return {
      results: page,
      total: matched.length,
      hasMore: offset + page.length < matched.length,
    }
  }

  const embedCfg = await resolvePlatformSkillEmbeddingConfig()
  if (!(embedCfg.apiKey ?? '').trim()) {
    const kw = keyword()
    sendJson(res, 200, {
      results: kw.results,
      method: 'keyword',
      total: kw.total,
      offset,
      limit,
      hasMore: kw.hasMore,
    })
    return
  }

  try {
    const provider = getSkillEmbeddingProvider({
      ...embedCfg,
      dispatcher: directEgressDispatcher(),
    })
    const backendId = `${skillEmbeddingBackendId(embedCfg.baseUrl)}/${provider.modelId}`
    const dim = provider.dimensions

    const [qv] = await provider.embed([cleanSkillQuery(q)], 'query')
    if (!qv) throw new Error('empty query embedding')

    const hashes = [...new Set(catalog.map((c) => c.embeddingHash))]
    const cached = await cache.getMany(hashes, backendId, dim)
    const missing = catalog.filter((c) => !cached.has(c.embeddingHash))
    if (missing.length > 0) {
      const textByHash = new Map<string, string>()
      for (const c of missing)
        if (!textByHash.has(c.embeddingHash))
          textByHash.set(
            c.embeddingHash,
            // use_cases 参与 embed 文本(与 embeddingHash 一致):同 hash 的行 useCases 亦同,去重安全。
            skillEmbedText({
              name: c.name,
              description: c.description,
              tags: c.tags,
              use_cases: c.useCases,
            }),
          )
      const missHashes = [...textByHash.keys()]
      const vecs = await provider.embed(
        missHashes.map((h) => textByHash.get(h) ?? ''),
        'document',
      )
      const toCache: Array<{ contentHash: string; vec: Float32Array }> = []
      for (let i = 0; i < missHashes.length; i++) {
        const v = vecs[i]
        if (!v) throw new Error('embed count mismatch')
        cached.set(missHashes[i], v)
        toCache.push({ contentHash: missHashes[i], vec: v })
      }
      await cache.putMany(toCache, backendId, dim).catch(() => {})
    }

    const rankedAll = catalog
      .map((c) => ({ c, score: cosineSim(qv, cached.get(c.embeddingHash) as Float32Array) }))
      .sort((a, b) => b.score - a.score)
    const ranked = rankedAll.slice(offset, offset + limit)
    sendJson(res, 200, {
      results: ranked.map((x) => ({ ...toCard(x.c), score: x.score })),
      method: 'embed',
      total: rankedAll.length,
      offset,
      limit,
      hasMore: offset + ranked.length < rankedAll.length,
    })
  } catch {
    // fail-soft → keyword (never break search on an embedding hiccup)
    const kw = keyword()
    sendJson(res, 200, {
      results: kw.results,
      method: 'keyword',
      total: kw.total,
      offset,
      limit,
      hasMore: kw.hasMore,
    })
  }
}
