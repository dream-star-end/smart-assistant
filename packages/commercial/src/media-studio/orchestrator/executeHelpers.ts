import type { Pool } from 'pg'

import type { GrokRunner, GrokVisionUsage } from '../../grok/visionProxy.js'
import type { StudioBlobStore } from '../blobs.js'
import type { ProviderRegistry } from '../providers/registry.js'
import { MediaProviderError, type MediaRequest } from '../providers/types.js'
import type { StudioTask } from '../queue.js'
import type { ComposeRunnerLike } from './compose.js'
import { selectProjectMedia } from './mediaSelection.js'
import type { PlanVoice, StudioPlan } from './plan.js'
import type { StudioQaDeps } from './qa.js'

export interface ExecuteDeps {
  /** Per-claim watchdog: use the provider actually selected, not a stale enqueue-time affinity. */
  onProviderStart?: (affinity: string | null) => void
  creative?: import('./creativeRunner.js').CreativeRunner
  /** Enable fixed-credit billing for Creative tasks (default true). */
  creativeBilling?: boolean
  pool: Pool
  blobs: StudioBlobStore
  providers: ProviderRegistry
  grok?: GrokRunner
  systemVoices: () => Promise<PlanVoice[]>
  /** OCV5-588 sandbox (OC_STUDIO_FFMPEG_IMAGE_ID); absent → compose waits (compose_pending). */
  compose?: ComposeRunnerLike
  /** OCV5-591 A2-1b-1: visual QA (absent → takes are used as they come). */
  qa?: StudioQaDeps
  /** Settle a stored user-billed Grok answer again (idempotent; resettleGrokRun). */
  grokResettle?: (input: {
    userId: bigint
    requestId: string
    usage: GrokVisionUsage
  }) => Promise<void>
}

export interface GenPayload {
  takeId: string
  providerId: string
  ownerKind: 'bible' | 'shot_frame' | 'shot_video' | 'line' | 'music'
  ownerId: string
  request: MediaRequest
}

export function genPayload(task: StudioTask): GenPayload {
  const p = task.payload as Partial<GenPayload>
  if (
    typeof p.takeId !== 'string' ||
    typeof p.providerId !== 'string' ||
    !p.request ||
    typeof p.ownerId !== 'string' ||
    !p.ownerKind
  ) {
    throw new MediaProviderError('INVALID_TASK', false, 'gen task payload is incomplete')
  }
  return p as GenPayload
}

/** Rough cost of the whole plan from the registry's own estimates (the model never prices). */
export function estimatePlan(
  plan: StudioPlan,
  providers: ProviderRegistry,
  user: { id: string },
  aspect: MediaRequest['aspect'],
  settings?: Record<string, unknown>,
): bigint {
  const img = selectProjectMedia(providers, user, 'image.generate', settings)
  const vid = selectProjectMedia(providers, user, 'video.from_image', settings)
  const tts = selectProjectMedia(providers, user, 'voice.tts')?.provider
  let total = 0n
  if (img)
    total +=
      img.provider.estimateMaxCost({ op: 'image.generate', aspect, model: img.model }) *
      BigInt(plan.bible.length + plan.shots.length)
  if (vid)
    for (const shot of plan.shots)
      total += vid.provider.estimateMaxCost({
        op: 'video.from_image',
        aspect,
        model: vid.model,
        durationSec: shot.durationSec,
      })
  if (tts)
    for (const s of plan.shots)
      if (s.dialogue) total += tts.estimateMaxCost({ op: 'voice.tts', text: s.dialogue })
  return total
}

export async function projectOf(pool: Pool, projectId: string) {
  const r = await pool.query<{
    user_id: string
    brief: string
    aspect: '16:9' | '9:16' | '1:1'
    target_sec: number
    autonomy: 'max' | 'confirm'
    budget_credits: string
    title: string
    settings: Record<string, unknown>
  }>(
    `SELECT user_id::text AS user_id, brief, aspect, target_sec, autonomy, budget_credits::text AS budget_credits, title, settings
       FROM studio_projects WHERE id = $1`,
    [projectId],
  )
  return r.rows[0] ?? null
}
