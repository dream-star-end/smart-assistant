import type { AssistantInflightItem } from '@openclaude/protocol'
import { ChevronDown, PanelsTopLeft } from 'lucide-react'
import { useState } from 'react'
import { useAssistantInflight } from '../../hooks/useAssistantInflight'
import type { AssistantSession } from '../../hooks/useAssistantSession'
import type { AuthSession } from '../../lib/types'
import { cn } from '../../lib/utils'
import { looksLikeRawShellNoise } from '../tool/shellSummary'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/Popover'
import { WorkspaceShellHeader } from '../ui/WorkspaceShellHeader'

const labels = {
  running: '进行中', queued: '排队中', needs_user: '待你确认',
  completed: '已完成', failed: '已失败', cancelled: '已停止',
}

type CapsuleProps = Pick<ReturnType<typeof useAssistantInflight>,
  'items' | 'runningCount' | 'needsUserCount' | 'unreadCompletedCount' | 'health' | 'cancelWorker' | 'refresh'
> & { onView: (id: string) => void }

function preview(value?: string) {
  const line = value?.trim().split('\n', 1)[0]?.trim()
  if (!line || looksLikeRawShellNoise(line) || /^(?:[A-Z]+_)+[A-Z_]+$|^(```|env [A-Z_]+=|lease\s+\S+)/.test(line)) return ''
  return line
}

const running = (item: AssistantInflightItem) => item.state === 'running' || item.state === 'queued'
const control = 'oc-btn-tactile min-h-11 min-w-11 rounded-lg px-2.5 text-meta font-medium outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8'

function TaskRow({ item, onView, cancelWorker }: Pick<CapsuleProps, 'onView' | 'cancelWorker'> & {
  item: AssistantInflightItem
}) {
  const [stop, setStop] = useState<'pending' | 'failed' | null>(null)
  const target = item.sessionId || item.parentSessionId
  const jobId = item.kind === 'worker' && (running(item) || item.state === 'needs_user') && item.jobId
  const hint = preview(item.liveHint) || preview(item.needsUserReason)
  const route = preview(item.routeSummary)
  return (
    <li className="space-y-1.5 py-3 first:pt-0 last:pb-0">
      <div className="flex items-start justify-between gap-3">
        <h3 className="text-section font-medium text-fg [overflow-wrap:anywhere]">{preview(item.title) || '后台任务'}</h3>
        <span className={cn('shrink-0 rounded-full bg-hover px-2 py-0.5 text-caption text-muted',
          item.state === 'needs_user' && 'bg-warning-soft text-warning',
          item.state === 'failed' && 'text-danger', running(item) && 'bg-accent-soft text-accent')}>
          {labels[item.state]}
        </span>
      </div>
      {hint && <p className="text-body text-muted [overflow-wrap:anywhere]">{hint}</p>}
      {route && <p className="text-meta text-faint [overflow-wrap:anywhere]">{route}</p>}
      {(jobId || target) && (
        <div className="flex items-center justify-end gap-1">
          {stop === 'failed' && <output className="mr-auto text-meta text-muted">没能停止，请重试</output>}
          {jobId && (
            <button type="button" data-product-control className={cn(control, 'text-muted hover:text-danger')}
              disabled={stop === 'pending'}
              onClick={async () => {
                setStop('pending')
                setStop(await cancelWorker(jobId, item.parentSessionId) ? null : 'failed')
              }}>
              {stop === 'pending' ? '正在停止…' : '停止'}
            </button>
          )}
          {target && <button type="button" data-product-control className={cn(control, 'bg-accent-soft text-accent')}
            onClick={() => onView(target)}>查看</button>}
        </div>
      )}
    </li>
  )
}

export function AssistantStatusCapsule({
  health, items, runningCount, needsUserCount, unreadCompletedCount, onView, cancelWorker, refresh,
}: CapsuleProps) {
  const syncing = health === 'degraded'
  // Completed rows are also returned after acknowledgement. They must not pin an idle pill.
  if (!syncing && !runningCount && !needsUserCount && !unreadCompletedCount) return null
  const lead = items.find(item => item.state === 'needs_user') ?? items.find(running) ?? items[0]
  const title = preview(lead?.title)
  const label = syncing ? '状态同步中' : needsUserCount ? `待你确认（${needsUserCount}）`
    : runningCount ? `后台处理中（${runningCount}）` : '有新进展'
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" data-product-control data-testid="assistant-status-capsule"
          className="group flex min-h-11 min-w-0 max-w-full items-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring sm:max-w-sm">
          <span className="oc-surface-glass flex min-w-0 items-center gap-2 rounded-full px-3 py-1.5 text-meta text-muted group-hover:text-fg">
            <span aria-hidden className={cn('oc-status-breathe size-1.5 shrink-0 rounded-full',
              syncing ? 'bg-faint' : needsUserCount ? 'bg-warning' : 'bg-success')} />
            <span className="shrink-0 font-medium">{label}</span>
            {!syncing && title && <span className="hidden min-w-0 truncate text-faint min-[430px]:block">· {title}</span>}
            <ChevronDown aria-hidden size={13} className="shrink-0 text-faint" />
          </span>
        </button>
      </PopoverTrigger>
      <PopoverContent aria-label="后台任务" collisionPadding={12}
        className="oc-surface-popover z-[var(--z-popover-portal)] max-h-[min(65dvh,var(--radix-popover-content-available-height))] w-[min(23rem,calc(100vw-24px))] overflow-y-auto overscroll-contain rounded-2xl p-4">
        {syncing && <div className="flex items-center justify-between text-meta text-muted">
          正在同步任务进展
          <button type="button" data-product-control className={control} onClick={refresh}>刷新</button>
        </div>}
        <ul className="divide-y divide-border">
          {items.map(item => <TaskRow key={item.id} item={item} onView={onView} cancelWorker={cancelWorker} />)}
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
    <WorkspaceShellHeader data-product-entry-scope="assistant-header" border="none" backdrop={false}
      contentClassName="justify-between gap-1 px-2.5 sm:px-5">
      <AssistantStatusCapsule {...inflight} onView={session.exit} />
      <button type="button" data-product-control onClick={() => session.exit()}
        className="oc-btn-tactile ml-auto inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-meta text-faint outline-none hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8">
        <PanelsTopLeft aria-hidden size={15} strokeWidth={1.6} />
        完整工作台
      </button>
    </WorkspaceShellHeader>
  )
}
