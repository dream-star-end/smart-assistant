import { studioTiming, studioTrackStart } from '@openclaude/protocol/mediaGeneration'
import type { StudioProjectView, StudioTake } from './types'
import type { WorkflowNode, WorkflowTimeline } from './workflowTypes'

type Span = { clipId: string; nodeId?: string; startSec: number; endSec: number }
type Clock = ReturnType<typeof studioTiming>
const round = (n: number) => Math.round(n * 100) / 100

export function branchTimeline(view: StudioProjectView, cut?: WorkflowNode) {
  const head = view.workflow?.timeline
  return !head?.composeNodeId || head.composeNodeId === cut?.id
    ? head
    : cut && view.workflow?.branchTimelines?.[cut.id]
}

// Keep the original tracks (including empty/muted lanes). Recompute where
// clip-relative lines would land, and never propose cutting off a line or
// introducing speech overlap. An absolute time remains an absolute time.
function losesAudio(tl: WorkflowTimeline, before: Clock, after: Clock) {
  const positions = (clock: Clock) => {
    const starts = new Map(tl.clips.map((c, i) => [c.id, clock.spans[i]!.startSec]))
    return tl.audioTracks.flatMap((track) => {
      if (track.muted || track.gain <= 0.01 || track.kind === 'music') return []
      const start = studioTrackStart(track, starts)
      const end = start + (track.outSec ?? track.durationSec) - (track.inSec ?? 0)
      return [{ start, end, kind: track.kind }]
    })
  }
  const a = positions(before)
  const b = positions(after)
  return b.some((line, i) => {
    if (line.end <= line.start || line.end > after.expectedSec + 0.001) return true
    if (line.kind !== 'voice') return false
    return b.some((other, j) => {
      if (j >= i || other.kind !== 'voice') return false
      const overlap = (x: typeof line, y: typeof line) =>
        Math.max(0, Math.min(x.end, y.end) - Math.max(x.start, y.start))
      return overlap(line, other) > overlap(a[i]!, a[j]!) + 0.001
    })
  })
}

export type TrialOption = {
  start: number
  end: number
  duration: number
  timeline: WorkflowTimeline
}

export type ClipTrial = {
  head: string
  prior: string
  number: number
  sha: string
  original: { start: number; end: number }
  duration: number
  options: { head?: TrialOption; tail?: TrialOption }
}

/** Only cut a known, recoverable revision. A draft or a film with a different
 * clip map is still annotatable, but is not a safe target for a one-click edit. */
export function planClipTrial(
  view: StudioProjectView,
  cut: WorkflowNode,
  film: StudioTake | undefined,
  spans: Span[],
  time: number,
  targetNumber?: number,
): ClipTrial | string {
  const graph = view.workflow
  const base = branchTimeline(view, cut)
  const head = graph?.timeline.revisionId
  if (
    !graph ||
    !head ||
    !base?.revisionId ||
    base.composeNodeId !== cut.id ||
    !base.clips.length ||
    !Number.isFinite(time)
  )
    return '请先在精剪里保存当前分支。'
  const policy = view.project.settings.filmPlan as Record<string, unknown> | undefined
  const locks = Array.isArray(policy?.locks) ? policy.locks : []
  if (policy?.strictDuration || locks.includes('duration') || cut.config.locked)
    return '当前片长或分支已锁定，请在精剪中核对。'
  if (cut.status === 'running' || cut.status === 'queued') return '此分支正在合成，完成后可试剪。'
  if (
    film &&
    (cut.stale ||
      cut.activeTakeId !== film.id ||
      cut.outputData?.takeId !== film.id ||
      cut.outputData.blobSha !== film.blobSha ||
      cut.outputData.revisionId !== base.revisionId ||
      (film.final?.revisionId && film.final.revisionId !== base.revisionId))
  )
    return '成片不是当前剪辑，请切到分镜预演。'

  if (
    base.clips.some((c) => !c.takeId && !c.blobSha) ||
    (!base.audioTracks.length &&
      base.audioMode !== 'manual' &&
      graph.edges.some((e) => e.targetNodeId === cut.id && e.targetPort === 'audio'))
  ) {
    return '请先在精剪里核对素材与音轨，再保存当前分支。'
  }
  const clock = (clips: WorkflowTimeline['clips']) =>
    studioTiming(clips, cut.config, graph.nodes, graph.edges, base.clipMode ?? 'legacy')
  const before = clock(base.clips)
  if (
    new Set(base.clips.map((c) => c.id)).size !== base.clips.length ||
    spans.length !== base.clips.length ||
    spans.some((span, i) => {
      const clip = base.clips[i]!
      const measured = before.spans[i]!
      return (
        clip.id !== span.clipId ||
        clip.nodeId !== span.nodeId ||
        measured.startSec !== span.startSec ||
        measured.endSec !== span.endSec
      )
    })
  )
    return '片段顺序或时码已变化，请重新定位。'
  const matches = spans.flatMap((s, i) => (s.startSec <= time && time < s.endSec ? [i] : []))
  const index = targetNumber
    ? matches.find((i) => i + 1 === targetNumber)
    : matches.length === 1
      ? matches[0]
      : undefined
  if (index === undefined) return matches.length ? '请选择接缝要修改的一侧。' : '请定位到镜头中间。'
  const clip = base.clips[index]!
  const span = before.spans[index]!
  const source = graph.nodes.find((n) => n.id === clip.nodeId)
  if (
    source?.config.locked ||
    ((locks.includes('ending') || policy?.titlePlacement === 'end') &&
      span.endSec > before.expectedSec - (Number(policy?.titleDurationSec) || 3))
  )
    return '这一镜或片尾已锁定，请保留原剪辑。'
  const take =
    clip.takeId && view.takes.find((t) => t.id === clip.takeId && t.status === 'succeeded')
  const sha = take ? take.blobSha : clip.takeId ? undefined : clip.blobSha
  if (!sha || (clip.blobSha && clip.blobSha !== sha))
    return '未能核对这一镜的原素材，请在精剪中查看。'

  const options: ClipTrial['options'] = {}
  const point = round(span.inSec + time - span.startSec)
  let audioConflict = false
  for (const side of ['head', 'tail'] as const) {
    const start = side === 'head' ? point : span.inSec
    const end = side === 'tail' ? point : span.outSec
    if (point <= span.inSec || point >= span.outSec || round(end - start) < 0.5) continue
    // Relay trims are computed by the shared clock, not stored in the clip.
    const clips = base.clips.slice()
    clips[index] =
      side === 'head'
        ? { ...clip, inSec: round(clip.inSec + start - span.inSec) }
        : { ...clip, outSec: end }
    const after = clock(clips)
    if (after.spans[index]?.inSec !== start || after.spans[index]?.outSec !== end) continue
    // A short clip can shrink the global crossfade. Never change another seam.
    if (round(before.expectedSec - after.expectedSec) !== round(span.len - (end - start))) continue
    if (losesAudio(base, before, after)) {
      audioConflict = true
      continue
    }
    const timeline = {
      ...base,
      clips,
      editedBy: 'user' as const,
      editedAt: new Date().toISOString(),
      editSummary: `第 ${index + 1} 镜 · 裁${side === 'head' ? '头' : '尾'}`,
    }
    options[side] = { start, end, duration: after.expectedSec, timeline }
  }
  if (!options.head && !options.tail)
    return audioConflict
      ? '这样会截断音轨或挤到旁白，请到精剪调整。'
      : '请换个时间点，至少保留 0.5 秒且不改变其他转场。'
  return {
    head,
    prior: base.revisionId,
    number: index + 1,
    sha,
    original: { start: span.inSec, end: span.outSec },
    duration: before.expectedSec,
    options,
  }
}
