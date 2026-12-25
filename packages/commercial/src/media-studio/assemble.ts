import {
  apiKeyPoolHasActive,
  apiKeyPoolHasMembers,
  selectApiKey,
  reportApiKeyOutcome,
} from '../account-pool/apiKeyPool.js'
import { GEMINI_PLATFORM_POOL_SERVICE } from '../gemini/geminiPlatformKey.js'
import { OPENAI_PLATFORM_POOL_SERVICE } from '../openai/openAiPlatformKey.js'
import { classifyHttpOutcome } from '../account-pool/policy/outcome.js'
import { AUDIO_POOL, withGoogleAudio, type AudioPool } from './orchestrator/googleAudio.js'
import { withOfficialSound } from './orchestrator/officialSound.js'
import { generateSfx, makePersonalRunner } from './orchestrator/creativeRunner.js'
// OCV5-591 media studio — build the browser API deps and the GC tick from config (kept out of
// index.ts). Off unless OC_STUDIO_ENABLED=1; a failed start leaves the feature off instead of
// failing master boot.

import { mkdir, readFile } from 'node:fs/promises'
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
import { resolveMiniMaxMediaKey } from '../minimax/mediaKey.js'
import type { MuseBridgeHub } from '../muse/hub.js'
import { studioAccess } from './access.js'

import { StudioBlobStore } from './blobs.js'
import { ComposeRunner, type DockerLike, pgHostLock } from './compose/runner.js'
import { STUDIO_GC_INTERVAL_MS, runStudioGc } from './gc.js'
import type { StudioHttpDeps } from './http.js'
import { BUILTIN_ADAPTERS, type BuiltinAdapterDeps } from './providers/adapters/index.js'
import { createProviderRegistry, parseProviderConfig } from './providers/registry.js'
import { StudioStore } from './store.js'
import { StudioWorkflowStore } from './workflow/store.js'

function service(route: 'music' | 'gemini' | 'openai' = 'music') {
  return route === 'gemini'
    ? GEMINI_PLATFORM_POOL_SERVICE
    : route === 'openai'
      ? OPENAI_PLATFORM_POOL_SERVICE
      : AUDIO_POOL
}
export const studioAudioPool: AudioPool = {
  state: (route) =>
    apiKeyPoolHasActive(service(route))
      ? 'ready'
      : apiKeyPoolHasMembers(service(route))
        ? 'paused'
        : 'empty',
  select: (uid, route) => selectApiKey(service(route), `studio:${uid}`, undefined, { userId: uid }),
  report: (id, result) =>
    reportApiKeyOutcome(
      id,
      result === 'network'
        ? { kind: 'network' }
        : result === 'format'
          ? { kind: 'upstream_error', detail: 'audio_format' }
          : classifyHttpOutcome(result.status, result.headers, new Date()),
    ),
}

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
    const policy = parseImageModelPolicy(process.env, warn)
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
  const workflowStore = new StudioWorkflowStore(pool)
  void workflowStore
    .recoverStaleDirectorTurns(0)
    .catch((err) => log.warn('studio_director_turn_recovery_failed', { err: err as Error }))
  return {
    access,
    pool,
    store: new StudioStore(pool),
    workflowStore,
    blobs,
    providers,
    creative: creative && withOfficialSound(creative, personalStudio, root),
    ...(compose ? { compose } : {}),
  }
}
