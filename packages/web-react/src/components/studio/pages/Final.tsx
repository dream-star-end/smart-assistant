// OCV5-593 FE-3 成片 (d08 / m05): the composed film on a cinema stage, its shots / voice / music
// strip, the final QA, export (FE-6: each format's film, a free re-compose for a new one, the .srt),
// the CC BY credits (d14) and the project cost breakdown.

import { Check, CircleAlert, Clapperboard, Download, RefreshCw } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'

import { useBlobUrl } from '../../../hooks/useBlobUrl'
import { STUDIO_POLL_MS } from '../../../hooks/useStudioProject'
import { studioApi, studioErrorText } from '../../../lib/studio/api'
import {
  RESOLUTIONS,
  SUBTITLE_MODES,
  composingFilm,
  creditsText,
  failedFilm,
  filmFor,
  filmKey,
  finalFilms,
  variantKey,
  variantOf,
} from '../../../lib/studio/final'
import type { ReusedFilm } from '../../../lib/studio/final'
import { formatCredits } from '../../../lib/studio/format'
import { shotCard } from '../../../lib/studio/model'
import type {
  ExportResolution,
  ExportSubtitles,
  StudioProjectView,
  StudioTake,
} from '../../../lib/studio/types'
import type { WorkflowNode, WorkflowTimeline } from '../../../lib/studio/workflowTypes'
import type { AuthSession } from '../../../lib/types'
import { useToast } from '../../ui'
import { ContinuityNotes } from '../ContinuityNotes'
import { MediaThumb } from '../MediaThumb'

const KIND_LABEL: Record<StudioTake['ownerKind'], string> = {
  bible: '设定图',
  shot_frame: '首帧',
  shot_video: '视频',
  line: '配音',
  music: '音乐',
  final: '合成',
}

const WORKFLOW_KIND_LABEL: Partial<Record<WorkflowNode['kind'], string>> = {
  gen_image: '图像',
  gen_video: '视频',
  gen_tts: '配音',
  gen_music: '音乐',
  gen_sfx: '音效',
  proc_upscale: '超分',
  compose_cut: '合成',
}

function takeCostKind(
  t: StudioTake,
  workflowNodesById?: ReadonlyMap<string, WorkflowNode>,
): { kind: string; rank: number } {
  const order: StudioTake['ownerKind'][] = [
    'bible',
    'shot_frame',
    'shot_video',
    'line',
    'music',
    'final',
  ]
  const wfNode = workflowNodesById?.get(t.ownerId)
  if (wfNode) {
    const label = WORKFLOW_KIND_LABEL[wfNode.kind]
    if (label) {
      const rank =
        wfNode.kind === 'gen_image' || wfNode.kind === 'proc_upscale'
          ? 1
          : wfNode.kind === 'gen_video'
            ? 2
            : wfNode.kind === 'gen_tts'
              ? 3
              : wfNode.kind === 'gen_music' || wfNode.kind === 'gen_sfx'
                ? 4
                : 5
      return { kind: label, rank }
    }
  }
  if (t.ownerKind === 'bible') {
    const prov = t.provider || ''
    const op = t.op || ''
    if (/speech|tts|voice|eleven/i.test(prov)) {
      return { kind: '配音', rank: 3 }
    }
    if (/music|lyria|suno/i.test(prov)) {
      return { kind: '音乐', rank: 4 }
    }
    if (/sfx/i.test(prov)) {
      return { kind: '音效', rank: 4 }
    }
    if (prov === 'flow-video' || /video/i.test(prov)) {
      return { kind: '视频', rank: 2 }
    }
    if (!prov) {
      if (/tts|voice|speech|dialogue/i.test(op)) return { kind: '配音', rank: 3 }
      if (/music/i.test(op)) return { kind: '音乐', rank: 4 }
      if (/sfx/i.test(op)) return { kind: '音效', rank: 4 }
      if (/video/i.test(op)) return { kind: '视频', rank: 2 }
    }
  }
  return { kind: KIND_LABEL[t.ownerKind], rank: order.indexOf(t.ownerKind) }
}

/** Credits per take kind (and provider), in the order the pipeline spends them. */
export function costBreakdown(
  takes: StudioTake[],
  workflowNodes?: readonly WorkflowNode[],
): Array<{ label: string; count: number; credits: number }> {
  const nodesById = workflowNodes?.length
    ? new Map(workflowNodes.map((n) => [n.id, n]))
    : undefined
  const rows = new Map<string, { label: string; count: number; credits: number; rank: number }>()
  for (const t of takes) {
    const credits = Number(t.costCredits) || 0
    if (t.status === 'queued' || t.status === 'running') continue
    const { kind, rank } = takeCostKind(t, nodesById)
    const label = `${kind}${t.provider ? ` · ${t.provider}` : ''}`
    const row = rows.get(label) ?? { label, count: 0, credits: 0, rank }
    row.count += 1
    row.credits += credits
    rows.set(label, row)
  }
  return [...rows.values()]
    .filter((r) => r.credits > 0)
    .sort((a, b) => a.rank - b.rank || b.credits - a.credits)
    .map(({ label, count, credits }) => ({ label, count, credits }))
}

/** [field, label, format, passes] — each item is judged on its own (code r1 P1: never a blanket tick). */
export const QA_ITEMS: Array<[string, string, (v: unknown) => string, (v: unknown) => boolean]> = [
  ['character', '角色一致', (v) => Number(v).toFixed(2), (v) => Number(v) >= 0.75],
  [
    'subtitleSyncMs',
    '字幕与配音对齐',
    (v) => `±${Number(v)} ms`,
    (v) => Math.abs(Number(v)) <= 120,
  ],
  [
    'loudnessLufs',
    '响度（短视频推荐 -16 LUFS）',
    (v) => `${Number(v).toFixed(1)} LUFS`,
    (v) => Number(v) >= -18 && Number(v) <= -14,
  ],
  [
    'glitches',
    '黑帧 / 卡顿 / 爆音',
    (v) => (Number(v) === 0 ? '无' : `${Number(v)} 处`),
    (v) => Number(v) === 0,
  ],
  [
    'moderation',
    '内容审核',
    (v) => (v === 'pass' || v === true ? '通过' : v === 'review' ? '待人工复核' : '未通过'),
    (v) => v === 'pass' || v === true,
  ],
]

function asObject(raw: unknown): Record<string, unknown> | null {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null
}

function matchingReview(shown: StudioTake | null, raw: unknown) {
  const review = asObject(raw)
  if (!shown?.blobSha || !review || review.takeId !== shown.id || review.blobSha !== shown.blobSha) return null
  if (shown.final?.revisionId && shown.final.revisionId !== review.revisionId) return null
  if (!['pass', 'revise', 'fail', 'unverified'].includes(String(review.verdict))) return null
  if (typeof review.summary !== 'string' || !review.summary.trim()) return null
  return review
}

function ReviewCoverage({ review, qa, onSeek, onAsk }: {
  review: Record<string, unknown> | null
  qa: Record<string, unknown> | null
  onSeek?: (sec: number) => void
  onAsk?: (focus: string) => void
}) {
  const coverage = asObject(review?.coverage)
  const points = Array.isArray(coverage?.sampleTimesSec)
    ? coverage.sampleTimesSec.filter(p => typeof p === 'number' && Number.isFinite(p) && p >= 0)
    : []
  const videoSec = coverage?.videoDurationSec
  const audioSec = coverage?.audioDurationSec
  const proxy = review?.reviewMode === 'native_video'
  const visual = proxy && typeof videoSec === 'number' && videoSec > 0
    ? `视频抽样 · 前 ${videoSec.toFixed(1)} 秒`
    : points.length > 0 ? `抽查 ${points.length} 帧（${points.join('、')} 秒）` : '画面范围未核实'
  const heard = review?.audioInspected === true && (proxy || review.reviewMode === 'frames_and_audio')
  const audio = qa?.hasAudio === false ? '文件无音轨' : heard
    ? typeof audioSec === 'number' && audioSec > 0 ? `实听前 ${audioSec.toFixed(1)} 秒` : '已听音，范围未核实'
    : '未核实声音'
  const reviewed = review && review.verdict !== 'unverified' && (proxy || points.length > 0)
  const status = !reviewed ? review?.autoPolished ? '返修待复核' : '尚未完成音画审片'
    : review.verdict === 'pass' ? '抽查范围内通过' : '审片发现问题'
  const issues = Array.isArray(review?.issues) ? review.issues.filter(v => typeof v === 'string') : []
  const spans = Array.isArray(review?.recheckSpans) ? review.recheckSpans.flatMap(item => {
    const span = asObject(item)
    const n = span?.number
    const start = span?.startSec
    const end = span?.endSec
    if (typeof n !== 'number' || !Number.isInteger(n) || n <= 0 ||
      typeof start !== 'number' || !Number.isFinite(start) || start < 0 ||
      typeof end !== 'number' || !Number.isFinite(end) || end <= start) return []
    return [{ start, label: `第 ${n} 镜 · ${start}–${end} 秒` }]
  }) : []
  return (
    <div className="space-y-1 text-meta break-words" data-testid="final-av-review">
      <div className="font-medium">{status}</div>
      <div className="st-cap">{reviewed ? `${visual} · ` : ''}{audio}</div>
      {qa?.hasAudio === false && qa.audioExpected === true && (
        <div className="text-warning-fg">需要声音但未检测到音轨，请检查配音或混音。</div>
      )}
      {review && (
        <details open={review.verdict !== 'pass'}>
          <summary className="cursor-pointer text-muted">查看审片说明</summary>
          <p>{String(review.summary)}</p>
          {issues.map((issue, i) => <p key={i}>{issue}</p>)}
        </details>
      )}
      {reviewed && (
        <ContinuityNotes notes={review.continuity} duration={coverage?.durationSec} onSeek={onSeek} onAsk={onAsk} />
      )}
      {(onSeek || onAsk) && (
        <div className="flex flex-wrap gap-1">
          {onSeek && spans.map(({ start, label }) => (
            <button key={label} type="button" className="st-btn st-btn-sm max-md:min-h-11" onClick={() => onSeek(start)}>
              定位{label}
            </button>
          ))}
          {onAsk && (
            <button
              type="button"
              className="st-btn st-btn-sm max-md:min-h-11"
              title="只填写导演对话草稿，确认发送后才开始"
              onClick={() => onAsk(spans.map(s => s.label).join('；'))}
            >
              请导演{review ? '复核' : '审片'}
            </button>
          )}
        </div>
      )}
    </div>
  )
}

interface FinalPageProps {
  auth: AuthSession
  view: StudioProjectView
  preferredComposeId?: string
  onComposeChange?: (id: string) => void
  reviewEnabled?: boolean
  onAskReview?: (nodeId: string, prompt: string) => void
  onOpenBoard: () => void
  /** A reload that does not overlap one in flight (useStudioProject.refresh). */
  onReload?: () => void
  /** Run the first compose only. Later variants go through the same scoped export API. */
  onRecomposeWorkflow?: (spec: {
    resolution: ExportResolution
    subtitles: ExportSubtitles
    composeNodeId?: string
    revisionId?: string
  }) => Promise<void> | void
}

/** Pin the branch when the user chooses it. Never let another branch's newer
 * take stand in for this branch's preview, download or pending export. */
export function FinalPage(props: FinalPageProps) {
  const { view } = props
  const [pick, setPick] = useState<{ projectId: string; id: string }>()
  const cuts = view.workflow?.nodes.filter(n => n.kind === 'compose_cut' &&
    (!view.shots.length || view.project.settings?.workflowMaterialized === true ||
      (view.workflow?.timeline?.composeNodeId === n.id && view.workflow.timeline.revisionId) ||
      view.workflow?.branchTimelines?.[n.id]?.revisionId ||
      view.takes.some(t => t.ownerKind === 'final' && t.ownerId === n.id && !t.final?.detached))) ?? []
  const chosenId = pick?.projectId === view.project.id ? pick.id
    : props.preferredComposeId ?? view.workflow?.timeline?.composeNodeId
  const selected = cuts.find(n => n.id === chosenId) ?? (cuts.length === 1 && !chosenId ? cuts[0] : undefined)
  const chooser = cuts.length && (cuts.length > 1 || !selected) ? (
    <label className="flex min-w-0 items-center gap-2 text-meta">
      成片分支
      <select
        aria-label="成片分支"
        className="min-w-0 max-w-full flex-1 rounded-lg border border-border-control bg-surface px-2 py-1.5 text-fg max-md:min-h-11 max-md:text-base"
        value={selected?.id ?? ''}
        onChange={e => {
          const id = e.currentTarget.value
          setPick({ id, projectId: view.project.id })
          props.onComposeChange?.(id)
        }}
      >
        {!selected && <option value="" disabled>选择要查看或导出的分支</option>}
        {cuts.map((node, i) => <option key={node.id} value={node.id}>{i + 1} · {node.label}</option>)}
      </select>
    </label>
  ) : null
  if (chooser && !selected) return <div className="p-3">{chooser}</div>
  // Export checks the selected cut's revision, not the project-wide last save.
  // A save on another branch must not reset this branch's picker or pending job.
  const head = view.workflow?.timeline
  const timeline = selected && head?.composeNodeId !== selected.id
    ? view.workflow?.branchTimelines?.[selected.id] : head
  return <BranchFinalPage
    {...props}
    key={`${props.auth.snapshot().epoch}:${view.project.id}:${selected?.id ?? 'legacy'}:${timeline?.revisionId ?? ''}`}
    branch={selected}
    timeline={timeline}
    chooser={chooser}
  />
}

function BranchFinalPage(props: FinalPageProps & { branch?: WorkflowNode; timeline?: WorkflowTimeline; chooser: React.ReactNode }) {
  const { auth, view, timeline } = props
  const { branch } = props
  const branchView = useMemo(() => branch ? {
    ...view,
    takes: view.takes.filter(t => t.ownerKind !== 'final' || t.ownerId === branch.id || t.id === branch.activeTakeId),
  } : view, [view, branch])
  const live = useRef(false)
  const player = useRef<HTMLVideoElement>(null)
  useEffect(() => {
    live.current = true
    return () => { live.current = false }
  }, [])
  const current = (epoch: number) => live.current && auth.snapshot().epoch === epoch
  const scope: { composeNodeId?: string; revisionId?: string } = branch ? {
    composeNodeId: branch.id,
    ...(timeline?.revisionId ? { revisionId: timeline.revisionId } : {}),
  } : {}
  const isWorkflowProject = Boolean(view.workflow && view.shots.length === 0)
  const hasWorkflowCompose = Boolean(
    view.workflow?.nodes.some((n) => n.kind === 'compose_cut'),
  )
  const films = useMemo(() => {
    const base = finalFilms(branchView)
    if (branch) {
      const active = base.find(t => t.id === branch.activeTakeId)
      return active ? [active, ...base.filter(t => t !== active)] : base
    }
    if (base.length > 0 || !view.workflow) return base
    const composeNodes = view.workflow.nodes.filter((n) => n.kind === 'compose_cut')
    const out: StudioTake[] = []
    for (const node of composeNodes) {
      const byActive = node.activeTakeId
        ? view.takes.find((t) => t.id === node.activeTakeId && t.status === 'succeeded' && t.blobSha && !t.final?.detached)
        : undefined
      if (byActive) {
        out.push(byActive)
        continue
      }
      const latestNodeTake = view.takes
        .filter((t) => t.ownerId === node.id && t.status === 'succeeded' && t.blobSha && !t.final?.detached)
        .sort((a, b) => b.version - a.version)[0]
      if (latestNodeTake) out.push(latestNodeTake)
    }
    return out.sort((a, b) => b.version - a.version)
  }, [branchView, branch, view])
  const latest = films[0] ?? null
  const readyForFirst = Boolean(!latest && branch && props.onRecomposeWorkflow &&
    (!branch.config.editMode || branch.config.editMode === 'direct') &&
    view.project.status !== 'paused' && view.project.status !== 'canceled' &&
    view.project.status !== 'awaiting_user' && view.project.status !== 'planning' &&
    view.workflow?.edges.some(e => e.targetNodeId === branch.id && e.targetPort === 'video') &&
    view.workflow.edges.filter(e => e.targetNodeId === branch.id).every(e =>
      view.workflow?.nodes.some(n => n.id === e.sourceNodeId && n.status === 'succeeded' && !n.stale)))
  const branchRunning = branch?.status === 'running' || branch?.status === 'queued'
  const cards = useMemo(
    () => [...view.shots].sort((a, b) => a.ordinal - b.ordinal).map((s) => shotCard(view, s)),
    [view],
  )
  const costs = useMemo(
    () => costBreakdown(view.takes, view.workflow?.nodes),
    [view.takes, view.workflow?.nodes],
  )
  // The picker starts on the newest film's own format (FE-6).
  const [res, setRes] = useState<ExportResolution>(() => {
    if (latest) return variantOf(latest).resolution
    if (branch && timeline?.composeNodeId === branch.id && timeline.exportMode === 'timeline') return timeline.resolution
    const value = branch?.config?.resolution
    return value === 'vertical' || value === '720p' ? value : '1080p'
  })
  const [subs, setSubs] = useState<ExportSubtitles>(() => {
    if (latest) return variantOf(latest).subtitles
    if (branch && timeline?.composeNodeId === branch.id && timeline.exportMode === 'timeline') return timeline.subtitles
    const value = branch?.config?.subtitles
    return value === 'srt' || value === 'none' ? value : 'burn'
  })
  const key = variantKey({ resolution: res, subtitles: subs })
  /** Format → film the server said is current for it (an export answered `reused`). */
  const [reused, setReused] = useState<Record<string, ReusedFilm>>({})
  /** Format → newest final take version (any status) when its re-compose was asked for. */
  const [asked, setAsked] = useState<Record<string, number>>({})
  const [busy, setBusy] = useState(false)
  const toast = useToast()
  const otherCost =
    Number(view.project.spentCredits) - costs.reduce((total, r) => total + r.credits, 0)
  const done = view.project.status === 'done'
  const canRecompose = done || hasWorkflowCompose
  // The director's own compose failed (INC-20261027-STUDIO-COMPOSE-FAILED-NO-RETRY): nothing retries
  // it by itself, so the page offers it (approve hands the film back to the director, free).
  const composeFailed =
    view.project.status === 'awaiting_user' &&
    view.project.settings?.awaitingReason === 'compose_failed'
  const [retrying, setRetrying] = useState(false)
  const retryCompose = async () => {
    const epoch = auth.snapshot().epoch
    setRetrying(true)
    try {
      await studioApi.approve(auth, view.project.id)
      if (!current(epoch)) return
      toast('已让导演助手重新合成成片，免费', 'success')
      props.onReload?.()
    } catch (err) {
      if (current(epoch)) toast(studioErrorText(err), 'error')
    } finally {
      if (current(epoch)) setRetrying(false)
    }
  }
  // Once the film goes back to the director (e.g. new music), earlier answers are stale.
  useEffect(() => {
    if (!canRecompose) {
      setReused({})
      setAsked({})
    }
  }, [canRecompose])

  const film = filmFor(films, key, reused[key], asked[key])
  const composing = composingFilm(branchView, key)
  // A completed render invalidated by a concurrent edit isn't a failed job,
  // but it must end the wait instead of polling for a take we'll never adopt.
  const after = asked[key]
  const archived = !composing && after !== undefined && branchView.takes.some(t =>
    t.ownerKind === 'final' && t.version > after && t.final?.detached && filmKey(t) === key &&
    (!film || t.version > film.version))
  // A re-compose that failed (the project stays done) ends the wait and can be asked again (r1 P1).
  const failed = composing ? null : failedFilm(branchView, key, asked[key]) ??
    (asked[key] !== undefined && (branch?.status === 'failed' || branch?.status === 'canceled'))
  const waiting = !film && (composing !== null || (after !== undefined && !failed && !archived))
  // A done project with nothing in flight is not polled; while a re-compose is only queued (its
  // take not created yet) keep the view fresh here, in case no push arrives (r1 P1).
  const { onReload } = props
  useEffect(() => {
    if (!waiting || composing || !onReload) return
    const tick = window.setInterval(() => {
      if (document.visibilityState === 'visible') onReload()
    }, STUDIO_POLL_MS)
    return () => window.clearInterval(tick)
  }, [waiting, composing, onReload])
  const shown = film ?? latest
  const url = useBlobUrl(auth, shown?.blobSha)
  const srtUrl = useBlobUrl(auth, film && subs === 'srt' ? film.final?.srtSha : null)
  const output = branch?.outputData
  const selectedOutput = output && shown?.blobSha && output.takeId === shown.id && output.blobSha === shown.blobSha
    ? output : null
  const shownRevision = shown?.final?.revisionId ?? selectedOutput?.revisionId
  const changed = branch?.stale || Boolean(scope.revisionId && shown && shownRevision !== scope.revisionId)
  const qa = shown?.qa ?? shown?.final?.qa ?? asObject(selectedOutput?.qa)
  const review = matchingReview(shown, shown?.final?.finalAvReview ?? selectedOutput?.finalAvReview)
  const askReview = props.reviewEnabled === false ? undefined : props.onAskReview
  const available = QA_ITEMS.filter(([k]) => {
    const value = qa?.[k]
    if (k === 'moderation') return typeof value === 'boolean' || ['pass', 'review', 'fail'].includes(String(value))
    return (typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')) && Number.isFinite(Number(value))
  })
  const unchecked = QA_ITEMS.filter(row => !available.includes(row)).map(([, label]) => label)
  const totalSec = useMemo(() => {
    if (typeof qa?.durationSec === 'number' && qa.durationSec > 0) return qa.durationSec
    if (shown?.durationMs && shown.durationMs > 0) return shown.durationMs / 1000
    if (cards.length > 0) return cards.reduce((s, c) => s + c.seconds, 0)
    if (branch && timeline?.composeNodeId !== branch.id) return 0
    const tlClips = timeline?.clips ?? []
    if (tlClips.length > 0) {
      return tlClips.reduce((sum, c) => {
        const span = c.outSec > c.inSec ? c.outSec - c.inSec : c.durationSec
        return sum + Math.max(0, Number(span) || 0)
      }, 0)
    }
    const wfNodes = view.workflow?.nodes ?? []
    if (wfNodes.length > 0) {
      let mediaSec = 0
      for (const n of wfNodes) {
        if (n.kind !== 'gen_video' && n.kind !== 'compose_cut') continue
        const take = n.activeTakeId ? view.takes.find((t) => t.id === n.activeTakeId) : undefined
        if (take?.durationMs && take.durationMs > 0) {
          mediaSec += take.durationMs / 1000
        } else if (typeof n.config?.durationSec === 'number' && n.config.durationSec > 0) {
          mediaSec += n.config.durationSec
        }
      }
      if (mediaSec > 0) return mediaSec
    }
    return 0
  }, [cards, shown, view.workflow, view.takes, branch, timeline, qa])
  const credits = shown?.final?.credits ?? []
  const creditsUrl = useMemo(() => {
    if (!credits.length || typeof URL.createObjectURL !== 'function') return null
    return URL.createObjectURL(
      new Blob([creditsText(view.project.title, credits)], { type: 'text/plain;charset=utf-8' }),
    )
  }, [credits, view.project.title])
  useEffect(
    () => () => {
      if (creditsUrl) URL.revokeObjectURL(creditsUrl)
    },
    [creditsUrl],
  )
  const base = `${view.project.title || 'studio'}-v${film?.version ?? 0}-${key}`

  const exportFormat = async () => {
    if (busy) return
    const epoch = auth.snapshot().epoch
    setBusy(true)
    if (readyForFirst && props.onRecomposeWorkflow) {
      try {
        await props.onRecomposeWorkflow({ resolution: res, subtitles: subs, ...scope })
        if (!current(epoch)) return
        toast('已提交合成，离开页面仍会在后台继续', 'success')
        props.onReload?.()
      } catch (err) {
        if (current(epoch)) toast(studioErrorText(err), 'error')
      } finally {
        if (current(epoch)) setBusy(false)
      }
      return
    }
    // After every attempt so far, failed ones included (code r2 P1): only a newer attempt can
    // end this wait, never the failure of an earlier one.
    const at = branchView.takes
      .filter((t) => t.ownerKind === 'final')
      .reduce((m, t) => Math.max(m, t.version), 0)
    try {
      const out = await studioApi.requestExport(auth, view.project.id, {
        resolution: res,
        subtitles: subs,
        ...scope,
      })
      if (!current(epoch)) return
      if ('reused' in out)
        setReused((m) => ({ ...m, [key]: { takeId: out.takeId, latestId: latest?.id ?? null } }))
      else {
        setAsked((m) => ({ ...m, [key]: at }))
        toast('正在按这个规格重新合成，免费', 'success')
      }
      props.onReload?.()
    } catch (err) {
      if (current(epoch)) toast(studioErrorText(err), 'error')
    } finally {
      if (current(epoch)) setBusy(false)
    }
  }

  return (
    <div className="st-final">
      <section className="st-final-main st-stage">
        {composeFailed ? (
          <div
            role="alert"
            className="st-row"
            style={{ gap: 10, flexWrap: 'wrap', marginBottom: 10 }}
            data-testid="compose-failed"
          >
            <span className="st-chip st-chip-dark">
              <CircleAlert />
              成片没有合成成功，没有扣费
            </span>
            <button
              type="button"
              className="st-btn st-btn-sm st-glass"
              disabled={retrying}
              onClick={() => void retryCompose()}
            >
              <RefreshCw size={14} />
              {retrying ? '正在交给导演…' : '重新合成'}
            </button>
          </div>
        ) : null}
        <div className="st-row" style={{ gap: 10, flexWrap: 'wrap' }}>
          <b className="st-review-title">成片{shown ? ` v${shown.version}` : ''}</b>
          <span className="st-chip st-chip-dark tnum">
            {variantOf(shown).resolution === 'vertical' ? '9:16' : view.project.aspect} · {view.project.fps}fps · {totalSec.toFixed(1)}s
          </span>
          {qa && qa.passed === true ? (
            <span className="st-chip st-chip-dark st-chip-ok">
              <Check />
              文件检查通过
            </span>
          ) : qa?.passed === false ? (
            <span className="st-chip st-chip-dark st-chip-warn">文件检查发现异常</span>
          ) : null}
          {shown && changed && <span className="st-chip st-chip-dark">有修改未导出</span>}
        </div>
        <div className="st-final-stage">
          {shown && url ? (
            <video
              ref={player}
              className="st-final-video"
              src={url}
              controls
              playsInline
              preload="metadata"
              aria-label="成片"
            >
              <track kind="captions" />
            </video>
          ) : (
            <div className="st-final-empty">
              <Clapperboard size={28} />
              <div className="st-h3" style={{ color: 'var(--st-stage-fg)' }}>
                还没有成片
              </div>
              <div
                className="st-cap"
                style={{ color: 'var(--st-stage-muted)', maxWidth: 420, textAlign: 'center' }}
              >
                {isWorkflowProject
                  ? '在工作流画布中完成画面与音频节点后，运行「多轨合成导出」节点或在「时间轴精剪」里合成最终成片。'
                  : '所有镜头通过、配音和配乐就绪后，导演助手会在云端剪辑引擎里剪成成片，并做一次成片质量评估。'}
              </div>
              <button
                type="button"
                className="st-btn st-btn-sm st-glass"
                onClick={props.onOpenBoard}
              >
                {isWorkflowProject ? '返回工作流画布' : '看镜头进度'}
              </button>
            </div>
          )}
        </div>
        {cards.length ? (
          <div className="st-final-strip" aria-label="镜头">
            {cards.map((c) => (
              <MediaThumb
                key={c.shot.id}
                auth={auth}
                take={c.shown}
                style={{ flex: c.seconds, height: 46, borderRadius: 0 }}
              >
                <span className="st-vclip-nm">#{c.shot.ordinal + 1}</span>
              </MediaThumb>
            ))}
          </div>
        ) : null}
      </section>

      <aside className="st-panel st-final-side" aria-label="成片信息">
        <div className="st-final-side-body">
          {props.chooser}
          <div>
            <div className="st-label" style={{ marginBottom: 8 }}>
              成片检查
            </div>
            {shown ? (
              <ReviewCoverage
                review={review}
                qa={qa}
                onSeek={url ? sec => {
                  if (!player.current) return
                  player.current.currentTime = sec
                  player.current.focus()
                } : undefined}
                onAsk={askReview && branch && selectedOutput ? focus => askReview(
                  branch.id,
                  `请只审查当前合成节点 ${branch.id} 的成片版本 ${shown.id}。版本如已变化，请先提醒我。${focus ? `重点复核修改和邻接切点：${focus}。` : ''}请报告实际看到和听到的范围、问题时间码和修改建议，不修改画布、不重拍。`,
                ) : undefined}
              />
            ) : <div className="st-cap">成片合成后显示。</div>}
            {qa && available.length > 0 && (
              <ul className="st-final-qa">
                {available.map(([k, label, fmt, passes]) => (
                  <li key={k} className={`st-row${passes(qa[k]) ? '' : ' st-qa-fail'}`}>
                    <span
                      className={`st-chip ${passes(qa[k]) ? 'st-chip-ok' : 'st-chip-warn'} st-qa-tick`}
                      role="img"
                      aria-label={passes(qa[k]) ? '通过' : '未达标'}
                    >
                      {passes(qa[k]) ? <Check /> : <CircleAlert />}
                    </span>
                    <span style={{ flex: 1 }}>{label}</span>
                    <b className="tnum">{fmt(qa[k])}</b>
                  </li>
                ))}
              </ul>
            )}
            {shown && unchecked.length > 0 && (
              <details className="st-cap mt-1">
                <summary className="cursor-pointer">未检查项目（{unchecked.length}）</summary>
                <div>{unchecked.join('、')}</div>
              </details>
            )}
          </div>
          <div>
            <div className="st-label" style={{ marginBottom: 8 }}>
              导出
            </div>
            <fieldset className="st-seg st-seg-full" aria-label="分辨率">
              {RESOLUTIONS.map(([v, l]) => (
                <button
                  key={v}
                  type="button"
                  aria-pressed={res === v}
                  onClick={() => setRes(v)}
                  disabled={!latest && !readyForFirst}
                >
                  {l}
                </button>
              ))}
            </fieldset>
            <fieldset className="st-seg st-seg-full" aria-label="字幕" style={{ marginTop: 8 }}>
              {SUBTITLE_MODES.map(([v, l]) => (
                <button
                  key={v}
                  type="button"
                  aria-pressed={subs === v}
                  onClick={() => setSubs(v)}
                  disabled={!latest && !readyForFirst}
                >
                  {l}
                </button>
              ))}
            </fieldset>
            {film && url && shown === film ? (
              <a
                className="st-btn st-btn-primary st-btn-lg st-final-dl"
                href={url}
                download={`${base}.mp4`}
                data-testid="final-download"
              >
                <Download />
                下载 mp4
              </a>
            ) : (latest || readyForFirst) && canRecompose && !film && !waiting ? (
              <button
                type="button"
                className="st-btn st-btn-primary st-btn-lg st-final-dl"
                onClick={() => void exportFormat()}
                disabled={busy || branchRunning}
                data-testid="final-export"
              >
                <RefreshCw />
                {busy ? '正在提交…' : branchRunning ? '正在合成…' : '按这个规格合成（免费）'}
              </button>
            ) : (
              <button
                type="button"
                className="st-btn st-btn-primary st-btn-lg st-final-dl"
                disabled
              >
                {waiting ? <RefreshCw className="st-spin" /> : <Download />}
                {waiting ? '正在按这个规格合成…' : '下载 mp4'}
              </button>
            )}
            {film && changed && canRecompose && (
              <button
                type="button"
                className="st-btn st-btn-lg st-final-dl"
                disabled={busy || branchRunning}
                onClick={() => void exportFormat()}
              >
                <RefreshCw />
                {branchRunning ? '正在合成…' : '按当前剪辑重新合成'}
              </button>
            )}
            {film && subs === 'srt' && film.final?.srtSha ? (
              srtUrl ? (
                <a
                  className="st-btn st-btn-lg st-final-dl"
                  style={{ marginTop: 6 }}
                  href={srtUrl}
                  download={`${base}.srt`}
                  data-testid="final-srt"
                >
                  <Download />
                  下载 .srt 字幕
                </a>
              ) : null
            ) : null}
            {/* User 2026-10-23 22:13: re-composing for another export format is free. */}
            <div className="st-cap" style={{ marginTop: 6 }} data-testid="export-free-note">
              切换规格（分辨率、竖屏、字幕方式）会重新合成一次，免费，不收任何费用。
            </div>
            <div className="st-cap" style={{ marginTop: 4 }} data-testid="export-format-note">
              {archived
                ? '合成期间剪辑有更新，已保留原版本。可按当前剪辑重新合成。'
                : film
                ? '下载已合成的版本。'
                : failed && canRecompose
                  ? '上次按这个规格合成没有成功，可以再试一次（免费）。'
                  : waiting
                    ? '正在按这个规格重新合成（免费），好了会自动出现在这里。'
                    : !latest
                      ? '成片合成后可导出。'
                      : canRecompose
                        ? '这个规格还没合成过：点上方按钮免费重新合成一次。'
                        : '成片完成后可按其他规格重新合成（免费）。'}
            </div>
          </div>
          {shown?.final?.finish &&
            (shown.final.finish.intro ||
              shown.final.finish.score ||
              shown.final.finish.adjusted > 0) && (
              <div className="st-cap">
                {[
                  shown.final.finish.intro ? '动态片头' : null,
                  shown.final.finish.score ? '本地配乐' : null,
                  shown.final.finish.adjusted
                    ? `旁白自动适配 ${shown.final.finish.adjusted} 句`
                    : null,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </div>
            )}
          <div data-testid="final-credits">
            <div className="st-label" style={{ marginBottom: 8 }}>
              署名
            </div>
            {!shown ? (
              <div className="st-cap">成片合成后显示。</div>
            ) : credits.length === 0 ? (
              <div className="st-cap">这支片没有需要署名的素材。</div>
            ) : (
              <>
                <ul className="st-final-credits">
                  {credits.map((c) => (
                    <li key={`${c.kind}:${c.title}:${c.attributionText}`}>
                      <div className="st-row" style={{ gap: 6, flexWrap: 'wrap' }}>
                        <b>音乐 · {c.title || '（无标题）'}</b>
                        {c.license ? <span className="st-chip">{c.license}</span> : null}
                        <span className="st-chip st-chip-warn">必须署名</span>
                      </div>
                      <div className="st-cap" style={{ whiteSpace: 'pre-wrap', marginTop: 4 }}>
                        {c.attributionText}
                      </div>
                    </li>
                  ))}
                </ul>
                {creditsUrl ? (
                  <a
                    className="st-btn st-btn-sm"
                    style={{ marginTop: 8 }}
                    href={creditsUrl}
                    download={`${view.project.title || 'studio'}-credits.txt`}
                    data-testid="final-credits-txt"
                  >
                    <Download />
                    下载 credits.txt
                  </a>
                ) : null}
                <div className="st-cap" style={{ marginTop: 6 }}>
                  发布这支片时，请把以上署名原样附上（CC BY
                  协议要求）。写进片尾字幕会在后续版本支持。
                </div>
              </>
            )}
          </div>
          <FinalCostsSection
            costs={costs}
            otherCost={otherCost}
            spentCredits={view.project.spentCredits}
          />
        </div>
      </aside>
    </div>
  )
}

function FinalCostsSection({
  costs,
  otherCost,
  spentCredits,
}: {
  costs: Array<{ label: string; count: number; credits: number }>
  otherCost: number
  spentCredits: string | number
}) {
  const spent = Number(spentCredits) || 0
  const total = costs.reduce((sum, r) => sum + r.credits, 0) + Math.max(0, otherCost)
  const denom = Math.max(spent, total, 1)

  return (
    <div>
      <div className="st-label" style={{ marginBottom: 8 }}>
        本项目费用
      </div>
      {costs.length === 0 && !(otherCost > 0) ? (
        <div className="st-cap">还没有产生费用。</div>
      ) : (
        <>
          <div className="st-cost-bar" aria-hidden="true" style={{ background: 'var(--hover)' }}>
            {costs.map((r, i) => {
              const pct = Math.min(100, (r.credits / denom) * 100)
              return (
                <i
                  key={r.label}
                  style={{
                    width: `${pct}%`,
                    minWidth: r.credits > 0 ? 3 : 0,
                    flex: 'none',
                    opacity: Math.max(0.4, 1 - i * 0.12),
                  }}
                />
              )
            })}
            {otherCost > 0 && (
              <i
                key="__other"
                style={{
                  width: `${Math.min(100, (otherCost / denom) * 100)}%`,
                  minWidth: 3,
                  flex: 'none',
                  opacity: 0.45,
                }}
              />
            )}
          </div>
          <dl className="st-cost">
            {costs.map((r) => (
              <div key={r.label} className="st-row">
                <dt>
                  {r.label} × {r.count}
                </dt>
                <dd className="tnum">{formatCredits(r.credits)}</dd>
              </div>
            ))}
            {otherCost > 0 && (
              <div className="st-row">
                <dt>导演及其他用量</dt>
                <dd className="tnum">{formatCredits(otherCost)}</dd>
              </div>
            )}
            <div className="st-row st-cost-total">
              <dt>合计</dt>
              <dd className="tnum">已用 {formatCredits(spentCredits)} 积分</dd>
            </div>
          </dl>
        </>
      )}
      {/* User 2026-10-23 21:42: compose is the director agent's job and is billed only by
          what the agent uses; there is no fixed per-compose fee to show here. */}
      <div className="st-cap st-cost-note" data-testid="compose-fee-note">
        成片合成由导演助手完成，按导演助手实际用量计费，不另收固定费用。
      </div>
    </div>
  )
}
