import type { StudioAsset } from './types'

// Canonical providers for routing and for identifying completed takes. A model
// prefix alone can inform draft controls, never the provenance of a take.
export const FLOW_PROVIDER_IDS = { image: 'flow-image', video: 'flow-video' } as const

export function flowProviderKind(id?: string) {
  if (id === FLOW_PROVIDER_IDS.image) return 'image'
  if (id === FLOW_PROVIDER_IDS.video) return 'video'
  return undefined
}

export type FlowMode = 't2i' | 'i2i' | 'layers' | 'svg' | 't2v' | 'i2v' | 'r2v'
export type FlowAspect = '16:9' | '9:16' | '1:1' | '4:3' | '3:4'
export interface FlowOutputFile {
  idx: number
  sha: string
  mime: string
  bytes: number
  name?: string
  layerIndex?: number
}
export interface FlowDraft {
  mode: FlowMode
  prompt: string
  aspect: FlowAspect
  model: string
  durationSec?: number
  /** Layered SVG export only: inline raster layers as base64 data URIs inside the SVG. */
  embedSvg?: boolean
  /** Ordered images. For i2v: first, optional last. For svg: optional base + references. */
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
  meta: {
    source: 'google_flow'
    flow: FlowGenerate
    mime?: string
    outputs?: FlowOutputFile[]
  }
}
export function isFlowAsset(asset: StudioAsset): asset is FlowAsset {
  return (
    asset.kind === 'reference' &&
    asset.meta?.source === 'google_flow' &&
    typeof asset.meta.flow === 'object' &&
    asset.meta.flow !== null
  )
}
