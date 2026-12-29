import {
  isAssistantPrimarySessionId,
  type AssistantArtifactRef,
} from '@openclaude/protocol/browser'
import { ChevronDown, PanelsTopLeft } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useAssistantInflight, type AssistantInflightState } from '../../hooks/useAssistantInflight'
import { usePendingDecisionsHub } from '../../hooks/usePendingDecisionsHub'
import type { AssistantSession } from '../../hooks/useAssistantSession'
import type { AuthSession } from '../../lib/types'
import { cn } from '../../lib/utils'
import { LazyBoundary } from '../ChunkErrorBoundary'
import { createRetryableLazy } from '../ui/retryableLazy'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/Popover'
import { WorkspaceShellHeader } from '../ui/WorkspaceShellHeader'
import { projectDecisionState } from './assistantDecisionRouting'
import type { AssistantTaskRowCallbacks } from './AssistantTaskRow'
import { formatElapsed, isRunningTask, isUnreadTerminal, taskPriority, taskProgress, taskTitle } from './assistantTaskPresentation'

const Desk = createRetryableLazy(() => import('./AssistantDeskPanel'))

export { formatElapsed }

type InflightSlice = Pick<
  AssistantInflightState,
  'items' | 'runningCount' | 'needsUserCount' | 'unreadCompletedCount' | 'health' | 'cancelWorker' | 'refresh'
> &
  Pick<
    AssistantTaskRowCallbacks,
    'markRead' | 'resolveConfirmation' | 'retryWorker' | 'steerWorker'
  > & {
    markAllRead?: () => Promise<boolean>
  }

export type CapsuleProps = InflightSlice & {
  onView: (id: string) => void
  onPreviewArtifact?: (artifact: AssistantArtifactRef) => void
  onOpenCluster?: () => void
  auth?: AuthSession | null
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

export function AssistantStatusCapsule(props: CapsuleProps) {
  const { health, items, runningCount, needsUserCount, unreadCompletedCount, auth } = props
  const [open, setOpen] = useState(false)
  // Same controller as the in-chat banner. No second poller or request on opening the drawer.
  const projectHub = usePendingDecisionsHub({ auth, pollIntervalMs: 0 })
  const projects = useMemo(() => projectDecisionState(projectHub.snapshot), [projectHub.snapshot])
  const projectLabel = projects.unavailable
    ? '项目待同步'
    : projects.rows.length > 0
      ? `项目待确认（${projects.rows.length}）`
      : ''
  const syncing = health === 'degraded'
  const hasActive = runningCount > 0 || items.some(isRunningTask)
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

  if (!auth && !hasIndicator && !(open && sortedItems.length > 0)) return null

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
          : projectLabel || '助理事务'

  const subtitle = syncing || !lead
    ? ''
    : needsUserCount
      ? taskTitle(lead)
      : runningCount
        ? taskProgress(lead) || taskTitle(lead)
        : unreadCompletedCount
          ? taskTitle(lead)
          : ''

  const leadElapsed =
    !syncing && !needsUserCount && runningCount > 0 && lead && isRunningTask(lead)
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
            {hasIndicator && projectLabel && (
              <span
                data-testid="assistant-capsule-projects"
                className="shrink-0 rounded-full bg-accent-soft px-1.5 text-caption font-medium tabular-nums text-accent"
              >
                <span className="sr-only">项目</span>
                {projects.unavailable ? '待同步' : `待审 ${projects.rows.length}`}
              </span>
            )}
            {leadElapsed && !projectLabel && (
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
        className="oc-surface-popover z-[var(--z-popover-portal)] flex max-h-[min(42rem,85dvh,var(--radix-popover-content-available-height))] w-[min(24rem,calc(100vw-24px))] flex-col overflow-hidden rounded-2xl p-0"
      >
        <LazyBoundary fallback={<p className="p-4 text-meta text-muted">正在打开个人助理…</p>}>
          <Desk
            {...props}
            items={sortedItems}
            projectHub={projectHub}
            now={now}
            hasUnread={hasUnread}
            onClose={() => setOpen(false)}
          />
        </LazyBoundary>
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
  onOpenCluster?: () => void
}

export function AssistantHeader({
  session,
  auth,
  refreshTrigger,
  inflight: externalInflight,
  onPreviewArtifact,
  onOpenCluster,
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
          onOpenCluster={onOpenCluster}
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
