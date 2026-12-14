/** Authoritative PG read operations for available agents and installed marketplace artifacts. */
import { z } from 'zod'
import type { QueryRunner } from '../db/queries.js'
import {
  getAgentCapabilityReadinessMany, listActiveInstalledAgents, listInstalled,
  listPlatformPresetAgents, type AgentCapabilityReadiness,
} from '../marketplace/marketplaceDb.js'
import { platformPresetAgentSlugs } from '../marketplace/platformPresets.js'
import { PLATFORM_ADMIN_AGENT_SLUGS, isPlatformPresetPaused } from '../marketplace/seedPlatformAgents.js'
import type { SystemActor, SystemOperation } from './operations.js'

const emptySchema = z.object({}).strict()
const installedInput = z.object({ kind: z.enum(['skill', 'agent', 'connector']).optional() }).strict()

export interface MarketplaceReadSources {
  platformPresetAgentSlugs?: typeof platformPresetAgentSlugs
  listPlatformPresetAgents?: typeof listPlatformPresetAgents
  listActiveInstalledAgents?: typeof listActiveInstalledAgents
  getAgentCapabilityReadinessMany?: typeof getAgentCapabilityReadinessMany
  listInstalled?: typeof listInstalled
  isPlatformPresetPaused?: typeof isPlatformPresetPaused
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
  ]
}
