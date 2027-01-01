import {
  studioAudioSchedule,
  studioTiming,
  studioTrackStart,
} from '@openclaude/protocol/mediaGeneration'
import { branchTimeline } from './clipTrial'
import { finalFilms } from './final'
import { formatTimecode } from './format'
import { DEFAULT_SHOT_SEC, shotCard, timeline } from './model'
import type { StudioProjectView, StudioTake } from './types'
import type { TimelineAudioTrack, WorkflowNode } from './workflowTypes'

type Span = { clipId: string; nodeId?: string; startSec: number; endSec: number }

export type PreviewFrame = Span & {
  shotId?: string
  frame?: string
  title: string
  description: string
  line: string
  estimated: boolean
}

export type PreviewVoice = {
  id: string
  sha: string
  start: number
  end: number
  gain: number
  offset: number
  rate: number
}

export type FilmBoard = {
  frames: PreviewFrame[]
  voices: PreviewVoice[]
  duration: number
}

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
const seconds = (take?: StudioTake, source?: WorkflowNode) => {
  const ms = Number(take?.durationMs ?? source?.outputData?.durationMs)
  return Number.isFinite(ms) && ms > 0 ? ms / 1000 : undefined
}

/** Never guess a branch when more than one unrendered candidate is available. */
export function previewBranch(view: StudioProjectView, preferred?: string) {
  const cuts = view.workflow?.nodes.filter((n) => n.kind === 'compose_cut') ?? []
  const films = finalFilms(view)
  const rendered = cuts.filter((n) => films.some((t) => t.id === n.activeTakeId))
  const cut =
    cuts.find((n) => n.id === preferred) ??
    cuts.find((n) => n.id === view.workflow?.timeline.composeNodeId) ??
    (rendered.length === 1 ? rendered[0] : undefined) ??
    (cuts.length === 1 ? cuts[0] : undefined)
  const legacy = films.find((t) => t.ownerId === view.project.id)
  const film =
    films.find((t) => t.id === cut?.activeTakeId) ??
    (cut && !cut.activeTakeId ? films.find((t) => t.ownerId === cut.id) : undefined) ??
    (!cuts.length ? (legacy ?? films[0]) : undefined) ??
    (view.shots.length && cuts.length === 1 && !cut?.activeTakeId ? legacy : undefined)
  return { cuts, cut, film }
}

/** Use only the clip map attached to this exact output. A previous render may
 * bear no relation to the latest graph or even have a different shot order. */
export function filmSpans(cut?: WorkflowNode, film?: StudioTake): Span[] {
  const data = cut?.outputData
  if (
    !film ||
    !data ||
    data.takeId !== film.id ||
    data.blobSha !== film.blobSha ||
    !Array.isArray(data.clipMap)
  )
    return []
  return data.clipMap.every(
    (s): s is Span =>
      s &&
      typeof s.clipId === 'string' &&
      (s.nodeId === undefined || typeof s.nodeId === 'string') &&
      Number.isFinite(s.startSec) &&
      Number.isFinite(s.endSec) &&
      s.startSec >= 0 &&
      s.endSec > s.startSec,
  )
    ? data.clipMap
    : []
}

function shotBoard(view: StudioProjectView): FilmBoard {
  const plan = timeline(view)
  const frames = plan.clips.map(({ shot, start, end }): PreviewFrame => {
    const { spec, frame, video } = shotCard(view, shot)
    const still = str(shot.spec.frameTakeId)
    const chosen = still ? view.takes.find((t) => t.id === still && t.ownerId === shot.id) : frame
    return {
      shotId: shot.id,
      clipId: shot.id,
      startSec: start,
      endSec: end,
      title: spec.title || `镜头 ${shot.ordinal + 1}`,
      description: [spec.framing, spec.action].filter(Boolean).join(' · '),
      frame: chosen?.status === 'succeeded' ? (chosen.blobSha ?? undefined) : undefined,
      line: plan.lines
        .filter((l) => l.line.shotId === shot.id)
        .map((l) => l.line.text)
        .join(' '),
      estimated: !(video?.durationMs && video.id === shot.activeTakeId),
    }
  })
  const voices = plan.lines.flatMap(({ take, line, start, end, placed, fits }) => {
    if (!take?.blobSha || take.status !== 'succeeded' || !fits || end <= start) return []
    const rate = placed && take.durationMs ? take.durationMs / 1000 / (end - start) : 1
    return [{ id: line.id, sha: take.blobSha, start, end, offset: 0, gain: 1, rate }]
  })
  return { frames, duration: plan.total, voices }
}

/** Low-cost animatic: read only existing stills and narration. No graph creation,
 * media generation, upload or automatic branch adoption. */
export function filmBoard(view: StudioProjectView, cut?: WorkflowNode): FilmBoard {
  const graph = view.workflow
  const tl = branchTimeline(view, cut)
  const edited = tl?.clipMode === 'manual' || !!tl?.clips.length
  const nodes = graph?.nodes ?? []
  const edges = graph?.edges ?? []
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const takes = new Map(
    view.takes.filter((t) => t.status === 'succeeded' && t.blobSha).map((t) => [t.id, t]),
  )
  // Composition inputs already follow the server's explicit order.
  const inputs = (node: WorkflowNode | undefined, port: string) =>
    node
      ? edges.flatMap((e) =>
          e.targetNodeId === node.id && e.targetPort === port && byId.has(e.sourceNodeId)
            ? [byId.get(e.sourceNodeId)!]
            : [],
        )
      : []
  const videos = cut ? inputs(cut, 'video') : nodes.filter((n) => n.kind === 'gen_video')
  const projected = videos.some((n) => n.config.shotId)
  if (
    view.shots.length &&
    !edited &&
    (!cut ||
      projected ||
      (view.project.status === 'awaiting_user' &&
        (!videos.length || view.project.settings.awaitingReason === 'approve_plan')))
  ) {
    return shotBoard(view)
  }
  const media = (node?: WorkflowNode, pinned?: string) => {
    const take = takes.get(pinned || node?.activeTakeId || '')
    if (pinned && pinned !== node?.activeTakeId)
      return { sha: take?.blobSha, duration: seconds(take) }
    if (!node || node.stale) return {}
    const asset =
      node.kind === 'source_asset'
        ? view.assets.find((a) => a.id === node.config.assetId)
        : undefined
    return {
      sha: take?.blobSha || str(node.outputData?.blobSha) || asset?.blobSha || undefined,
      duration: seconds(take, node),
    }
  }
  const clips =
    tl && edited
      ? tl.clips
      : videos.map((n) => {
          const duration = Number(n.config.durationSec)
          return {
            id: `clip-${n.id}`,
            nodeId: n.id,
            label: n.label,
            inSec: 0,
            takeId: n.activeTakeId ?? undefined,
            outSec:
              media(n).duration ??
              (Number.isFinite(duration) && duration > 0 ? duration : DEFAULT_SHOT_SEC),
          }
        })
  const plan = studioTiming(
    clips,
    cut?.config ?? { transition: 'cut' },
    nodes,
    edges,
    tl?.clipMode ?? (edited ? 'legacy' : 'auto'),
  )
  const source = (node?: WorkflowNode): WorkflowNode | undefined => {
    const seen = new Set<string>()
    while (node && !seen.has(node.id)) {
      seen.add(node.id)
      const port =
        node.kind === 'compare_select'
          ? str(node.config.selectedSlot)
          : node.kind === 'proc_upscale' || node.kind === 'qa_inspect'
            ? 'video'
            : ''
      if (!port) break
      node = inputs(node, port)[0]
    }
    return node
  }
  const frames = clips.map((clip, i): PreviewFrame => {
    const connected = byId.get(clip.nodeId ?? '')
    const origin = source(connected)
    const image = inputs(origin, 'image')[0]
    const prompt = inputs(origin, 'text')[0] ?? inputs(image, 'text')[0]
    const differentTake = !!clip.takeId && clip.takeId !== connected?.activeTakeId
    return {
      clipId: clip.id,
      nodeId: clip.nodeId,
      title: clip.label || origin?.label || `镜头 ${i + 1}`,
      startSec: plan.spans[i]!.startSec,
      endSec: plan.spans[i]!.endSec,
      estimated: !media(connected, clip.takeId).duration,
      description: str(origin?.config.prompt) || str(prompt?.config.text),
      frame: differentTake ? undefined : (media(image).sha ?? undefined),
      line: '',
    }
  })
  // A storyboard plays narration only. Music/SFX must not consume voice slots.
  const speech = inputs(cut, 'audio')
    .filter((n) => n.kind === 'gen_tts')
    .map(
      (node): TimelineAudioTrack => ({
        id: node.id,
        nodeId: node.id,
        label: node.label,
        kind: 'voice',
        durationSec: media(node).duration ?? 0,
        takeId: node.activeTakeId ?? undefined,
        startSec: 0,
        gain: 1,
      }),
    )
  const scheduled = studioAudioSchedule(frames, speech, byId)
  const starts = new Map(frames.map((f) => [f.clipId, f.startSec]))
  const tracks =
    tl && (tl.audioMode === 'manual' || tl.audioTracks.length)
      ? tl.audioTracks.filter((t) => t.kind === 'voice')
      : speech.map((t, i) => ({ ...t, ...scheduled[i]! }))
  const voices: PreviewVoice[] = []
  for (const track of tracks) {
    if (track.muted || track.gain <= 0.01) continue
    const start = studioTrackStart(track, starts)
    const node = byId.get(track.nodeId ?? '')
    const text = str(node?.config.text) || str(inputs(node, 'text')[0]?.config.text)
    const rows = text.split('\n')
    if (!track.clipId && tracks.length === 1 && rows.length === frames.length) {
      frames.forEach((f, i) => {
        f.line = rows[i]!
      })
    } else {
      const frame =
        frames.find((f) => track.clipId === f.clipId) ??
        frames.filter((f) => f.startSec <= start && start < f.endSec).at(-1)
      if (frame && text) frame.line = [frame.line, text].filter(Boolean).join(' ')
    }
    const { sha, duration } = media(node, track.takeId)
    const offset = track.inSec ?? 0
    const end = start + (track.outSec ?? duration ?? track.durationSec) - offset
    if (sha && end > start)
      voices.push({
        id: track.id,
        sha,
        start,
        end,
        offset,
        gain: track.gain,
        rate: 1,
      })
  }
  return { duration: plan.expectedSec, frames, voices }
}

export function previewDraft(args: {
  view: StudioProjectView
  cut?: WorkflowNode
  film?: StudioTake
  spans: Span[]
  targetNumber?: number
  time: number
}) {
  const { view, cut, film, spans, time } = args
  const located = spans.flatMap((s, i) =>
    s.startSec <= time && (time < s.endSec || (i === spans.length - 1 && time === s.endSec))
      ? [{ ...s, number: i + 1 }]
      : [],
  )
  const selected =
    located.length > 1 && args.targetNumber
      ? located.find((s) => s.number === args.targetNumber)
      : undefined
  const focus = selected ? [selected] : located
  const revision = film
    ? cut?.outputData?.takeId === film.id && cut.outputData.blobSha === film.blobSha
      ? str(cut.outputData.revisionId)
      : ''
    : branchTimeline(view, cut)?.revisionId
  // Keep the project and selected node in the existing director context.
  // Use compact, searchable version references instead of asking the user to edit UUIDs.
  const ref = (id: string) => id.replace(/\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/gi,
    uuid => uuid.slice(0, 8))
  const scope = focus
    .map(
      (s) =>
        `第 ${s.number} 镜（片段 ${JSON.stringify(ref(s.clipId))}）`,
    )
    .join(' 与 ')
  const version = film ? `成片 v${film.version}（${ref(film.id)}）` : '分镜预演，时间可能为估算值'
  const boundary = selected
    ? '，仅改接缝的这一侧，另一侧保持不变'
    : located.length > 1
      ? '，接缝处，先确认应修改哪一侧'
      : ''
  return {
    nodeId:
      !cut?.stale &&
      focus.length === 1 &&
      view.workflow?.nodes.some((n) => n.id === focus[0]?.nodeId && !n.stale)
        ? focus[0]?.nodeId
        : undefined,
    prompt: [
      `【局部修改 · ${formatTimecode(time)} / ${Math.round(time * 1000)}ms】${scope || '此版本没有可核实的分镜定位'}${boundary}`,
      `${version} · 项目修订 ${view.project.rev}${cut ? `，合成分支 ${ref(cut.id)}` : ''}${revision ? `，剪辑版本 ${ref(revision)}` : ''}。`,
      '请先核对版本、镜头和锁定项，只给出局部剪辑建议与影响范围。不要改动其他镜头，暂不执行或重拍。',
      '我的意见：',
    ].join('\n'),
  }
}
