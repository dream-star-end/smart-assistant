// Plan a workflow cut without querying storage, reserving a take or invoking the sandbox.
// Only fresh spec objects are mutated: saved timeline and upstream inputs stay reusable.
import { type SubtitleCue, toAss, toSrt } from '../compose/ass.js'
import { phrases } from '../compose/finish.js'
import type { ComposeSpec } from '../compose/spec.js'
import { canvasFor, type ExportResolution, type ExportSubtitles } from '../orchestrator/composeJob.js'
import { MediaProviderError } from '../providers/types.js'
import type { CollectedInputs, UpstreamMediaItem } from './nodeRequests.js'
import {
  DEFAULT_TIMELINE,
  type TimelineAudioTrack,
  type TimelineClip,
  type WorkflowEdge,
  type WorkflowNode,
  type WorkflowTimeline,
} from './types.js'

type CutInput = {
  node: Pick<WorkflowNode, 'id' | 'config'>
  projectAspect: '16:9' | '9:16' | '1:1'
  projectSettings: Record<string, unknown>
  nodes: readonly WorkflowNode[]
  edges: readonly WorkflowEdge[]
  inputs: Pick<CollectedInputs, 'videos' | 'audios' | 'cues' | 'cueGroups'>
}

type Clip = ComposeSpec['clips'][number]
type Transition = NonNullable<ComposeSpec['transitions']>
type Voice = NonNullable<ComposeSpec['voice']>[number]
type Files = Record<string, string>
type Video = {
  clip: Clip
  nodeId?: string
  hasAudio?: boolean
  transition?: TimelineClip['transition']
}
const AUDIO_EXT: Record<string, string> = {
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/ogg': 'ogg',
  'audio/flac': 'flac',
}

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

function gainToDb(gain: number): number {
  const clamped = Math.max(0.03, Math.min(2, gain))
  return Math.max(-30, Math.min(6, Math.round(20 * Math.log10(clamped) * 10) / 10))
}

function cutGraph(input: CutInput) {
  const nodes = new Map(input.nodes.map((node) => [node.id, node]))
  const incoming = new Map<string, WorkflowEdge[]>()
  for (const edge of input.edges) {
    const list = incoming.get(edge.targetNodeId)
    if (list) list.push(edge)
    else incoming.set(edge.targetNodeId, [edge])
  }

  function source(id: string, port: string) {
    return incoming.get(id)?.find((edge) => edge.targetPort === port)
  }

  // Compare follows the chosen slot for both media; QA and upscale only pass video.
  function trace(id: string | undefined, kind: 'video' | 'audio') {
    const chain = new Set<string>()
    while (id && !chain.has(id)) {
      chain.add(id)
      const n = nodes.get(id)
      if (!n) break
      const compare = n.kind === 'compare_select'
      if (!compare && (kind === 'audio' || (n.kind !== 'qa_inspect' && n.kind !== 'proc_upscale'))) break
      const port = compare
        ? str(n.outputData?.selectedSlot) || str(n.config.selectedSlot) || 'in_a'
        : 'video'
      const edge = source(id, port) ?? incoming.get(id)?.[0]
      if (!edge) break
      id = edge.sourceNodeId
    }
    return { origin: id, chain }
  }
  return { nodes, source, trace }
}
type Graph = ReturnType<typeof cutGraph>

function savedClip(
  raw: TimelineClip,
  ref: WorkflowNode | undefined,
  upstream: UpstreamMediaItem | undefined,
  shaByTake: ReadonlyMap<string, string>,
  files: Files,
  index: number,
): Video | undefined {
  const sha = str(raw.blobSha) || (raw.takeId && shaByTake.get(raw.takeId)) ||
    (ref?.activeTakeId && shaByTake.get(ref.activeTakeId)) || str(ref?.outputData?.blobSha)
  if (!sha) return
  const inSec = Math.max(0, round2(Number(raw.inSec) || 0))
  const outSec = Math.max(inSec + 0.5, round2(Number(raw.outSec) || Number(raw.durationSec) || 5))
  const file = `v${index}.mp4`
  files[file] = sha
  const qa = ref?.outputData?.qa as { hasAudio?: unknown } | undefined
  const recorded = typeof qa?.hasAudio === 'boolean' ? qa.hasAudio : ref?.outputData?.hasAudio
  return {
    clip: { file, inSec, outSec },
    nodeId: raw.nodeId,
    hasAudio: upstream?.hasAudio ?? (typeof recorded === 'boolean' ? recorded : undefined),
    transition: validTransition(raw.transition),
  }
}

function validTransition(t: unknown) {
  return t === 'fade' || t === 'dissolve' || t === 'cut' ? t : undefined
}

function resolveVideos(
  graph: Graph,
  timeline: TimelineClip[],
  upstream: UpstreamMediaItem[],
  shaByTake: ReadonlyMap<string, string>,
  files: Files,
) {
  const videos: Video[] = []
  if (timeline.length) {
    const connected = new Map(upstream.map((v) => [v.nodeId, v]))
    for (const raw of timeline) {
      const ref = raw.nodeId ? graph.nodes.get(raw.nodeId) : undefined
      const source = raw.nodeId ? connected.get(raw.nodeId) : undefined
      const video = savedClip(raw, ref, source, shaByTake, files, videos.length)
      if (video) videos.push(video)
    }
  }
  if (videos.length) return { videos, saved: true }
  if (!upstream.length) {
    throw new MediaProviderError(
      'INVALID_INPUT',
      false,
      '成片合成节点缺少视频输入，请至少连接一个已生成的视频节点',
    )
  }
  for (const v of upstream) {
    const outSec = Math.max(0.5, round2((v.durationMs ?? 5000) / 1000))
    const file = `v${videos.length}.mp4`
    files[file] = v.blobSha
    videos.push({ clip: { file, inSec: 0, outSec }, nodeId: v.nodeId, hasAudio: v.hasAudio })
  }
  return { videos, saved: false }
}

// A gen_video whose first frame came from the previous shot is a continuation.
function relaySeam(graph: Graph, origin: string | undefined, previous?: Set<string>) {
  if (!previous || !origin || graph.nodes.get(origin)?.kind !== 'gen_video') return false
  const image = graph.source(origin, 'image')
  const extract = image && graph.nodes.get(image.sourceNodeId)
  if (extract?.kind !== 'proc_extract_frame') return false
  const video = graph.source(extract.id, 'video')
  if (!video) return false
  const id = graph.trace(video.sourceNodeId, 'video').origin
  return previous.has(video.sourceNodeId) || Boolean(id && previous.has(id))
}

function trimSeams(clips: Clip[], relays: boolean[], setting: unknown) {
  const raw = Number(setting)
  const explicit = Number.isFinite(raw) && raw > 0 ? round2(Math.min(0.25, raw)) : 0
  const auto = 0.08
  let applied = explicit
  let total = clips.reduce((sum, c) => sum + (c.outSec - c.inSec), 0)
  for (let i = 1; i < clips.length; i++) {
    const trim = explicit || (relays[i] ? auto : 0)
    if (!trim) continue
    const c = clips[i]!
    const next = round2(c.inSec + trim)
    if (c.outSec - next >= 0.5) {
      total -= next - c.inSec
      c.inSec = next
      applied = trim
    }
  }
  return { total: clips.length > 1 ? round2(Math.max(0.5, total)) : total, seamTrimSec: applied }
}

function applyClipSeams(videos: Video[], relays: boolean[], fromTimeline: boolean) {
  let anyFade = false
  for (let i = 1; i < videos.length; i++) {
    const v = videos[i]!
    const blend = fromTimeline ? v.transition === 'fade' || v.transition === 'dissolve' : !relays[i]
    v.clip.seam = blend ? 'fade' : 'cut'
    if (blend) anyFade = true
  }
  return anyFade
}

function transitionFor(
  config: WorkflowNode['config'],
  videos: Video[],
  relays: boolean[],
  saved: boolean,
): { transitions: Transition; mode: 'cut' | 'fade' | 'auto' } {
  const raw = str(config.transition)
  const mode = raw === 'auto' || raw === 'fade' || raw === 'cut' ? raw : null
  const dur = Number(config.transitionDurSec)
  const fade: Transition = { kind: 'fade', durSec: Number.isFinite(dur) ? round2(Math.max(0.2, Math.min(1, dur))) : 0.35 }
  const cut: Transition = { kind: 'cut' }
  if (videos.length === 1) return { transitions: cut, mode: mode ?? 'cut' }
  if (mode === 'fade' || mode === 'cut') return { transitions: mode === 'fade' ? fade : cut, mode }

  // Legacy timelines may only set transition on clip 0, applying it to every seam.
  const perClip = videos.slice(1).some((v) => v.transition !== undefined)
  const first = videos[0]!.transition
  const globalFade = first === 'fade' || first === 'dissolve'
  const fromTimeline = saved && (mode === null || perClip || globalFade)
  if (fromTimeline && !perClip) {
    return globalFade ? { transitions: fade, mode: 'fade' } : { transitions: cut, mode: 'cut' }
  }
  const anyFade = applyClipSeams(videos, relays, fromTimeline)
  const transitions = anyFade ? fade : cut
  return { transitions, mode: fromTimeline ? transitions.kind : 'auto' }
}

// Match the sandbox: clamp all crossfades by the shortest half-clip, round
// recorded offsets but never round the running cursor between shots.
function videoOffsets(clips: Clip[], transitions: Transition, total: number, chains: Set<string>[]) {
  const durations = clips.map((c) => c.outSec - c.inSec)
  const fade = transitions.kind === 'fade'
    ? Math.min(transitions.durSec ?? 0.4, ...durations.map((d) => d / 2))
    : 0
  let fadeCount = 0
  let cursor = 0
  const starts: number[] = []
  const offsets = new Map<string, number>()
  for (const [i, c] of clips.entries()) {
    if (i && (c.seam ?? transitions.kind) === 'fade') {
      cursor = Math.max(0, cursor - fade)
      fadeCount++
    }
    const start = round2(cursor)
    starts.push(start)
    const offset = round2(Math.max(0, start - c.inSec))
    for (const id of chains[i]!) if (!offsets.has(id)) offsets.set(id, offset)
    cursor += durations[i]!
  }
  return { starts, offsets, expectedSec: round2(Math.max(0.5, total - fade * fadeCount)) }
}

function editedVoiceDuration(track: TimelineAudioTrack, media?: UpstreamMediaItem, ref?: WorkflowNode) {
  const raw = Number(track.durationSec)
  if (Number.isFinite(raw) && raw >= 0.1) return round2(Math.min(600, raw))
  for (const ms of [media?.durationMs, ref?.outputData?.durationMs]) {
    if (typeof ms === 'number' && Number.isFinite(ms) && ms / 1000 >= 0.1) {
      return round2(Math.min(600, ms / 1000))
    }
  }
  return undefined
}

function editedTime(value: unknown, max: number, allowZero = false) {
  const n = Number(value)
  return Number.isFinite(n) && (n > 0 || (allowZero && n === 0)) ? round2(Math.min(max, n)) : undefined
}

function editedVoice(file: string, t: TimelineAudioTrack, durationSec?: number): Voice {
  const startSec = Math.max(0, Math.min(600, round2(Number(t.startSec) || 0)))
  const inSec = editedTime(t.inSec, 600, true)
  const out = editedTime(t.outSec, 600)
  const fadeInSec = editedTime(t.fadeInSec, 5)
  const fadeOutSec = editedTime(t.fadeOutSec, 5)
  return {
    file, startSec,
    gainDb: gainToDb(typeof t.gain === 'number' ? t.gain : 1),
    ...(inSec !== undefined ? { inSec } : {}),
    ...(out !== undefined && out > (inSec ?? 0) ? { outSec: out } : {}),
    ...(durationSec !== undefined ? { durationSec } : {}),
    ...(fadeInSec !== undefined ? { fadeInSec } : {}),
    ...(fadeOutSec !== undefined ? { fadeOutSec } : {}),
  }
}

function editedMusic(file: string, t: TimelineAudioTrack, duck: boolean): ComposeSpec['music'] {
  return {
    file,
    gainDb: gainToDb(typeof t.gain === 'number' ? t.gain : 0.45),
    duckDb: t.ducking !== false && duck ? 12 : 0,
    fadeInSec: Math.max(0, Math.min(5, Number(t.fadeInSec) || 0.8)),
    fadeOutSec: Math.max(0, Math.min(5, Number(t.fadeOutSec) || 1.5)),
    ...(t.startSec > 0 ? { startSec: round2(t.startSec) } : {}),
  }
}

function placeVoice(
  graph: Graph,
  offsets: Map<string, number>,
  voice: Voice[],
  item: Voice,
  nodeId?: string,
) {
  voice.push(item)
  if (!nodeId) return
  offsets.set(nodeId, item.startSec)
  const id = graph.trace(nodeId, 'audio').origin
  if (id && !offsets.has(id)) offsets.set(id, item.startSec)
}

function editedAudio(
  graph: Graph, tracks: TimelineAudioTrack[], audios: UpstreamMediaItem[], files: Files, duck: boolean,
) {
  const voice: Voice[] = []
  const offsets = new Map<string, number>()
  let music: ComposeSpec['music']
  const connected = new Map(audios.map((a) => [a.nodeId, a]))
  for (const t of tracks) {
    if (t.muted || (typeof t.gain === 'number' && t.gain <= 0.01)) continue
    const media = t.nodeId ? connected.get(t.nodeId) : undefined
    const ref = t.nodeId ? graph.nodes.get(t.nodeId) : undefined
    const sha = media?.blobSha || str(ref?.outputData?.blobSha)
    if (!sha) continue
    const ext = AUDIO_EXT[media?.mime ?? str(ref?.outputData?.mime)] ?? 'mp3'
    if (t.kind === 'music' && !music) {
      const file = `m.${ext}`
      files[file] = sha
      music = editedMusic(file, t, duck)
    } else {
      const file = `a${voice.length}.${ext}`
      files[file] = sha
      placeVoice(graph, offsets, voice, editedVoice(file, t, editedVoiceDuration(t, media, ref)), t.nodeId)
    }
  }
  return { voice, music, offsets }
}

function connectedAudio(
  graph: Graph, audios: UpstreamMediaItem[], starts: number[], files: Files, duck: boolean,
) {
  const voice: Voice[] = []
  const offsets = new Map<string, number>()
  let music: ComposeSpec['music']
  const sources: UpstreamMediaItem[] = []
  for (const a of audios) {
    if ((a.nodeKind === 'gen_music' || a.nodeKind === 'source_music') && !music) {
      const file = `m.${AUDIO_EXT[a.mime ?? ''] ?? 'mp3'}`
      files[file] = a.blobSha
      music = { file, gainDb: -8, duckDb: duck ? 12 : 0, fadeInSec: 0.8, fadeOutSec: 1.5 }
    } else sources.push(a)
  }
  const aligned = sources.length > 1 && sources.length === starts.length
  let end = 0
  for (const [i, a] of sources.entries()) {
    const file = `a${i}.${AUDIO_EXT[a.mime ?? ''] ?? 'mp3'}`
    const shot = (starts[i] ?? end) + 0.15
    const start = aligned ? Math.max(shot, i ? end + 0.2 : 0) : i ? end + 0.25 : 0
    const startSec = Math.min(600, round2(start))
    files[file] = a.blobSha
    placeVoice(graph, offsets, voice, { file, startSec }, a.nodeId)
    const ms = a.durationMs
    end = startSec + (ms !== null && Number.isFinite(ms) && ms > 0 ? ms / 1000 : 4)
  }
  return { voice, music, offsets }
}

function cueOffset(graph: Graph, id: string, audio: Map<string, number>, video: Map<string, number>) {
  if (!id) return 0
  const edge = graph.source(id, 'audio') ?? graph.source(id, 'video')
  if (!edge) return 0
  const kind = edge.targetPort === 'audio' ? 'audio' : 'video'
  const offsets = kind === 'audio' ? audio : video
  const direct = offsets.get(edge.sourceNodeId)
  if (direct !== undefined) return direct
  const origin = graph.trace(edge.sourceNodeId, kind).origin
  return origin === undefined ? 0 : offsets.get(origin) ?? 0
}

function planSubtitles(
  graph: Graph, input: CutInput, audio: Map<string, number>, video: Map<string, number>,
  expectedSec: number, phraseLimit: number,
) {
  const groups = input.inputs.cueGroups?.length
    ? input.inputs.cueGroups
    : [{ nodeId: '', cues: input.inputs.cues }]
  const mergedCues: SubtitleCue[] = []
  for (const group of groups) {
    const offset = cueOffset(graph, group.nodeId, audio, video)
    for (const c of group.cues) {
      mergedCues.push({
        startSec: round2(Math.max(0, c.startSec + offset)),
        endSec: round2(Math.max(0, c.endSec + offset)),
        text: c.text,
      })
    }
  }
  mergedCues.sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec)
  for (let i = 1; i < mergedCues.length; i++) {
    const prev = mergedCues[i - 1]!
    const cur = mergedCues[i]!
    if (cur.startSec < prev.endSec) {
      if (cur.startSec > prev.startSec + 0.05) prev.endSec = cur.startSec
      else cur.startSec = prev.endSec
    }
  }
  return mergedCues
    .filter((c) => c.startSec < expectedSec && c.endSec > c.startSec)
    .flatMap((c) => phrases(c, phraseLimit))
    .filter((c) => c.startSec < expectedSec)
    .map((c) => ({
      startSec: round2(Math.max(0, c.startSec)),
      endSec: round2(Math.min(expectedSec, c.endSec)),
      text: c.text.trim(),
    }))
    .filter((c) => c.endSec > c.startSec && c.text.length > 0)
    .slice(0, 400)
}

function clipAudioGain(value: unknown) {
  if (value === undefined || value === null || value === '') return -18
  const gain = Number(value)
  return Number.isFinite(gain) ? round2(Math.max(-30, Math.min(0, gain))) : -18
}

export function prepareCut(input: CutInput) {
  const saved = (input.projectSettings.workflowTimeline ?? DEFAULT_TIMELINE) as Partial<WorkflowTimeline>
  // A new branch must not render a previous branch's saved clips or voice.
  const timeline = saved.composeNodeId && saved.composeNodeId !== input.node.id ? DEFAULT_TIMELINE : saved
  const clips = Array.isArray(timeline.clips) ? timeline.clips : []
  const tracks = Array.isArray(timeline.audioTracks) ? timeline.audioTracks : []
  const graph = cutGraph(input)
  const takeIds = clips.map((c) => c.takeId || (c.nodeId ? graph.nodes.get(c.nodeId)?.activeTakeId : undefined))
  return { timeline, clips, tracks, graph, takeIds }
}

function exportSettings(input: CutInput, timeline: Partial<WorkflowTimeline>) {
  const config = input.node.config
  const rawRes = config.resolution ?? timeline.resolution
  const resolution: ExportResolution = rawRes === '720p' || rawRes === 'vertical' ? rawRes : '1080p'
  const rawSubs = config.subtitles ?? timeline.subtitles
  const subtitlesMode: ExportSubtitles = rawSubs === 'srt' || rawSubs === 'none' ? rawSubs : 'burn'
  const g = str(config.grade)
  const grade: NonNullable<ComposeSpec['grade']> = g === 'warm' || g === 'cool' || g === 'film' ? g : 'none'
  return { resolution, subtitlesMode, grade, ...canvasFor(input.projectAspect, resolution) }
}

export function planCut(input: CutInput, cut: ReturnType<typeof prepareCut>, shaByTake: ReadonlyMap<string, string>) {
  const { graph, timeline, tracks } = cut
  const { config } = input.node
  const files: Files = {}
  const texts: Files = {}
  const { videos, saved } = resolveVideos(graph, cut.clips, input.inputs.videos, shaByTake, files)
  const clips = videos.map((v) => v.clip)
  const traces = videos.map((v) => graph.trace(v.nodeId, 'video'))
  const relays = traces.map((t, i) => relaySeam(graph, t.origin, traces[i - 1]?.chain))
  const { total, seamTrimSec } = trimSeams(clips, relays, config.seamTrimSec)
  const { transitions, mode: transitionMode } = transitionFor(config, videos, relays, saved)
  const video = videoOffsets(clips, transitions, total, traces.map((t) => t.chain))
  const duck = config.ducking !== false
  const audio = tracks.length
    ? editedAudio(graph, tracks, input.inputs.audios, files, duck)
    : connectedAudio(graph, input.inputs.audios, video.starts, files, duck)
  const { resolution, subtitlesMode, grade, width, height } = exportSettings(input, timeline)
  const cues = planSubtitles(graph, input, audio.offsets, video.offsets, video.expectedSec, width < height ? 10 : 16)
  let subtitles: ComposeSpec['subtitles']
  let srt: string | null = null
  if (cues.length && subtitlesMode === 'burn') {
    texts['subs.ass'] = toAss(cues, width, height)
    subtitles = { file: 'subs.ass', burn: true }
  } else if (cues.length && subtitlesMode === 'srt') {
    srt = toSrt(cues)
  }
  const keepVideoAudio = config.keepVideoAudio === true
  const rawEditMode = str(config.editMode)
  const editMode = rawEditMode === 'ai_first_cut' || rawEditMode === 'ai_always' ? rawEditMode : undefined
  const loudnormTwoPass = config.loudnormTwoPass === true ? true : undefined
  const spec: ComposeSpec = {
    width, height, fps: 24, clips, transitions,
    ...(grade !== 'none' ? { grade } : {}),
    ...(subtitles ? { subtitles } : {}),
    ...(audio.voice.length ? { voice: audio.voice } : {}),
    ...(audio.music ? { music: audio.music } : {}),
    loudness: { targetLufs: -16 },
  }
  const request = {
    resolution,
    subtitles: subtitlesMode,
    clipCount: clips.length,
    grade,
    seamTrimSec,
    transition: transitionMode,
    keepVideoAudio,
    ...(editMode ? { editMode } : {}),
    ...(loudnormTwoPass ? { loudnormTwoPass } : {}),
  }
  return {
    spec, files, texts, srt, request,
    expectedSec: video.expectedSec,
    clipAudioGainDb: keepVideoAudio ? clipAudioGain(config.clipAudioGainDb) : undefined,
    clipKnownHasAudio: videos.map((v) => v.hasAudio),
  }
}
