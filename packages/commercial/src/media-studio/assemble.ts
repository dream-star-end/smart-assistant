import {
  apiKeyPoolHasActive,
  apiKeyPoolHasMembers,
  apiKeyPoolShouldQuery,
  selectApiKey,
  reportApiKeyOutcome,
} from '../account-pool/apiKeyPool.js'
import {
  geminiFallbackSetting,
  openAiFallbackReader,
} from '../configRegistry/integrationSettings.js'
import {
  GEMINI_LEGACY_POOL_SERVICE,
  GEMINI_PLATFORM_POOL_SERVICE,
} from '../gemini/geminiPlatformKey.js'
import {
  OPENAI_LEGACY_POOL_SERVICE,
  OPENAI_PLATFORM_POOL_SERVICE,
} from '../openai/openAiPlatformKey.js'
import { classifyHttpOutcome, type PoolOutcome } from '../account-pool/policy/outcome.js'
import { AUDIO_POOL, withGoogleAudio, type AudioPool } from './orchestrator/googleAudio.js'
import { withOfficialSound } from './orchestrator/officialSound.js'
import { generateSfx, makePersonalRunner } from './orchestrator/creativeRunner.js'
// OCV5-591 media studio — build the browser API deps and the GC tick from config (kept out of
// index.ts). Off unless OC_STUDIO_ENABLED=1; a failed start leaves the feature off instead of
// failing master boot.

import { mkdir, readFile } from 'node:fs/promises'
import { createLimitRegistry } from '@openclaude/kernel'
import type { Pool } from 'pg'

import Docker from 'dockerode'
import { makeImage2Runner } from '../billing/image2Run.js'
import { parseImageModelPolicy } from '../billing/imageModels.js'
import type { PreCheckRedis } from '../billing/preCheck.js'
import type { CommercialConfig } from '../config.js'
import { configRegistry } from '../configRegistry/index.js'
import { generateMusic } from '../flow/music.js'
import type { FlowBridgeHub } from '../flow/hub.js'
import { rootLogger } from '../logging/logger.js'
import { fetchSystemVoices } from '../minimax/mediaClient.js'
import { resolveMiniMaxMediaKey } from '../minimax/mediaKey.js'
import { SystemVoiceCache } from '../minimax/voices.js'
import type { MuseBridgeHub } from '../muse/hub.js'
import { studioAccess } from './access.js'

import { StudioBlobStore } from './blobs.js'
import { ComposeRunner, type DockerLike, pgHostLock } from './compose/runner.js'
import { STUDIO_GC_INTERVAL_MS, runStudioGc } from './gc.js'
import type { StudioHttpDeps } from './http.js'
import { BUILTIN_ADAPTERS, type BuiltinAdapterDeps } from './providers/adapters/index.js'
import { createProviderRegistry, parseProviderConfig } from './providers/registry.js'
import { StudioStore } from './store.js'
import { bindStudioVoiceService, createStudioVoiceService } from './voices/index.js'
import { StudioWorkflowStore } from './workflow/store.js'

export type StudioAudioRoute = 'music' | 'gemini' | 'openai'

export const GEMINI_TTS_POOL_SERVICE = 'studio-gemini-tts'
export const OPENAI_TTS_POOL_SERVICE = 'studio-openai-tts'

const SHARED_EMBEDDING_POOL_SERVICES = new Set<string>([
  GEMINI_PLATFORM_POOL_SERVICE,
  OPENAI_PLATFORM_POOL_SERVICE,
])
const ENV_KEY_MEMBER_PREFIX = 'env:'
const studioAudioPoolLimits = createLimitRegistry()
studioAudioPoolLimits.registerMany([
  {
    id: 'commercial.studio.local_tts_tracked_keys',
    value: 256,
    domain: 'commercial.studio',
    tier: 'L2_budget',
    owner: 'media-studio',
    unit: 'entries',
    onHit: 'backpressure',
    rationale: 'Bound in-memory set tracking shared embedding pool members borrowed by TTS',
  },
])
const MAX_LOCAL_TTS_TRACKED_KEYS = studioAudioPoolLimits.resolve(
  'commercial.studio.local_tts_tracked_keys',
)

function cleanEnvApiKey(value: string | null | undefined): string {
  const key = (value ?? '').trim()
  if (!key || /[\r\n\0]/.test(key)) return ''
  return key
}

export interface StudioAudioPoolDeps {
  hasActive?: (service: string) => boolean
  hasMembers?: (service: string) => boolean
  shouldQuery?: (service: string) => boolean
  selectKey?: typeof selectApiKey
  reportOutcome?: typeof reportApiKeyOutcome
  env?: NodeJS.ProcessEnv
  now?: () => number
}

function localTtsCooldownMs(outcome: PoolOutcome): number {
  switch (outcome.kind) {
    case 'auth_invalid':
    case 'quota_exhausted':
      return 120_000
    case 'rate_limited':
      return Math.max(30_000, Math.min(300_000, outcome.retryAfterMs ?? 60_000))
    case 'upstream_error':
      return outcome.detail === 'http_403' ? 120_000 : 30_000
    case 'network':
      return 30_000
    default:
      return 0
  }
}

/**
 * Audio API-key resolver with strict pool-authority & TTS health isolation:
 *   - `gemini`: `studio-gemini-tts` → `platform-gemini` → `gemini` → `GEMINI_API_KEY` env fallback
 *   - `openai`: `studio-openai-tts` → `platform-openai` → `openai` → `OPENAI_API_KEY` env fallback
 *   - `music`: `google-audio`
 * Once a higher-priority pool has any member row (active, cooling, or disabled),
 * it owns the decision and never falls through to a lower-priority pool or env key.
 * When TTS borrows a key from a shared embedding pool (`platform-gemini` / `platform-openai`),
 * TTS errors are tracked in a local TTS cooldown map and NEVER penalize the shared pool's
 * health_score/cooldown so TTS failures cannot cascade-kill platform semantic search.
 */
export function createStudioAudioPool(deps: StudioAudioPoolDeps = {}): AudioPool {
  const hasActive = deps.hasActive ?? apiKeyPoolHasActive
  const hasMembers = deps.hasMembers ?? apiKeyPoolHasMembers
  const shouldQuery = deps.shouldQuery ?? apiKeyPoolShouldQuery
  const selectKey = deps.selectKey ?? selectApiKey
  const reportOutcome = deps.reportOutcome ?? reportApiKeyOutcome
  const readOpenAiEnv = openAiFallbackReader(deps.env)
  const now = deps.now ?? Date.now
  const borrowedSharedMembers = new Set<string>()
  const ttsLocalCooldownUntil = new Map<string, number>()

  const servicesFor = (route: StudioAudioRoute = 'music'): readonly string[] =>
    route === 'gemini'
      ? [GEMINI_TTS_POOL_SERVICE, GEMINI_PLATFORM_POOL_SERVICE, GEMINI_LEGACY_POOL_SERVICE]
      : route === 'openai'
        ? [OPENAI_TTS_POOL_SERVICE, OPENAI_PLATFORM_POOL_SERVICE, OPENAI_LEGACY_POOL_SERVICE]
        : [AUDIO_POOL]

  const envFallbackFor = (route: StudioAudioRoute = 'music'): string =>
    route === 'gemini'
      ? cleanEnvApiKey(geminiFallbackSetting(deps.env))
      : route === 'openai'
        ? cleanEnvApiKey(readOpenAiEnv())
        : ''

  const trackBorrowedShared = (memberId: string): void => {
    if (borrowedSharedMembers.size >= MAX_LOCAL_TTS_TRACKED_KEYS && !borrowedSharedMembers.has(memberId)) {
      const oldest = borrowedSharedMembers.values().next().value
      if (oldest !== undefined) borrowedSharedMembers.delete(oldest)
    }
    borrowedSharedMembers.add(memberId)
  }

  const isLocallyCooled = (memberId: string): boolean => {
    const until = ttsLocalCooldownUntil.get(memberId)
    if (until === undefined) return false
    if (until <= now()) {
      ttsLocalCooldownUntil.delete(memberId)
      return false
    }
    return true
  }

  const activeLocallyCooledIds = (): Set<string> => {
    const t = now()
    const cooled = new Set<string>()
    for (const [id, until] of ttsLocalCooldownUntil) {
      if (until <= t) ttsLocalCooldownUntil.delete(id)
      else cooled.add(id)
    }
    return cooled
  }

  return {
    state: (route: StudioAudioRoute = 'music') => {
      for (const svc of servicesFor(route)) {
        if (hasActive(svc)) return 'ready'
        if (hasMembers(svc)) return 'paused'
      }
      return envFallbackFor(route) ? 'ready' : 'empty'
    },
    select: async (uid, route: StudioAudioRoute = 'music') => {
      for (const svc of servicesFor(route)) {
        if (!hasMembers(svc) && !shouldQuery(svc)) continue
        if (SHARED_EMBEDDING_POOL_SERVICES.has(svc)) {
          const excluded = activeLocallyCooledIds()
          const picked = await selectKey(svc, `studio:${uid}`, undefined, {
            userId: uid,
            ...(excluded.size > 0 ? { excludeMemberIds: excluded } : {}),
          }).catch(() => null)
          if (picked?.apiKey) {
            trackBorrowedShared(picked.memberId)
            if (!isLocallyCooled(picked.memberId)) return picked
          }
          if (hasMembers(svc)) return null
          continue
        }
        const picked = await selectKey(svc, `studio:${uid}`, undefined, { userId: uid }).catch(
          () => null,
        )
        if (picked?.apiKey) return picked
        if (hasMembers(svc)) return null
      }
      const envKey = envFallbackFor(route)
      if (!envKey) return null
      return { memberId: `${ENV_KEY_MEMBER_PREFIX}${route}`, apiKey: envKey }
    },
    report: async (id, result) => {
      if (id.startsWith(ENV_KEY_MEMBER_PREFIX)) return
      const outcome: PoolOutcome =
        result === 'network'
          ? { kind: 'network' }
          : result === 'format'
            ? { kind: 'upstream_error', detail: 'audio_format' }
            : classifyHttpOutcome(result.status, result.headers, new Date(now()))
      if (borrowedSharedMembers.has(id)) {
        if (outcome.kind === 'success') {
          ttsLocalCooldownUntil.delete(id)
          return
        }
        if (outcome.kind === 'client_error') {
          // Ordinary 4xx (e.g. HTTP 400 invalid request) is not a broken key; do not cool down.
          return
        }
        const cooldownMs = localTtsCooldownMs(outcome)
        if (cooldownMs <= 0) return
        if (ttsLocalCooldownUntil.size >= MAX_LOCAL_TTS_TRACKED_KEYS && !ttsLocalCooldownUntil.has(id)) {
          const oldest = ttsLocalCooldownUntil.keys().next().value
          if (oldest !== undefined) ttsLocalCooldownUntil.delete(oldest)
        }
        ttsLocalCooldownUntil.set(id, now() + cooldownMs)
        return
      }
      await reportOutcome(id, outcome)
    },
  }
}

export const studioAudioPool: AudioPool = createStudioAudioPool()

export const STUDIO_DEFAULT_ROOT = '/var/lib/openclaude-v5/studio'

/** Services the built-in media providers ride on; each one missing only disables its provider. */
export interface StudioProviderServices {
  personalStudio?: boolean
  preCheckRedis?: PreCheckRedis
  museHub?: MuseBridgeHub
  flowHub?: FlowBridgeHub
  audioPool?: AudioPool
}

function providerDeps(
  cfg: CommercialConfig,
  pool: Pool,
  services: StudioProviderServices,
  warn: (msg: string) => void,
): BuiltinAdapterDeps {
  const deps: BuiltinAdapterDeps = { pool, flowHub: services.flowHub }
  if (services.preCheckRedis) {
    const policy = parseImageModelPolicy(undefined, warn)
    deps.image2 = {
      enabled: configRegistry.get<boolean>('image2_enabled'),
      policy,
      run: makeImage2Runner({ pool, preCheckRedis: services.preCheckRedis, policy }),
    }
  }
  if (services.museHub) {
    deps.muse = {
      hub: services.museHub,
      prices: {
        image: BigInt(cfg.OC_MUSE_PRICE_IMAGE_CREDITS ?? 0),
        video: BigInt(cfg.OC_MUSE_PRICE_VIDEO_CREDITS ?? 0),
      },
      readFile: (p) => readFile(p),
    }
  }
  // OCV5-589 / D12: the same media key resolution as the container route.
  const mediaKey = resolveMiniMaxMediaKey({
    MINIMAX_MEDIA_KEY_FILE: cfg.MINIMAX_MEDIA_KEY_FILE,
    MINIMAX_TOKEN_PLAN_KEY: cfg.MINIMAX_TOKEN_PLAN_KEY,
  })
  deps.minimax = {
    mediaKey,
    client: { pool, windowCap: cfg.OC_MINIMAX_MEDIA_WINDOW_MAX_CALLS },
  }
  return deps
}

export async function createStudioFromConfig(
  cfg: CommercialConfig,
  pool: Pool,
  services: StudioProviderServices = {},
): Promise<StudioHttpDeps | undefined> {
  const log = rootLogger.child({ subsys: 'mediaStudio' })
  const access = studioAccess(cfg, (msg, meta) => log.warn(msg, meta))
  if (!access.enabled) return undefined
  const root = cfg.OC_STUDIO_ROOT ?? STUDIO_DEFAULT_ROOT
  try {
    await mkdir(root, { recursive: true, mode: 0o750 })
  } catch (err) {
    log.error('studio_root_unavailable', { err: err as Error })
    return undefined
  }
  const blobs = new StudioBlobStore({ pool, root })
  const timer = setInterval(() => {
    void runStudioGc({ pool, blobs })
      .then((out) => {
        if (out.projects + out.takes + out.blobs > 0) log.info('studio_gc', out)
      })
      .catch((err) => log.warn('studio_gc_failed', { err: err as Error }))
  }, STUDIO_GC_INTERVAL_MS)
  timer.unref?.()
  const warn = (msg: string) => log.warn('studio_provider_config', { detail: msg })
  const deps = providerDeps(cfg, pool, services, warn)
  deps.music = {
    pool,
    readCatalog: async (sha) => {
      const file = await blobs.openCatalog(sha)
      return file ? readFile(file.path) : null
    },
  }
  const providers = createProviderRegistry({
    entries: parseProviderConfig(cfg.OC_STUDIO_PROVIDERS, warn),
    factories: BUILTIN_ADAPTERS,
    studioCatalog: true,
    deps,
    warn,
  })
  // OCV5-591 A2-1c: the compose sandbox, only when its exact image is configured (OCV5-588).
  const compose = cfg.OC_STUDIO_FFMPEG_IMAGE_ID
    ? new ComposeRunner({
        docker: new Docker() as unknown as DockerLike,
        imageId: cfg.OC_STUDIO_FFMPEG_IMAGE_ID,
        root,
        maxConcurrent: cfg.OC_STUDIO_COMPOSE_CONCURRENCY ?? 2,
        hostLock: pgHostLock(pool),
      })
    : undefined
  if (compose)
    void compose
      .sweepStale()
      .catch((err) => log.warn('studio_compose_sweep_failed', { err: err as Error }))
  const personalStudio = services.personalStudio === true
  const hub = services.flowHub
  const audioPool = services.audioPool ?? studioAudioPool
  const sfxKey = cfg.ELEVENLABS_API_KEY
  const creative =
    audioPool || hub
      ? withGoogleAudio(
          await makePersonalRunner(hub, sfxKey, { personalStudio }),
          (uid) => (hub ? hub.isAllowed(uid) : true),
          audioPool,
          fetch,
          hub
            ? {
                ready: () => hub.musicReady(),
                music: (uid, input, signal) =>
                  hub.withMusic(uid, (slot) =>
                    generateMusic(
                      slot,
                      input,
                      signal,
                      hub.musicDelivery(slot),
                      hub.poolContainer,
                    ),
                  ),
                upscaleReady: () => hub.poolUpscaleOnline(),
                upscale: (uid, flowJob, scale, signal) =>
                  hub.upscalePooled(uid, flowJob, scale, signal),
              }
            : undefined,
          {
            sharedAmbient: true,
            sharedSfx: Boolean(sfxKey),
            sharedEdge: true,
            ...(sfxKey ? { runSfx: (job, signal) => generateSfx(job, sfxKey, signal) } : {}),
          },
        )
      : undefined
  const workflowStore = new StudioWorkflowStore(pool, creative ?? null)
  void workflowStore
    .recoverStaleDirectorTurns(0)
    .catch((err) => log.warn('studio_director_turn_recovery_failed', { err: err as Error }))
  const finalCreative = creative && withOfficialSound(creative, personalStudio, root)
  const minimaxKey = deps.minimax?.mediaKey?.key
  const systemVoiceCache = minimaxKey
    ? new SystemVoiceCache(() => fetchSystemVoices(fetch, minimaxKey))
    : undefined
  const studioDeps: StudioHttpDeps = {
    access,
    pool,
    store: new StudioStore(pool),
    workflowStore,
    blobs,
    providers,
    creative: finalCreative,
    ...(compose ? { compose } : {}),
  }
  bindStudioVoiceService(
    studioDeps,
    createStudioVoiceService({
      pool,
      providers,
      creative: finalCreative,
      ...(systemVoiceCache ? { systemVoiceCache } : {}),
    }),
  )
  return studioDeps
}
