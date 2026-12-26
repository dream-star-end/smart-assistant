/**
 * Roundtable roster builder:
 * - Auto-assembles a 3-member cross-family panel when no expertTeam is specified
 * - Or hydrates installed AgentDefs from `expertTeam.memberSlugs` and assigns
 *   diverse-family models from `pickDeliberationPanel` for members without a fixed model.
 */
import { isDeliberationCandidate } from '../engine/engineDelegateCapabilities.js'
import {
  AGENT_MODEL_AUTO,
  isAllowedDelegateModel,
  isHiddenSystemAgentId,
  type ExpertTeamPayload,
} from '@openclaude/protocol'
import type { AgentDef, AgentsConfig } from '@openclaude/storage'
import { getLocalCatalogView } from '../modelCatalogClient.js'
import { modelFamily, pickDeliberationPanel, type DeliberationPanelMember } from '../teamMode.js'
import type { CatalogViewLike, RoundtableMember } from './types.js'

export type { CatalogViewLike }

export const ROUNDTABLE_PREFERRED_MODELS = [
  'antigravity-gemini-4-neon',
  'antigravity-gemini-4-carbon',
  'gpt-6.3-astra',
  'MiniMax-M4',
  'deepseek-v4-flash',
  'k3.1-pro',
] as const

export const DEFAULT_ROUNDTABLE_SEATS = [
  {
    name: 'architect',
    displayName: '方案架构',
    stance: '方案架构视角',
  },
  {
    name: 'critic',
    displayName: '风险审查',
    stance: '批判与风险审查视角',
  },
  {
    name: 'builder',
    displayName: '工程落地',
    stance: '工程落地与体验视角',
  },
] as const

const RESERVED_MEMBER_NAMES = new Set([
  'all',
  'user',
  'chair',
  'chair-planner',
  'planner',
  'carbon-judge',
  'judge',
  'coordinator',
])

export function resolveMemberModelFamily(modelId: string): string {
  return modelFamily(modelId)
}

export function resolveUniqueMemberName(
  desired: string | undefined,
  existingNames: ReadonlySet<string>,
  fallbackPrefix = 'member',
): string {
  const cleaned = (desired ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, 20)
    .replace(/-+$/g, '')
  const safeFallback =
    fallbackPrefix
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+/, '')
      .slice(0, 20)
      .replace(/-+$/g, '') || 'member'
  const base = cleaned && !RESERVED_MEMBER_NAMES.has(cleaned) ? cleaned : safeFallback
  if (!existingNames.has(base) && !RESERVED_MEMBER_NAMES.has(base)) return base
  for (let i = 2; i < 1000; i++) {
    const suffix = `-${i}`
    const prefixMaxLen = Math.max(1, 20 - suffix.length)
    const stem =
      base.slice(0, prefixMaxLen).replace(/-+$/g, '') ||
      safeFallback.slice(0, prefixMaxLen).replace(/-+$/g, '') ||
      'member'
    const candidate = `${stem}${suffix}`
    if (!existingNames.has(candidate) && !RESERVED_MEMBER_NAMES.has(candidate)) {
      return candidate
    }
  }
  const tailStem = safeFallback.slice(0, 15).replace(/-+$/g, '') || 'member'
  return `${tailStem}-${Date.now().toString(36).slice(-4)}`
}

function pickDiverseModelsFromView(
  view: CatalogViewLike | null,
  size: number,
  requireLocalEngines: boolean,
  fallbackModel?: string,
): Array<{ modelId: string; family: string; displayName: string }> {
  const picked: Array<{ modelId: string; family: string; displayName: string }> = []
  const seenFamilies = new Set<string>()
  const seenModels = new Set<string>()

  const addIfEligible = (modelId: string, displayName?: string, allowSameFamily = false): void => {
    if (picked.length >= size) return
    const trimmed = modelId.trim()
    if (!trimmed || !isAllowedDelegateModel(trimmed)) return
    const canonical = view ? view.canonicalize(trimmed) : trimmed
    if (seenModels.has(canonical)) return
    const fam = modelFamily(canonical)
    if (!allowSameFamily && seenFamilies.has(fam)) return
    seenModels.add(canonical)
    seenFamilies.add(fam)
    picked.push({
      modelId: canonical,
      family: fam,
      displayName: displayName || canonical,
    })
  }

  if (view) {
    // 1. Prefer ROUNDTABLE_PREFERRED_MODELS in order with family diversity
    for (const pref of ROUNDTABLE_PREFERRED_MODELS) {
      if (picked.length >= size) break
      const canonical = view.canonicalize(pref)
      if (!view.isRoutable(canonical)) continue
      const desc = view.resolve(canonical)
      if (!desc || !isDeliberationCandidate(desc)) continue
      addIfEligible(canonical, desc.displayName)
    }
    // 2. Complement using existing teamMode `pickDeliberationPanel`
    if (picked.length < size) {
      const panel: DeliberationPanelMember[] = pickDeliberationPanel(view, {
        size: Math.max(size, 4),
        requireLocalEngines,
      })
      for (const p of panel) {
        addIfEligible(p.modelId, p.displayName)
      }
    }
    // 3. If still short, allow second model from preferred list (different exact model)
    if (picked.length < size) {
      for (const pref of ROUNDTABLE_PREFERRED_MODELS) {
        if (picked.length >= size) break
        const canonical = view.canonicalize(pref)
        if (!view.isRoutable(canonical)) continue
        const desc = view.resolve(canonical)
        if (!desc || !isDeliberationCandidate(desc)) continue
        addIfEligible(canonical, desc.displayName, true)
      }
    }
  }

  if (picked.length === 0) {
    const fallbackList = [
      ...(fallbackModel && isAllowedDelegateModel(fallbackModel) ? [fallbackModel] : []),
      ...ROUNDTABLE_PREFERRED_MODELS,
    ]
    for (const m of fallbackList) {
      addIfEligible(m)
      if (picked.length >= size) break
    }
  }

  return picked
}

export interface BuildRoundtableRosterOptions {
  expertTeam?: ExpertTeamPayload
  agentsConfig: AgentsConfig
  parentAgentId: string
  leaderModel?: string
  requireLocalEngines?: boolean
  loadCatalogView?: () => Promise<CatalogViewLike | null>
}

export async function buildRoundtableRoster(
  opts: BuildRoundtableRosterOptions,
): Promise<RoundtableMember[]> {
  let view: CatalogViewLike | null = null
  try {
    view = opts.loadCatalogView ? await opts.loadCatalogView() : await getLocalCatalogView()
  } catch {
    view = null
  }

  const requireLocalEngines = opts.requireLocalEngines ?? false
  const existingNames = new Set<string>()
  const agentById = new Map<string, AgentDef>()
  for (const a of opts.agentsConfig.agents) {
    agentById.set(a.id, a)
  }

  // Case A: Explicit expertTeam.memberSlugs
  const rawSlugs = opts.expertTeam?.memberSlugs ?? []
  const matchedAgents: AgentDef[] = []
  for (const slug of rawSlugs) {
    if (isHiddenSystemAgentId(slug)) continue
    const def = agentById.get(slug)
    if (def) matchedAgents.push(def)
  }

  if (matchedAgents.length > 0) {
    const modelPool = pickDiverseModelsFromView(
      view,
      Math.max(3, matchedAgents.length),
      requireLocalEngines,
      opts.leaderModel,
    )
    const usedFamilies = new Set<string>()
    const resolvedModels: Array<string | undefined> = matchedAgents.map((a) => {
      const m = a.model?.trim()
      if (m && m !== AGENT_MODEL_AUTO && isAllowedDelegateModel(m)) {
        const canonical = view ? view.canonicalize(m) : m
        usedFamilies.add(modelFamily(canonical))
        return canonical
      }
      return undefined
    })

    let poolIdx = 0
    const nextDiverseModel = (): string => {
      for (const candidate of modelPool) {
        if (!usedFamilies.has(candidate.family)) {
          usedFamilies.add(candidate.family)
          return candidate.modelId
        }
      }
      if (modelPool.length > 0) {
        const picked = modelPool[poolIdx % modelPool.length]!
        poolIdx++
        return picked.modelId
      }
      return opts.leaderModel && isAllowedDelegateModel(opts.leaderModel)
        ? opts.leaderModel
        : ROUNDTABLE_PREFERRED_MODELS[0]
    }

    return matchedAgents.map((def, idx) => {
      const model = resolvedModels[idx] ?? nextDiverseModel()
      const name = resolveUniqueMemberName(def.id, existingNames, `expert-${idx + 1}`)
      existingNames.add(name)
      const defaultSeat = DEFAULT_ROUNDTABLE_SEATS[idx % DEFAULT_ROUNDTABLE_SEATS.length]
      return {
        name,
        displayName: def.displayName?.trim() || def.id,
        model,
        family: modelFamily(model),
        agentId: def.id,
        stance:
          def.description?.trim()?.slice(0, 120) ||
          def.greeting?.trim()?.slice(0, 120) ||
          defaultSeat?.stance,
        status: 'waiting',
        joinedAtRound: 1,
        turnsCompleted: 0,
        costUsd: 0,
        inputTokens: 0,
        outputTokens: 0,
      }
    })
  }

  // Case B: Auto-assembled 3-member cross-family default panel
  const panel = pickDiverseModelsFromView(
    view,
    DEFAULT_ROUNDTABLE_SEATS.length,
    requireLocalEngines,
    opts.leaderModel,
  )
  const fallbackModel =
    (opts.leaderModel && isAllowedDelegateModel(opts.leaderModel) ? opts.leaderModel : undefined) ??
    ROUNDTABLE_PREFERRED_MODELS[0]

  const count = Math.max(1, Math.min(DEFAULT_ROUNDTABLE_SEATS.length, panel.length || 3))
  const members: RoundtableMember[] = []
  for (let i = 0; i < count; i++) {
    const seat = DEFAULT_ROUNDTABLE_SEATS[i]!
    const chosen = panel[i]
    const model = chosen?.modelId ?? fallbackModel
    const name = resolveUniqueMemberName(seat.name, existingNames)
    existingNames.add(name)
    members.push({
      name,
      displayName: seat.displayName,
      model,
      family: modelFamily(model),
      agentId: opts.parentAgentId || 'main',
      stance: seat.stance,
      status: 'waiting',
      joinedAtRound: 1,
      turnsCompleted: 0,
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
    })
  }
  return members
}

export async function prepareNewRoundtableMember(opts: {
  model: string
  name?: string
  displayName?: string
  agentId?: string
  stance?: string
  parentAgentId: string
  joinedAtRound: number
  existingNames: ReadonlySet<string>
  resolveAgentDef?: (agentId: string) => Promise<AgentDef | undefined>
}): Promise<
  | { ok: true; member: RoundtableMember }
  | { ok: false; status: number; code: string; error: string }
> {
  const rawModel = typeof opts.model === 'string' ? opts.model.trim() : ''
  if (!rawModel || !isAllowedDelegateModel(rawModel)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_MODEL',
      error: rawModel
        ? `模型「${rawModel}」暂不支持作为圆桌席位，请选择 Gemini / GPT / MiniMax / DeepSeek / Kimi 系列模型`
        : '请选择一个支持圆桌席位的模型（Gemini / GPT / MiniMax / DeepSeek / Kimi）',
    }
  }
  let agentId = opts.parentAgentId || 'main'
  let resolvedDisplayName = opts.displayName?.trim()
  let resolvedStance = opts.stance?.trim()
  if (opts.agentId?.trim()) {
    const requestedId = opts.agentId.trim()
    if (opts.resolveAgentDef) {
      const def = await opts.resolveAgentDef(requestedId)
      if (!def) {
        return {
          ok: false,
          status: 404,
          code: 'AGENT_NOT_FOUND',
          error: `agent "${requestedId}" not found`,
        }
      }
      agentId = def.id
      resolvedDisplayName = resolvedDisplayName || def.displayName?.trim() || def.id
      resolvedStance =
        resolvedStance ||
        def.description?.trim()?.slice(0, 120) ||
        def.greeting?.trim()?.slice(0, 120)
    } else {
      agentId = requestedId
    }
  }

  const name = resolveUniqueMemberName(opts.name || opts.agentId || rawModel, opts.existingNames)
  return {
    ok: true,
    member: {
      name,
      displayName: resolvedDisplayName || name,
      model: rawModel,
      family: resolveMemberModelFamily(rawModel),
      agentId,
      ...(resolvedStance ? { stance: resolvedStance } : {}),
      status: 'waiting',
      joinedAtRound: opts.joinedAtRound,
      turnsCompleted: 0,
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
    },
  }
}
