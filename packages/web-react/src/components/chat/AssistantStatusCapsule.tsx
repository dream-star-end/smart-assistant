import { isAssistantPrimarySessionId, type AssistantInflightItem } from '@openclaude/protocol/browser'
import { AlertTriangle, CheckCheck, ChevronDown, PanelsTopLeft } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useAssistantInflight } from '../../hooks/useAssistantInflight'
import type { AssistantSession } from '../../hooks/useAssistantSession'
import type { AuthSession } from '../../lib/types'
import { cn } from '../../lib/utils'
import { looksLikeRawShellNoise } from '../tool/shellSummary'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/Popover'
import { StatusPill } from '../ui/StatusPill'
import { WorkspaceShellHeader } from '../ui/WorkspaceShellHeader'

const labels: Record<AssistantInflightItem['state'], string> = {
  running: '进行中',
  queued: '排队中',
  needs_user: '待你确认',
  completed: '已完成',
  failed: '已失败',
  cancelled: '已停止',
}

type InflightSlice = Pick<
  ReturnType<typeof useAssistantInflight>,
  'items' | 'runningCount' | 'needsUserCount' | 'unreadCompletedCount' | 'health' | 'cancelWorker' | 'refresh'
> & {
  markRead?: (jobId: string) => Promise<boolean>
  markAllRead?: () => Promise<boolean>
}

export type CapsuleProps = InflightSlice & {
  onView: (id: string) => void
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
  if (!line || isNoiseLine(line)) {
    return ''
  }
  return line
}

function cleanDetailText(value?: string): string {
  if (!value) return ''
  return value
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => !isNoiseLine(line))
    .join('\n')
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

function TaskRow({
  item,
  now,
  unread,
  onView,
  cancelWorker,
  markRead,
}: Pick<CapsuleProps, 'onView' | 'cancelWorker' | 'markRead'> & {
  item: AssistantInflightItem
  now: number
  unread: boolean
}) {
  const [stop, setStop] = useState<'pending' | 'failed' | null>(null)
  const [expanded, setExpanded] = useState(false)
  const drilldownTarget = resolveDrilldownTarget(item)
  const readKey = item.jobId || item.id
  const canCancel = item.kind === 'worker' && (isRunning(item) || item.state === 'needs_user') && item.jobId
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
        item.state === 'needs_user' && '-mx-1.5 rounded-xl bg-warning-soft/45 px-2.5 py-2.5',
      )}
    >
      <div className="flex items-start justify-between gap-2.5">
        <div className="flex min-w-0 items-center gap-1.5">
          {unread && (
            <StatusPill
              tone="running"
              variant="dot"
              size="sm"
              label="未读进展"
              className="shrink-0"
            />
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
              item.state === 'needs_user' && 'bg-warning-soft text-warning',
              item.state === 'failed' && 'bg-danger-soft/60 text-danger',
              isRunning(item) && 'bg-accent-soft text-accent',
              item.state === 'completed' && 'bg-success-soft/70 text-success',
            )}
          >
            {labels[item.state]}
          </span>
        </div>
      </div>

      {!expanded &&
        (item.state === 'needs_user' ? (
          <div className="space-y-1.5">
            <p className="text-body text-fg [overflow-wrap:anywhere]">{needsUserCopy}</p>
            {item.riskAlert && (
              <span className="inline-flex items-center gap-1 rounded-full bg-warning-soft px-2 py-0.5 text-caption font-medium text-warning">
                <AlertTriangle aria-hidden size={12} />
                涉及重要操作，请先确认
              </span>
            )}
          </div>
        ) : isTerminal(item) ? (
          summaryCopy && <p className="text-body text-muted [overflow-wrap:anywhere]">{summaryCopy}</p>
        ) : (
          phaseText && <p className="text-body text-muted [overflow-wrap:anywhere]">{phaseText}</p>
        ))}

      {expanded && !drilldownTarget && (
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
          <p className="whitespace-pre-wrap leading-relaxed [overflow-wrap:anywhere]">{inlineDetailText}</p>
          {item.state === 'needs_user' ? (
            <p className="text-caption text-warning">请在当前对话中直接回复确认，无需离开助理模式。</p>
          ) : isRunning(item) ? (
            <p className="text-caption text-muted">任务正在后台推进，完成后会自动同步到当前对话。</p>
          ) : null}
        </div>
      )}

      {route && <p className="text-meta text-muted/80 [overflow-wrap:anywhere]">{route}</p>}

      <div className="flex flex-wrap items-center justify-end gap-1 pt-0.5">
        {stop === 'failed' && <output className="mr-auto text-meta text-danger">没能停止，请重试</output>}
        {canCancel && (
          <button
            type="button"
            data-product-control
            className={cn(control, 'text-muted hover:text-danger')}
            disabled={stop === 'pending'}
            onClick={async () => {
              setStop('pending')
              setStop((await cancelWorker(canCancel, item.parentSessionId)) ? null : 'failed')
            }}
          >
            {stop === 'pending' ? '正在停止…' : '停止'}
          </button>
        )}
        {item.state === 'needs_user' &&
          (drilldownTarget ? (
            <button
              type="button"
              data-product-control
              className={cn(control, 'bg-warning-soft text-warning hover:bg-warning-soft/80')}
              onClick={() => {
                if (item.unread === true) void markRead?.(readKey)
                onView(drilldownTarget)
              }}
            >
              去处理
            </button>
          ) : (
            <button
              type="button"
              data-product-control
              aria-expanded={expanded}
              className={cn(control, 'bg-warning-soft text-warning hover:bg-warning-soft/80')}
              onClick={() => toggleInlineDetail(item.unread === true)}
            >
              {expanded ? '收起详情' : '查看详情'}
            </button>
          ))}
        {isRunning(item) &&
          (drilldownTarget ? (
            <button
              type="button"
              data-product-control
              className={cn(control, 'bg-accent-soft text-accent')}
              onClick={() => onView(drilldownTarget)}
            >
              查看
            </button>
          ) : (
            <button
              type="button"
              data-product-control
              aria-expanded={expanded}
              className={cn(control, 'text-muted hover:text-fg')}
              onClick={() => toggleInlineDetail(false)}
            >
              {expanded ? '收起详情' : '查看详情'}
            </button>
          ))}
        {isTerminal(item) && unread && (
          <>
            <button
              type="button"
              data-product-control
              className={cn(control, 'text-muted hover:text-fg')}
              onClick={() => {
                void markRead?.(readKey)
              }}
            >
              知道了
            </button>
            {drilldownTarget ? (
              <button
                type="button"
                data-product-control
                className={cn(control, 'bg-accent-soft text-accent')}
                onClick={() => {
                  void markRead?.(readKey)
                  onView(drilldownTarget)
                }}
              >
                查看产出
              </button>
            ) : (
              <button
                type="button"
                data-product-control
                aria-expanded={expanded}
                className={cn(control, 'bg-accent-soft text-accent')}
                onClick={() => toggleInlineDetail(true)}
              >
                {expanded ? '收起摘要' : '展开摘要'}
              </button>
            )}
          </>
        )}
        {isTerminal(item) &&
          !unread &&
          (drilldownTarget ? (
            <button
              type="button"
              data-product-control
              className={cn(control, 'text-muted hover:text-fg')}
              onClick={() => onView(drilldownTarget)}
            >
              查看
            </button>
          ) : (
            <button
              type="button"
              data-product-control
              aria-expanded={expanded}
              className={cn(control, 'text-muted hover:text-fg')}
              onClick={() => toggleInlineDetail(false)}
            >
              {expanded ? '收起摘要' : '展开摘要'}
            </button>
          ))}
      </div>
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
  cancelWorker,
  markRead,
  markAllRead,
  refresh,
}: CapsuleProps) {
  const [open, setOpen] = useState(false)
  const syncing = health === 'degraded'
  const hasActive = runningCount > 0 || items.some(isRunning)
  const now = useLiveNow(hasActive)

  const sortedItems = useMemo(
    () =>
      [...items].sort((a, b) => {
        const diff = taskPriority(a, unreadCompletedCount) - taskPriority(b, unreadCompletedCount)
        return diff !== 0 ? diff : b.updatedAt - a.updatedAt
      }),
    [items, unreadCompletedCount],
  )

  const hasIndicator = syncing || runningCount > 0 || needsUserCount > 0 || unreadCompletedCount > 0

  useEffect(() => {
    if (open && !hasIndicator && sortedItems.length === 0) {
      setOpen(false)
    }
  }, [open, hasIndicator, sortedItems.length])

  // Completed rows are also returned after acknowledgement. They must not pin an idle pill.
  if (!hasIndicator && !(open && sortedItems.length > 0)) return null

  const lead = sortedItems[0]
  const label = syncing
    ? '状态同步中'
    : needsUserCount
      ? `待你确认（${needsUserCount}）`
      : runningCount
        ? `后台处理中（${runningCount}）`
        : unreadCompletedCount
          ? `已完成（${unreadCompletedCount}）`
          : '后台任务'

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
        <div className="mb-2.5 flex items-center justify-between gap-2 border-b border-border/60 pb-2">
          <span className="text-meta font-semibold text-fg">后台任务</span>
          <div className="flex items-center gap-1">
            {hasUnread && markAllRead && (
              <button
                type="button"
                data-product-control
                data-testid="assistant-mark-all-read"
                className={cn(control, 'gap-1 text-accent')}
                onClick={() => {
                  void markAllRead()
                }}
              >
                <CheckCheck aria-hidden size={14} />
                全部已读
              </button>
            )}
          </div>
        </div>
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
              item={item}
              now={now}
              unread={isUnreadTerminal(item, unreadCompletedCount)}
              onView={onView}
              cancelWorker={cancelWorker}
              markRead={markRead}
            />
          ))}
        </ul>
      </PopoverContent>
    </Popover>
  )
}

export type AssistantHeaderProps = {
  session: AssistantSession
  auth: AuthSession | null
  refreshTrigger?: number
}

export function AssistantHeader({ session, auth, refreshTrigger }: AssistantHeaderProps) {
  const inflight = useAssistantInflight({ enabled: session.enabled, auth, refreshTrigger })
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
