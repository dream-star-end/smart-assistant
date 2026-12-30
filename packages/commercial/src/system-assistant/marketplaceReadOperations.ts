/** Authoritative PG read operations for available agents, installed marketplace artifacts, and public catalog search. */
import { z } from 'zod'
import type { QueryRunner } from '../db/queries.js'
import {
  getAgentCapabilityReadinessMany, listActiveInstalledAgents, listInstalled,
  listPlatformPresetAgents, marketplaceAgentsEnabled, marketplaceConnectorsEnabled,
  type AgentCapabilityReadiness,
} from '../marketplace/marketplaceDb.js'
import { listMarketBrowseCatalog, platformPresetAgentSlugs } from '../marketplace/platformPresets.js'
import { PLATFORM_ADMIN_AGENT_SLUGS, isPlatformPresetPaused } from '../marketplace/seedPlatformAgents.js'
import type { SystemActor, SystemOperation } from './operations.js'
import { boundUntrustedText } from './readBounds.js'

const CATALOG_NAME_MAX_BYTES = 256
const CATALOG_DESC_MAX_BYTES = 512
const CATALOG_TAG_MAX_BYTES = 64
const CATALOG_MAX_TAGS = 16

const emptySchema = z.object({}).strict()
const installedInput = z.object({ kind: z.enum(['skill', 'agent', 'connector']).optional() }).strict()
const catalogSearchInput = z.object({
  query: z.string().trim().max(200).optional(),
  kind: z.enum(['skill', 'agent', 'connector']).default('skill'),
  limit: z.number().int().min(1).max(50).default(20),
}).strict()

export interface MarketplaceReadSources {
  platformPresetAgentSlugs?: typeof platformPresetAgentSlugs
  listPlatformPresetAgents?: typeof listPlatformPresetAgents
  listActiveInstalledAgents?: typeof listActiveInstalledAgents
  getAgentCapabilityReadinessMany?: typeof getAgentCapabilityReadinessMany
  listInstalled?: typeof listInstalled
  isPlatformPresetPaused?: typeof isPlatformPresetPaused
  listMarketBrowseCatalog?: typeof listMarketBrowseCatalog
  marketplaceAgentsEnabled?: typeof marketplaceAgentsEnabled
  marketplaceConnectorsEnabled?: typeof marketplaceConnectorsEnabled
}

export function marketplaceReadOperations(deps: {
  authorize(actor: SystemActor): Promise<void>
  runner?: QueryRunner
  sources?: MarketplaceReadSources
}): SystemOperation[] {
  const runner = deps.runner
  const getPresetSlugs = deps.sources?.platformPresetAgentSlugs ?? platformPresetAgentSlugs
  const readPresets = deps.sources?.listPlatformPresetAgents ?? listPlatformPresetAgents
  const readInstalledAgents = deps.sources?.listActiveInstalledAgents ?? listActiveInstalledAgents
  const readReadiness = deps.sources?.getAgentCapabilityReadinessMany ?? getAgentCapabilityReadinessMany
  const readInstalled = deps.sources?.listInstalled ?? listInstalled
  const isPaused = deps.sources?.isPlatformPresetPaused ?? isPlatformPresetPaused
  const readPublicCatalog = deps.sources?.listMarketBrowseCatalog ?? listMarketBrowseCatalog
  const agentsEnabled = deps.sources?.marketplaceAgentsEnabled ?? marketplaceAgentsEnabled
  const connectorsEnabled = deps.sources?.marketplaceConnectorsEnabled ?? marketplaceConnectorsEnabled

  return [
    {
      id: 'agents.list', version: 1, topic: 'skills-market', title: '查看本人可用智能体',
      executor: 'master', effect: 'read', roles: ['user', 'admin'],
      schema: emptySchema, input: {}, authorize: deps.authorize,
      read: async actor => {
        const userId = Number(actor.userId)
        // 管理员专属预设只对服务端实时鉴权后的 admin actor 露出(authorize 已核 DB 角色 === actor.role)。
        const presetSlugs = await getPresetSlugs(
          runner ? { includeAdmin: actor.role === 'admin', runner } : { includeAdmin: actor.role === 'admin' },
        )
        const [presets, installed] = await Promise.all([
          runner ? readPresets(presetSlugs, runner) : readPresets(presetSlugs),
          runner ? readInstalledAgents(userId, runner) : readInstalledAgents(userId),
        ])
        const presetSet = new Set(presets.map(p => p.slug))
        const candidates = [
          ...presets.map(agent => ({ agent, preset: true })),
          ...installed
            .filter(agent => !presetSet.has(agent.slug) && !isPaused(agent.slug)
              && (actor.role === 'admin' || !PLATFORM_ADMIN_AGENT_SLUGS.includes(agent.slug)))
            .map(agent => ({ agent, preset: false })),
        ]
        const readinessTargets = candidates.map(({ agent, preset }) => ({
          slug: agent.slug,
          versionId: agent.versionId,
          preset,
        }))
        const readiness = candidates.length > 0
          ? await (runner ? readReadiness(userId, readinessTargets, runner) : readReadiness(userId, readinessTargets))
          : []
        const toRow = (
          a: { slug: string; version: string; rawManifest: string },
          preset: boolean,
          capabilityReadiness: AgentCapabilityReadiness | undefined,
        ) => {
          let m: Record<string, unknown> = {}
          try { m = JSON.parse(a.rawManifest) as Record<string, unknown> } catch { /* ignore */ }
          return {
            id: a.slug,
            slug: a.slug,
            name: (m.displayName as string) || (m.name as string) || a.slug,
            description: (m.description as string) ?? '',
            model: (m.model as string) ?? null,
            version: a.version,
            preset,
            ready: capabilityReadiness?.ready ?? true,
            needs_authorization: capabilityReadiness?.needsAuthorization ?? [],
          }
        }
        return {
          agents: [
            { id: 'main', slug: 'main', name: '全能助手', description: '通用全能智能体，内置工具齐全，可随时加装市场技能。', model: null, version: null, preset: true, is_default: true, ready: true, needs_authorization: [] },
            ...candidates.map(({ agent, preset }, i) => toRow(agent, preset, readiness[i])),
          ],
        }
      },
    },
    {
      id: 'skills.installed.list', version: 1, topic: 'skills-market', title: '查看本人已安装的技能与扩展',
      executor: 'master', effect: 'read', roles: ['user', 'admin'],
      schema: installedInput, input: { kind: "optional filter: 'skill' | 'agent' | 'connector'" },
      authorize: deps.authorize,
      read: async (actor, raw) => {
        const { kind } = installedInput.parse(raw)
        const presetSlugs = await getPresetSlugs(
          runner ? { includeAdmin: actor.role === 'admin', runner } : { includeAdmin: actor.role === 'admin' },
        )
        const presetSet = new Set([
          ...presetSlugs,
          ...PLATFORM_ADMIN_AGENT_SLUGS,
        ])
        const installedRows = await (runner ? readInstalled(Number(actor.userId), runner) : readInstalled(Number(actor.userId)))
        const rows = installedRows
          .filter(r => !presetSet.has(r.slug) && (kind === undefined || r.kind === kind))
        return {
          installed: rows.map(row => ({
            slug: row.slug,
            name: row.name,
            kind: row.kind,
            plugin_type: row.pluginType,
            version: row.version,
            latest_version: row.latestVersion,
            has_update: Boolean(row.latestVersionId && row.latestVersionId !== row.versionId),
            listing_state: row.listingState,
            installed_at: row.installedAt,
            agent_ids: row.agentIds,
          })),
        }
      },
    },
    {
      id: 'skills.catalog.search', version: 1, topic: 'skills-market', title: '搜索平台技能与专家市场公开条目',
      executor: 'master', effect: 'read', roles: ['user', 'admin'],
      schema: catalogSearchInput,
      input: {
        query: 'optional search keyword (max 200 chars); omit to browse top public catalog items',
        kind: "optional artifact kind: 'skill' | 'agent' | 'connector' (default 'skill')",
        limit: 'integer 1..50 (default 20)',
      },
      authorize: deps.authorize,
      read: async (_actor, raw) => {
        const { query: rawQuery, kind, limit } = catalogSearchInput.parse(raw)
        if (kind === 'agent' && !agentsEnabled()) {
          return { kind, query: rawQuery || null, total: 0, has_more: false, items: [] }
        }
        if (kind === 'connector' && !connectorsEnabled()) {
          return { kind, query: rawQuery || null, total: 0, has_more: false, items: [] }
        }
        // Always pass callerOrgId = null: public approved catalog only, zero org-private or admin-preset leakage.
        const catalog = await readPublicCatalog(kind, null)
        const q = (rawQuery ?? '').trim()
        const matched = q
          ? catalog.filter(item => {
              const ql = q.toLowerCase()
              return (
                item.slug.toLowerCase().includes(ql) ||
                item.name.toLowerCase().includes(ql) ||
                item.description.toLowerCase().includes(ql) ||
                (item.category ?? '').toLowerCase().includes(ql) ||
                item.tags.some(tag => tag.toLowerCase().includes(ql))
              )
            })
          : catalog
        const page = matched.slice(0, limit)
        return {
          kind,
          query: q || null,
          total: matched.length,
          has_more: page.length < matched.length,
          items: page.map(item => ({
            slug: item.slug,
            kind: item.kind,
            name: boundUntrustedText(item.name, CATALOG_NAME_MAX_BYTES, { singleLine: true }),
            description: boundUntrustedText(item.description, CATALOG_DESC_MAX_BYTES, { singleLine: true }),
            tags: (item.tags ?? [])
              .slice(0, CATALOG_MAX_TAGS)
              .map(tag => boundUntrustedText(tag, CATALOG_TAG_MAX_BYTES, { singleLine: true }))
              .filter(Boolean),
            category: item.category
              ? boundUntrustedText(item.category, CATALOG_TAG_MAX_BYTES, { singleLine: true })
              : null,
            install_count: item.installCount,
            usage_30d: item.usage30d,
            official: item.official === true,
            plugin_type: item.pluginType ?? null,
          })),
        }
      },
    },
  ]
}
