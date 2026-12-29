import { createLimitRegistry, type LimitTier } from '@openclaude/kernel'
import type { Pool } from 'pg'

import { HttpError } from '../../http/util.js'
import {
  FALLBACK_SYSTEM_VOICES,
  type OwnedVoice,
  type SystemVoice,
  type SystemVoiceCache,
  listOwnedVoices,
} from '../../minimax/voices.js'
import type { PrepareSearchEmbedding } from '../../openai/platformSkillEmbedding.js'
import type { CreativeRunner } from '../orchestrator/creativeRunner.js'
import type { ProviderRegistry } from '../providers/registry.js'
import { minimaxSpeechAdapter } from '../providers/adapters/minimaxSpeech.js'
import type { StudioHttpDeps } from '../studioCapabilities.js'
import {
  EDGE_TTS_VOICES,
  GEMINI_TTS_VOICES,
  OPENAI_TTS_VOICES,
  STUDIO_VOICE_CHANNELS,
  type StudioVoiceChannel,
  type StudioVoiceChannelFilter,
  type StudioVoiceItem,
  type StudioVoicesResponse,
  buildBuiltinChannelVoices,
  mapMiniMaxOwnedVoice,
  mapMiniMaxSystemVoice,
} from './catalog.js'
import { StudioVoiceSearchEngine } from './search.js'

export {
  type StudioVoiceChannel, type StudioVoiceChannelFilter, type StudioVoiceSource,
  type StudioVoiceGender, type StudioVoiceItem, type StudioVoicesResponse,
  type GeminiTtsVoice, type OpenAiTtsVoice, type EdgeTtsVoice,
  STUDIO_VOICE_CHANNELS, GEMINI_VOICE_CATALOG, OPENAI_VOICE_CATALOG, EDGE_VOICE_CATALOG,
  matchCanonicalVoice, inferMiniMaxLanguage, inferMiniMaxGender,
  mapMiniMaxSystemVoice, mapMiniMaxOwnedVoice, buildBuiltinChannelVoices,
} from './catalog.js'
export { StudioVoiceSearchEngine, computeLexicalScore, voiceEmbedText } from './search.js'

const _voiceApiLimits = createLimitRegistry()
function registerVoiceApiLimit(
  id: string,
  value: number,
  unit: string,
  tier: LimitTier,
  rationale: string,
): number {
  _voiceApiLimits.register({
    id,
    value,
    unit,
    tier,
    rationale,
    onHit: 'fail_loud',
    domain: 'commercial.media_studio',
    owner: 'commercial-studio',
  })
  return _voiceApiLimits.resolve(id)
}

const VALID_CHANNEL_FILTERS = new Set<string>(['all', ...STUDIO_VOICE_CHANNELS])
const MAX_QUERY_CHARS = registerVoiceApiLimit(
  'studio_voices.max_query_chars',
  200,
  'characters',
  'L1_protocol',
  'Bound voice search query length for predictable HTTP and embedding input size.',
)
const MAX_LIMIT = registerVoiceApiLimit(
  'studio_voices.max_limit',
  500,
  'voices',
  'L1_protocol',
  'Allow returning the full MiniMax (327+) + Gemini (30) + OpenAI (13) + owned voice catalog in one response while capping payload size.',
)
const DEFAULT_SEARCH_LIMIT = registerVoiceApiLimit(
  'studio_voices.default_search_limit',
  20,
  'voices',
  'L2_budget',
  'Return top-20 ranked voices by default when a semantic/keyword search query is provided.',
)

export interface VoiceSearchQuery {
  q: string
  channel: StudioVoiceChannelFilter
  limit: number
  includeUnavailable: boolean
}

export function parseVoiceSearchQuery(searchParams: URLSearchParams): VoiceSearchQuery {
  const rawQ = (searchParams.get('q') ?? '').trim()
  if (rawQ.length > MAX_QUERY_CHARS) {
    throw new HttpError(400, 'BAD_REQUEST', `q must be at most ${MAX_QUERY_CHARS} characters`)
  }
  const rawChannel = (searchParams.get('channel') ?? 'all').trim().toLowerCase() || 'all'
  if (!VALID_CHANNEL_FILTERS.has(rawChannel)) {
    throw new HttpError(
      400,
      'BAD_REQUEST',
      'channel must be one of all, minimax, gemini, openai, edge',
    )
  }
  const rawLimit = searchParams.get('limit')
  let limit = rawQ ? DEFAULT_SEARCH_LIMIT : MAX_LIMIT
  if (rawLimit !== null && rawLimit.trim() !== '') {
    const parsed = Number(rawLimit)
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_LIMIT) {
      throw new HttpError(400, 'BAD_REQUEST', `limit must be an integer between 1 and ${MAX_LIMIT}`)
    }
    limit = parsed
  }
  const rawInc = searchParams.get('includeUnavailable')
  let includeUnavailable = rawQ ? false : true
  if (rawInc !== null && rawInc.trim() !== '') {
    const v = rawInc.trim().toLowerCase()
    if (v === '1' || v === 'true') includeUnavailable = true
    else if (v === '0' || v === 'false') includeUnavailable = false
    else throw new HttpError(400, 'BAD_REQUEST', 'includeUnavailable must be 0 or 1')
  }
  return {
    q: rawQ,
    channel: rawChannel as StudioVoiceChannelFilter,
    limit,
    includeUnavailable,
  }
}

export interface StudioVoiceServiceDeps {
  pool?: Pool
  providers?: ProviderRegistry
  creative?: CreativeRunner
  systemVoiceCache?: SystemVoiceCache
  listUserOwnedVoices?: (userId: bigint) => Promise<OwnedVoice[]>
  prepareEmbedding?: PrepareSearchEmbedding
}

export interface StudioVoiceSearchInput {
  user: { id: string; role?: string }
  q?: string
  channel?: StudioVoiceChannelFilter
  limit?: number
  includeUnavailable?: boolean
  signal?: AbortSignal
}

export class StudioVoiceService {
  private readonly engine: StudioVoiceSearchEngine

  constructor(private readonly deps: StudioVoiceServiceDeps) {
    this.engine = new StudioVoiceSearchEngine(deps.prepareEmbedding)
  }

  private channelReadiness(user: { id: string; role?: string }): Record<StudioVoiceChannel, boolean> {
    const minimaxById = this.deps.providers?.get?.(minimaxSpeechAdapter.adapter)
    const minimaxReady = minimaxById
      ? minimaxById.status(user).state === 'ready'
      : (() => {
          const voiceProviders =
            this.deps.providers?.describe?.(user).kinds.find((k) => k.kind === 'voice')?.providers ?? []
          const minimaxProvider =
            voiceProviders.find((p) => p.id.includes('minimax')) ?? voiceProviders[0]
          return minimaxProvider?.state === 'ready'
        })()
    const cap = this.deps.creative?.allowed(user.id)
      ? this.deps.creative.capabilities(user.id)
      : null
    return {
      minimax: minimaxReady,
      gemini: Boolean(cap && ((cap.sharedAudio && cap.audioReady) || cap.engine)),
      openai: Boolean(cap && cap.sharedAudio && cap.openaiReady),
      edge: Boolean(cap && cap.edge),
    }
  }

  private async loadMiniMaxVoices(
    userId: string,
    ready: boolean,
  ): Promise<StudioVoiceItem[]> {
    const [systemList, ownedList] = await Promise.all([
      this.deps.systemVoiceCache
        ? this.deps.systemVoiceCache.get().catch(() => null)
        : Promise.resolve<SystemVoice[] | null>(null),
      (async (): Promise<OwnedVoice[]> => {
        try {
          const uid = BigInt(userId)
          if (this.deps.listUserOwnedVoices) return await this.deps.listUserOwnedVoices(uid)
          if (this.deps.pool) return await listOwnedVoices(this.deps.pool, uid)
          return []
        } catch {
          return []
        }
      })(),
    ])

    const effectiveSystem = systemList && systemList.length > 0 ? systemList : FALLBACK_SYSTEM_VOICES
    const seen = new Set<string>()
    const out: StudioVoiceItem[] = []

    // User's own designed/cloned voices come first for fast discovery.
    for (const own of ownedList) {
      if (seen.has(own.voiceId)) continue
      seen.add(own.voiceId)
      out.push(mapMiniMaxOwnedVoice(own, ready))
    }
    for (const sys of effectiveSystem) {
      if (seen.has(sys.voiceId)) continue
      seen.add(sys.voiceId)
      out.push(mapMiniMaxSystemVoice(sys, ready))
    }
    return out
  }

  private prewarmPromise: Promise<boolean> | null = null

  /**
   * Non-blocking best-effort embedding prewarm for builtin + system voices.
   * Deduplicated across concurrent callers; retries automatically if a prior attempt
   * returned false (e.g. before embedding keys finished bootstrapping).
   */
  prewarm(signal?: AbortSignal): Promise<boolean> {
    if (this.prewarmPromise) return this.prewarmPromise
    const run = (async (): Promise<boolean> => {
      try {
        const systemList = this.deps.systemVoiceCache
          ? await this.deps.systemVoiceCache.get().catch(() => null)
          : null
        const effectiveSystem =
          systemList && systemList.length > 0 ? systemList : FALLBACK_SYSTEM_VOICES
        // Order fast builtin channels first so batch 0 warms Gemini/OpenAI/Edge immediately.
        const candidates: StudioVoiceItem[] = [
          ...buildBuiltinChannelVoices('gemini', true),
          ...buildBuiltinChannelVoices('openai', true),
          ...buildBuiltinChannelVoices('edge', true),
          ...effectiveSystem.map((sys) => mapMiniMaxSystemVoice(sys, true)),
        ]
        return await this.engine.prewarm(candidates, signal)
      } catch {
        return false
      }
    })()
    const tracked = run.then((ok) => {
      if (!ok && this.prewarmPromise === tracked) this.prewarmPromise = null
      return ok
    })
    this.prewarmPromise = tracked
    return tracked
  }

  async search(input: StudioVoiceSearchInput): Promise<StudioVoicesResponse> {
    const q = (input.q ?? '').trim().slice(0, MAX_QUERY_CHARS)
    const channel: StudioVoiceChannelFilter = input.channel ?? 'all'
    const limit = Math.max(
      1,
      Math.min(MAX_LIMIT, input.limit ?? (q ? DEFAULT_SEARCH_LIMIT : MAX_LIMIT)),
    )
    const includeUnavailable =
      input.includeUnavailable !== undefined ? input.includeUnavailable : !q

    const readiness = this.channelReadiness(input.user)
    const minimaxVoices = await this.loadMiniMaxVoices(input.user.id, readiness.minimax)
    const geminiVoices = buildBuiltinChannelVoices('gemini', readiness.gemini)
    const openaiVoices = buildBuiltinChannelVoices('openai', readiness.openai)
    const edgeVoices = buildBuiltinChannelVoices('edge', readiness.edge)

    const channels: StudioVoicesResponse['channels'] = {
      minimax: { ready: readiness.minimax, count: minimaxVoices.length },
      gemini: { ready: readiness.gemini, count: geminiVoices.length },
      openai: { ready: readiness.openai, count: openaiVoices.length },
      edge: { ready: readiness.edge, count: edgeVoices.length },
    }

    const byChannel: Record<StudioVoiceChannel, StudioVoiceItem[]> = {
      minimax: minimaxVoices,
      gemini: geminiVoices,
      openai: openaiVoices,
      edge: edgeVoices,
    }

    let pool: StudioVoiceItem[] =
      channel === 'all'
        ? [...minimaxVoices, ...geminiVoices, ...openaiVoices, ...edgeVoices]
        : [...byChannel[channel]]

    if (!includeUnavailable) {
      pool = pool.filter((v) => v.ready)
    }

    if (!q) {
      // Trigger non-blocking semantic index warmup when the catalog is first loaded so
      // the subsequent search query hits warm vectors instead of degrading to lexical.
      void this.prewarm()
      return {
        voices: pool.slice(0, limit),
        total: pool.length,
        mode: 'list',
        channels,
      }
    }

    const res = await this.engine.search(pool, q, limit, input.signal)
    return {
      voices: res.voices,
      total: res.total,
      mode: res.mode,
      channels,
    }
  }
}

export function createStudioVoiceService(deps: StudioVoiceServiceDeps): StudioVoiceService {
  return new StudioVoiceService(deps)
}

const boundVoiceServices = new WeakMap<object, StudioVoiceService>()

/** Bind a StudioVoiceService (with its live SystemVoiceCache) to a StudioHttpDeps instance. */
export function bindStudioVoiceService(
  studio: StudioHttpDeps,
  service: StudioVoiceService,
): void {
  boundVoiceServices.set(studio, service)
}

/** Retrieve the bound StudioVoiceService, or lazily create a fallback instance from StudioHttpDeps. */
export function getStudioVoiceService(studio: StudioHttpDeps): StudioVoiceService {
  const existing = boundVoiceServices.get(studio)
  if (existing) return existing
  const fallback = new StudioVoiceService({
    pool: studio.pool,
    providers: studio.providers,
    creative: studio.creative,
  })
  boundVoiceServices.set(studio, fallback)
  return fallback
}

export { GEMINI_TTS_VOICES, OPENAI_TTS_VOICES, EDGE_TTS_VOICES }
