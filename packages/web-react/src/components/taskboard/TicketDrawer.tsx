import { drawerStatusTone, DrawerBar, TicketFourStepBar, TicketMarkdown } from './TicketDrawerParts'
import { Bot, ChevronDown, ExternalLink, Pencil, Play, RotateCcw, Send, Square, UserCheck, Wrench } from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useUnsavedChangesGuard } from '../../hooks/useUnsavedChangesGuard'
import { AuthEpochStaleError } from '../../lib/api'
import { useDeveloperMode } from '../../lib/developerMode'
import {
  type BoardAgent,
  type PipelineStage,
  TICKET_PRIORITIES,
  TICKET_PRIORITY_TONE,
  type Ticket,
  type TicketComment,
  type TicketPriority,
  type TicketRun,
  type TimelineItem,
  assigneeLabel,
  boardErrorCode,
  isVersionConflict,
  mergeTimelineSources,
  resolveOriginSessionId,
  sortTimelineAsc,
  taskboardApi,
  taskboardErrorMessage,
} from '../../lib/taskboard'
import type { AuthSession } from '../../lib/types'
import { Badge, Button, Field, Input, ListSkeleton, Select, Sheet, Tooltip, useConfirm, useToast } from "../ui";
import { LOCAL_COMMENT_ID_PREFIX, TicketTimeline } from './TicketTimeline'
import { type FourColumnId, humanizePriority, humanizeTicketStatus, isHighPriority } from './fourColumnModel'
import { blockedReasonText } from './runNotices'
import { useTimelineHistory } from './timelineHistory'

// Share reads from background, initial and post-write reconciliation. A slow
// response may be shared, but its owner/version is checked before it is applied.
function joinRead<T>(
  pending: Map<string, Promise<T>>,
  key: string,
  load: () => Promise<T>,
): Promise<T> {
  const active = pending.get(key)
  if (active) return active
  const next = load().finally(() => pending.delete(key))
  pending.set(key, next)
  return next
}

function mergeExecution(items: TimelineItem[], execution: TicketRun | null): TimelineItem[] {
  if (!execution) return items
  const active =
    execution.status === 'running' || execution.status === 'queued' || execution.settling === true
  let found = false
  const merged = items.map((item) => {
    if (item.kind !== 'run' || item.run.id !== execution.id) return item
    found = true
    const terminal = item.run.status !== 'running' && item.run.status !== 'queued'
    const actualModels = [
      ...new Set([...(item.run.actualModels ?? []), ...(execution.actualModels ?? [])]),
    ]
    if (terminal) return { ...item, run: { ...item.run, actualModels } }
    if (!active) return item // Full terminal output comes only from the timeline.
    const preview =
      (execution.preview?.lastActivityAt ?? 0) < (item.run.preview?.lastActivityAt ?? 0)
        ? item.run.preview
        : execution.preview
    return { ...item, run: { ...item.run, ...execution, actualModels, preview } }
  })
  if (!found) merged.push({ kind: 'run', createdAt: execution.createdAt, run: execution })
  return sortTimelineAsc(merged)
}

function isRunLiveStatus(status: TicketRun['status']): boolean {
  return status === 'running' || status === 'queued'
}

function isKnownTerminalRun(
  previous: TicketRun | null,
  timeline: readonly TimelineItem[],
  next: TicketRun,
): boolean {
  if (previous && previous.id === next.id && !isRunLiveStatus(previous.status)) return true
  return timeline.some(
    (item) => item.kind === 'run' && item.run.id === next.id && !isRunLiveStatus(item.run.status),
  )
}

async function loadTimelineWithFallback(
  auth: AuthSession,
  requested: string,
  runs: TicketRun[],
  readTimeline: (id: string) => Promise<TimelineItem[]>,
): Promise<TimelineItem[] | null> {
  try {
    return await readTimeline(requested)
  } catch (e) {
    if (e instanceof AuthEpochStaleError) return null
    const [comments, activities] = await Promise.all([
      taskboardApi.listComments(auth, requested).catch(() => [] as TicketComment[]),
      taskboardApi.listActivity(auth, requested).catch(() => []),
    ])
    return mergeTimelineSources({ activities, runs, comments })
  }
}

function findNewestTimelineRun(items: readonly TimelineItem[]): TicketRun | undefined {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const it = items[i]
    if (it.kind === 'run') return it.run
  }
  return undefined
}

function TicketDrawerEditForm({
  current, draftTitle, setDraftTitle, draftBody, setDraftBody, draftPriority, setDraftPriority,
  draftAssignee, setDraftAssignee, assigneeOptions, developerMode, editVersion, saving,
  onSave, onCancel,
}: {
  current: Ticket; draftTitle: string; setDraftTitle: (v: string) => void;
  draftBody: string; setDraftBody: (v: string) => void;
  draftPriority: TicketPriority; setDraftPriority: (v: TicketPriority) => void;
  draftAssignee: string; setDraftAssignee: (v: string) => void;
  assigneeOptions: Array<{ value: string; label: string }>; developerMode: boolean;
  editVersion: number | null; saving: boolean; onSave: () => void; onCancel: () => void;
}) {
  return (
    <div className="flex flex-col gap-3" data-testid="ticket-drawer-edit-form">
      <Field label="任务名称" required>
        <Input aria-label="任务名称" value={draftTitle} onChange={(e) => setDraftTitle(e.target.value)} />
      </Field>
      <Field label="补充说明" hint="支持 Markdown：背景、验收标准、注意事项">
        <textarea
          aria-label="任务说明"
          placeholder="补充具体要求、验收标准或参考资料"
          className="oc-field-control min-h-28 w-full rounded-lg border border-border-control/30 px-3.5 py-2.5 text-base leading-relaxed text-fg outline-none placeholder:text-fg/40 placeholder:text-sm focus:border-accent focus-visible:ring-2 focus-visible:ring-ring/20 md:text-sm"
          value={draftBody}
          onChange={(e) => setDraftBody(e.target.value)}
        />
      </Field>
      <div className="grid grid-cols-2 gap-2.5">
        <Field label="优先级">
          <Select
            aria-label="优先级"
            inputSize="sm"
            value={draftPriority}
            onValueChange={(v) => setDraftPriority(v as TicketPriority)}
            options={TICKET_PRIORITIES.map((p) => ({
              value: p,
              label: developerMode ? `${humanizePriority(p)} (${p})` : humanizePriority(p),
            }))}
          />
        </Field>
        <Field label="执行助手">
          <Select aria-label="执行者" inputSize="sm" value={draftAssignee} onValueChange={setDraftAssignee} options={assigneeOptions} />
        </Field>
      </div>
      {editVersion !== null && editVersion !== current.version && (
        <output className="oc-callout oc-callout-warning block rounded-lg px-3 py-2 text-caption text-warning">
          任务已被更新，当前草稿已保留。保存时会检查冲突；可放弃修改后重新编辑最新内容。
        </output>
      )}
      <div className="flex flex-wrap gap-1.5 pt-1">
        <Button type="button" size="sm" variant="primary" loading={saving} data-testid="ticket-drawer-save" onClick={onSave}>
          保存
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
          放弃修改
        </Button>
      </div>
    </div>
  )
}

function TicketNeedsSetupNotice({
  currentStage,
  executionSetupReason,
  onConfigureStage,
}: {
  currentStage: PipelineStage | null
  executionSetupReason: 'stage_agent_unavailable' | 'stage_model_unavailable' | null
  onConfigureStage?: () => void
}) {
  const message = !currentStage?.agentId
    ? `当前阶段「${currentStage?.name ?? 'AI 执行'}」尚未配置执行助手，无法自动运行。${
        onConfigureStage
          ? '请点击下方按钮前往选择已安装的可用助手。'
          : '请前往任务看板右上角「··· → 高级设置 → 执行阶段」为该阶段选择可用助手。'
      }`
    : executionSetupReason === 'stage_model_unavailable'
      ? `当前阶段「${currentStage.name}」指定的模型${currentStage.model ? `「${currentStage.model}」` : ''}当前不可用，无法运行。${
          onConfigureStage
            ? '请点击下方按钮前往更换可用模型或改为跟随助手默认。'
            : '请前往任务看板右上角「··· → 高级设置 → 执行阶段」更换可用模型。'
        }`
      : `当前阶段「${currentStage.name}」绑定的执行助手「${currentStage.agentId}」不可用或未安装，无法运行。${
          onConfigureStage
            ? '请点击下方按钮前往重新选择已安装的可用助手。'
            : '请前往任务看板右上角「··· → 高级设置 → 执行阶段」重新选择可用助手。'
        }`
  return (
    <div
      data-testid="ticket-needs-setup-notice"
      className="oc-callout oc-callout-warning flex flex-col gap-2 rounded-xl px-3.5 py-3 text-body"
    >
      <div className="flex items-start gap-2">
        <Wrench size={14} strokeWidth={1.75} className="mt-0.5 shrink-0 text-warning" aria-hidden />
        <p className="min-w-0 flex-1 text-fg">{message}</p>
      </div>
      {onConfigureStage && (
        <div>
          <Button
            type="button"
            className="min-h-11"
            variant="secondary"
            data-testid="ticket-configure-execution"
            onClick={onConfigureStage}
          >
            配置执行助手
          </Button>
        </div>
      )}
    </div>
  )
}

function TicketDrawerSummary({ current }: { current: Ticket }) {
  const assignee = assigneeLabel(current.assignee)
  return (
    <div className="flex flex-col gap-2.5">
      <h2 className="text-title font-semibold leading-snug tracking-tight text-fg">
        {current.title}
      </h2>
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge tone={drawerStatusTone(current.status)} size="sm">
          {humanizeTicketStatus(current.status)}
        </Badge>
        {isHighPriority(current.priority) && (
          <Badge tone={TICKET_PRIORITY_TONE[current.priority]} size="sm">
            {humanizePriority(current.priority)}
          </Badge>
        )}
      </div>
      {(assignee || current.approvedBy) && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-0.5 text-caption text-muted">
          {assignee && (
            <span className="inline-flex items-center gap-1.5">
              <Bot size={12} strokeWidth={1.75} className="shrink-0 text-faint" aria-hidden />
              <span>{assignee}</span>
            </span>
          )}
          {current.approvedBy && (
            <span className="inline-flex items-center gap-1.5">
              <UserCheck size={12} strokeWidth={1.75} className="shrink-0 text-faint" aria-hidden />
              <span>确认人 {assigneeLabel(current.approvedBy) ?? current.approvedBy}</span>
            </span>
          )}
        </div>
      )}
    </div>
  )
}

function TicketHistoryControls({
  historyStatus,
  onLoadEarlier,
}: {
  historyStatus: ReturnType<typeof useTimelineHistory>[1]
  onLoadEarlier: () => void
}) {
  if (!historyStatus.initialized) return null
  if (!historyStatus.hasMore && historyStatus.supported && !historyStatus.error) return null
  const label = historyStatus.hasGap
    ? '有活动尚未载入'
    : historyStatus.supported
      ? '显示最近记录，可继续查看更早历史'
      : '历史可能尚未完整载入'
  return (
    <div
      className="oc-surface-recessed flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2 text-caption text-muted"
      data-testid="timeline-history-controls"
    >
      <span>{label}</span>
      {historyStatus.hasMore && (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          className="min-h-11"
          data-testid="timeline-load-earlier"
          loading={historyStatus.loading}
          onClick={onLoadEarlier}
        >
          {historyStatus.hasGap ? '加载缺失记录' : '加载更早记录'}
        </Button>
      )}
      {historyStatus.error && <output>{historyStatus.error}</output>}
    </div>
  )
}

function TicketCommentComposer({
  status, comment, commenting, onChange, onSubmit,
}: {
  status: Ticket['status']; comment: string; commenting: boolean;
  onChange: (value: string) => void; onSubmit: () => void;
}) {
  return (
    <div className="oc-composer-dock flex flex-col gap-2 rounded-xl p-2.5" data-testid="ticket-drawer-composer">
      <textarea
        aria-label="评论"
        data-testid="ticket-drawer-comment"
        className="min-h-20 w-full resize-y bg-transparent px-1.5 py-1 text-base leading-relaxed text-fg outline-none placeholder:text-faint md:text-sm"
        placeholder={
          status === 'waiting_human'
            ? '写一条拍板意见…（⌘/Ctrl + Enter 发送）'
            : '补充说明、进展或备注…（⌘/Ctrl + Enter 发送）'
        }
        value={comment}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
            e.preventDefault()
            if (!commenting) onSubmit()
          }
        }}
      />
      <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-2">
        <span className="text-caption text-faint">支持 Markdown · ⌘/Ctrl + Enter 发送</span>
        <Button type="button" size="sm" variant="primary" loading={commenting} data-testid="ticket-drawer-comment-submit" onClick={onSubmit}>
          <Send size={13} />
          发表评论
        </Button>
      </div>
    </div>
  )
}

export function TicketDrawer({
  auth,
  ticket,
  ticketRef,
  open,
  desktop,
  agents,
  stages,
  sessionIds,
  startEditing = false,
  actions,
  onClose,
  onReconcile,
  onTicketUpdated,
  onDetailLoaded,
  onExecutionObserved,
  onOpenSession,
  onConfigureStage,
  onMoveColumn,
}: {
  auth: AuthSession
  ticket: Ticket | null
  ticketRef: string | null
  open: boolean
  desktop: boolean
  agents: BoardAgent[]
  stages: PipelineStage[]
  sessionIds: readonly string[]
  startEditing?: boolean
  actions?: ReactNode
  onClose: () => void
  onReconcile: () => void
  onTicketUpdated: (ticket: Ticket) => void
  /**
   * 详情拉到后回灌给父级(只读,不触发列表 epoch)。深链打开一张不在当前列表里的单时,
   * 父级靠它才能算出状态操作按钮(审计 T-30);`onTicketUpdated` 是写路径,不能拿来做这件事。
   */
  onDetailLoaded?: (ticket: Ticket) => void
  onExecutionObserved?: (ticketId: string, run: TicketRun | null) => void
  onOpenSession?: (sessionId: string) => void
  onConfigureStage?: () => void
  onMoveColumn?: (ticket: Ticket, target: FourColumnId) => void
}) {
  const toast = useToast()
  const [developerMode] = useDeveloperMode()
  const [confirm, confirmEl] = useConfirm()
  const commentDraftsRef = useRef<Map<string, string>>(new Map())
  const [descriptionOpen, setDescriptionOpen] = useState(desktop)
  const [detail, setDetail] = useState<Ticket | null>(null)
  const [stageName, setStageName] = useState<string | null>(null)
  const [detailStage, setDetailStage] = useState<PipelineStage | null>(null)
  const [timeline, setTimeline] = useState<TimelineItem[]>([])
  const [loading, setLoading] = useState(false)
  const [editing, setEditing] = useState(false)
  const [editVersion, setEditVersion] = useState<number | null>(null)
  const [draftTitle, setDraftTitle] = useState('')
  const [draftBody, setDraftBody] = useState('')
  const [draftPriority, setDraftPriority] = useState<TicketPriority>('P2')
  const [draftAssignee, setDraftAssignee] = useState('')
  const [saving, setSaving] = useState(false)
  const [comment, setComment] = useState('')
  const [commenting, setCommenting] = useState(false)
  const [patrolling, setPatrolling] = useState(false)
  const [execution, setExecution] = useState<TicketRun | null>(null)
  const [executionNeedsSetup, setExecutionNeedsSetup] = useState(false)
  const [executionSetupReason, setExecutionSetupReason] = useState<
    "stage_agent_unavailable" | "stage_model_unavailable" | null
  >(null)
  const [stopState, setStopState] = useState<'requesting' | 'stopping' | null>(null)

  const ownerLookup = ticketRef || ticket?.identifier || ticket?.id || null
  const ownerGen = useRef(0)
  const ownerLookupRef = useRef(ownerLookup)
  const openRef = useRef(open)
  if (ownerLookupRef.current !== ownerLookup) {
    ownerGen.current += 1
    ownerLookupRef.current = ownerLookup
  }
  if (openRef.current && !open) ownerGen.current += 1
  openRef.current = open
  const belongsToOwner = (row: Ticket | null | undefined) =>
    !!row && !!ownerLookup && (row.id === ownerLookup || row.identifier === ownerLookup)
  const [history, historyStatus] = useTimelineHistory(auth, ownerLookup)
  const historyRef = useRef(history)
  historyRef.current = history
  const resultRequests = history.resultRequests
  const [resultError, setResultError] = useState(false)
  const scrollContainer = useRef<HTMLDivElement>(null)
  const paintedOwnerRef = useRef<string | null>(null)
  const paintedOwner = open ? ownerLookup : null
  const draftLookupKeys = useCallback((id?: string | null, lookupKey?: string | null) => {
    const keys: string[] = []
    if (id) keys.push(id)
    if (lookupKey && lookupKey !== id) keys.push(lookupKey)
    return keys
  }, [])
  const readSavedDraft = useCallback(
    (id?: string | null, lookupKey?: string | null): string => {
      for (const k of draftLookupKeys(id, lookupKey)) {
        const hit = commentDraftsRef.current.get(k)
        if (hit) return hit
      }
      return ''
    },
    [draftLookupKeys],
  )
  const writeSavedDraft = useCallback(
    (value: string, id?: string | null, lookupKey?: string | null) => {
      const keys = draftLookupKeys(id, lookupKey)
      if (keys.length === 0) return
      if (!value.trim()) {
        for (const k of keys) commentDraftsRef.current.delete(k)
      } else {
        for (const k of keys) commentDraftsRef.current.set(k, value)
      }
    },
    [draftLookupKeys],
  )
  if (paintedOwnerRef.current !== paintedOwner) {
    setDescriptionOpen(desktop)
    if (resultError) setResultError(false)
    if (detail) setDetail(null)
    if (timeline.length) setTimeline([])
    if (stageName) setStageName(null)
    if (detailStage) setDetailStage(null)
    const restoredDraft = paintedOwner ? readSavedDraft(ticket?.id, paintedOwner) : ''
    if (comment !== restoredDraft) setComment(restoredDraft)
    if (saving) setSaving(false)
    if (commenting) setCommenting(false)
    if (patrolling) setPatrolling(false)
    if (execution) setExecution(null)
    if (stopState) setStopState(null)
    if (executionNeedsSetup) setExecutionNeedsSetup(false)
    if (executionSetupReason) setExecutionSetupReason(null)
    paintedOwnerRef.current = paintedOwner
  }
  const current =
    belongsToOwner(detail) && (!belongsToOwner(ticket) || detail!.version >= ticket!.version)
      ? detail
      : belongsToOwner(ticket)
        ? ticket
        : null
  const lookup = ownerLookup
  const commentingRef = useRef(commenting)
  commentingRef.current = commenting
  const currentRef = useRef(current)
  currentRef.current = current
  const timelineRef = useRef(timeline)
  timelineRef.current = timeline
  const executionRef = useRef(execution)
  executionRef.current = execution
  const activeExecution =
    execution &&
    (execution.status === 'running' || execution.status === 'queued' || execution.settling === true)
      ? execution
      : null
  const onExecutionObservedRef = useRef(onExecutionObserved)
  onExecutionObservedRef.current = onExecutionObserved

  const applyExecution = useCallback((next: TicketRun | null | undefined) => {
    if (next === undefined) return false
    if (next?.ticketId) {
      onExecutionObservedRef.current?.(next.ticketId, next)
    }
    const previous = executionRef.current
    if (next && isRunLiveStatus(next.status) && isKnownTerminalRun(previous, timelineRef.current, next)) {
      return false
    }
    executionRef.current = next
    setExecution(next)
    if (!next || (!isRunLiveStatus(next.status) && !next.settling)) setStopState(null)
    else if (next.stopRequested) setStopState('stopping')
    else if (previous?.id !== next.id) setStopState(null)
    setTimeline((items) => mergeExecution(items, next))
    return (
      previous?.id !== next?.id ||
      previous?.status !== next?.status ||
      previous?.settling !== next?.settling
    )
  }, [])
  const currentStage =
    detailStage?.id === current?.stageId
      ? detailStage
      : (stages.find((stage) => stage.id === current?.stageId) ?? null)
  const needsSetup = currentStage?.kind === 'ai' && (!currentStage.agentId || executionNeedsSetup)
  const hasExternalReadyStart = Boolean(actions) && current?.status === 'ready'
  const canRetry =
    !needsSetup &&
    !hasExternalReadyStart &&
    !activeExecution &&
    !!execution &&
    !!current &&
    execution.stageId === current.stageId &&
    (current.status === 'blocked' ||
      current.status === 'ready' ||
      current.status === 'waiting_human') &&
    currentStage?.kind === 'ai'
  const canStart =
    !needsSetup &&
    !hasExternalReadyStart &&
    !canRetry &&
    !activeExecution &&
    !!current &&
    (current.status === 'ready' || current.status === 'waiting_human') &&
    currentStage?.kind === 'ai'
  const reads = useMemo(() => {
    const details = new Map<string, ReturnType<typeof taskboardApi.getTicketDetail>>()
    const timelines = new Map<string, ReturnType<typeof taskboardApi.listTimeline>>()
    return {
      detail: (id: string) => joinRead(details, id, () => taskboardApi.getTicketDetail(auth, id)),
      timeline: (id: string) => joinRead(timelines, id, () => history.fetchLatest(id)),
    }
  }, [auth, history])
  const editingRef = useRef(false)

  const stageById = useMemo(() => {
    const map = new Map<string, string>()
    for (const s of stages) map.set(s.id, s.name)
    return map
  }, [stages])

  const originSessionId = resolveOriginSessionId(current?.originSessionKey, sessionIds)

  const beginEdit = useCallback((src: Ticket) => {
    setEditVersion(src.version)
    setDraftTitle(src.title)
    setDraftBody(src.body)
    setDraftPriority(src.priority)
    setDraftAssignee(src.assignee ?? '')
    setEditing(true)
  }, [])
  editingRef.current = editing

  // 只在 ticket.id 变化时重跑；父级轮询换了同一张单的对象引用时不能重置草稿。
  const latestTicketRef = useRef(ticket)
  latestTicketRef.current = ticket

  useEffect(() => {
    if (!open) {
      setEditing(false)
      return
    }
    const src = latestTicketRef.current
    if (startEditing && src && src.id === ticket?.id) beginEdit(src)
    else setEditing(false)
  }, [beginEdit, open, startEditing, ticket?.id])

  const editDirty =
    editing &&
    current != null &&
    (draftTitle !== current.title ||
      draftBody !== current.body ||
      draftPriority !== current.priority ||
      draftAssignee !== (current.assignee ?? ''))
  const commentDirty = comment.trim().length > 0
  const drawerDirty = open && (editDirty || commentDirty)

  const guardClose = useUnsavedChangesGuard(drawerDirty, confirm, {
    title: editDirty ? '放弃未保存的编辑？' : '当前有未发送的评论草稿',
    body: editDirty && commentDirty
      ? '任务编辑修改尚未保存，关闭后编辑内容将丢失；评论草稿会为你自动暂存。'
      : editDirty
        ? '当前任务修改尚未保存，关闭后将丢失本次编辑。'
        : '关闭后评论草稿会为你暂存，下次打开该任务时自动恢复。确定先关闭吗？',
    confirmText: editDirty ? '放弃并关闭' : '暂存并关闭',
    cancelText: '继续编辑',
  })

  const requestClose = useCallback(() => {
    void guardClose(() => {
      setEditing(false)
      onClose()
    })
  }, [guardClose, onClose])

  const handleCommentChange = (nextValue: string) => {
    setComment(nextValue)
    writeSavedDraft(nextValue, current?.id ?? ticket?.id, ownerLookup)
  }

  const onDetailLoadedRef = useRef(onDetailLoaded)
  onDetailLoadedRef.current = onDetailLoaded

  // ticket.version 是「同一 owner 被外部写入后重新拉详情」的触发器；身份只看显式 ownerLookup。
  // biome-ignore lint/correctness/useExhaustiveDependencies: ticket.version 是 refetch 触发器，删掉会少拉详情
  useEffect(() => {
    if (!open || !lookup) return
    const gen = ownerGen.current
    const requested = lookup
    let cancelled = false
    setLoading(timelineRef.current.length === 0)
    const load = async () => {
      try {
        const fresh = await reads.detail(requested)
        if (cancelled || ownerGen.current !== gen || ownerLookupRef.current !== requested) return
        const runs =
          fresh.execution !== undefined
            ? { items: [] as TicketRun[], total: 0 }
            : await taskboardApi.listRuns(auth, requested)
        if (cancelled || ownerGen.current !== gen || ownerLookupRef.current !== requested) return
        if (currentRef.current && fresh.ticket.version < currentRef.current.version) return
        currentRef.current = fresh.ticket
        setDetail(fresh.ticket)
        setStageName(fresh.stage?.name ?? null)
        setDetailStage(fresh.stage ?? null)
        onDetailLoadedRef.current?.(fresh.ticket)
        applyExecution(fresh.execution !== undefined ? fresh.execution : (runs.items[0] ?? null))
        const items = await loadTimelineWithFallback(auth, requested, runs.items, reads.timeline)
        if (!items) return
        if (cancelled || ownerGen.current !== gen || ownerLookupRef.current !== requested) return
        if (currentRef.current?.version !== fresh.ticket.version || commentingRef.current) return
        const mergedItems = mergeExecution(history.acceptLatest(items), executionRef.current)
        setTimeline(mergedItems)
        const newestRun = findNewestTimelineRun(mergedItems)
        if (newestRun) onExecutionObservedRef.current?.(fresh.ticket.id, newestRun)
      } catch (e) {
        if (e instanceof AuthEpochStaleError || cancelled || ownerGen.current !== gen) return
        toast(taskboardErrorMessage(e, "加载任务详情失败"), "error")
      } finally {
        if (!cancelled && ownerGen.current === gen) setLoading(false)
      }
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [applyExecution, auth, lookup, open, reads, ticket?.version, toast, history])

  // Refresh only the open owner. Do not reload project metadata or blank the
  // timeline on a background tick. Visibility resume also catches comments.
  useEffect(() => {
    if (!open || !lookup) return
    const requested = lookup
    const gen = ownerGen.current
    let stopped = false
    let inFlight = false
    let resumeRequested = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let failures = 0
    let lastTimelineAt = Date.now()
    const owned = () => !stopped && ownerGen.current === gen && ownerLookupRef.current === requested
    const visible = () => document.visibilityState !== 'hidden'
    const tick = async (forceTimeline = false) => {
      if (!owned() || inFlight || !visible()) return
      inFlight = true
      try {
        const fresh = await reads.detail(requested)
        if (!owned() || (currentRef.current && fresh.ticket.version < currentRef.current.version))
          return
        failures = 0
        const executionChanged = applyExecution(fresh.execution)
        setStageName(fresh.stage?.name ?? null)
        setDetailStage(fresh.stage ?? null)
        const changed = fresh.ticket.version !== currentRef.current?.version
        if (changed) {
          currentRef.current = fresh.ticket
          setDetail(fresh.ticket)
          onDetailLoadedRef.current?.(fresh.ticket)
        }
        if (changed || executionChanged || forceTimeline || Date.now() - lastTimelineAt >= 15_000) {
          const version = fresh.ticket.version
          const items = await reads.timeline(requested)
          if (!owned() || currentRef.current?.version !== version || commentingRef.current) return
          const accepted = history.acceptLatest(items)
          setTimeline((cur) =>
            mergeExecution(
              [
                ...accepted,
                ...cur.filter(
                  (item) =>
                    item.kind === 'comment' && item.comment.id.startsWith(LOCAL_COMMENT_ID_PREFIX),
                ),
              ],
              executionRef.current,
            ),
          )
          lastTimelineAt = Date.now()
        }
      } catch (e) {
        if (!(e instanceof AuthEpochStaleError)) failures = Math.min(failures + 1, 4)
      } finally {
        inFlight = false
        if (owned() && visible()) {
          const interval =
            executionRef.current?.status === 'running' ||
            executionRef.current?.status === 'queued' ||
            executionRef.current?.settling
              ? 2_000
              : currentRef.current?.status === 'running'
                ? 3_000
                : 15_000
          const resume = resumeRequested
          resumeRequested = false
          timer = setTimeout(
            () => void tick(resume),
            resume ? 0 : Math.min(60_000, interval * 2 ** failures),
          )
        }
      }
    }
    const resume = () => {
      clearTimeout(timer)
      if (visible()) {
        if (inFlight) resumeRequested = true
        else void tick(true)
      }
    }
    // Initial detail metadata arrives after this effect; use the active cadence for the first follow-up.
    timer = setTimeout(() => void tick(), 2_000)
    document.addEventListener('visibilitychange', resume)
    return () => {
      stopped = true
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', resume)
    }
  }, [applyExecution, lookup, open, reads, history])

  const refreshAfterWrite = async (idOrIdent: string, gen: number) => {
    try {
      const requested = ownerLookupRef.current ?? idOrIdent
      const [fresh, items] = await Promise.all([
        reads.detail(requested),
        reads.timeline(requested).catch(async () => {
          const [runs, comments, activities] = await Promise.all([
            taskboardApi.listRuns(auth, idOrIdent),
            taskboardApi.listComments(auth, idOrIdent),
            taskboardApi.listActivity(auth, idOrIdent),
          ])
          return mergeTimelineSources({
            activities,
            runs: runs.items,
            comments,
          })
        }),
      ])
      if (ownerGen.current !== gen) return
      const owner = ownerLookupRef.current
      if (owner && fresh.ticket.id !== owner && fresh.ticket.identifier !== owner) return
      if (currentRef.current && fresh.ticket.version < currentRef.current.version) return
      currentRef.current = fresh.ticket
      setDetail(fresh.ticket)
      setStageName(fresh.stage?.name ?? null)
      setDetailStage(fresh.stage ?? null)
      applyExecution(fresh.execution)
      if (!commentingRef.current)
        setTimeline(mergeExecution(history.acceptLatest(items), executionRef.current))
      onTicketUpdated(fresh.ticket)
    } catch (e) {
      if (e instanceof AuthEpochStaleError) return
      /* 写成功后的对账失败交给父级轮询 */
    }
  }

  const saveEdit = async () => {
    if (!current) return
    const gen = ownerGen.current
    const title = draftTitle.trim()
    if (!title) {
      toast('请填写标题', 'error')
      return
    }
    setSaving(true)
    try {
      const out = await taskboardApi.patchTicket(auth, current.id, {
        expectedVersion: editVersion ?? current.version,
        title,
        body: draftBody,
        priority: draftPriority,
        assignee: draftAssignee || null,
      })
      if (ownerGen.current !== gen) return
      if (!currentRef.current || out.ticket.version >= currentRef.current.version) {
        currentRef.current = out.ticket
        setDetail(out.ticket)
        onTicketUpdated(out.ticket)
      }
      setEditing(false)
      toast("已更新任务", "success")
      void onReconcile()
      void refreshAfterWrite(out.ticket.identifier, gen)
    } catch (e) {
      if (e instanceof AuthEpochStaleError || ownerGen.current !== gen) return
      if (isVersionConflict(e)) {
        toast(taskboardErrorMessage(e, "任务已被更新，已刷新"), "error")
        void onReconcile()
        void refreshAfterWrite(current.identifier, gen)
        return
      }
      toast(taskboardErrorMessage(e, "保存任务失败"), "error")
    } finally {
      if (ownerGen.current === gen) setSaving(false)
    }
  }

  const submitComment = async () => {
    if (!current) return
    const gen = ownerGen.current
    const body = comment.trim()
    if (!body) {
      toast('请填写评论', 'error')
      return
    }
    const optimistic: TicketComment = {
      id: `${LOCAL_COMMENT_ID_PREFIX}${Date.now()}`,
      ticketId: current.id,
      authorKind: 'human',
      author: 'user:default',
      body,
      runId: null,
      createdAt: Date.now(),
    }
    setComment('')
    writeSavedDraft('', current.id, ownerLookup)
    setCommenting(true)
    setTimeline((cur) => [
      ...cur,
      { kind: 'comment', createdAt: optimistic.createdAt, comment: optimistic },
    ])
    try {
      const out = await taskboardApi.comment(auth, current.id, { body })
      if (ownerGen.current !== gen) return
      history.acceptWrite({
        kind: 'comment',
        createdAt: out.comment.createdAt,
        comment: out.comment,
      })
      setTimeline((cur) =>
        cur.map((item) =>
          item.kind === 'comment' && item.comment.id === optimistic.id
            ? { kind: 'comment', createdAt: out.comment.createdAt, comment: out.comment }
            : item,
        ),
      )
    } catch (e) {
      if (e instanceof AuthEpochStaleError || ownerGen.current !== gen) return
      setTimeline((cur) =>
        cur.filter((item) => !(item.kind === 'comment' && item.comment.id === optimistic.id)),
      )
      setComment(body)
      writeSavedDraft(body, current.id, ownerLookup)
      toast(taskboardErrorMessage(e, '发表评论失败'), 'error')
    } finally {
      if (ownerGen.current === gen) setCommenting(false)
    }
  }

  const hydrateResult = useCallback(
    (run: TicketRun, reconcilePending = false): void => {
      if (
        !reconcilePending &&
        (run.status === 'running' || run.status === 'queued' || run.settling)
      )
        return
      if (resultRequests.size) return
      const gen = ownerGen.current
      const ticketId = currentRef.current?.id
      const requestedOwner = ownerLookupRef.current
      const present = history.fullRun(run.id)
      if (
        present ||
        (!run.settling &&
          run.status !== 'running' &&
          run.status !== 'queued' &&
          run.outputMd != null)
      ) {
        const full = present ?? run
        history.acceptRun(full)
        history.resultFailures.delete(run.id)
        setResultError(history.resultFailures.size > 0)
        return
      }
      const request = taskboardApi
        .getRun(auth, run.id)
        .then((full) => {
          if (
            ownerGen.current !== gen ||
            historyRef.current !== history ||
            full.ticketId !== ticketId ||
            full.id !== run.id
          )
            return
          setTimeline(mergeExecution(history.acceptRun(full), executionRef.current))
          history.resultFailures.delete(run.id)
          setResultError(history.resultFailures.size > 0)
        })
        .catch((error) => {
          resultRequests.delete(run.id)
          if (ownerGen.current !== gen || error instanceof AuthEpochStaleError) return
          if (history.fullRun(run.id)) return
          history.resultFailures.set(run.id, run)
          setResultError(true)
        })
        .finally(() => {
          if (resultRequests.get(run.id) === request) resultRequests.delete(run.id)
          const latest = executionRef.current
          if (
            ownerGen.current !== gen &&
            historyRef.current === history &&
            ownerLookupRef.current === requestedOwner &&
            latest?.id === run.id
          )
            hydrateResult(latest)
        })
      resultRequests.set(run.id, request)
    },
    [auth, history, resultRequests],
  )

  useEffect(() => {
    if (!open) return
    if (execution) hydrateResult(execution)
    const pending = historyStatus.initialized ? history.pendingRuns(execution?.id)[0] : undefined
    if (pending) hydrateResult(pending, true)
  }, [open, execution, hydrateResult, history, historyStatus])

  const loadEarlier = async () => {
    if (!lookup) return
    const gen = ownerGen.current
    const scroller = scrollContainer.current
    const anchor = scroller
      ? [...scroller.querySelectorAll<HTMLElement>('[data-testid="ticket-timeline-group"]')].find(
          (node) => node.getBoundingClientRect().bottom > scroller.getBoundingClientRect().top,
        )
      : undefined
    const top = anchor?.getBoundingClientRect().top ?? 0
    const height = scroller?.scrollHeight ?? 0
    const scrollTop = scroller?.scrollTop ?? 0
    try {
      const items = await history.loadEarlier(lookup)
      if (ownerGen.current !== gen) return
      setTimeline(mergeExecution(items, executionRef.current))
      requestAnimationFrame(() => {
        if (!scroller || ownerGen.current !== gen) return
        scroller.scrollTop = anchor?.isConnected
          ? scroller.scrollTop + anchor.getBoundingClientRect().top - top
          : scrollTop + scroller.scrollHeight - height
      })
    } catch (error) {
      if (!(error instanceof AuthEpochStaleError) && ownerGen.current === gen)
        toast(taskboardErrorMessage(error, '加载历史失败'), 'error')
    }
  }

  const runPatrol = async (retry = false) => {
    if (!current) return
    const gen = ownerGen.current
    setPatrolling(true)
    try {
      let ready = current
      if (retry && executionRef.current) hydrateResult(executionRef.current)
      if (retry && current.status !== 'ready') {
        ready = (await taskboardApi.ready(auth, current.id, current.version)).ticket
        if (ownerGen.current !== gen) return
        if (!currentRef.current || ready.version >= currentRef.current.version) {
          currentRef.current = ready
          setDetail(ready)
          onTicketUpdated(ready)
        }
      }
      const out = await taskboardApi.patrol(auth, ready.id, ready.version)
      if (ownerGen.current !== gen) return
      if (!currentRef.current || out.ticket.version >= currentRef.current.version) {
        currentRef.current = out.ticket
        setDetail(out.ticket)
        onTicketUpdated(out.ticket)
      }
      toast("已开始执行", "success")
      void onReconcile()
      void refreshAfterWrite(out.ticket.identifier, gen)
    } catch (e) {
      if (e instanceof AuthEpochStaleError || ownerGen.current !== gen) return
      if (isVersionConflict(e)) {
        toast(taskboardErrorMessage(e, "任务已被更新，已刷新"), "error")
        void onReconcile()
        void refreshAfterWrite(current.identifier, gen)
        return
      }
      const errCode = boardErrorCode(e)
      if (errCode === "stage_agent_unavailable" || errCode === "stage_model_unavailable") {
        setExecutionNeedsSetup(true)
        setExecutionSetupReason(errCode)
      }
      toast(taskboardErrorMessage(e, "启动执行失败"), "error")
    } finally {
      if (ownerGen.current === gen) setPatrolling(false)
    }
  }

  const stopRun = async () => {
    if (!current || !activeExecution || stopState) return
    const gen = ownerGen.current
    const requestedRunId = activeExecution.id
    const stillOwnsRun = () =>
      executionRef.current?.id === requestedRunId &&
      (executionRef.current.status === 'running' ||
        executionRef.current.status === 'queued' ||
        executionRef.current.settling === true)
    setStopState('requesting')
    try {
      const out = await taskboardApi.stopRun(auth, current.id, current.version, requestedRunId)
      if (ownerGen.current !== gen || !stillOwnsRun()) return
      if (!currentRef.current || out.ticket.version >= currentRef.current.version) {
        currentRef.current = out.ticket
        setDetail(out.ticket)
        onTicketUpdated(out.ticket)
      }
      setStopState(out.state === 'stopping' ? 'stopping' : null)
      toast(
        out.state === 'stopping' ? '已请求停止，正在保留输出并收尾' : '本次执行已结束',
        'success',
      )
      void refreshAfterWrite(current.identifier, gen)
    } catch (error) {
      if (ownerGen.current !== gen || !stillOwnsRun()) return
      setStopState(null)
      if (error instanceof AuthEpochStaleError) return
      toast(taskboardErrorMessage(error, '停止执行失败，请稍后重试'), 'error')
      void refreshAfterWrite(current.identifier, gen)
    }
  }

  // 来源会话在当前列表里命中、且是网页对话 id(不带冒号的巡检 sessionKey)才可跳转;
  // 否则按钮真正禁用并用 title 说明,而不是半透明还能点、点了才 toast(审计 T-29)。
  const originUsable = !!originSessionId && !originSessionId.includes(':')
  const openOrigin = () => {
    if (!current?.originSessionKey || !originUsable || !originSessionId) return
    onOpenSession?.(originSessionId)
  }

  const assigneeOptions = [
    { value: '', label: '未指定' },
    ...agents.map((a) => ({ value: `agent:${a.id}`, label: a.name || a.id })),
  ]
  if (current?.assignee && !assigneeOptions.some((o) => o.value === current.assignee)) {
    assigneeOptions.push({ value: current.assignee, label: current.assignee })
  }

  return (
    <>
    <Sheet
      open={open}
      onOpenChange={(next) => {
        if (!next) requestClose()
      }}
      side={desktop ? 'right' : 'bottom'}
      srTitle={current ? current.identifier : '任务详情'}
      className={
        desktop
          ? 'w-[36rem] max-w-[96vw]'
          : 'h-[min(94dvh,calc(var(--oc-visual-height,100dvh)-24px))] max-h-[min(94dvh,calc(var(--oc-visual-height,100dvh)-24px))]'
      }
    >
      <DrawerBar
        label={current?.identifier ?? ticketRef ?? '任务详情'}
        ticketType={current?.type}
        onClose={requestClose}
      />
      {current ? (
        <div
          data-testid="ticket-drawer"
          ref={scrollContainer}
          className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-4 pt-3 pb-5"
        >
          <TicketFourStepBar ticket={current} onMoveColumn={onMoveColumn} />

          <div className="border-b border-border/60 pb-3.5">
            {editing ? (
              <TicketDrawerEditForm
                current={current}
                draftTitle={draftTitle}
                setDraftTitle={setDraftTitle}
                draftBody={draftBody}
                setDraftBody={setDraftBody}
                draftPriority={draftPriority}
                setDraftPriority={setDraftPriority}
                draftAssignee={draftAssignee}
                setDraftAssignee={setDraftAssignee}
                assigneeOptions={assigneeOptions}
                developerMode={developerMode}
                editVersion={editVersion}
                saving={saving}
                onSave={() => void saveEdit()}
                onCancel={() => setEditing(false)}
              />
            ) : (
              <TicketDrawerSummary current={current} />
            )}
          </div>

          {!editing &&
            (current.body ? (
              <details
                open={descriptionOpen}
                onToggle={(event) => setDescriptionOpen(event.currentTarget.open)}
                className="group border-b border-border/60 pb-3"
              >
                <summary className="flex min-h-9 cursor-pointer select-none items-center justify-between gap-2 text-caption font-medium text-muted [&::-webkit-details-marker]:hidden">
                  <span>任务说明</span>
                  <ChevronDown
                    size={14}
                    className="shrink-0 text-faint transition-transform duration-150 group-open:rotate-180"
                    aria-hidden
                  />
                </summary>
                {descriptionOpen && (
                  <div className="pt-2">
                    <TicketMarkdown testId="ticket-body-md">{current.body}</TicketMarkdown>
                  </div>
                )}
              </details>
            ) : (
              <p className="border-b border-border/60 pb-3 text-meta text-faint">
                还没有补充说明
              </p>
            ))}

          {current.status === "blocked" && current.blockedReason && (
            <p className="oc-callout oc-callout-warning rounded-xl px-3.5 py-2.5 text-body text-warning">
              暂缓原因：{blockedReasonText(current.blockedReason)}
            </p>
          )}

          {needsSetup && (
            <TicketNeedsSetupNotice
              currentStage={currentStage}
              executionSetupReason={executionSetupReason}
              onConfigureStage={
                onConfigureStage ? () => void guardClose(() => onConfigureStage()) : undefined
              }
            />
          )}

          <div className="flex flex-wrap items-center gap-1.5">
            {actions}
            {!editing && current.status !== 'done' && current.status !== 'canceled' && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-testid="ticket-drawer-edit"
                onClick={() => beginEdit(current)}
              >
                <Pencil size={13} />
                编辑
              </Button>
            )}
            {activeExecution && (
              <Button
                type="button"
                size="sm"
                variant="danger"
                className="min-h-11"
                data-testid="ticket-drawer-stop"
                loading={stopState === 'requesting'}
                disabled={stopState !== null}
                onClick={() => void stopRun()}
              >
                <Square size={12} />
                {stopState === 'requesting'
                  ? '请求停止…'
                  : stopState === 'stopping'
                    ? '停止处理中'
                    : '停止本次执行'}
              </Button>
            )}
            {canRetry && (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="min-h-11"
                loading={patrolling}
                data-testid="ticket-drawer-retry"
                onClick={() => void runPatrol(true)}
              >
                <RotateCcw size={13} />
                重新运行
              </Button>
            )}
            {canStart && (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                loading={patrolling}
                data-testid="ticket-drawer-patrol"
                className="min-h-11"
                onClick={() => void runPatrol()}
              >
                <Play size={13} />
                {current.status === "waiting_human" ? "重新运行" : "开始执行"}
              </Button>
            )}
            {current.originSessionKey && onOpenSession && (
              originUsable ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid="ticket-drawer-origin-session"
                  onClick={openOrigin}
                >
                  <ExternalLink size={13} />
                  回到来源会话
                </Button>
              ) : (
                <Tooltip content="来源会话不在当前列表中，可能已删除或不是网页对话" side="bottom">
                  <span className="inline-flex">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      data-testid="ticket-drawer-origin-session"
                      disabled
                      aria-label="回到来源会话（来源会话不在当前列表中，可能已删除或不是网页对话）"
                      title="来源会话不在当前列表中，可能已删除或不是网页对话"
                      onClick={openOrigin}
                    >
                      <ExternalLink size={13} />
                      回到来源会话
                    </Button>
                  </span>
                </Tooltip>
              )
            )}
          </div>

          <TicketHistoryControls
            historyStatus={historyStatus}
            onLoadEarlier={() => void loadEarlier()}
          />
          {resultError && (
            <Button
              type="button"
              variant="ghost"
              className="min-h-11"
              data-testid="retry-run-result"
              onClick={() => {
                for (const failed of history.resultFailures.values()) hydrateResult(failed, true)
              }}
            >
              完整结果暂未加载，点击重试
            </Button>
          )}
          <TicketTimeline
            items={timeline}
            loading={loading}
            stageName={stageName}
            stageById={stageById}
            composer={
              <TicketCommentComposer
                status={current.status}
                comment={comment}
                commenting={commenting}
                onChange={handleCommentChange}
                onSubmit={() => void submitComment()}
              />
            }
          />
        </div>
      ) : (
        <div className="p-4">
          <ListSkeleton rows={5} variant="row" />
        </div>
      )}
    </Sheet>
    {confirmEl}
    </>
  )
}
