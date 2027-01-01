/**
 * OpenTimelineIO (OTIO Timeline.1) exporter for Media Studio WorkflowTimeline.
 *
 * Layer 0 pure serializer: uses `import type` only from `../workflow/types.js`
 * so there is zero runtime circular dependency.
 */

import { readAudioMix } from './audioMix.js'
import type { TimelineAudioTrack, TimelineClip, WorkflowTimeline } from '../workflow/types.js'

export interface OtioRationalTime {
  OTIO_SCHEMA: 'RationalTime.1'
  value: number
  rate: number
}

export interface OtioTimeRange {
  OTIO_SCHEMA: 'TimeRange.1'
  start_time: OtioRationalTime
  duration: OtioRationalTime
}

export interface OtioExternalReference {
  OTIO_SCHEMA: 'ExternalReference.1'
  name: string
  target_url: string
  available_range: OtioTimeRange
  metadata: Record<string, unknown>
}

export interface OtioClip {
  OTIO_SCHEMA: 'Clip.2'
  name: string
  source_range: OtioTimeRange
  media_reference: OtioExternalReference
  metadata: Record<string, unknown>
}

export interface OtioGap {
  OTIO_SCHEMA: 'Gap.1'
  name: string
  source_range: OtioTimeRange
  metadata: Record<string, unknown>
}

export interface OtioTransition {
  OTIO_SCHEMA: 'Transition.1'
  name: string
  transition_type: 'SMPTE_Dissolve'
  in_offset: OtioRationalTime
  out_offset: OtioRationalTime
  metadata: Record<string, unknown>
}

export type OtioTrackChild = OtioClip | OtioGap | OtioTransition

export interface OtioTrack {
  OTIO_SCHEMA: 'Track.1'
  name: string
  kind: 'Video' | 'Audio'
  children: OtioTrackChild[]
  metadata: Record<string, unknown>
}

export interface OtioTimelineDocument {
  OTIO_SCHEMA: 'Timeline.1'
  name: string
  global_start_time: OtioRationalTime
  tracks: {
    OTIO_SCHEMA: 'Stack.1'
    name: string
    children: OtioTrack[]
    metadata: Record<string, unknown>
  }
  metadata: Record<string, unknown>
}

const DEFAULT_FPS = 30
const DEFAULT_TRANSITION_SEC = 0.4
const AUDIO_KIND_ORDER: ReadonlyArray<TimelineAudioTrack['kind']> = ['voice', 'music', 'sfx']

function rationalTime(sec: number, rate: number): OtioRationalTime {
  const safeSec = Number.isFinite(sec) && sec > 0 ? sec : 0
  return { OTIO_SCHEMA: 'RationalTime.1', value: Math.round(safeSec * rate * 1000) / 1000, rate }
}

function timeRange(startSec: number, durationSec: number, rate: number): OtioTimeRange {
  return {
    OTIO_SCHEMA: 'TimeRange.1',
    start_time: rationalTime(startSec, rate),
    duration: rationalTime(durationSec, rate),
  }
}

function resolveClipUrl(clip: TimelineClip, sources?: ReadonlyMap<string, string>): string {
  return (
    sources?.get(clip.id) ??
    (clip.nodeId ? sources?.get(clip.nodeId) : undefined) ??
    (clip.blobSha ? `clarvy://blob/${clip.blobSha}` : `clarvy://clip/${clip.id}`)
  )
}

function resolveAudioUrl(track: TimelineAudioTrack, sources?: ReadonlyMap<string, string>): string {
  return (
    sources?.get(track.id) ??
    (track.nodeId ? sources?.get(track.nodeId) : undefined) ??
    `clarvy://audio/${track.id}`
  )
}

function buildVideoTrack(
  clips: readonly TimelineClip[],
  fps: number,
  clipSources?: ReadonlyMap<string, string>,
): OtioTrack {
  const children: OtioTrackChild[] = []

  for (let i = 0; i < clips.length; i++) {
    const clip = clips[i]!
    const inSec = Math.max(0, Number.isFinite(clip.inSec) ? clip.inSec : 0)
    const outSec = Math.max(inSec, Number.isFinite(clip.outSec) ? clip.outSec : inSec)
    const clipDur = Math.max(0, outSec - inSec)
    const availDur = Math.max(
      outSec,
      Number.isFinite(clip.durationSec) && clip.durationSec > 0 ? clip.durationSec : outSec,
    )

    if (i > 0 && (clip.transition === 'fade' || clip.transition === 'dissolve')) {
      const prev = clips[i - 1]!
      const prevDur = Math.max(0, prev.outSec - prev.inSec)
      const halfDur = Math.min(DEFAULT_TRANSITION_SEC / 2, prevDur / 4, clipDur / 4)
      if (halfDur > 0) {
        children.push({
          OTIO_SCHEMA: 'Transition.1',
          name: `${clip.transition}-${i}`,
          transition_type: 'SMPTE_Dissolve',
          in_offset: rationalTime(halfDur, fps),
          out_offset: rationalTime(halfDur, fps),
          metadata: { clarvy: { kind: clip.transition, editedBy: 'clarvy-editor' } },
        })
      }
    }

    const name = clip.label || clip.id
    children.push({
      OTIO_SCHEMA: 'Clip.2',
      name,
      source_range: timeRange(inSec, clipDur, fps),
      media_reference: {
        OTIO_SCHEMA: 'ExternalReference.1',
        name,
        target_url: resolveClipUrl(clip, clipSources),
        available_range: timeRange(0, availDur, fps),
        metadata: {},
      },
      metadata: {
        clarvy: {
          clipId: clip.id,
          ...(clip.nodeId ? { nodeId: clip.nodeId } : {}),
          ...(clip.takeId ? { takeId: clip.takeId } : {}),
          ...(clip.blobSha ? { blobSha: clip.blobSha } : {}),
          ...(clip.transition ? { transition: clip.transition } : {}),
          ...(clip.volume !== undefined ? { volume: clip.volume } : {}),
          editedBy: 'clarvy-editor',
        },
      },
    })
  }

  return {
    OTIO_SCHEMA: 'Track.1',
    name: 'V1',
    kind: 'Video',
    children,
    metadata: { clarvy: { role: 'video' } },
  }
}

function buildAudioTracks(
  audioTracks: readonly TimelineAudioTrack[],
  fps: number,
  audioSources?: ReadonlyMap<string, string>,
): OtioTrack[] {
  const tracks: OtioTrack[] = []
  let trackIndex = 1

  for (const kind of AUDIO_KIND_ORDER) {
    const group = audioTracks.filter((t) => t.kind === kind).sort((a, b) => a.startSec - b.startSec)
    if (group.length === 0) continue

    const children: OtioTrackChild[] = []
    let cursorSec = 0
    for (const item of group) {
      const startSec = Math.max(0, Number.isFinite(item.startSec) ? item.startSec : 0)
      if (startSec > cursorSec + 1e-4) {
        children.push({
          OTIO_SCHEMA: 'Gap.1',
          name: `gap-${kind}-${children.length}`,
          source_range: timeRange(0, startSec - cursorSec, fps),
          metadata: {},
        })
        cursorSec = startSec
      }
      const inSec = Math.max(0, Number.isFinite(item.inSec) ? item.inSec! : 0)
      const rawOut =
        item.outSec !== undefined && Number.isFinite(item.outSec) && item.outSec > inSec
          ? item.outSec
          : undefined
      const clipDur =
        rawOut !== undefined
          ? rawOut - inSec
          : Math.max(0, Number.isFinite(item.durationSec) ? item.durationSec : 0)
      const availDur = Math.max(
        inSec + clipDur,
        Number.isFinite(item.durationSec) && item.durationSec > 0 ? item.durationSec : inSec + clipDur,
      )
      const name = item.label || item.id

      children.push({
        OTIO_SCHEMA: 'Clip.2',
        name,
        source_range: timeRange(inSec, clipDur, fps),
        media_reference: {
          OTIO_SCHEMA: 'ExternalReference.1',
          name,
          target_url: resolveAudioUrl(item, audioSources),
          available_range: timeRange(0, availDur, fps),
          metadata: {},
        },
        metadata: {
          clarvy: {
            trackId: item.id,
            kind: item.kind,
            ...(item.nodeId ? { nodeId: item.nodeId } : {}),
            ...(item.takeId ? { takeId: item.takeId } : {}),
            gain: item.gain,
            ...readAudioMix(item),
            ...(item.ducking !== undefined ? { ducking: item.ducking } : {}),
            ...(item.muted !== undefined ? { muted: item.muted } : {}),
            ...(item.fadeInSec !== undefined ? { fadeInSec: item.fadeInSec } : {}),
            ...(item.fadeOutSec !== undefined ? { fadeOutSec: item.fadeOutSec } : {}),
            editedBy: 'clarvy-editor',
          },
        },
      })

      cursorSec = Math.max(cursorSec, startSec + clipDur)
    }

    tracks.push({
      OTIO_SCHEMA: 'Track.1',
      name: `A${trackIndex}-${kind}`,
      kind: 'Audio',
      children,
      metadata: { clarvy: { role: kind } },
    })
    trackIndex += 1
  }

  return tracks
}

export function exportWorkflowTimelineToOtio(args: {
  projectTitle: string
  fps?: number
  timeline: WorkflowTimeline
  clipSources?: ReadonlyMap<string, string>
  audioSources?: ReadonlyMap<string, string>
}): OtioTimelineDocument {
  const fps =
    args.fps !== undefined && Number.isFinite(args.fps) && args.fps > 0 ? args.fps : DEFAULT_FPS
  const videoTrack = buildVideoTrack(args.timeline.clips, fps, args.clipSources)
  const audioTracks = buildAudioTracks(args.timeline.audioTracks, fps, args.audioSources)

  return {
    OTIO_SCHEMA: 'Timeline.1',
    name: args.projectTitle,
    global_start_time: rationalTime(0, fps),
    tracks: {
      OTIO_SCHEMA: 'Stack.1',
      name: 'tracks',
      children: [videoTrack, ...audioTracks],
      metadata: {},
    },
    metadata: {
      clarvy: {
        resolution: args.timeline.resolution,
        subtitles: args.timeline.subtitles,
        ...(args.timeline.composeNodeId ? { composeNodeId: args.timeline.composeNodeId } : {}),
        editedBy: 'clarvy-editor',
      },
    },
  }
}
