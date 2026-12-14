import {
  isAssistantPrimarySessionId,
  type AssistantArtifactRef,
  type AssistantConfirmationResolveRequest,
  type AssistantInflightItem,
  type AssistantPreferences,
  type AssistantWorkerRetryRequest,
} from '@openclaude/protocol/browser'
import { AlertTriangle, ChevronDown, FileText, PanelsTopLeft, Sparkles } from 'lucide-react'
import { type ButtonHTMLAttributes, useCallback, useEffect, useMemo, useState } from 'react'
import { useAssistantInflight, type AssistantInflightState } from '../../hooks/useAssistantInflight'
import type { AssistantSession } from '../../hooks/useAssistantSession'
import type { AuthSession } from '../../lib/types'
import { cn } from '../../lib/utils'
import { looksLikeRawShellNoise } from '../tool/shellSummary'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/Popover'
import { StatusPill } from '../ui/StatusPill'
import { WorkspaceShellHeader } from '../ui/WorkspaceShellHeader'
import {
  AssistantArtifactsTab,
  AssistantDrawerHeader,
  type AssistantDrawerTab,
} from './AssistantArtifactsTab'
import { AssistantPreferencesPanel } from './AssistantPreferencesPanel'
import { AssistantSchedulesSection } from './AssistantSchedulesSection'
import { AssistantWorkerSteerBox } from './AssistantWorkerSteerBox'
import { LazyBoundary } from '../ChunkErrorBoundary'
import { createRetryableLazy } from '../ui/retryableLazy'
import { AssistantHistory, FullReport } from './AssistantHistory'

const Office = createRetryableLazy(() => import('./AssistantOfficePanel'))

const labels: Record<AssistantInflightItem['state'], string> = {
  running: '进行中',
  queued: '排队中',
  needs_user: '待你确认',
  completed: '已完成',
  failed: '已失败',
  cancelled: '已停止',
}

type InflightSlice = Pick<
  AssistantInflightState,
  'items' | 'runningCount' | 'needsUserCount' | 'unreadCompletedCount' | 'health' | 'cancelWorker' | 'refresh'
> & {
  markRead?: (jobId: string) => Promise<boolean>
  markAllRead?: () => Promise<boolean>
  resolveConfirmation?: (
    confirmationId: string,
    action: AssistantConfirmationResolveRequest['action'],
  ) => Promise<boolean>
  retryWorker?: (jobId: string, options?: AssistantWorkerRetryRequest) => Promise<boolean>
  steerWorker?: (jobId: string, message: string, parentSessionId?: string) => Promise<boolean>
}

export type CapsuleProps = InflightSlice & {
  onView: (id: string) => void
  onPreviewArtifact?: (artifact: AssistantArtifactRef) => void
  auth?: AuthSession | null
}

function isNoiseLine(line: string): boolean {
  return (
    !line ||
    looksLikeRawShellNoise(line) ||
    /^(?:[A-Z]+_)+[A-Z_]+$|^(```|env [A-Z_]+=|lease\s+\S+)/.test(line)
  )
}

function preview(value?: string): string {
  const line = value?.trim().split('\n', 1)[0]?.trim()
  return !line || isNoiseLine(line) ? '' : line
}

function cleanDetailText(value?: string): string {
  if (!value) return ''
  return value.split('\n').map((line) => line.trim()).filter((line) => !isNoiseLine(line)).join('\n')
}

function resolveDrilldownTarget(item: AssistantInflightItem): string | undefined {
  for (const candidate of [item.sessionId, item.parentSessionId]) {
    if (candidate && !isAssistantPrimarySessionId(candidate)) return candidate
  }
  return undefined
}

export function formatElapsed(startedAt: number, endAt: number): string {
  if (!Number.isFinite(startedAt) || startedAt <= 0 || !Number.isFinite(endAt)) return ''
  const totalSeconds = Math.max(0, Math.floor((endAt - startedAt) / 1000))
  if (totalSeconds < 60) return `${totalSeconds}s`
  const totalMinutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (totalMinutes < 60) return `${totalMinutes}m ${String(seconds).padStart(2, '0')}s`
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  return `${hours}h ${String(minutes).padStart(2, '0')}m`
}

const isRunning = (item: AssistantInflightItem) => item.state === 'running' || item.state === 'queued'
const isTerminal = (item: AssistantInflightItem) =>
  item.state === 'completed' || item.state === 'failed' || item.state === 'cancelled'

function isUnreadTerminal(item: AssistantInflightItem, unreadCompletedCount: number): boolean {
  if (!isTerminal(item)) return false
  if (typeof item.unread === 'boolean') return item.unread
  return unreadCompletedCount > 0
}

function taskPriority(item: AssistantInflightItem, unreadCompletedCount: number): number {
  if (item.state === 'needs_user') return 0
  if (isRunning(item)) return 1
  if (isUnreadTerminal(item, unreadCompletedCount)) return 2
  return 3
}

function useLiveNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    let timer: number | undefined
    const stop = () => {
      if (timer !== undefined) {
        window.clearInterval(timer)
        timer = undefined
      }
    }
    const start = () => {
      stop()
      setNow(Date.now())
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      timer = window.setInterval(() => setNow(Date.now()), 1_000)
    }
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') stop()
      else start()
    }
    start()
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      stop()
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [active])
  return now
}

const control =
  'oc-btn-tactile inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg px-2.5 text-meta font-medium outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8 [@media(hover:none)]:min-h-11'

function RowBtn({ className, ...props }: ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button type="button" data-product-control className={cn(control, className)} {...props} />
}

function TaskRowActions({
  item, unread, expanded, readKey, drilldownTarget, preferInlineArtifact, hasInlineConfirm,
  canSteer, steerOpen, onToggleSteer,
  onView, cancelWorker, resolveConfirmation, retryWorker, markRead, onToggleDetail,
}: Pick<CapsuleProps, 'onView' | 'cancelWorker' | 'resolveConfirmation' | 'retryWorker' | 'markRead'> & {
  item: AssistantInflightItem
  unread: boolean
  expanded: boolean
  readKey: string
  drilldownTarget: string | undefined
  preferInlineArtifact: boolean
  hasInlineConfirm: boolean
  canSteer: boolean
  steerOpen: boolean
  onToggleSteer: () => void
  onToggleDetail: (shouldMarkRead?: boolean) => void
}) {
  const [stop, setStop] = useState<'pending' | 'failed' | null>(null)
  const [confirmState, setConfirmState] = useState<'confirm' | 'confirm_light' | 'cancel' | 'failed' | null>(null)
  const [retryState, setRetryState] = useState<'normal' | 'escalate' | 'failed' | null>(null)

  const canCancel =
    item.kind === 'worker' &&
    (isRunning(item) || (item.state === 'needs_user' && !hasInlineConfirm)) &&
    item.jobId
  const canRetry = Boolean(
    (item.state === 'failed' || item.state === 'cancelled') &&
      item.kind === 'worker' && item.jobId && item.canRetry !== false && retryWorker,
  )
  const inlineError =
    stop === 'failed' ? '没能停止，请重试'
      : confirmState === 'failed' ? '未能提交，请重试'
        : retryState === 'failed' ? '重试未成功，请稍后再试'
          : null

  const confirmBusy = confirmState === 'confirm' || confirmState === 'confirm_light' || confirmState === 'cancel'
  const isBudgetConfirm = item.confirmationKind === 'budget'
  const retryBusy = retryState === 'normal' || retryState === 'escalate'

  const handleConfirm = async (action: AssistantConfirmationResolveRequest['action']) => {
    if (!item.confirmationId || !resolveConfirmation) return
    setConfirmState(action)
    setConfirmState((await resolveConfirmation(item.confirmationId, action)) ? null : 'failed')
  }

  const handleRetry = async (escalateModel: boolean) => {
    if (!item.jobId || !retryWorker) return
    setRetryState(escalateModel ? 'escalate' : 'normal')
    const ok = await retryWorker(item.jobId, escalateModel ? { escalateModel: true } : {})
    setRetryState(ok ? null : 'failed')
  }

  return (
    <div className="flex flex-wrap items-center justify-end gap-1 pt-0.5">
      {inlineError && <output className="mr-auto text-meta text-danger">{inlineError}</output>}
      {canCancel && (
        <RowBtn
          className="text-muted hover:text-danger"
          disabled={stop === 'pending'}
          onClick={async () => {
            setStop('pending')
            setStop((await cancelWorker(canCancel, item.parentSessionId)) ? null : 'failed')
          }}
        >
          {stop === 'pending' ? '正在停止…' : '停止'}
        </RowBtn>
      )}
      {canSteer && (
        <RowBtn
          data-testid={`assistant-steer-toggle-${item.id}`}
          aria-expanded={steerOpen}
          className={steerOpen ? 'bg-hover text-fg' : 'text-muted hover:text-fg'}
          onClick={onToggleSteer}
        >
          补充要求
        </RowBtn>
      )}
      {hasInlineConfirm ? (
        <>
          <RowBtn
            data-testid={`assistant-confirm-cancel-${item.id}`}
            className="text-muted hover:text-fg"
            disabled={confirmBusy}
            onClick={() => void handleConfirm('cancel')}
          >
            {confirmState === 'cancel' ? '取消中…' : '取消'}
          </RowBtn>
          {isBudgetConfirm && (
            <RowBtn
              data-testid={`assistant-confirm-light-${item.id}`}
              className="bg-accent-soft text-accent"
              disabled={confirmBusy}
              onClick={() => void handleConfirm('confirm_light')}
            >
              {confirmState === 'confirm_light' ? '切换中…' : '轻量快速执行'}
            </RowBtn>
          )}
          <RowBtn
            data-testid={`assistant-confirm-approve-${item.id}`}
            className="bg-primary text-primary-fg hover:bg-primary/90"
            disabled={confirmBusy}
            onClick={() => void handleConfirm('confirm')}
          >
            {confirmState === 'confirm' ? '确认中…' : '确认继续'}
          </RowBtn>
        </>
      ) : (
        item.state === 'needs_user' &&
        (drilldownTarget ? (
          <RowBtn
            className="bg-warning-soft text-warning hover:bg-warning-soft/80"
            onClick={() => {
              if (item.unread === true) void markRead?.(readKey)
              onView(drilldownTarget)
            }}
          >
            去处理
          </RowBtn>
        ) : (
          <RowBtn
            aria-expanded={expanded}
            className="bg-warning-soft text-warning hover:bg-warning-soft/80"
            onClick={() => onToggleDetail(item.unread === true)}
          >
            {expanded ? '收起详情' : '查看详情'}
          </RowBtn>
        ))
      )}
      {isRunning(item) &&
        (drilldownTarget ? (
          <RowBtn className="bg-accent-soft text-accent" onClick={() => onView(drilldownTarget)}>
            查看
          </RowBtn>
        ) : (
          <RowBtn aria-expanded={expanded} className="text-muted hover:text-fg" onClick={() => onToggleDetail(false)}>
            {expanded ? '收起详情' : '查看详情'}
          </RowBtn>
        ))}
      {canRetry && (
        <>
          <RowBtn
            data-testid={`assistant-retry-${item.id}`}
            className="text-muted hover:text-fg"
            disabled={retryBusy}
            onClick={() => void handleRetry(false)}
          >
            {retryState === 'normal' ? '正在重试…' : '重试'}
          </RowBtn>
          <RowBtn
            data-testid={`assistant-retry-escalate-${item.id}`}
            className="bg-accent-soft text-accent"
            disabled={retryBusy}
            onClick={() => void handleRetry(true)}
          >
            {retryState === 'escalate' ? '正在重试…' : '换强模重试'}
          </RowBtn>
        </>
      )}
      {isTerminal(item) && unread && (
        <>
          <RowBtn className="text-muted hover:text-fg" onClick={() => void markRead?.(readKey)}>
            知道了
          </RowBtn>
          {drilldownTarget && !preferInlineArtifact ? (
            <RowBtn
              className="bg-accent-soft text-accent"
              onClick={() => {
                void markRead?.(readKey)
                onView(drilldownTarget)
              }}
            >
              查看产出
            </RowBtn>
          ) : (
            <RowBtn aria-expanded={expanded} className="bg-accent-soft text-accent" onClick={() => onToggleDetail(true)}>
              {expanded ? '收起摘要' : '展开摘要'}
            </RowBtn>
          )}
        </>
      )}
      {isTerminal(item) &&
        !unread &&
        (drilldownTarget && !preferInlineArtifact ? (
          <RowBtn className="text-muted hover:text-fg" onClick={() => onView(drilldownTarget)}>
            查看
          </RowBtn>
        ) : (
          <RowBtn aria-expanded={expanded} className="text-muted hover:text-fg" onClick={() => onToggleDetail(false)}>
            {expanded ? '收起摘要' : '展开摘要'}
          </RowBtn>
        ))}
    </div>
  )
}

function TaskRow({
  item, now, unread, onView, onPreviewArtifact, auth,
  cancelWorker, resolveConfirmation, retryWorker, steerWorker, markRead,
}: Pick<
  CapsuleProps,
  'auth' | 'onView' | 'onPreviewArtifact' | 'cancelWorker' | 'resolveConfirmation' | 'retryWorker' | 'steerWorker' | 'markRead'
> & { item: AssistantInflightItem; now: number; unread: boolean }) {
  const [expanded, setExpanded] = useState(false)
  const [steerOpen, setSteerOpen] = useState(false)
  const drilldownTarget = resolveDrilldownTarget(item)
  const readKey = item.jobId || item.id
  const hasInlineConfirm = Boolean(item.state === 'needs_user' && item.confirmationId && resolveConfirmation)
  const isBudgetConfirm = item.state === 'needs_user' && item.confirmationKind === 'budget'
  const canSteer = Boolean(item.kind === 'worker' && isRunning(item) && item.jobId && steerWorker)
  const hasArtifacts = Boolean(item.artifacts && item.artifacts.length > 0)
  const preferInlineArtifact = Boolean(hasArtifacts && onPreviewArtifact)
  const elapsed = isRunning(item)
    ? formatElapsed(item.startedAt, now)
    : formatElapsed(item.startedAt, item.completedAt ?? item.updatedAt)

  const phaseText = preview(item.phase) || preview(item.liveHint)
  const needsUserCopy = preview(item.needsUserReason) || phaseText || '需要你确认后继续'
  const summaryCopy = preview(item.resultSummary) || preview(item.liveHint) || preview(item.phase)
  const route = preview(item.routeSummary)

  const fullNeedsUser =
    cleanDetailText(item.needsUserReason) ||
    cleanDetailText(item.phase) ||
    cleanDetailText(item.liveHint) ||
    '需要你确认后继续'
  const fullSummary =
    cleanDetailText(item.resultSummary) ||
    cleanDetailText(item.liveHint) ||
    cleanDetailText(item.phase) ||
    '处理结果已同步到当前对话'
  const fullPhase =
    cleanDetailText(item.phase) || cleanDetailText(item.liveHint) || '正在当前助理对话后台处理中'
  const inlineDetailText =
    item.state === 'needs_user' ? fullNeedsUser : isTerminal(item) ? fullSummary : fullPhase

  const toggleInlineDetail = (shouldMarkRead = false) => {
    setExpanded((prev) => {
      const next = !prev
      if (next && shouldMarkRead) void markRead?.(readKey)
      return next
    })
  }

  return (
    <li
      data-testid={`assistant-task-row-${item.id}`}
      className={cn(
        'space-y-2 py-3 first:pt-0 last:pb-0',
        item.state === 'needs_user' &&
          (isBudgetConfirm
            ? '-mx-1.5 rounded-xl border border-accent/35 bg-accent-soft/45 px-2.5 py-2.5'
            : '-mx-1.5 rounded-xl bg-warning-soft/45 px-2.5 py-2.5'),
      )}
    >
      <div className="flex items-start justify-between gap-2.5">
        <div className="flex min-w-0 items-center gap-1.5">
          {unread && (
            <StatusPill tone="running" variant="dot" size="sm" label="未读进展" className="shrink-0" />
          )}
          <h3 className="text-section font-medium text-fg [overflow-wrap:anywhere]">
            {preview(item.title) || '后台任务'}
          </h3>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {elapsed && (
            <span
              data-testid={`assistant-task-elapsed-${item.id}`}
              className="text-caption tabular-nums text-muted"
            >
              {elapsed}
            </span>
          )}
          <span
            className={cn(
              'shrink-0 rounded-full bg-hover px-2 py-0.5 text-caption font-medium text-muted',
              item.state === 'needs_user' &&
                (isBudgetConfirm ? 'bg-accent-soft text-accent' : 'bg-warning-soft text-warning'),
              item.state === 'failed' && 'bg-danger-soft/60 text-danger',
              isRunning(item) && 'bg-accent-soft text-accent',
              item.state === 'completed' && 'bg-success-soft/70 text-success',
            )}
          >
            {item.reviewReport && item.state === 'completed' ? '复查回报' : labels[item.state]}
          </span>
        </div>
      </div>

      {!expanded &&
        (item.state === 'needs_user' ? (
          <div className="space-y-1.5">
            <p className="text-body text-fg [overflow-wrap:anywhere]">{needsUserCopy}</p>
            {isBudgetConfirm ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-accent-soft px-2 py-0.5 text-caption font-medium text-accent">
                <Sparkles aria-hidden size={12} />
                预计耗时或资源消耗较高
              </span>
            ) : item.riskAlert ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-warning-soft px-2 py-0.5 text-caption font-medium text-warning">
                <AlertTriangle aria-hidden size={12} />
                涉及重要操作，请先确认
              </span>
            ) : null}
          </div>
        ) : isTerminal(item) ? (
          summaryCopy && <p className="text-body text-muted [overflow-wrap:anywhere]">{summaryCopy}</p>
        ) : (
          phaseText && <p className="text-body text-muted [overflow-wrap:anywhere]">{phaseText}</p>
        ))}

      {expanded && (!drilldownTarget || preferInlineArtifact) && (
        <div
          data-testid={`assistant-task-detail-${item.id}`}
          className="space-y-1.5 rounded-xl border border-border/60 bg-hover/50 px-3 py-2 text-meta text-fg"
        >
          {item.state === 'needs_user' && item.riskAlert && (
            <span className="inline-flex items-center gap-1 rounded-full bg-warning-soft px-2 py-0.5 text-caption font-medium text-warning">
              <AlertTriangle aria-hidden size={12} />
              涉及重要操作，请先确认
            </span>
          )}
          {auth && item.hasFullResult ? <FullReport auth={auth} item={item} /> :
            <p className="whitespace-pre-wrap leading-relaxed [overflow-wrap:anywhere]">{inlineDetailText}</p>}
          {item.state === 'needs_user' ? (
            <p className="text-caption text-warning">请在当前对话中直接回复确认，无需离开助理模式。</p>
          ) : isRunning(item) ? (
            <p className="text-caption text-muted">任务正在后台推进，完成后会自动同步到当前对话。</p>
          ) : null}
        </div>
      )}

      {hasArtifacts && (
        <div data-testid={`assistant-task-artifacts-${item.id}`} className="flex flex-wrap items-center gap-1.5">
          {item.artifacts!.map((artifact) => (
            <button
              key={artifact.path}
              type="button"
              data-product-control
              data-testid={`assistant-artifact-pill-${item.id}`}
              className="oc-btn-tactile inline-flex min-h-11 max-w-full items-center gap-1.5 rounded-full border border-border/80 bg-surface px-2.5 py-1 text-caption font-medium text-fg outline-none hover:border-accent/40 hover:bg-accent-soft/45 hover:text-accent focus-visible:ring-2 focus-visible:ring-ring sm:min-h-7 [@media(hover:none)]:min-h-11"
              onClick={() => {
                if (unread) void markRead?.(readKey)
                onPreviewArtifact?.(artifact)
              }}
            >
              <FileText aria-hidden size={12} className="shrink-0 text-accent" />
              <span className="truncate">{artifact.name}</span>
            </button>
          ))}
        </div>
      )}

      {route && <p className="text-meta text-muted/80 [overflow-wrap:anywhere]">{route}</p>}

      <TaskRowActions
        item={item}
        unread={unread}
        expanded={expanded}
        readKey={readKey}
        drilldownTarget={drilldownTarget}
        preferInlineArtifact={preferInlineArtifact}
        hasInlineConfirm={hasInlineConfirm}
        canSteer={canSteer}
        steerOpen={steerOpen}
        onToggleSteer={() => setSteerOpen((v) => !v)}
        onView={onView}
        cancelWorker={cancelWorker}
        resolveConfirmation={resolveConfirmation}
        retryWorker={retryWorker}
        markRead={markRead}
        onToggleDetail={toggleInlineDetail}
      />
      {canSteer && steerOpen && item.jobId && steerWorker && (
        <AssistantWorkerSteerBox
          itemId={item.id}
          jobId={item.jobId}
          parentSessionId={item.parentSessionId}
          onSubmit={steerWorker}
          onClose={() => setSteerOpen(false)}
        />
      )}
    </li>
  )
}

export function AssistantStatusCapsule({
  health,
  items,
  runningCount,
  needsUserCount,
  unreadCompletedCount,
  onView,
  onPreviewArtifact,
  auth,
  cancelWorker,
  resolveConfirmation,
  retryWorker,
  steerWorker,
  markRead,
  markAllRead,
  refresh,
}: CapsuleProps) {
  const [open, setOpen] = useState(false)
  const [drawerTab, setDrawerTab] = useState<AssistantDrawerTab>('tasks')
  const [prefsOpen, setPrefsOpen] = useState(false)
  const [prefsCache, setPrefsCache] = useState<{
    epoch: number
    prefs: AssistantPreferences
  } | null>(null)
  const epoch = auth?.snapshot().epoch ?? null
  const syncing = health === 'degraded'
  const hasActive = runningCount > 0 || items.some(isRunning)
  const now = useLiveNow(hasActive)

  useEffect(() => {
    void epoch
    setDrawerTab('tasks')
    setPrefsOpen(false)
  }, [epoch])

  const cachedPrefs = epoch !== null && prefsCache?.epoch === epoch ? prefsCache.prefs : null
  const handlePrefsChange = useCallback(
    (next: AssistantPreferences) => {
      if (epoch !== null) setPrefsCache({ epoch, prefs: next })
    },
    [epoch],
  )

  const sortedItems = useMemo(
    () =>
      [...items].sort((a, b) => {
        const diff = taskPriority(a, unreadCompletedCount) - taskPriority(b, unreadCompletedCount)
        return diff !== 0 ? diff : b.updatedAt - a.updatedAt
      }),
    [items, unreadCompletedCount],
  )

  const hasIndicator = syncing || runningCount > 0 || needsUserCount > 0 || unreadCompletedCount > 0

  if (!auth && !hasIndicator && !(open && (sortedItems.length > 0 || drawerTab === 'artifacts'))) return null

  const lead = sortedItems[0]
  const unreadTerminals = items.filter((item) => isUnreadTerminal(item, unreadCompletedCount))
  const hasUnreadSuccess = unreadTerminals.some((item) => item.state === 'completed' && !item.reviewReport)
  const hasUnreadNonSuccess = unreadTerminals.some(
    (item) => item.state === 'failed' || item.state === 'cancelled',
  )
  const unreadLabel = unreadTerminals.some(item => item.reviewReport) ? `事务更新（${unreadCompletedCount}）` :
    hasUnreadNonSuccess && !hasUnreadSuccess
      ? `任务未完成（${unreadCompletedCount}）`
      : hasUnreadNonSuccess
        ? `任务更新（${unreadCompletedCount}）`
        : `已完成（${unreadCompletedCount}）`
  const label = syncing
    ? '状态同步中'
    : needsUserCount
      ? `待你确认（${needsUserCount}）`
      : runningCount
        ? `后台处理中（${runningCount}）`
        : unreadCompletedCount
          ? unreadLabel
          : '助理事务'

  const subtitle = syncing
    ? ''
    : needsUserCount
      ? preview(lead?.title)
      : runningCount
        ? preview(lead?.phase) || preview(lead?.liveHint) || preview(lead?.title)
        : unreadCompletedCount
          ? preview(lead?.title) || preview(lead?.resultSummary)
          : ''

  const leadElapsed =
    !syncing && !needsUserCount && runningCount > 0 && lead && isRunning(lead)
      ? formatElapsed(lead.startedAt, now)
      : ''

  const hasUnread = unreadCompletedCount > 0 || items.some((item) => item.unread === true)

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-product-control
          data-testid="assistant-status-capsule"
          className="group flex min-h-11 min-w-0 max-w-full items-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8 sm:max-w-md [@media(hover:none)]:min-h-11"
        >
          <span
            data-testid="assistant-capsule-pill"
            className={cn(
              'oc-surface-glass flex min-w-0 max-w-full items-center gap-1.5 overflow-hidden rounded-full border border-border/70 px-2.5 py-1.5 text-meta text-fg transition-colors group-hover:border-border-strong sm:gap-2 sm:px-3',
              !syncing && needsUserCount > 0 && 'border-warning/40 bg-warning-soft/50',
              !syncing && !needsUserCount && !runningCount && unreadCompletedCount > 0 && 'border-accent/35 bg-accent-soft/45',
            )}
          >
            <span
              aria-hidden
              className={cn(
                'size-1.5 shrink-0 rounded-full',
                syncing
                  ? 'bg-faint'
                  : needsUserCount
                    ? 'oc-status-breathe bg-warning'
                    : runningCount
                      ? 'oc-status-breathe bg-success'
                      : hasUnreadNonSuccess && !hasUnreadSuccess
                        ? 'bg-warning'
                        : 'bg-accent',
              )}
            />
            <span className="min-w-0 truncate whitespace-nowrap font-medium min-[390px]:shrink-0">{label}</span>
            {leadElapsed && (
              <span
                data-testid="assistant-capsule-elapsed"
                className="hidden shrink-0 tabular-nums text-caption text-muted min-[360px]:inline"
              >
                {leadElapsed}
              </span>
            )}
            {subtitle && (
              <span
                data-testid="assistant-capsule-subtitle"
                className="hidden min-w-0 truncate text-muted min-[390px]:inline"
              >
                · {subtitle}
              </span>
            )}
            <ChevronDown aria-hidden size={13} className="shrink-0 text-muted" />
          </span>
        </button>
      </PopoverTrigger>
      <PopoverContent
        aria-label="后台任务"
        collisionPadding={12}
        className="oc-surface-popover z-[var(--z-popover-portal)] max-h-[min(65dvh,var(--radix-popover-content-available-height))] w-[min(24rem,calc(100vw-24px))] overflow-y-auto overscroll-contain rounded-2xl p-4"
      >
        <AssistantDrawerHeader
          tab={drawerTab}
          onTabChange={setDrawerTab}
          hasUnread={hasUnread}
          markAllRead={markAllRead}
          hasAuth={Boolean(auth)}
          prefsOpen={prefsOpen}
          onTogglePrefs={() => setPrefsOpen((v) => !v)}
        />
        {prefsOpen && auth && (
          <AssistantPreferencesPanel
            auth={auth}
            cachedPrefs={cachedPrefs}
            onPrefsChange={handlePrefsChange}
          />
        )}
        {drawerTab === 'artifacts' ? (
          <AssistantArtifactsTab auth={auth ?? null} onPreviewArtifact={onPreviewArtifact} />
        ) : (
          <>
            {auth && <LazyBoundary fallback={null}><Office auth={auth} key={epoch} /></LazyBoundary>}
            {auth && <AssistantSchedulesSection auth={auth} />}
            {syncing && (
              <div className="mb-2 flex items-center justify-between gap-2 rounded-xl bg-hover/60 px-2.5 py-1.5 text-meta text-muted">
                <span>正在同步任务进展</span>
                <button type="button" data-product-control className={control} onClick={refresh}>
                  刷新
                </button>
              </div>
            )}
            <ul className="divide-y divide-border">
              {sortedItems.map((item) => (
                <TaskRow
                  key={item.id}
                  auth={auth}
                  item={item}
                  now={now}
                  unread={isUnreadTerminal(item, unreadCompletedCount)}
                  onView={onView}
                  onPreviewArtifact={onPreviewArtifact}
                  cancelWorker={cancelWorker}
                  resolveConfirmation={resolveConfirmation}
                  retryWorker={retryWorker}
                  steerWorker={steerWorker}
                  markRead={markRead}
                />
              ))}
            </ul>
            {auth && <AssistantHistory auth={auth} key={epoch} />}
          </>
        )}
      </PopoverContent>
    </Popover>
  )
}

export type AssistantHeaderProps = {
  session: AssistantSession
  auth: AuthSession | null
  refreshTrigger?: number
  inflight?: AssistantInflightState
  onPreviewArtifact?: (artifact: AssistantArtifactRef) => void
}

export function AssistantHeader({
  session,
  auth,
  refreshTrigger,
  inflight: externalInflight,
  onPreviewArtifact,
}: AssistantHeaderProps) {
  const fallbackInflight = useAssistantInflight({
    enabled: !externalInflight && session.enabled,
    auth,
    refreshTrigger,
  })
  const inflight = externalInflight ?? fallbackInflight
  return (
    <WorkspaceShellHeader
      data-product-entry-scope="assistant-header"
      border="none"
      backdrop={false}
      contentClassName="justify-between gap-2 px-2.5 sm:px-5"
    >
      <div className="flex min-w-0 flex-1 items-center">
        <AssistantStatusCapsule
          {...inflight}
          auth={auth}
          onPreviewArtifact={onPreviewArtifact}
          onView={(targetId) => {
            if (!isAssistantPrimarySessionId(targetId)) {
              session.exit(targetId)
            }
          }}
        />
      </div>
      <button
        type="button"
        data-product-control
        data-testid="assistant-exit-workbench"
        onClick={() => session.exit()}
        className="oc-btn-tactile inline-flex min-h-11 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 text-meta font-medium text-muted outline-none hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8 [@media(hover:none)]:min-h-11"
      >
        <PanelsTopLeft aria-hidden size={15} strokeWidth={1.6} />
        完整工作台
      </button>
    </WorkspaceShellHeader>
  )
}
