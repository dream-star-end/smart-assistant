import {
  isAssistantPrimarySessionId,
  type AssistantArtifactRef,
  type AssistantConfirmationResolveRequest,
  type AssistantInflightItem,
  type AssistantWorkerRetryRequest,
} from '@openclaude/protocol/browser'
import { AlertTriangle, FileText, Sparkles } from 'lucide-react'
import { type ButtonHTMLAttributes, useState } from 'react'
import type { AuthSession } from '../../lib/types'
import { cn } from '../../lib/utils'
import { looksLikeRawShellNoise } from '../tool/shellSummary'
import { StatusPill } from '../ui/StatusPill'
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

function isNoiseLine(line: string): boolean {
  return (
    !line ||
    looksLikeRawShellNoise(line) ||
    /^(?:[A-Z]+_)+[A-Z_]+$|^(```|env [A-Z_]+=|lease\s+\S+)/.test(line)
  )
}

export function preview(value?: string): string {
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

export const isRunningTask = (item: AssistantInflightItem) =>
  item.state === 'running' || item.state === 'queued'

export const isTerminalTask = (item: AssistantInflightItem) =>
  item.state === 'completed' || item.state === 'failed' || item.state === 'cancelled'

export function isUnreadTerminal(item: AssistantInflightItem, unreadCompletedCount: number): boolean {
  if (!isTerminalTask(item)) return false
  if (typeof item.unread === 'boolean') return item.unread
  return unreadCompletedCount > 0
}

export function taskPriority(item: AssistantInflightItem, unreadCompletedCount: number): number {
  if (item.state === 'needs_user') return 0
  if (isRunningTask(item)) return 1
  if (isUnreadTerminal(item, unreadCompletedCount)) return 2
  return 3
}

function RowBtn({ className, ...props }: ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button type="button" data-product-control className={cn(TASK_ROW_CONTROL_CLASS, className)} {...props} />
}

type TaskRowActionsProps = Pick<
  AssistantTaskRowCallbacks,
  'onView' | 'cancelWorker' | 'resolveConfirmation' | 'retryWorker' | 'markRead'
> & {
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
}

function TaskRowActions({
  item, unread, expanded, readKey, drilldownTarget, preferInlineArtifact, hasInlineConfirm,
  canSteer, steerOpen, onToggleSteer,
  onView, cancelWorker, resolveConfirmation, retryWorker, markRead, onToggleDetail,
}: TaskRowActionsProps) {
  const [stop, setStop] = useState<'pending' | 'failed' | null>(null)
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
      {isRunningTask(item) &&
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
      {isTerminalTask(item) && unread && (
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
      {isTerminalTask(item) &&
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
  const preferInlineArtifact = Boolean(hasArtifacts && onPreviewArtifact)
  const elapsed = isRunningTask(item)
    ? formatElapsed(item.startedAt, now)
    : formatElapsed(item.startedAt, item.completedAt ?? item.updatedAt)

  const phaseText = preview(item.phase) || preview(item.liveHint)
  const needsUserCopy = preview(item.needsUserReason) || phaseText || '需要你确认后继续'
  const summaryCopy = preview(item.resultSummary) || preview(item.liveHint) || preview(item.phase)
  const route = preview(item.routeSummary)

  const fullNeedsUser =
    cleanDetailText(item.needsUserReason) || cleanDetailText(item.phase) || cleanDetailText(item.liveHint) || '需要你确认后继续'
  const fullSummary =
    cleanDetailText(item.resultSummary) || cleanDetailText(item.liveHint) || cleanDetailText(item.phase) || '处理结果已同步到当前对话'
  const fullPhase = cleanDetailText(item.phase) || cleanDetailText(item.liveHint) || '正在当前助理对话后台处理中'
  const inlineDetailText =
    item.state === 'needs_user' ? fullNeedsUser : isTerminalTask(item) ? fullSummary : fullPhase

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
          {unread && <StatusPill tone="running" variant="dot" size="sm" label="未读进展" className="shrink-0" />}
          <h3 className="text-section font-medium text-fg [overflow-wrap:anywhere]">
            {preview(item.title) || '后台任务'}
          </h3>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {elapsed && (
            <span data-testid={`assistant-task-elapsed-${item.id}`} className="text-caption tabular-nums text-muted">
              {elapsed}
            </span>
          )}
          <span
            className={cn(
              'shrink-0 rounded-full bg-hover px-2 py-0.5 text-caption font-medium text-muted',
              item.state === 'needs_user' &&
                (isBudgetConfirm ? 'bg-accent-soft text-accent' : 'bg-warning-soft text-warning'),
              item.state === 'failed' && 'bg-danger-soft/60 text-danger',
              isRunningTask(item) && 'bg-accent-soft text-accent',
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
        ) : isTerminalTask(item) ? (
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
          {auth && item.hasFullResult ? (
            <FullReport auth={auth} item={item} />
          ) : (
            <p className="whitespace-pre-wrap leading-relaxed [overflow-wrap:anywhere]">{inlineDetailText}</p>
          )}
          {item.state === 'needs_user' ? (
            <p className="text-caption text-warning">
              {item.confirmationId ? '请在当前对话的确认卡上选择。' : '请在当前对话中补充所需信息，无需离开助理模式。'}
            </p>
          ) : isRunningTask(item) ? (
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
