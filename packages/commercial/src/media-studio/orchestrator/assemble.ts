// OCV5-591 A2-1a — start the director agent for an enabled studio: the worker on this slot, the
// user-action API on the browser routes. Off with the studio (OC_STUDIO_ENABLED); a missing planner
// (no Grok runner) leaves projects in planning with a clear event instead of failing boot.

import type { Pool } from 'pg'

import type { CommercialConfig } from '../../config.js'
import type { LeaderBundle } from '../../deploy/leaderBundle.js'
import type { GrokRunner } from '../../grok/visionProxy.js'
import { rootLogger } from '../../logging/logger.js'
import { fetchSystemVoices } from '../../minimax/mediaClient.js'
import { resolveMiniMaxMediaKey } from '../../minimax/mediaKey.js'
import { SystemVoiceCache } from '../../minimax/voices.js'
import type { MuseBridgeHub } from '../../muse/hub.js'
import type { StudioHttpDeps } from '../http.js'
import type { ExecuteDeps } from './execute.js'
import type { PlanVoice } from './plan.js'
import { startStudioEventPump } from './push.js'
import { currentQaConfig, studioSlot } from '../../configRegistry/studioSettings.js'
import { getStudioVoiceService } from '../voices/index.js'
import { makeOrchestratorApi } from './service.js'
import { StudioWorker } from './worker.js'
import { StudioWorkflowStore } from '../workflow/store.js'

export function startStudioOrchestrator(input: {
  cfg: CommercialConfig
  pool: Pool
  studio: StudioHttpDeps
  grok?: GrokRunner
  museHub?: MuseBridgeHub
  /** OCV5-591 A2-1c-2: deliver a frame to this slot's connections of a user (userChatBridge). */
  push?: (userId: bigint, frame: unknown) => void
  /** OCV5-591 A2-1b-1: worst-case credits of one user-billed Grok call (catalog price). */
  grokMaxCost?: (model?: string) => Promise<bigint | null>
  /** Settle a stored Grok answer again after a crash between answer and settle (idempotent). */
  grokResettle?: ExecuteDeps['grokResettle']
  /** OCV5-1711: gate StudioWorker claiming/sweep/reconcile on active leadership while keeping HTTP routes live. */
  leaderBundle?: LeaderBundle
}): { stop: () => Promise<void> } | undefined {
  const { studio } = input
  if (!studio.providers) return undefined
  const log = rootLogger.child({ subsys: 'studioOrchestrator' })
  const key = resolveMiniMaxMediaKey({
    MINIMAX_MEDIA_KEY_FILE: input.cfg.MINIMAX_MEDIA_KEY_FILE,
    MINIMAX_TOKEN_PLAN_KEY: input.cfg.MINIMAX_TOKEN_PLAN_KEY,
  }).key
  const voices = new SystemVoiceCache(async () => {
    if (!key) throw new Error('minimax media key missing')
    return await fetchSystemVoices(fetch, key)
  })
  const qa = {
    ...currentQaConfig(!!input.grok),
    ...(input.grokMaxCost ? { maxCost: input.grokMaxCost } : {}),
  }
  const worker = new StudioWorker({
    creative: studio.creative,
    qa,
    ...(input.grokResettle ? { grokResettle: input.grokResettle } : {}),
    pool: input.pool,
    blobs: studio.blobs,
    providers: studio.providers,
    grok: input.grok,
    systemVoices: async (): Promise<PlanVoice[]> =>
      ((await voices.get()) ?? []).map((v) => ({
        voiceId: v.voiceId,
        name: v.voiceName,
        description: v.description,
      })),
    museOnline: () => input.museHub?.bridgeOnline() ?? false,
    museLifetimeMs: input.museHub?.maxJobLifetimeMs(),
    ...(studio.compose ? { compose: studio.compose } : {}),
    log,
    slot: studioSlot(),
  })
  studio.pool = studio.pool ?? input.pool
  studio.workflowStore = studio.workflowStore ?? new StudioWorkflowStore(input.pool, studio.creative ?? null)
  if (input.grok) studio.grok = input.grok
  studio.orchestrator = makeOrchestratorApi(
    input.pool,
    (projectId) => void worker.advance(projectId),
    {
      pool: input.pool,
      providers: studio.providers,
      creative: studio.creative,
      ...(studio.compose ? { compose: studio.compose } : {}),
      qa,
    },
  )
  const triggerVoicePrewarm = () => {
    void getStudioVoiceService(studio)
      .prewarm()
      .catch(() => {})
  }
  if (input.leaderBundle) {
    input.leaderBundle.add({
      name: 'studioOrchestrator',
      domain: 'v5-owned',
      required: false,
      start: () => {
        worker.start()
        triggerVoicePrewarm()
        // Keep leaderBundle drain well inside DEFAULT_DRAIN_MS (30s) so long in-flight renders never fail-stop cutover.
        return { stop: () => worker.stop(15_000) }
      },
    })
  } else {
    worker.start()
    triggerVoicePrewarm()
  }
  const stopPush = input.push
    ? startStudioEventPump({ pool: input.pool, send: input.push, log, everyMs: 500 })
    : () => {}
  log.info('studio_orchestrator_started', {
    owner: worker.owner,
    workerMode: input.leaderBundle ? 'leaderBundle' : 'eager',
    planner: input.grok ? 'grok' : 'missing',
    compose: studio.compose?.configured() ? 'sandbox' : 'missing',
    qa: qa.enabled ? `on:${qa.bibleCandidates}` : 'off',
  })
  return {
    stop: async () => {
      stopPush()
      await worker.stop()
    },
  }
}
