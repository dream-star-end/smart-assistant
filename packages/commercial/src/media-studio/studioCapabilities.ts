// Capability projection and upload budget common to browser and internal studio endpoints.
import type { Pool } from 'pg'
import type { GrokRunner, GrokVisionCatalog } from '../grok/visionProxy.js'
import type { CutoverInFlightTracker } from '../logging/cutoverInFlight.js'
import type { StudioAccess } from './access.js'
import type { StudioBlobStore } from './blobs.js'
import type { ComposeRunnerLike } from './orchestrator/compose.js'
import type { OrchestratorApi } from './orchestrator/service.js'
import type { ProviderRegistry } from './providers/registry.js'
import type { StudioStore } from './store.js'
import type { StudioWorkflowStore } from './workflow/store.js'

export const STUDIO_UPLOAD_MAX_BYTES = 25 * 1024 * 1024

export interface StudioHttpDeps {
  creative?: import('./orchestrator/creativeRunner.js').CreativeRunner
  access: StudioAccess
  pool?: Pool
  store: StudioStore
  workflowStore?: StudioWorkflowStore
  grok?: GrokRunner
  catalog?: GrokVisionCatalog
  blobs: StudioBlobStore
  /** OCV5-591 A2-0; absent → every media kind reads as not configured. */
  providers?: ProviderRegistry
  /** OCV5-591 A2-1; absent → start / approve / take selection answer 503. */
  orchestrator?: OrchestratorApi
  /** OCV5-591 A2-1c: the compose sandbox (OCV5-588), when OC_STUDIO_FFMPEG_IMAGE_ID is set. */
  compose?: ComposeRunnerLike
  /** Available director models for this user (Grok + flagship static vision fallbacks). */
  directorModels?: (user: { id: string; role?: string }) => Promise<
    Array<{ id: string; label: string }>
  >
  tracker?: CutoverInFlightTracker
}

export function enrichCreativeCapabilities(
  studio: Pick<StudioHttpDeps, 'creative' | 'compose'>,
  userId: string,
): Record<string, unknown> | undefined {
  const composeReady = Boolean(studio.compose?.configured())
  const base = studio.creative?.allowed(userId) ? studio.creative.capabilities(userId) : null
  if (!base && !composeReady) return undefined
  const flowUpscale = Boolean(base?.upscale)
  const upscaleMode: 'flow' | 'local' | 'off' = flowUpscale
    ? 'flow'
    : composeReady
      ? 'local'
      : 'off'
  return {
    ...(base ?? { sfx: false, engine: false, edge: false }),
    upscale: flowUpscale || composeReady,
    upscaleMode,
    ...(flowUpscale && composeReady ? { localUpscaleFallback: true } : {}),
    ambient: Boolean(studio.creative),
  }
}
