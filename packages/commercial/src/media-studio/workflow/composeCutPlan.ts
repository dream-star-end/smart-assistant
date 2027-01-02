// Plan a workflow cut without querying storage, reserving a take or invoking the sandbox.
// Only fresh spec objects are mutated: saved timeline and upstream inputs stay reusable.
import { STUDIO_CAPTION_LIMITS, studioAudioSchedule, studioClipGainDb, studioTiming, studioTrackStart } from '@openclaude/protocol/mediaGeneration'
import { type SubtitleCue, toAss, toSrt } from '../compose/ass.js'
import { readAudioMix } from '../compose/audioMix.js'
import { readCaptionTrack } from './captionTrack.js'
import { phrases } from '../compose/finish.js'
import type { ComposeSpec } from '../compose/spec.js'
import { type ExportResolution, type ExportSubtitles, canvasFor } from '../orchestrator/composeJob.js'
import { readFilmPlan } from '../orchestrator/filmPlan.js'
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
  clipId?: string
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
  // Pinned edits must never borrow today's active take (or its audio flags).
  const sha = raw.takeId ? shaByTake.get(raw.takeId) : str(raw.blobSha) ||
    (ref?.activeTakeId && shaByTake.get(ref.activeTakeId)) || str(ref?.outputData?.blobSha) ||
    (ref?.kind === 'source_asset' && !ref.activeTakeId && (upstream?.blobSha || str(ref.config.blobSha)))
  if (!sha && raw.takeId && (raw.nodeId || raw.blobSha)) {
    throw new MediaProviderError('INVALID_INPUT', false, `第 ${index + 1} 段锁定的画面版本不可用，请重新选择素材`)
  }
  if (!sha) return
  const inSec = Math.max(0, round2(Number(raw.inSec) || 0))
  const outSec = Math.max(inSec + 0.5, round2(Number(raw.outSec) || Number(raw.durationSec) || 5))
  const file = `v${index}.mp4`
  files[file] = sha
  const qa = ref?.outputData?.qa as { hasAudio?: unknown } | undefined
  const recorded = typeof qa?.hasAudio === 'boolean' ? qa.hasAudio : ref?.outputData?.hasAudio
  return {
    clip: { file, inSec, outSec },
    clipId: raw.id,
    nodeId: raw.nodeId,
    hasAudio: raw.takeId && raw.takeId !== ref?.activeTakeId ? undefined :
      upstream?.hasAudio ?? (typeof recorded === 'boolean' ? recorded : undefined),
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
  required: boolean,
) {
  const videos: Video[] = []
  if (timeline.length) {
    const connected = new Map(upstream.map((v) => [v.nodeId, v]))
    for (const [index, raw] of timeline.entries()) {
      const ref = raw.nodeId ? graph.nodes.get(raw.nodeId) : undefined
      const source = raw.nodeId ? connected.get(raw.nodeId) : undefined
      const video = savedClip(raw, ref, source, shaByTake, files, videos.length)
      if (video) videos.push(video)
      else if (required) {
        const name = raw.label || ref?.label || '未命名画面'
        throw new MediaProviderError('INVALID_INPUT', false, `第 ${index + 1} 段「${name}」缺少画面，请重新选择素材或移除这一段`)
      }
    }
  }
  if (videos.length) return { videos, saved: true }
  if (timeline.some(c => c.takeId)) {
    throw new MediaProviderError('INVALID_INPUT', false, '保存的画面版本已失效，请重新选择素材')
  }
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

type Placement = { startSec: number; inSec?: number; outSec?: number }
type Placements = Map<string, Placement[]>

// A node may be used more than once or passed through an upscale / compare.
function placeSource(graph: Graph, offsets: Placements, id: string | undefined, kind: 'audio' | 'video', span: Placement) {
  for (const source of graph.trace(id, kind).chain) {
    const placed = offsets.get(source)
    if (placed) placed.push(span)
    else offsets.set(source, [span])
  }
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

function editedVoice(file: string, t: TimelineAudioTrack, duck: boolean, durationSec?: number): Voice {
  const startSec = Math.max(0, Math.min(600, round2(Number(t.startSec) || 0)))
  const inSec = editedTime(t.inSec, 600, true)
  const out = editedTime(t.outSec, 600)
  const fadeInSec = editedTime(t.fadeInSec, 5)
  const fadeOutSec = editedTime(t.fadeOutSec, 5)
  const mix = readAudioMix(t)
  const wantsDuck =
    t.kind === 'music'
      ? t.ducking !== false
      : t.ducking === true || (t.ducking !== false && (mix.duckDb ?? 0) > 0)
  return {
    file, startSec,
    ...mix,
    ...(t.kind === 'sfx' || t.kind === 'music' ? {
      bed: true,
      duckDb: wantsDuck && duck ? mix.duckDb ?? 12 : 0,
    } : {}),
    gainDb: gainToDb(typeof t.gain === 'number' ? t.gain : 1),
    ...(inSec !== undefined ? { inSec } : {}),
    ...(out !== undefined && out > (inSec ?? 0) ? { outSec: out } : {}),
    ...(durationSec !== undefined ? { durationSec } : {}),
    ...(fadeInSec !== undefined ? { fadeInSec } : {}),
    ...(fadeOutSec !== undefined ? { fadeOutSec } : {}),
  }
}

function editedMusic(file: string, t: TimelineAudioTrack, duck: boolean): ComposeSpec['music'] {
  const inSec = editedTime(t.inSec, 600, true)
  const out = editedTime(t.outSec, 600)
  return {
    file,
    ...(inSec !== undefined ? { inSec } : {}),
    ...(out !== undefined && out > (inSec ?? 0) ? { outSec: out } : {}),
    gainDb: gainToDb(typeof t.gain === 'number' ? t.gain : 0.45),
    ...readAudioMix(t),
    duckDb: t.ducking !== false && duck ? t.duckDb ?? 12 : 0,
    fadeInSec: Math.max(0, Math.min(5, Number(t.fadeInSec ?? 0.8))),
    fadeOutSec: Math.max(0, Math.min(5, Number(t.fadeOutSec ?? 1.5))),
    ...(t.startSec > 0 ? { startSec: round2(t.startSec) } : {}),
  }
}

function placeVoice(
  graph: Graph,
  offsets: Placements,
  voice: Voice[],
  item: Voice,
  nodeId?: string,
) {
  voice.push(item)
  if (!nodeId) return
  placeSource(graph, offsets, nodeId, 'audio', item)
}

function audible(track: TimelineAudioTrack) {
  return !track.muted && !(typeof track.gain === 'number' && track.gain <= 0.01)
}

function editedAudio(
  graph: Graph, tracks: TimelineAudioTrack[], audios: UpstreamMediaItem[], files: Files, duck: boolean,
  shaByTake: ReadonlyMap<string, string>,
  required: boolean,
) {
  const voice: Voice[] = []
  const offsets: Placements = new Map()
  let music: ComposeSpec['music']
  const connected = new Map(audios.map((a) => [a.nodeId, a]))
  for (const [index, t] of tracks.entries()) {
    if (!audible(t)) continue
    const media = t.nodeId ? connected.get(t.nodeId) : undefined
    const ref = t.nodeId ? graph.nodes.get(t.nodeId) : undefined
    const sha = t.takeId ? shaByTake.get(t.takeId) : media?.blobSha || str(ref?.outputData?.blobSha) ||
      ((ref?.kind === 'source_asset' || ref?.kind === 'source_music') && str(ref.config.blobSha))
    if (!sha && t.takeId) {
      throw new MediaProviderError('INVALID_INPUT', false, `「${t.label || '音轨'}」锁定的音频版本不可用，请重新选择素材`)
    }
    if (!sha && required && !(ref?.kind === 'source_music' && ref.config.optional === true)) {
      const name = t.label || ref?.label || '未命名音轨'
      throw new MediaProviderError('INVALID_INPUT', false, `第 ${index + 1} 条音轨「${name}」缺少音频，请重新选择素材或静音`)
    }
    if (!sha) continue
    const mime = media?.mime ?? str(ref?.outputData?.mime)
    const isVideo = ref?.kind === 'gen_video' || mime.startsWith('video/') || ref?.config.mediaKind === 'video'
    if (isVideo && media?.hasAudio === false && (!t.takeId || t.takeId === media.takeId)) {
      throw new MediaProviderError('INVALID_INPUT', false, `第 ${index + 1} 条音轨的视频没有声音，请重新选择或静音`)
    }
    const ext = isVideo ? 'mp4' : AUDIO_EXT[mime] ?? 'mp3'
    // The loopable music bus needs at least one second. Short stings go
    // through the one-shot bed path, preserving the exact trim.
    const short = t.outSec !== undefined && t.outSec - (t.inSec ?? 0) < 1
    if (t.kind === 'music' && !music && !short) {
      const file = `m.${ext}`
      files[file] = sha
      music = editedMusic(file, t, duck)
    } else {
      // A split native track reuses the same sandbox file via a fresh audio-only decoder.
      const picture = Object.keys(files).find(key => key.endsWith('.mp4') && files[key] === sha)
      const file = picture ?? `a${voice.length}.${ext}`
      files[file] = sha
      placeVoice(graph, offsets, voice, editedVoice(file, t, duck, editedVoiceDuration(t, media, ref)), t.nodeId)
    }
  }
  return { voice, music, offsets }
}

function connectedAudio(
  graph: Graph, audios: UpstreamMediaItem[], shots: { clipId: string; startSec: number; nodeId?: string }[], files: Files, duck: boolean,
) {
  const voice: Voice[] = []
  const offsets: Placements = new Map()
  let music: ComposeSpec['music']
  const sources: UpstreamMediaItem[] = []
  for (const a of audios) {
    if ((a.nodeKind === 'gen_music' || a.nodeKind === 'source_music') && !music) {
      const file = `m.${AUDIO_EXT[a.mime ?? ''] ?? 'mp3'}`
      files[file] = a.blobSha
      music = { file, gainDb: -8, duckDb: duck ? 12 : 0, fadeInSec: 0.8, fadeOutSec: 1.5 }
    } else sources.push(a)
  }
  const times = studioAudioSchedule(shots, sources.map(a => ({
    kind: a.nodeKind === 'gen_tts' ? 'voice' : 'sfx',
    nodeId: a.nodeId,
    durationSec: (a.durationMs ?? 0) / 1000,
  })), graph.nodes)
  for (const [i, a] of sources.entries()) {
    const file = `a${i}.${AUDIO_EXT[a.mime ?? ''] ?? 'mp3'}`
    const { startSec } = times[i]!
    files[file] = a.blobSha
    const bed = a.nodeKind === 'gen_sfx' || a.nodeKind === 'gen_music' || a.nodeKind === 'source_music'
    placeVoice(graph, offsets, voice, { file, startSec, ...(bed ? { bed: true } : {}) }, a.nodeId)
  }
  return { voice, music, offsets }
}

function cuePlacements(graph: Graph, id: string, audio: Placements, video: Placements, input: CutInput): Placement[] {
  const edge = graph.source(id, 'audio') ?? graph.source(id, 'video')
  if (!edge) return [{ startSec: 0 }] // Already in film time.
  const kind = edge.targetPort === 'audio' ? 'audio' : 'video'
  const offsets = kind === 'audio' ? audio : video
  for (const source of graph.trace(edge.sourceNodeId, kind).chain) {
    const placements = offsets.get(source)
    if (placements) return placements
  }
  // An imported standalone caption source is already in film time. Conversely,
  // never resurrect deleted lanes as unshifted text at the head of the film.
  const connected = kind === 'audio' ? input.inputs.audios : input.inputs.videos
  const removed = connected.some(item => graph.trace(item.nodeId, kind).chain.has(edge.sourceNodeId))
  return removed ? [] : [{ startSec: 0 }]
}

function planSubtitles(
  graph: Graph, input: CutInput, audio: Placements, video: Placements,
  expectedSec: number, phraseLimit: number,
) {
  const groups = input.inputs.cueGroups?.length
    ? input.inputs.cueGroups
    : [{ nodeId: '', cues: input.inputs.cues }]
  const mergedCues: SubtitleCue[] = []
  for (const group of groups) {
    for (const placement of cuePlacements(graph, group.nodeId, audio, video, input)) {
      const { startSec, inSec = 0, outSec = Number.POSITIVE_INFINITY } = placement
      for (const c of group.cues) {
        const from = Math.max(c.startSec, inSec)
        const to = Math.min(c.endSec, outSec)
        if (to <= from) continue
        mergedCues.push({
          startSec: round2(startSec + from - inSec),
          endSec: round2(startSec + to - inSec),
          text: c.text,
        })
      }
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
    .slice(0, STUDIO_CAPTION_LIMITS.cues)
}

function branchTimeline(nodeId: string, settings: Record<string, unknown>) {
  const saved = (settings.workflowTimeline ?? DEFAULT_TIMELINE) as Partial<WorkflowTimeline>
  // A new branch must not render a previous branch's saved clips or voice.
  const timeline = saved.composeNodeId && saved.composeNodeId !== nodeId ? DEFAULT_TIMELINE : saved
  const clips = Array.isArray(timeline.clips) ? timeline.clips : []
  const tracks = Array.isArray(timeline.audioTracks) ? timeline.audioTracks : []
  return { timeline, clips, tracks }
}

// Only unpinned edits need their node's current material. A manual deletion
// (including mute) must not be undone by probing the incoming edges instead.
export function cutSourceRefs(nodeId: string, settings: Record<string, unknown>, edges: readonly WorkflowEdge[]) {
  const { timeline, clips, tracks } = branchTimeline(nodeId, settings)
  const refs: Array<{ id: string; kind: 'video' | 'audio'; position: string; label?: string; embedded?: boolean }> = []
  for (const [i, clip] of clips.entries()) {
    if (clip.nodeId && !clip.takeId && !str(clip.blobSha)) {
      refs.push({ id: clip.nodeId, kind: 'video', position: `第 ${i + 1} 段`, label: clip.label })
    }
  }
  for (const [i, track] of tracks.entries()) {
    if (track.nodeId && !track.takeId && audible(track)) {
      refs.push({ id: track.nodeId, kind: 'audio', embedded: true, position: `第 ${i + 1} 条音轨`, label: track.label })
    }
  }
  for (const edge of edges) {
    if (edge.targetNodeId !== nodeId) continue
    if (edge.targetPort === 'video' && !clips.length && timeline.clipMode !== 'manual') {
      refs.push({ id: edge.sourceNodeId, kind: 'video', position: '视频节点' })
    }
    if (edge.targetPort === 'audio' && !tracks.length && timeline.audioMode !== 'manual') {
      refs.push({ id: edge.sourceNodeId, kind: 'audio', position: '音频节点' })
    }
  }
  return refs
}

export function prepareCut(input: CutInput) {
  const { timeline, clips, tracks } = branchTimeline(input.node.id, input.projectSettings)
  const graph = cutGraph(input)
  const takeIds = clips.map((c) => c.takeId || (c.nodeId ? graph.nodes.get(c.nodeId)?.activeTakeId : undefined))
  for (const t of tracks) if (t.takeId && audible(t)) takeIds.push(t.takeId)
  return { timeline, clips, tracks, graph, takeIds }
}

function exportSettings(input: CutInput, timeline: Partial<WorkflowTimeline>) {
  const config = input.node.config
  const explicit = timeline.exportMode === 'timeline'
  const rawRes = explicit ? timeline.resolution : config.resolution ?? timeline.resolution
  const resolution: ExportResolution = rawRes === '720p' || rawRes === 'vertical' ? rawRes : '1080p'
  const rawSubs = explicit ? timeline.subtitles : config.subtitles ?? timeline.subtitles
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
  if (timeline.clipMode === 'manual' && !cut.clips.length) {
    throw new MediaProviderError('INVALID_INPUT', false, '视频主轨已清空，请先加入要导出的片段')
  }
  const { videos, saved } = resolveVideos(graph, cut.clips, input.inputs.videos, shaByTake, files,
    timeline.clipMode === 'manual' || timeline.editedBy === 'user' || timeline.editedBy === 'agent')
  const clips = videos.map((v) => v.clip)
  const clock = studioTiming(
    videos.map(v => ({ ...v.clip, nodeId: v.nodeId, transition: v.transition })),
    config, input.nodes, input.edges, saved ? timeline.clipMode ?? 'legacy' : 'auto',
  )
  const { seamTrimSec, transitionMode, expectedSec } = clock
  const transitions: Transition = clock.kind === 'fade' ? { kind: 'fade', durSec: clock.durSec } : { kind: 'cut' }
  const offsets: Placements = new Map()
  const clipMap = clock.spans.map(({ startSec, endSec, inSec, outSec, seam }, i) => {
    const video = videos[i]!
    const nodeId = video.nodeId
    const clipId = video.clipId || `clip-${nodeId ?? i + 1}`
    video.clip.inSec = inSec
    if (i && clock.useSeams) video.clip.seam = seam
    placeSource(graph, offsets, nodeId, 'video', { startSec, inSec, outSec })
    return { clipId, nodeId, startSec, endSec, inSec, outSec }
  })
  const duck = config.ducking !== false
  const starts = new Map(clipMap.map(c => [c.clipId, c.startSec]))
  const placed = tracks.map(t => ({ ...t, startSec: studioTrackStart(t, starts) }))
  const audio = tracks.length || timeline.audioMode === 'manual'
    ? editedAudio(graph, placed, [...input.inputs.videos, ...input.inputs.audios], files, duck, shaByTake,
      timeline.audioMode === 'manual' || timeline.editedBy === 'user' || timeline.editedBy === 'agent')
    : connectedAudio(graph, input.inputs.audios, clipMap, files, duck)
  const { resolution, subtitlesMode, grade, width, height } = exportSettings(input, timeline)
  const manual = timeline.captionTrack === undefined ? undefined : readCaptionTrack(timeline.captionTrack)
  const cues = manual?.cues ?? planSubtitles(graph, input, audio.offsets, offsets, expectedSec, width < height ? 10 : 16)
  if (manual && subtitlesMode !== 'none') {
    const overrun = cues.findIndex(c => c.startSec >= expectedSec || c.endSec > expectedSec + 0.05)
    if (overrun >= 0) {
      throw new MediaProviderError('INVALID_INPUT', false,
        `第 ${overrun + 1} 条手工字幕超过片尾（${round2(expectedSec)} 秒），请调整时间码或关闭字幕。`)
    }
  }
  let subtitles: ComposeSpec['subtitles']
  let srt: string | null = null
  // A requested title is not a caption: it remains visible with external SRT or captions off.
  const film = readFilmPlan(input.projectSettings)
  const tail = film?.titlePlacement === 'end' ? str(film.title) : ''
  const burn = subtitlesMode === 'burn' ? cues : []
  if (burn.length || tail) {
    const duration = Math.min(expectedSec, Math.max(0.1, Number(film?.titleDurationSec) || 3))
    texts['subs.ass'] = toAss(burn, width, height,
      tail ? { title: tail, duration, startSec: expectedSec - duration } : undefined, manual?.style)
    subtitles = { file: 'subs.ass', burn: true }
  }
  if (cues.length && subtitlesMode === 'srt') srt = toSrt(cues)
  const keepVideoAudio = timeline.keepVideoAudio ?? (config.keepVideoAudio === true)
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
    expectedSec, clipMap, cues,
    clipAudioGainDb: keepVideoAudio ? studioClipGainDb(timeline.clipAudioGainDb ?? config.clipAudioGainDb) : undefined,
    clipKnownHasAudio: videos.map((v) => v.hasAudio),
  }
}

// Check the *resolved* mix before re-rendering. Direct audio edges do not
// necessarily have a timeline track, and their starts can move with a shot.
// Unknown lengths are advisory only: don't shorten an unmeasured line.
export function polishPreservesAudio(
  plan: Pick<ReturnType<typeof planCut>, 'spec' | 'files' | 'expectedSec'>,
  sources: readonly Pick<UpstreamMediaItem, 'blobSha' | 'durationMs'>[],
): boolean {
  return (plan.spec.voice ?? []).every(voice => {
    const source = sources.find(a => a.blobSha === plan.files[voice.file])
    const out = voice.outSec ?? voice.durationSec ?? (source?.durationMs ?? 0) / 1000
    const length = out - (voice.inSec ?? 0)
    return length > 0 && Math.round((voice.startSec + length) * 1000) <= Math.round(plan.expectedSec * 1000)
  })
}
