import type { StudioAsset } from './types'

export type FlowMode = 't2i' | 'i2i' | 't2v' | 'i2v' | 'r2v'
export type FlowAspect = '16:9' | '9:16' | '1:1' | '4:3' | '3:4'
export interface FlowDraft {
  mode: FlowMode
  prompt: string
  aspect: FlowAspect
  model: string
  durationSec?: number
  /** Ordered images. For i2v: first, optional last. Other modes: references. */
  sources: Array<{ assetId: string } | { takeId: string }>
  targetShotId?: string
}
export interface FlowGenerate extends FlowDraft {
  requestId: string
  /** Frozen user-visible ceiling, in Studio credits. Never trust this as a server quote. */
  maxCredits: number
}
export type FlowAsset = StudioAsset & {
  kind: 'reference'
  meta: { source: 'google_flow'; flow: FlowGenerate; mime?: string }
}
export function isFlowAsset(asset: StudioAsset): asset is FlowAsset {
  return (
    asset.kind === 'reference' &&
    asset.meta?.source === 'google_flow' &&
    typeof asset.meta.flow === 'object' &&
    asset.meta.flow !== null
  )
}
