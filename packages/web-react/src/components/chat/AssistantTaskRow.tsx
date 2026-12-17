import {
  isAssistantPrimarySessionId,
  type AssistantArtifactRef,
  type AssistantConfirmationResolveRequest,
  type AssistantInflightItem,
  type AssistantWorkerRetryRequest,
} from '@openclaude/protocol/browser'
import {
  AlertTriangle, Check, ChevronRight, CircleCheck, CircleStop, Clock3,
  Ellipsis, FileText, MessageCircleQuestion, PenLine, Radar, Sparkles,
} from 'lucide-react'
import { type ButtonHTMLAttributes, useState } from 'react'
import type { AuthSession } from '../../lib/types'
import { cn } from '../../lib/utils'
import { Button } from '../ui/Button'
import { StatusPill } from '../ui/StatusPill'
import { cleanDetailText, formatElapsed, isRunningTask, isTerminalTask, preview, taskProgress, taskTitle } from './assistantTaskPresentation'
import { FullReport } from './AssistantHistory'
import { AssistantWorkerSteerBox } from './AssistantWorkerSteerBox'

const labels: Record<AssistantInflightItem['state'], string> = {
  running: '进行中',
  queued: '排队中',
  needs_user: '待你确认',
  completed: '已完成',
  failed: '已失败',
  cancelled: '已停止',
}

export const TASK_ROW_CONTROL_CLASS =
  'oc-btn-tactile inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg px-2.5 text-meta font-medium outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8 [@media(hover:none)]:min-h-11'

export type AssistantTaskRowCallbacks = {
  onView: (id: string) => void
  onPreviewArtifact?: (artifact: AssistantArtifactRef) => void
  cancelWorker: (jobId: string, parentSessionId?: string) => Promise<boolean>
  resolveConfirmation?: (
    confirmationId: string,
    action: AssistantConfirmationResolveRequest['action'],
  ) => Promise<boolean>
  retryWorker?: (jobId: string, options?: AssistantWorkerRetryRequest) => Promise<boolean>
  steerWorker?: (jobId: string, message: string, parentSessionId?: string) => Promise<boolean>
  markRead?: (jobId: string) => Promise<boolean>
}

export type AssistantTaskRowProps = AssistantTaskRowCallbacks & {
  auth?: AuthSession | null
  item: AssistantInflightItem
  now: number
  unread: boolean
}

function resolveDrilldownTarget(item: AssistantInflightItem): string | undefined {
  for (const candidate of [item.sessionId, item.parentSessionId]) {
    if (candidate && !isAssistantPrimarySessionId(candidate)) return candidate
  }
  return undefined
}

function RowBtn({ className, ...props }: ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button type="button" data-product-control className={cn(TASK_ROW_CONTROL_CLASS, className)} {...props} />
}

type TaskRowActionsProps = Pick<
  AssistantTaskRowCallbacks,
  'onView' | 'cancelWorker' | 'resolveConfirmation' | 'retryWorker' | 'markRead'
> & {
  item: AssistantInflightItem
  expanded: boolean
  readKey: string
  drilldownTarget: string | undefined
  hasInlineConfirm: boolean
  onToggleDetail: (shouldMarkRead?: boolean) => void
}

function TaskRowActions({
  item, expanded, readKey, drilldownTarget, hasInlineConfirm,
  onView, cancelWorker, resolveConfirmation, retryWorker, markRead, onToggleDetail,
}: TaskRowActionsProps) {
  const [stop, setStop] = useState<'asking' | 'pending' | 'failed' | null>(null)
  const [confirmState, setConfirmState] = useState<'confirm' | 'confirm_light' | 'cancel' | 'failed' | null>(null)
  const [retryState, setRetryState] = useState<'normal' | 'escalate' | 'failed' | null>(null)

  const canCancel =
    item.kind === 'worker' &&
    (isRunningTask(item) || (item.state === 'needs_user' && !hasInlineConfirm)) &&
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
    setConfirmState((await resolveConfirmation(item.confirmationId, action).catch(() => false)) ? null : 'failed')
  }

  const handleRetry = async (escalateModel: boolean) => {
    if (!item.jobId || !retryWorker) return
    setRetryState(escalateModel ? 'escalate' : 'normal')
    const ok = await retryWorker(item.jobId, escalateModel ? { escalateModel: true } : {}).catch(() => false)
    setRetryState(ok ? null : 'failed')
  }

  return (
    <div className="flex flex-wrap items-center justify-end gap-1 pt-0.5">
      {inlineError && <output className="mr-auto text-meta text-danger">{inlineError}</output>}
      {canCancel && (stop === 'asking' || stop === 'pending' ? (
        <div className="w-full rounded-xl bg-hover/60 px-3 py-2">
          <p className="text-meta text-fg">确定停止这项任务？其他任务不受影响。</p>
          <div className="mt-1 flex flex-wrap justify-end gap-1">
            <RowBtn disabled={stop === 'pending'} onClick={() => setStop(null)}>继续处理</RowBtn>
            <Button
              type="button"
              data-product-control
              variant="danger"
              size="sm"
              disabled={stop === 'pending'}
              onClick={async () => {
                setStop('pending')
                const ok = await cancelWorker(canCancel, item.parentSessionId).catch(() => false)
                setStop(ok ? null : 'failed')
              }}
            >
              {stop === 'pending' ? '正在停止…' : '确认停止'}
            </Button>
          </div>
        </div>
      ) : (
        <RowBtn className="mr-auto text-muted hover:text-danger" onClick={() => setStop('asking')}>停止</RowBtn>
      ))}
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
      {isRunningTask(item) && drilldownTarget && (
        <RowBtn className="bg-accent-soft text-accent" onClick={() => onView(drilldownTarget)}>
          查看
        </RowBtn>
      )}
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
    </div>
  )
}

export function AssistantTaskRow({
  item, now, unread, onView, onPreviewArtifact, auth,
  cancelWorker, resolveConfirmation, retryWorker, steerWorker, markRead,
}: AssistantTaskRowProps) {
  const [expanded, setExpanded] = useState(false)
  const [steerOpen, setSteerOpen] = useState(false)
  const drilldownTarget = resolveDrilldownTarget(item)
  const readKey = item.jobId || item.id
  const hasInlineConfirm = Boolean(item.state === 'needs_user' && item.confirmationId && resolveConfirmation)
  const isBudgetConfirm = item.state === 'needs_user' && item.confirmationKind === 'budget'
  const canSteer = Boolean(item.kind === 'worker' && isRunningTask(item) && item.jobId && steerWorker)
  const hasArtifacts = Boolean(item.artifacts && item.artifacts.length > 0)
  const terminal = isTerminalTask(item)
  const running = isRunningTask(item)
  const needsUser = item.state === 'needs_user'
  const completed = item.state === 'completed'
  const title = taskTitle(item)
  const status = item.reviewReport && completed ? '复查回报' : labels[item.state]
  const elapsed = isRunningTask(item)
    ? formatElapsed(item.startedAt, now)
    : formatElapsed(item.startedAt, item.completedAt ?? item.updatedAt)

  const progress = taskProgress(item)
  const summary = preview(item.resultSummary) || preview(item.liveHint)
  const reason = cleanDetailText(item.needsUserReason) || progress || '需要你确认后继续'
  const route = preview(item.routeSummary)
  const detail = needsUser ? reason : terminal
    ? cleanDetailText(item.resultSummary) || cleanDetailText(item.liveHint) || cleanDetailText(item.phase) || status
    : [cleanDetailText(item.phase), cleanDetailText(item.liveHint)]
        .filter((text, i, all) => text && all.indexOf(text) === i).join('\n') || status
  const caption = terminal ? summary : progress === title ? preview(item.phase) : progress
  const showCaption = !expanded && !needsUser && (!completed || unread)
  const inlineLabel = terminal ? (expanded ? '收起摘要' : '展开摘要') : (expanded ? '收起详情' : '查看详情')
  const toggleInlineDetail = (shouldMarkRead = false) => {
    if (!expanded && shouldMarkRead) void markRead?.(readKey)
    setExpanded(!expanded)
  }

  return (
    <li
      data-testid={`assistant-task-row-${item.id}`}
      className={cn(
        'min-w-0 space-y-1.5 py-1',
        needsUser && 'rounded-2xl border p-2.5',
        needsUser && (isBudgetConfirm ? 'border-accent/35 bg-accent-soft/45' : 'border-warning/20 bg-warning-soft/60'),
      )}
    >
      <div className="flex min-w-0 items-center gap-0.5 rounded-xl hover:bg-hover/60">
        <button
          type="button"
          data-product-control
          data-testid={`assistant-task-open-${item.id}`}
          aria-expanded={expanded}
          aria-label={needsUser ? `${inlineLabel}：${title}` : inlineLabel}
          title={`${status} · ${title}`}
          onClick={() => toggleInlineDetail(unread || (needsUser && item.unread))}
          className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-xl py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring min-[381px]:gap-2.5"
        >
          {completed ? (
            <CircleCheck aria-hidden size={18} className="shrink-0 text-success" />
          ) : needsUser ? (
            isBudgetConfirm ? <Sparkles aria-hidden size={20} className="shrink-0 text-accent" />
              : <MessageCircleQuestion aria-hidden size={20} className="shrink-0 text-warning" />
          ) : (
            <span className={cn(
              'grid size-8 shrink-0 place-items-center rounded-xl min-[381px]:size-9',
              item.state === 'failed' ? 'oc-icon-badge oc-icon-badge-danger' :
                item.state === 'running' ? 'oc-icon-badge oc-icon-badge-info' : 'bg-hover text-muted',
            )}>
              {item.state === 'running' ? <Radar aria-hidden size={19} /> :
                item.state === 'queued' ? <Clock3 aria-hidden size={18} /> :
                  item.state === 'failed' ? <AlertTriangle aria-hidden size={18} /> : <CircleStop aria-hidden size={18} />}
            </span>
          )}
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-center gap-1.5">
              {unread && <StatusPill status="unread" label="未读进展" />}
              <span className={cn('min-w-0 text-section text-fg', completed ? 'font-medium' : 'font-semibold',
                expanded || needsUser ? '[overflow-wrap:anywhere]' : 'truncate')}>
                {title}
              </span>
              {item.reviewReport && completed && <span className="shrink-0 text-caption text-muted">复查回报</span>}
            </span>
            {showCaption && (
              <span className="mt-0.5 block truncate text-meta text-muted">
                {(item.state === 'queued' || item.state === 'failed' || item.state === 'cancelled') && caption && caption !== title
                  ? `${status} · ` : ''}
                {caption && caption !== title ? caption : status}
              </span>
            )}
          </span>
          {elapsed && (
            <span data-testid={`assistant-task-elapsed-${item.id}`}
              className="shrink-0 font-mono text-caption tabular-nums text-muted max-[339px]:sr-only">
              {elapsed}
            </span>
          )}
          {!running && (!terminal || !drilldownTarget) && (
            <ChevronRight aria-hidden size={15} className={cn('shrink-0 text-muted', expanded && 'rotate-90')} />
          )}
        </button>
        {running && (
          <RowBtn
            className="px-0 text-muted hover:text-fg sm:min-w-8"
            data-testid={canSteer ? `assistant-steer-toggle-${item.id}` : undefined}
            aria-label={canSteer ? '补充要求' : '更多操作'}
            title={canSteer ? '补充要求与任务操作' : '更多操作'}
            aria-expanded={canSteer ? steerOpen : expanded}
            onClick={() => {
              if (canSteer) {
                setSteerOpen(!steerOpen)
                setExpanded(true)
              } else toggleInlineDetail()
            }}
          >
            {expanded && canSteer ? <PenLine aria-hidden size={16} /> : <Ellipsis aria-hidden size={18} />}
          </RowBtn>
        )}
        {terminal && unread && markRead && (
          <RowBtn aria-label="知道了" title="知道了" className="px-0 text-muted hover:text-success sm:min-w-8"
            onClick={() => void markRead(readKey)}>
            <Check aria-hidden size={16} />
          </RowBtn>
        )}
        {terminal && drilldownTarget && (
          <RowBtn aria-label={unread ? '查看产出' : '查看'} title={unread ? '查看产出' : '查看'}
            className="px-0 text-muted hover:text-accent sm:min-w-8"
            onClick={() => {
              if (unread) void markRead?.(readKey)
              onView(drilldownTarget)
            }}>
            <ChevronRight aria-hidden size={16} />
          </RowBtn>
        )}
      </div>
      {needsUser && (
        <div className="space-y-1">
          {!expanded && <p className="whitespace-pre-wrap text-body text-fg [overflow-wrap:anywhere]">{reason}</p>}
          {isBudgetConfirm ? (
            <p className="text-meta font-medium text-accent">预计耗时或资源消耗较高</p>
          ) : item.riskAlert ? (
            <p className="flex items-center gap-1 text-meta font-medium text-warning">
              <AlertTriangle aria-hidden size={13} />涉及重要操作，请先确认
            </p>
          ) : null}
        </div>
      )}
      {expanded && (
        <div data-testid={`assistant-task-detail-${item.id}`}
          className="space-y-1.5 rounded-xl bg-hover/60 px-3 py-2.5 text-body text-fg [overflow-wrap:anywhere]">
          <p className="text-meta text-muted">{status}{elapsed && ` · 用时 ${elapsed}`}</p>
          {auth && item.hasFullResult ? (
            <FullReport auth={auth} item={item} />
          ) : (
            <p className="whitespace-pre-wrap leading-relaxed">{detail}</p>
          )}
          {route && <p className="text-meta text-muted">{route}</p>}
          {needsUser && !hasInlineConfirm && !drilldownTarget ? (
            <p className="text-meta text-warning">
              {item.confirmationId ? '请在当前对话的确认卡上选择。' : '请在当前对话中补充所需信息，无需离开助理模式。'}
            </p>
          ) : running ? (
            <p className="text-meta text-muted">任务正在后台推进，完成后会自动同步到当前对话。</p>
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

      {(!running || expanded) && !completed && (
        <TaskRowActions
          item={item}
          expanded={expanded}
          readKey={readKey}
          drilldownTarget={drilldownTarget}
          hasInlineConfirm={hasInlineConfirm}
          onView={onView}
          cancelWorker={cancelWorker}
          resolveConfirmation={resolveConfirmation}
          retryWorker={retryWorker}
          markRead={markRead}
          onToggleDetail={toggleInlineDetail}
        />
      )}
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
