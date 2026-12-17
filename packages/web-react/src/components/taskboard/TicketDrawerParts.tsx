import { Check, X } from 'lucide-react'
import type { Ticket, TicketStatus, TicketType } from '../../lib/taskboard'
import { cn } from '../../lib/utils'
import { Markdown } from "../../hooks/sharedRenderers";
import { IconButton } from "../ui";
import {
  FOUR_COLUMNS,
  type FourColumnId,
  canDropTicketToColumn,
  fourColumnStepIndex,
  getColumnTransitionDisabledReason,
} from './fourColumnModel'

export function drawerStatusTone(
  status: TicketStatus,
): 'danger' | 'success' | 'warning' | 'info' | 'accent' | 'neutral' {
  if (status === 'blocked') return 'danger'
  if (status === 'done') return 'success'
  if (status === 'waiting_human') return 'warning'
  if (status === 'running') return 'info'
  if (status === 'ready') return 'accent'
  return 'neutral'
}

export function TicketMarkdown({
  children,
  testId,
}: {
  children: string
  testId?: string
}) {
  // 正文里的 h1/h2 压到 text-section:它们是单据描述里的小节,不能比单据标题(text-title)还醒目(审计 T-18 ③)。
  // Markdown 内部的 `.prose h2 { font-size: 1.28em }` 是未分层样式,会压过任何分层 utility,所以这里必须带 `!`。
  return (
    <div
      data-testid={testId}
      className="text-body text-fg [&_.prose]:text-body! [&_.prose_h1]:text-section! [&_.prose_h1]:mt-4! [&_.prose_h1]:mb-1! [&_.prose_h2]:text-section! [&_.prose_h2]:mt-4! [&_.prose_h2]:mb-1! [&_.prose_h3]:text-body! [&_.prose_h3]:mt-3! [&_.prose_h3]:mb-1! [&_blockquote]:border-l-2 [&_blockquote]:border-border [&_blockquote]:pl-3 [&_blockquote]:text-muted [&_code]:rounded [&_code]:bg-hover [&_code]:px-1 [&_ol]:list-decimal [&_ol]:pl-5 [&_pre]:overflow-x-auto [&_ul]:list-disc [&_ul]:pl-5"
    >
      <Markdown readOnly>{children}</Markdown>
    </div>
  )
}

/** 抽屉顶部常驻的一行:编号 + 关闭。移动端贴底抽屉没有 Esc,遮罩只剩顶部 15%,必须有它(审计 T-05)。 */
export function DrawerBar({
  label,
  onClose,
}: {
  label: string
  ticketType?: TicketType
  onClose: () => void
}) {
  return (
    <div className="sticky top-0 z-10 flex shrink-0 items-center justify-between gap-2 border-b border-border/70 bg-surface px-4 py-2.5">
      <div className="flex min-w-0 items-center gap-2">
        <p className="inline-flex min-w-0 items-center truncate rounded-md bg-hover px-2 py-0.5 font-mono text-caption font-medium tracking-tight text-muted tabular-nums">
          {label}
        </p>
      </div>
      <IconButton
        type="button"
        size="sm"
        shape="square"
        aria-label="关闭"
        data-testid="ticket-drawer-close"
        onClick={onClose}
      >
        <X size={16} />
      </IconButton>
    </div>
  );
}

/** 顶部 4 步任务进度条（待开始 → 排队中 → 运行中 → 已完成），仅开放后端状态机允许可达的目标列。 */
export function TicketFourStepBar({
  ticket,
  onMoveColumn,
}: {
  ticket: Ticket
  onMoveColumn?: (ticket: Ticket, target: FourColumnId) => void
}) {
  const activeIdx = fourColumnStepIndex(ticket.status)
  const canceled = ticket.status === 'canceled'
  return (
    <nav
      aria-label="任务进度"
      data-testid="ticket-progress-steps"
      className="oc-surface-recessed rounded-xl p-1.5 sm:p-2"
    >
      <ol className="grid grid-cols-4 gap-1">
        {FOUR_COLUMNS.map((step, idx) => {
          const isCurrent = !canceled && idx === activeIdx
          const isCompleted = !canceled && activeIdx > idx
          const reachable = canDropTicketToColumn(ticket, step.id)
          const disabledReason =
            !isCurrent && !reachable ? getColumnTransitionDisabledReason(ticket, step.id) : null
          const clickable = Boolean(onMoveColumn) && !isCurrent && reachable
          return (
            <li key={step.id} className="min-w-0">
              <button
                type="button"
                disabled={!clickable}
                aria-current={isCurrent ? 'step' : undefined}
                aria-disabled={!clickable && !isCurrent ? true : undefined}
                title={disabledReason ?? undefined}
                data-testid={`ticket-step-${step.id}`}
                onClick={() => {
                  if (clickable) onMoveColumn?.(ticket, step.id)
                }}
                className={cn(
                  'flex w-full items-center justify-center gap-0.5 rounded-lg px-1 py-1.5 text-caption font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring sm:gap-1 sm:px-2 [@media(hover:none)]:min-h-11',
                  isCurrent
                    ? 'bg-surface text-fg shadow-xs ring-1 ring-border'
                    : !reachable
                      ? 'cursor-not-allowed text-faint/55 opacity-60'
                      : isCompleted
                        ? 'text-success hover:bg-hover/70'
                        : 'text-faint hover:bg-hover/60 hover:text-muted',
                  !clickable && reachable && 'cursor-default',
                )}
              >
                {isCompleted ? (
                  <Check size={12} strokeWidth={2.2} className="shrink-0" aria-hidden="true" />
                ) : (
                  <span className="tabular-nums opacity-70">{idx + 1}</span>
                )}
                <span className="truncate">{step.title}</span>
              </button>
            </li>
          )
        })}
      </ol>
    </nav>
  )
}
