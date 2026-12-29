import { ArrowDown, ArrowLeftRight, BadgeCheck, ChevronDown, Flag, History, MessageSquare, Play } from 'lucide-react'
import { type ReactNode, memo, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useDeveloperMode } from '../../lib/developerMode'
import {
  RUN_STATUS_LABEL,
  RUN_TRIGGER_LABEL,
  type TicketComment,
  type TicketRun,
  type TimelineItem,
  assigneeLabel,
  formatActivityLine,
  formatDurationMs,
  formatRunReferenceCost,
  skipReasonLabel,
} from '../../lib/taskboard'
import {
  TIMELINE_FILTERS,
  type TicketTimelineFilter,
  type TicketTimelineGroup,
  type TicketTimelineKind,
  type TicketTimelineNode,
  buildTicketTimeline,
  formatShanghaiAbsolute,
  formatTimelineTime,
  isTimelineCommentLong,
  timelineAuthorLabel,
  timelineSourcesFromItems,
} from '../../lib/ticketTimeline'
import { Markdown } from '../../hooks/sharedRenderers'
import { Badge, Button, ListSkeleton } from '../ui'
import { isErrorCopy, runNotice, wasStopped } from './runNotices'
import { humanizeActivityText } from './fourColumnModel'

const TicketMarkdown = memo(function TicketMarkdown({
  children,
  testId,
}: {
  children: string
  testId?: string
}) {
  return (
    <div
      data-testid={testId}
      className="min-w-0 max-w-full text-body text-fg break-words [&_.prose]:max-w-full [&_.prose]:text-body! [&_.prose_h1]:mt-3! [&_.prose_h1]:mb-1! [&_.prose_h1]:text-section! [&_.prose_h2]:mt-3! [&_.prose_h2]:mb-1! [&_.prose_h2]:text-section! [&_.prose_h3]:mt-2! [&_.prose_h3]:mb-1! [&_.prose_h3]:text-body! [&_a]:break-all [&_blockquote]:border-l-2 [&_blockquote]:border-border [&_blockquote]:pl-3 [&_blockquote]:text-muted [&_code]:rounded [&_code]:bg-hover [&_code]:px-1 [&_ol]:list-decimal [&_ol]:pl-5 [&_p]:break-words [&_pre]:max-w-full [&_pre]:overflow-x-auto [&_ul]:list-disc [&_ul]:pl-5"
    >
      <Markdown readOnly>{children}</Markdown>
    </div>
  )
})

/** 抽屉里乐观插入、还没拿到服务端回执的评论 id 前缀(见 TicketDrawer.submitComment)。 */
export const LOCAL_COMMENT_ID_PREFIX = 'local-'

export function isLocalComment(comment: Pick<TicketComment, 'id'>): boolean {
  return comment.id.startsWith(LOCAL_COMMENT_ID_PREFIX)
}

const FILTER_LABEL: Record<TicketTimelineFilter, string> = {
  all: '全部',
  comment: '评论',
  status: '状态',
  run: '执行',
}

function useNow(refreshMs = 60_000): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (refreshMs <= 0) return
    const timer = setInterval(() => setNow(Date.now()), refreshMs)
    return () => clearInterval(timer)
  }, [refreshMs])
  return now
}

function kindLabel(kind: TicketTimelineKind): string {
  if (kind === 'comment') return '评论'
  if (kind === 'approval') return '审批'
  if (kind === 'status') return '状态变更'
  if (kind === 'run_start') return '开始执行'
  if (kind === 'run_end') return '执行结束'
  return '动态'
}

function dotClass(node: TicketTimelineNode): string {
  if (node.kind === 'comment') return 'oc-icon-badge oc-icon-badge-accent'
  if (node.kind === 'approval') return 'oc-icon-badge oc-icon-badge-success'
  if (node.kind === 'status') return 'oc-icon-badge oc-icon-badge-warning'
  if (node.kind === 'run_start') return 'oc-icon-badge oc-icon-badge-info'
  if (node.kind === 'run_end') {
    if (wasStopped(node.run?.error)) return 'oc-icon-badge'
    const status = node.run?.status
    if (status === 'failed' || status === 'timeout')
      return 'oc-icon-badge oc-icon-badge-danger'
    if (status === 'skipped') return 'oc-icon-badge oc-icon-badge-warning'
    if (status === 'succeeded') return 'oc-icon-badge oc-icon-badge-success'
    return 'oc-icon-badge oc-icon-badge-info'
  }
  return 'oc-icon-badge'
}

function KindIcon({ kind }: { kind: TicketTimelineKind }) {
  const props = { size: 12, 'aria-hidden': true as const }
  if (kind === 'comment') return <MessageSquare {...props} />
  if (kind === 'approval') return <BadgeCheck {...props} />
  if (kind === 'status') return <ArrowLeftRight {...props} />
  if (kind === 'run_start') return <Play {...props} />
  if (kind === 'run_end') return <Flag {...props} />
  return <History {...props} />
}

export type TimelineAuthorRole = 'agent' | 'human' | 'system'

export function resolveTimelineAuthorRole(
  kind?: string | null,
  author?: string | null,
): TimelineAuthorRole {
  const normKind = typeof kind === 'string' ? kind.trim().toLowerCase() : ''
  if (normKind === 'agent' || normKind.startsWith('agent:')) return 'agent'
  if (
    normKind === 'human' ||
    normKind === 'user' ||
    normKind.startsWith('human:') ||
    normKind.startsWith('user:')
  ) {
    return 'human'
  }

  const normAuthor = typeof author === 'string' ? author.trim().toLowerCase() : ''
  if (normAuthor === 'agent' || normAuthor.startsWith('agent:')) return 'agent'
  if (
    normAuthor === 'human' ||
    normAuthor === 'user' ||
    normAuthor.startsWith('human:') ||
    normAuthor.startsWith('user:')
  ) {
    return 'human'
  }
  return 'system'
}

function authorChipClass(kind?: string | null, author?: string | null): string {
  const role = resolveTimelineAuthorRole(kind, author)
  if (role === 'agent') return 'oc-badge-craft bg-accent-soft text-accent'
  if (role === 'human') return 'oc-badge-craft bg-hover text-fg'
  return 'oc-badge-craft bg-hover text-muted'
}

export function authorChipText(kind?: string | null, author?: string | null): '专家' | '我' | '系统' {
  const role = resolveTimelineAuthorRole(kind, author)
  if (role === 'agent') return '专家'
  if (role === 'human') return '我'
  return '系统'
}

function TimelineTime({
  value,
  title,
  pending,
  now,
}: {
  value: number
  title: string
  pending: boolean
  now: number
}) {
  if (pending) return <span className="shrink-0 text-caption text-faint">发送中…</span>
  return (
    <time
      dateTime={new Date(value).toISOString()}
      title={title}
      className="shrink-0 cursor-default text-caption text-faint tabular-nums"
    >
      {formatTimelineTime(value, now)}
      <span className="sr-only">（{title}）</span>
    </time>
  )
}

function stageText(
  node: TicketTimelineNode,
  stageById: Map<string, string>,
  stageName: string | null,
): string | null {
  if (node.stageId) {
    const named = stageById.get(node.stageId)
    if (named) return named
    if (node.run && stageName) return stageName
  } else if (node.run && stageName) {
    return stageName
  }
  if (node.stageHint && !node.stageId) return node.stageHint
  return null
}

/** Bound the estimate too: long hidden results are never fully parsed on mount. */
function isLongText(text: string): boolean {
  return text.length > 1200 || isTimelineCommentLong(text.slice(0, 1200))
}

function DeferredCollapse({
  preview,
  long,
  children,
}: { preview: string; long: boolean; children: ReactNode }) {
  const contentId = useId()
  const [open, setOpen] = useState(false)
  const [mounted, setMounted] = useState(false)
  if (!long) return <>{children}</>
  const prefix = preview
    .slice(0, 320)
    .replace(/[\uD800-\uDBFF]$/, '')
    .replace(/```[\s\S]*$/, '')
    .trim()
  return (
    <div className="min-w-0">
      <div id={contentId}>
        {mounted && <div hidden={!open}>{children}</div>}
        {!open && (
          <div className="relative max-h-40 overflow-hidden">
            <p
              className="whitespace-pre-wrap text-body text-muted"
              data-testid="ticket-result-preview"
            >
              {prefix || '内容较长，展开查看完整结果。'}
            </p>
            <div
              aria-hidden
              data-testid="ticket-comment-fade"
              className="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-gradient-to-t from-surface to-transparent"
            />
          </div>
        )}
      </div>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="min-h-11"
        data-testid="ticket-comment-expand"
        aria-expanded={open}
        aria-controls={contentId}
        onClick={() => {
          setMounted(true)
          setOpen((value) => !value)
        }}
      >
        {open ? '收起' : '展开'}
      </Button>
    </div>
  )
}

function CollapsibleMarkdown({
  body,
  testId,
}: {
  body: string
  testId?: string
}) {
  return (
    <DeferredCollapse preview={body} long={isLongText(body)}>
      <TicketMarkdown testId={testId}>{body}</TicketMarkdown>
    </DeferredCollapse>
  )
}

function runStatusTone(status: string): 'success' | 'danger' | 'warning' | 'info' | 'neutral' {
  if (status === 'succeeded') return 'success'
  if (status === 'failed' || status === 'timeout') return 'danger'
  if (status === 'skipped') return 'warning'
  if (status === 'running' || status === 'queued') return 'info'
  return 'neutral'
}

function SystemRunPreview({ preview }: { preview: NonNullable<TicketRun['preview']> }) {
  return (
    <div
      className="oc-surface-recessed rounded-xl px-3 py-2.5"
      data-testid="ticket-run-preview"
    >
      <p className="text-caption text-muted">
        实时进展
        {preview.lastActivityAt
          ? ` · ${new Date(preview.lastActivityAt).toLocaleTimeString()}`
          : ''}
      </p>
      {preview.toolNames.length > 0 && (
        <p className="mt-1 break-words text-caption text-faint">
          正在调用：{preview.toolNames.join('、')}
        </p>
      )}
      {preview.text && (
        <p className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words text-body">
          {preview.text}
        </p>
      )}
    </div>
  )
}

function SystemRunTechDetails({
  run,
  stageName,
  duration,
  tokens,
  developerMode,
}: {
  run: TicketRun
  stageName: string | null | undefined
  duration: string | null
  tokens: string | null
  developerMode: boolean
}) {
  return (
    <details
      open={developerMode}
      className="group mt-0.5 rounded-lg border border-border/55 bg-bg/50 px-2.5 py-1.5 text-caption text-muted"
      data-testid="ticket-run-tech-details"
    >
      <summary className="flex cursor-pointer select-none items-center justify-between gap-2 text-caption font-medium text-faint hover:text-muted [&::-webkit-details-marker]:hidden">
        <span>技术明细</span>
        <ChevronDown
          size={12}
          aria-hidden="true"
          className="shrink-0 transition-transform duration-150 group-open:rotate-180"
        />
      </summary>
      <div className="mt-1.5 flex flex-col gap-1 border-t border-border/50 pt-1.5">
        {stageName && <p className="text-caption text-muted">处理环节：{stageName}</p>}
        <p className="text-caption text-muted break-words">
          {[!duration ? '耗时未记录' : null, tokens ?? '用量未记录'].filter(Boolean).join(' · ')}
        </p>
        <p className="text-caption text-muted break-all" data-testid="ticket-run-models">
          执行模型：{run.actualModels?.length ? run.actualModels.join('、') : '未记录'}
        </p>
        {developerMode && (run.contextSha256 || run.contextVersion != null) && (
          <p className="break-words text-caption text-faint" data-testid="ticket-run-context">
            项目上下文版本 v{run.contextVersion ?? '—'}
            {run.contextSha256 ? `（指纹 ${run.contextSha256.slice(0, 12)}）` : ''}
          </p>
        )}
      </div>
    </details>
  )
}

function SystemRun({
  run,
  stageName,
  compact,
  developerMode,
}: {
  run: TicketRun
  stageName: string | null | undefined
  compact: boolean
  developerMode: boolean
}) {
  const cancelled = wasStopped(run.error)
  const output = run.outputMd?.trim() || (isErrorCopy(run, run.summary) ? null : run.summary)
  const duration = formatDurationMs(run.durationMs)
  const costText = formatRunReferenceCost(run)
  const skip = skipReasonLabel(run.skipReason)
  const tokens =
    run.tokensIn == null && run.tokensOut == null
      ? null
      : `token ${run.tokensIn ?? '—'} / ${run.tokensOut ?? '—'}`
  const triggerText = humanizeActivityText(RUN_TRIGGER_LABEL[run.trigger] ?? run.trigger)
  if (compact) {
    return (
      <div className="min-w-0" data-testid="ticket-run-detail">
        <p className="text-caption text-muted">
          {triggerText} · 开始运行
        </p>
      </div>
    )
  }
  const badgeLabel =
    run.stopRequested && (run.status === 'running' || run.status === 'queued')
      ? '停止处理中'
      : cancelled
        ? '已停止'
        : (RUN_STATUS_LABEL[run.status] ?? run.status)
  return (
    <div className="flex min-w-0 flex-col gap-1.5" data-testid="ticket-run-detail">
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge tone={cancelled ? 'neutral' : runStatusTone(run.status)} size="sm">
          {badgeLabel}
        </Badge>
        <span className="text-caption text-faint">{triggerText}</span>
        {duration && <span className="text-caption tabular-nums text-faint">· {duration}</span>}
        {costText && <span className="text-caption text-faint">· {costText}</span>}
      </div>
      {run.settling && run.status !== 'running' && run.status !== 'queued' && (
        <p className="text-caption text-muted" data-testid="ticket-run-settling">
          执行仍在收尾，结果归档后可重试。
        </p>
      )}
      {run.status === 'running' && run.preview && <SystemRunPreview preview={run.preview} />}
      {skip && <p className="text-body text-warning">跳过：{skip}</p>}
      {output && <CollapsibleMarkdown testId="ticket-run-md" body={output} />}
      {run.error && (
        <p className={cancelled ? 'text-body text-muted' : 'break-words whitespace-pre-wrap text-body text-danger'}>
          {runNotice(run)}
        </p>
      )}
      <SystemRunTechDetails
        run={run}
        stageName={stageName}
        duration={duration}
        tokens={tokens}
        developerMode={developerMode}
      />
    </div>
  )
}

function CommentBody({
  comment,
  measured = true,
}: {
  comment: TicketComment
  /** 同组多条评论由外层一起量高度，这里不再各折一次。 */
  measured?: boolean
}) {
  const pending = isLocalComment(comment)
  return (
    <div
      data-testid="ticket-timeline-item"
      data-kind="comment"
      data-pending={pending ? 'true' : undefined}
      className={`min-w-0 ${pending ? 'opacity-70' : ''}`}
    >
      {measured ? (
        <CollapsibleMarkdown testId="ticket-comment-md" body={comment.body} />
      ) : (
        <TicketMarkdown testId="ticket-comment-md">{comment.body}</TicketMarkdown>
      )}
    </div>
  )
}

function activityText(node: TicketTimelineNode): string {
  if (!node.activity) return kindLabel(node.kind)
  const line = formatActivityLine(node.activity)
  const who = assigneeLabel(node.activity.actorId) ?? node.activity.actor
  const normalized =
    who === 'unidentified' && line.startsWith('unidentified')
      ? `${timelineAuthorLabel(node.author, node.authorKind)}${line.slice('unidentified'.length)}`
      : line
  return humanizeActivityText(normalized)
}

function NodeBody({
  node,
  stageById,
  stageName,
  developerMode,
}: {
  node: TicketTimelineNode
  stageById: Map<string, string>
  stageName: string | null
  developerMode: boolean
}) {
  if (node.kind === 'comment' && node.comment) return <CommentBody comment={node.comment} />
  if (node.run) {
    return (
      <div data-testid="ticket-timeline-item" data-kind={node.kind} className="min-w-0">
        <SystemRun
          run={node.run}
          stageName={stageText(node, stageById, stageName)}
          compact={node.runPhase === 'start'}
          developerMode={developerMode}
        />
      </div>
    )
  }
  return (
    <div data-testid="ticket-timeline-item" data-kind={node.kind} className="min-w-0">
      <p className="text-body text-fg break-words">{activityText(node)}</p>
    </div>
  )
}

function GroupHeader({
  group,
  stageById,
  stageName,
  now,
}: {
  group: TicketTimelineGroup
  stageById: Map<string, string>
  stageName: string | null
  now: number
}) {
  const first = group.nodes[0]
  const last = group.nodes[group.nodes.length - 1]
  if (!first || !last) return null
  const pending = group.nodes.some((node) => node.comment && isLocalComment(node.comment))
  const startAbs = formatShanghaiAbsolute(first.createdAt)
  const endAbs = formatShanghaiAbsolute(last.createdAt)
  const title = startAbs === endAbs ? startAbs : `${startAbs} – ${endAbs}`
  const stage = stageText(first, stageById, stageName)
  return (
    <div className="flex min-w-0 items-start justify-between gap-2">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <span className="text-caption font-medium text-fg">{kindLabel(first.kind)}</span>
        <span className="inline-flex min-w-0 items-center gap-1">
          <span className="max-w-40 truncate text-caption text-muted">
            {timelineAuthorLabel(first.author, first.authorKind, pending)}
          </span>
          <span
            data-testid="ticket-timeline-author-chip"
            className={`shrink-0 rounded-full px-1.5 py-0.5 text-caption font-medium ${authorChipClass(first.authorKind, first.author)}`}
          >
            {authorChipText(first.authorKind, first.author)}
          </span>
        </span>
        {stage && (
          <Badge tone="neutral" size="sm">
            {stage}
          </Badge>
        )}
      </div>
      <TimelineTime value={last.createdAt} title={title} pending={pending} now={now} />
    </div>
  )
}

function stackedCommentPreview(group: TicketTimelineGroup): { text: string; long: boolean } | null {
  if (
    group.nodes.length < 2 ||
    !group.nodes.every((node) => node.kind === 'comment' && node.comment)
  )
    return null
  let text = ''
  let total = 0
  let long = false
  for (const node of group.nodes) {
    const body = node.comment!.body
    total += body.length + 1
    long ||= isLongText(body)
    if (text.length < 1200) text += `${text ? '\n' : ''}${body.slice(0, 1200 - text.length)}`
  }
  return { text, long: long || total > 1200 || isTimelineCommentLong(text) }
}

function GroupBodies({
  group,
  stageById,
  stageName,
  developerMode,
}: {
  group: TicketTimelineGroup
  stageById: Map<string, string>
  stageName: string | null
  developerMode: boolean
}) {
  const stacked = stackedCommentPreview(group)
  if (stacked) {
    return (
      <div className="mt-1 min-w-0">
        <DeferredCollapse preview={stacked.text} long={stacked.long}>
          <div className="flex min-w-0 flex-col gap-2">
            {group.nodes.map((node) =>
              node.comment ? (
                <CommentBody key={node.id} comment={node.comment} measured={false} />
              ) : null,
            )}
          </div>
        </DeferredCollapse>
      </div>
    )
  }
  return (
    <div className="mt-1 flex min-w-0 flex-col gap-2">
      {group.nodes.map((node) => (
        <NodeBody
          key={node.id}
          node={node}
          stageById={stageById}
          stageName={stageName}
          developerMode={developerMode}
        />
      ))}
    </div>
  )
}

function TimelineGroupView({
  group,
  stageById,
  stageName,
  now,
  isFirst,
  isLast,
  developerMode,
}: {
  group: TicketTimelineGroup
  stageById: Map<string, string>
  stageName: string | null
  now: number
  isFirst: boolean
  isLast: boolean
  developerMode: boolean
}) {
  const head = group.nodes[0]
  if (!head) return null
  const richCard = head.kind === 'comment' || head.kind === 'run_end'
  const lineClass =
    isFirst && isLast ? 'hidden' : isFirst ? 'top-3 bottom-0' : isLast ? 'top-0 h-3' : 'inset-y-0'
  return (
    <li data-testid="ticket-timeline-group" className="relative flex gap-3">
      <div className="relative w-6 shrink-0">
        <span
          className={`absolute left-1/2 w-px -translate-x-1/2 bg-border/80 ${lineClass}`}
          aria-hidden
        />
        <span
          className={`relative z-10 mt-0.5 size-6 rounded-full ${dotClass(head)}`}
          title={kindLabel(head.kind)}
        >
          <KindIcon kind={head.kind} />
        </span>
      </div>
      <div className="min-w-0 flex-1 pb-4">
        <GroupHeader group={group} stageById={stageById} stageName={stageName} now={now} />
        <div
          className={
            richCard
              ? "mt-1.5 rounded-lg border border-border/70 bg-surface px-3.5 py-2.5"
              : "mt-1.5 rounded-lg bg-hover/40 px-3 py-2"
          }
        >
          <GroupBodies
            group={group}
            stageById={stageById}
            stageName={stageName}
            developerMode={developerMode}
          />
        </div>
      </div>
    </li>
  )
}

function TimelineFilterBar({
  filter,
  counts,
  onSelect,
  onJumpLatest,
}: {
  filter: TicketTimelineFilter
  counts: Record<TicketTimelineFilter, number>
  onSelect: (id: TicketTimelineFilter) => void
  onJumpLatest: () => void
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <div
        className="oc-surface-recessed inline-flex flex-wrap items-center gap-0.5 rounded-full p-0.5"
        role="tablist"
        aria-label="时间线筛选"
      >
        {TIMELINE_FILTERS.map((id) => {
          const selected = filter === id
          const count = counts[id]
          return (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={selected}
              data-testid={`ticket-timeline-filter-${id}`}
              className={`rounded-full px-2.5 py-1 text-caption tabular-nums transition-[background-color,color,box-shadow] duration-150 outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11 ${
                selected ? 'oc-segmented-thumb font-medium text-fg' : 'text-muted hover:text-fg'
              }`}
              onClick={() => onSelect(id)}
            >
              {FILTER_LABEL[id]}
              {count ? ` ${count}` : ''}
            </button>
          )
        })}
      </div>
      <button
        type="button"
        data-testid="ticket-timeline-jump"
        className="oc-btn-tactile ml-auto inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-caption font-medium text-accent hover:bg-accent-soft/60 [@media(hover:none)]:min-h-11"
        onClick={onJumpLatest}
      >
        <ArrowDown size={12} aria-hidden />
        跳到最新
      </button>
    </div>
  )
}

export function TicketTimeline({
  items,
  loading,
  stageName,
  stageById,
  composer,
}: {
  items: TimelineItem[]
  loading: boolean
  stageName: string | null
  stageById: Map<string, string>
  /** 评论输入区。放在时间线末尾，发表后新评论排在旧→新的最后。 */
  composer?: ReactNode
}) {
  const [developerMode] = useDeveloperMode()
  const [filter, setFilter] = useState<TicketTimelineFilter>('all')
  const now = useNow()
  const endRef = useRef<HTMLDivElement>(null)
  const seenLocal = useRef(new Set<string>())
  const model = useMemo(() => {
    const sources = timelineSourcesFromItems(items)
    const byId = new Map(sources.runs.map((run) => [run.id, run]))
    const comments = sources.comments.map((comment) => {
      const run = comment.authorKind === 'agent' && comment.runId ? byId.get(comment.runId) : null
      return run && isErrorCopy(run, comment.body) ? { ...comment, body: runNotice(run) } : comment
    })
    return buildTicketTimeline(comments, sources.runs, sources.events, { filter })
  }, [filter, items])

  useEffect(() => {
    let fresh = false
    for (const item of items) {
      if (item.kind !== 'comment' || !isLocalComment(item.comment)) continue
      if (seenLocal.current.has(item.comment.id)) continue
      seenLocal.current.add(item.comment.id)
      fresh = true
    }
    if (!fresh) return
    endRef.current?.scrollIntoView({ block: 'nearest' })
  }, [items])

  const emptyText =
    filter === 'all' ? '还没有评论或动态。你可以在下方先写一条。' : '这个筛选下还没有记录。'

  return (
    <div
      className="flex min-w-0 max-w-full shrink-0 flex-col gap-3 overflow-x-hidden border-t border-border/70 pt-3.5"
      data-testid="ticket-timeline"
      data-filter={filter}
    >
      <TimelineFilterBar
        filter={filter}
        counts={model.counts}
        onSelect={setFilter}
        onJumpLatest={() => endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })}
      />

      {loading && items.length === 0 ? (
        <ListSkeleton rows={3} variant="row" />
      ) : model.groups.length === 0 ? (
        <p className="oc-surface-recessed rounded-xl border border-dashed border-border/80 px-3.5 py-4 text-center text-caption text-muted">
          {emptyText}
        </p>
      ) : (
        <ol className="m-0 flex list-none flex-col p-0" aria-label="任务时间线">
          {model.groups.map((group, index) => (
            <TimelineGroupView
              key={group.id}
              group={group}
              stageById={stageById}
              stageName={stageName}
              now={now}
              isFirst={index === 0}
              isLast={index === model.groups.length - 1}
              developerMode={developerMode}
            />
          ))}
        </ol>
      )}
      <div ref={endRef} className="min-w-0">
        {composer}
      </div>
    </div>
  )
}
