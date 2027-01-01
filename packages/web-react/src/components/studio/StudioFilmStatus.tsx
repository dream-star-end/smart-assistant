import { useEffect, useMemo, useRef, useState } from 'react'
import { useBlobUrl } from '../../hooks/useBlobUrl'
import type { filmState } from '../../lib/studio/filmState'
import {
  formatCredits,
  formatDuration,
  workflowFailureText,
  workflowNodePercent,
  workflowResultUncertain,
} from '../../lib/studio/format'
import { takeMediaKind } from '../../lib/studio/model'
import type { StudioProjectView, StudioStatus, StudioTake } from '../../lib/studio/types'
import { isActiveNode } from '../../lib/studio/workflowProposal'
import { WORKFLOW_NODE_SPECS, type WorkflowNode } from '../../lib/studio/workflowTypes'
import type { AuthSession } from '../../lib/types'
import { userFacingError } from '../../lib/userErrorView'
import { Button } from '../ui/Button'
import { Modal } from '../ui/Modal'
import { Progress } from '../ui/Progress'

const STAGE_NAME: Record<StudioStatus, string> = {
  draft: '尚未导出',
  planning: '导演正在写分镜',
  running: '制作中',
  composing: '正在合成',
  awaiting_user: '等你确认',
  done: '已有成片',
  canceled: '已取消',
  failed: '制作遇到问题',
  paused: '已暂停',
}

type Step = {
  id: string
  label: string
  status: WorkflowNode['status']
  node?: WorkflowNode
  take?: StudioTake
}

function productionSteps(view: StudioProjectView) {
  const takes = new Map(view.takes.map((t) => [t.id, t]))
  const pending = new Map<string, StudioTake>()
  for (const t of view.takes) {
    if (t.status !== 'running' && t.status !== 'queued') continue
    const prior = pending.get(t.ownerId)
    if (!prior || prior.version < t.version) pending.set(t.ownerId, t)
  }
  const steps: Step[] = []
  const linked = new Set<string>()
  for (const node of view.workflow?.nodes ?? []) {
    if (WORKFLOW_NODE_SPECS[node.kind]?.category === 'source' && node.status !== 'failed') continue
    // A retry keeps its previous activeTakeId. Never bill or preview that output
    // as the current attempt, nor an input passed through by QA / captions.
    const selected = node.activeTakeId ? takes.get(node.activeTakeId) : undefined
    const take = isActiveNode(node)
      ? pending.get(node.id)
      : node.status === 'succeeded' &&
          !node.stale &&
          selected?.status === 'succeeded' &&
          !selected.final?.detached &&
          (selected.ownerId === node.id || selected.ownerId === node.config.shotId)
        ? selected
        : undefined
    if (node.activeTakeId) linked.add(node.activeTakeId)
    if (take) linked.add(take.id)
    steps.push({ id: node.id, label: node.label, status: node.status, node, take })
  }
  // Storyboard projects can have shots and narration without matching DAG nodes.
  const add = (id: string | null, owner: string, label: string, currentOnly = false) => {
    const take = (currentOnly ? undefined : pending.get(owner)) ?? (id ? takes.get(id) : undefined)
    if (!take || linked.has(take.id) || take.ownerId !== owner || take.final?.detached) return
    linked.add(take.id)
    steps.push({ id: take.id, label, status: take.status, take })
  }
  for (const shot of view.shots) {
    add(shot.activeTakeId, shot.id, `镜头 ${shot.ordinal + 1}`)
    if (typeof shot.spec.frameTakeId === 'string')
      add(shot.spec.frameTakeId, shot.id, `首帧 ${shot.ordinal + 1}`, true)
  }
  for (const line of view.lines) add(line.activeTakeId, line.id, `配音 ${line.ordinal + 1}`)
  return steps
}

function statusText(step: Step) {
  const { node, status } = step
  if (status === 'failed') return workflowResultUncertain(node?.lastError) ? '结果待核实' : '失败'
  if (status === 'canceled') return '已取消'
  if (status === 'queued') return '排队中'
  if (status === 'running') {
    const percent = node && workflowNodePercent(node)
    return percent ? `进行中 ${percent}%` : '进行中'
  }
  if (node?.stale) return '待更新'
  return status === 'succeeded' ? '已完成' : '未开始'
}

function elapsed(take: StudioTake, now: number) {
  const active = take.status === 'queued' || take.status === 'running'
  const end = active ? now : Date.parse(take.finishedAt ?? '')
  const duration = end - Date.parse(take.createdAt)
  return Number.isFinite(duration) && duration >= 0
    ? (active ? '已等 ' : '耗时 ') + formatDuration(Math.floor(duration / 1000))
    : ''
}

function TakePreview({
  auth,
  label,
  take,
}: { auth: AuthSession; label: string; take: StudioTake }) {
  const url = useBlobUrl(auth, take.blobSha)
  const [failed, setFailed] = useState(false)
  const kind = takeMediaKind(take)
  const className = 'mt-2 w-full max-h-[40dvh] rounded-lg bg-sidebar object-contain'
  if (!url) return <output className="text-meta text-muted">正在加载预览…</output>
  if (failed)
    return (
      <Button size="sm" variant="ghost" onClick={() => setFailed(false)}>
        加载失败，重试预览
      </Button>
    )
  const media = { src: url, className, onError: () => setFailed(true) }
  if (kind === 'image') return <img {...media} alt={label} />
  if (kind === 'audio') return <audio {...media} aria-label={label} controls preload="metadata" />
  return (
    <video {...media} aria-label={label} controls playsInline preload="metadata">
      <track kind="captions" />
    </video>
  )
}

function StepList({ auth, steps }: { auth: AuthSession; steps: Step[] }) {
  const [expanded, setExpanded] = useState<string>()
  const [now, setNow] = useState(Date.now)
  const hasActiveTake = steps.some(
    (s) => s.take && (s.status === 'running' || s.status === 'queued'),
  )
  useEffect(() => {
    if (!hasActiveTake) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [hasActiveTake])
  return (
    <ul className="divide-y divide-border text-body">
      {steps.map((step) => {
        const { id, label, node, take } = step
        const detail =
          node && isActiveNode(node)
            ? userFacingError(node.progressLabel, '')
            : node?.status === 'failed'
              ? workflowFailureText(node.lastError)
              : ''
        const timing = take && elapsed(take, now)
        const preview = take?.status === 'succeeded' && !!take.blobSha
        const previewKey = `${id}:${take?.id}`
        const open = expanded === previewKey
        return (
          <li key={id} className="py-2">
            <div className="flex min-w-0 items-center gap-2">
              <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                <div className="font-medium">{label}</div>
                <div className="flex flex-wrap gap-x-2 text-meta tabular-nums text-muted">
                  <span className={step.status === 'failed' ? 'text-danger' : undefined}>
                    {statusText(step)}
                  </span>
                  {timing && <span>{timing}</span>}
                  {take?.status === 'succeeded' && Number(take.costCredits) > 0 && (
                    <span>{formatCredits(take.costCredits)} 积分</span>
                  )}
                </div>
                {detail && <p className="text-meta text-muted">{detail}</p>}
              </div>
              {preview && (
                <Button
                  size="sm"
                  variant="subtle"
                  aria-expanded={open}
                  aria-label={`${open ? '收起' : '预览'} ${label} v${take.version}`}
                  className="shrink-0 max-sm:min-h-11"
                  onClick={() => setExpanded(open ? undefined : previewKey)}
                >
                  {open ? '收起' : '预览'} v{take.version}
                </Button>
              )}
            </div>
            {open && preview && <TakePreview key={take.id} auth={auth} label={label} take={take} />}
          </li>
        )
      })}
    </ul>
  )
}

export function StudioFilmStatus({
  auth,
  view,
  state,
  failure,
  showExport,
  onSettings,
  onExport,
  onDiagnose,
  onAsk,
}: {
  auth: AuthSession
  view: StudioProjectView
  state: ReturnType<typeof filmState>
  failure?: WorkflowNode
  showExport: boolean
  onSettings: () => void
  onExport: () => void
  onDiagnose: () => void
  onAsk: () => void
}) {
  const { project } = view
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const steps = useMemo(() => productionSteps(view), [view])
  const graphSteps = steps.filter((s) => s.node)
  // A partial set of legacy takes is not a denominator. Use the storyboard
  // shot count when there are no workflow steps.
  const total = graphSteps.length || state.shotCount
  const done = graphSteps.length
    ? graphSteps.filter((s) => s.status === 'succeeded' && !s.node?.stale).length
    : state.readyCount
  const running = steps.filter((s) => s.status === 'running')
  const queued = steps.filter((s) => s.status === 'queued').length
  const preview = steps.some((s) => s.take?.status === 'succeeded' && s.take.blobSha)
  const estimate = project.settings?.estimateCredits
  const composeFailed =
    project.settings?.awaitingReason === 'compose_failed' && project.status === 'awaiting_user'
  const [label, action] = state.plan
    ? (['看分镜与预估', onSettings] as const)
    : composeFailed
      ? (['查看合成与重试', onExport] as const)
      : state.failed && state.status === 'failed'
        ? (['请导演排查', onDiagnose] as const)
        : state.needsAction
          ? (['查看与处理', onSettings] as const)
          : showExport && state.hasFilm
            ? (['查看与导出', onExport] as const)
            : showExport && state.status !== 'canceled'
              ? (['告诉导演', onAsk] as const)
              : ([null, null] as const)
  const cost = (
    <>
      <span>项目已用 {formatCredits(project.spentCredits)} 积分</span>
      {Number(project.reservedCredits) > 0 && (
        <span>预留 {formatCredits(project.reservedCredits)} 积分</span>
      )}
    </>
  )
  const showSteps = !state.plan && steps.length > 0
  return (
    <div className="flex shrink-0 items-center gap-2 border-b border-border bg-surface px-4 py-2 text-meta max-sm:order-last max-sm:border-t max-sm:border-b-0 max-sm:px-3 max-sm:pb-[max(8px,env(safe-area-inset-bottom,0px))]">
      <div
        aria-live="polite"
        className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1 text-muted tabular-nums"
      >
        <strong className={state.needsAction ? 'text-warning' : 'text-fg'}>
          {state.plan ? '分镜待确认' : STAGE_NAME[state.status]}
        </strong>
        {state.shotCount > 0 && (state.plan || graphSteps.length > 0) && (
          <span className={!state.plan ? 'max-sm:hidden' : undefined}>
            {state.plan
              ? `${state.shotCount} 镜`
              : `已完成 ${state.readyCount}/${state.shotCount} 镜`}
          </span>
        )}
        {state.plan && typeof estimate === 'string' && (
          <span>预估 {formatCredits(estimate)} 积分</span>
        )}
        {!state.plan && total > 0 && (
          <div className="inline-flex min-w-0 items-center gap-2">
            <Progress
              size="sm"
              tone="neutral"
              value={(done / total) * 100}
              aria-label={graphSteps.length ? '已完成制作步骤' : '已完成镜头'}
              aria-valuenow={done}
              aria-valuemax={total}
              className="w-16 max-sm:w-10"
            />
            <span className="shrink-0 whitespace-nowrap">
              {graphSteps.length ? `${done}/${total} 步` : `已完成 ${done}/${total} 镜`}
            </span>
          </div>
        )}
        {running.length > 0 && (
          <span className="max-w-[26ch] truncate max-sm:hidden">
            {running.length === 1
              ? `${running[0].label} · ${statusText(running[0])}`
              : `${running.length} 项进行中`}
          </span>
        )}
        {queued > 0 && <span className="max-sm:hidden">{queued} 项排队</span>}
        {!state.plan && (
          <span className={`flex flex-wrap gap-x-3 ${showSteps ? 'max-sm:hidden' : ''}`}>
            {cost}
          </span>
        )}
        {state.failed > 0 && (
          <details className="min-w-0 max-w-full">
            <summary className="cursor-pointer truncate text-danger">
              {workflowResultUncertain(failure?.lastError)
                ? '结果待核实'
                : `${state.failed} 项失败`}
              {failure?.label ? ` · ${failure.label}` : ''}
            </summary>
            <p className="mt-1 max-h-20 overflow-auto break-words">
              {workflowFailureText(failure?.lastError)}
            </p>
          </details>
        )}
        {state.hasFilm && (state.status !== 'done' || state.stale) && (
          <span>旧版可播{state.stale ? ' · 有修改未导出' : ''}</span>
        )}
      </div>
      {showSteps && (
        <Button
          ref={trigger}
          size="sm"
          variant="ghost"
          className="shrink-0 px-2 text-meta max-sm:min-h-11"
          aria-haspopup="dialog"
          onClick={() => setOpen(true)}
        >
          {preview ? '进度与预览' : '查看进度'}
        </Button>
      )}
      {action && (
        <Button
          size="sm"
          variant="accent"
          className="shrink-0 text-meta max-sm:min-h-11"
          onClick={action}
        >
          {label}
        </Button>
      )}
      {open && (
        <Modal
          open
          title="制作进度与预览"
          onOpenChange={setOpen}
          onCloseAutoFocus={(e) => {
            e.preventDefault()
            trigger.current?.focus({ preventScroll: true })
          }}
          description={<span className="flex flex-wrap gap-x-3 tabular-nums">{cost}</span>}
        >
          <p className="text-meta text-muted">
            耗时包含生成记录创建后的等待时间。预览不会重新生成。
          </p>
          <StepList auth={auth} steps={steps} />
        </Modal>
      )}
    </div>
  )
}
