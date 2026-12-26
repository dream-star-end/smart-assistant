import type { FlowKind, FlowVideoModel } from '../../flow/protocol.js'
import type { MediaOp, ModelInfo } from './types.js'

// Default instance IDs match adapter IDs. Configured instance IDs may differ:
// inspect the adapter for a resolved selection, but only the stored instance ID
// when interpreting an existing take.
export const STUDIO_FLOW_CHANNELS = {
  image: { id: 'flow-image', kind: 'image', queueKind: 'gen_image', resumeOp: 'image.generate' },
  video: { id: 'flow-video', kind: 'video', queueKind: 'gen_video', resumeOp: 'video.from_image' },
} as const satisfies {
  [K in FlowKind]: {
    id: `flow-${K}`
    kind: K
    queueKind: `gen_${K}`
    resumeOp: Extract<MediaOp, `${K}.${string}`>
  }
}

const channels = Object.values(STUDIO_FLOW_CHANNELS)

export function studioFlowChannel(id: unknown) {
  return channels.find((channel) => channel.id === id)
}

// Studio-specific controls shared by catalog projection and DAG validation.
// Keep pricing, default durations and source counts in the bridge catalog.
type VideoControls = Readonly<Pick<ModelInfo, 'durationStep' | 'maxEndFrameSec'>>
const VIDEO_CONTROLS: Record<FlowVideoModel, VideoControls> = {
  'veo-lite': { durationStep: 2 },
  'omni-1.2-flash': { maxEndFrameSec: 10 },
}

export function flowVideoControls(id: unknown): VideoControls | undefined {
  return typeof id === 'string' && Object.hasOwn(VIDEO_CONTROLS, id)
    ? VIDEO_CONTROLS[id as FlowVideoModel]
    : undefined
}
