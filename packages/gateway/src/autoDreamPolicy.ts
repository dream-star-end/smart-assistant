import { masterRequestSettings } from './settings/containerRuntime.js'
import { contextFeature } from './settings/contextGovernance.js'
import { AUTO_DREAM_POLICY_PATH } from '@openclaude/protocol'
import { type MasterRequest, readMasterStream } from './transport/masterRpc.js'
import { registerGatewayPort } from './gatewayTypes.js'

export { AUTO_DREAM_POLICY_PATH }
const FETCH_TIMEOUT_MS = 5_000
const CACHE_TTL_MS = 30_000
const MAX_BODY_BYTES = 64 * 1024

export type AutoDreamPolicy =
  | { enabled: false }
  | {
      enabled: true
      mode: 'legacy_memory_v1' | 'optimizer_v2'
      modelId: string
      modelName: string
      /** Optional and only issued after explicit first-party opt-in. */
      enhanced?: true
      authorizationEpoch?: string
      learningEpoch?: string
      minIntervalHours: number
      minNewSessions: number
      projectAgeFallback?: true
      auditContext?: {
        preferences: Record<string, unknown>
        installedPlugins: Array<{ slug: string; kind: string }>
      }
    }

export type AutoDreamOptimizerPolicy = Exclude<AutoDreamPolicy, { enabled: false }> & {
  mode: 'optimizer_v2'
}

export interface AutoDreamPolicyClientDeps {
  env?: NodeJS.ProcessEnv
  fetcher?: MasterRequest
  now?: () => number
  timeoutMs?: number
  ttlMs?: number
}

/** Fail-closed container client. Any config/network/schema error means off. */
export class AutoDreamPolicyClient {
  private readonly env?: NodeJS.ProcessEnv
  private readonly fetcher?: MasterRequest
  private readonly now: () => number
  private readonly timeoutMs: number
  private readonly ttlMs: number
  private cached: { at: number; policy: AutoDreamPolicy } | null = null

  constructor(deps: AutoDreamPolicyClientDeps = {}) {
    this.env = deps.env
    this.fetcher = deps.fetcher
    this.now = deps.now ?? Date.now
    this.timeoutMs = deps.timeoutMs ?? FETCH_TIMEOUT_MS
    this.ttlMs = deps.ttlMs ?? CACHE_TTL_MS
  }

  async get(options: { fresh?: boolean } = {}): Promise<AutoDreamPolicy | null> {
    // Only authoritative fail-closed results are cached. Transient network/5xx
    // outages return null without poisoning the negative cache, so callers keep
    // queued turns pending (done=-1) instead of permanently discarding them.
    if (
      !options.fresh &&
      this.cached?.policy.enabled === false &&
      this.now() - this.cached.at < this.ttlMs
    )
      return this.cached.policy
    const policy = await this.fetch().catch(() => null)
    if (policy === null) return null
    this.cached = policy.enabled ? null : { at: this.now(), policy }
    return policy
  }

  private async fetch(): Promise<AutoDreamPolicy | null> {
    const endpoint = this.env ?? masterRequestSettings()
    const base = endpoint.OPENCLAUDE_V3_MASTER_BASE_URL?.trim().replace(/\/+$/, '')
    const token = endpoint.OPENCLAUDE_V3_CONTAINER_TOKEN?.trim()
    if (!base || !token) return { enabled: false }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
      const res = await readMasterStream(`${base}${AUTO_DREAM_POLICY_PATH}`, token, controller.signal, this.fetcher?.bind(this))
      if (res.statusCode !== 200) {
        for await (const _chunk of res.body) {
          /* drain */
        }
        // Treat 5xx / 429 as transient unavailability, never as an authoritative disable.
        if (res.statusCode >= 500 || res.statusCode === 429) return null
        return { enabled: false }
      }
      const chunks: Buffer[] = []
      let size = 0
      for await (const raw of res.body) {
        const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
        size += chunk.length
        if (size > MAX_BODY_BYTES) return { enabled: false }
        chunks.push(chunk)
      }
      return parseAutoDreamPolicy(JSON.parse(Buffer.concat(chunks).toString('utf8')))
    } finally {
      clearTimeout(timer)
    }
  }
}

export function parseAutoDreamPolicy(raw: unknown): AutoDreamPolicy {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { enabled: false }
  const row = raw as Record<string, unknown>
  if (row.enabled !== true) return { enabled: false }
  if (
    typeof row.modelId !== 'string' ||
    row.modelId.length < 1 ||
    row.modelId.length > 64 ||
    typeof row.modelName !== 'string' ||
    row.modelName.length < 1 ||
    row.modelName.length > 160 ||
    typeof row.minIntervalHours !== 'number' ||
    !Number.isInteger(row.minIntervalHours) ||
    row.minIntervalHours < 24 ||
    typeof row.minNewSessions !== 'number' ||
    !Number.isInteger(row.minNewSessions) ||
    row.minNewSessions < 1 ||
    row.minNewSessions > 100
  )
    return { enabled: false }
  const mode =
    row.mode === 'optimizer_v2'
      ? 'optimizer_v2'
      : row.mode === 'legacy_memory_v1' || row.mode === undefined
        ? 'legacy_memory_v1'
        : null
  if (mode === null) return { enabled: false }
  for (const epoch of [row.authorizationEpoch, row.learningEpoch]) {
    if (epoch !== undefined && (typeof epoch !== 'string' || !/^[0-9a-f]{32}$/.test(epoch))) return { enabled: false }
  }
  let auditContext:
    | {
        preferences: Record<string, unknown>
        installedPlugins: Array<{ slug: string; kind: string }>
      }
    | undefined
  if (mode === 'optimizer_v2') {
    const rawContext = row.auditContext
    if (!rawContext || typeof rawContext !== 'object' || Array.isArray(rawContext)) {
      return { enabled: false }
    }
    const context = rawContext as Record<string, unknown>
    if (
      !context.preferences ||
      typeof context.preferences !== 'object' ||
      Array.isArray(context.preferences) ||
      !Array.isArray(context.installedPlugins)
    )
      return { enabled: false }
    const installedPlugins: Array<{ slug: string; kind: string }> = []
    for (const plugin of context.installedPlugins) {
      if (!plugin || typeof plugin !== 'object' || Array.isArray(plugin)) return { enabled: false }
      const item = plugin as Record<string, unknown>
      if (
        typeof item.slug !== 'string' ||
        !/^[a-z0-9][a-z0-9-]{0,95}$/.test(item.slug) ||
        typeof item.kind !== 'string' ||
        item.kind.length < 1 ||
        item.kind.length > 40
      )
        return { enabled: false }
      installedPlugins.push({ slug: item.slug, kind: item.kind })
    }
    auditContext = {
      preferences: context.preferences as Record<string, unknown>,
      installedPlugins,
    }
  }
  return {
    enabled: true,
    mode,
    modelId: row.modelId,
    modelName: row.modelName,
    ...(mode === 'legacy_memory_v1' && row.enhanced === true ? { enhanced: true as const } : {}),
    ...(typeof row.authorizationEpoch === 'string' ? { authorizationEpoch: row.authorizationEpoch } : {}),
    ...(typeof row.learningEpoch === 'string' ? { learningEpoch: row.learningEpoch } : {}),
    minIntervalHours: row.minIntervalHours,
    minNewSessions: row.minNewSessions,
    ...(mode === 'legacy_memory_v1' && row.projectAgeFallback === true && contextFeature('memory53Wake')
      ? { projectAgeFallback: true as const } : {}),
    ...(auditContext ? { auditContext } : {}),
  }
}

// Share the authoritative, uncached policy read with the resident submitter.
// Consumers have no access to the gateway credentials or model runner.
const feedbackConsent = new AutoDreamPolicyClient()
registerGatewayPort('taskLearningConsent', () => feedbackConsent.get({ fresh: true }))
