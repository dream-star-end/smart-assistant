import type { PendingDecisionAction, PendingDecisionItem } from '@openclaude/protocol/browser'
import { ChevronDown, ChevronRight, ClipboardCheck, Layers } from 'lucide-react'
import { useId, useLayoutEffect, useRef, useState } from 'react'
import {
  type PendingDecisionsHubHandle,
  usePendingDecisionsHub,
} from '../../hooks/usePendingDecisionsHub'
import { fetchAuthenticatedJson } from '../../lib/api/http'
import type { TicketDetail, TicketRun } from '../../lib/taskboard'
import type { AuthSession } from '../../lib/types'
import { cn } from '../../lib/utils'
import { Button } from '../ui/Button'
import { isRoutineProjectDecision, projectDecisionState } from './assistantDecisionRouting'

type Submission = {
  item: PendingDecisionItem
  index: number
  action: PendingDecisionAction
}

const toggleClass =
  'flex min-h-11 w-full min-w-0 items-center gap-2 rounded-xl px-3 py-2 text-left text-body outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring'

function DecisionDetail({
  auth,
  item,
  busy,
  unavailable,
  onDecide,
  onRefresh,
}: {
  auth: AuthSession
  item: PendingDecisionItem
  busy: PendingDecisionAction | null
  unavailable: boolean
  onDecide: (action: PendingDecisionAction) => void
  onRefresh: () => void
}) {
  // The pending feed only carries a short summary. Read the full ticket on demand, never
  // promote a newly fetched version to an approval the user has not reviewed.
  const round = /^taskboard:(.+)@v(\d+)$/.exec(item.id)
  const version =
    round?.[2] ?? (typeof item.metadata.version === 'number' ? item.metadata.version : null)
  const priority = typeof item.metadata.priority === 'string' ? item.metadata.priority : null
  const [detail, setDetail] = useState<TicketDetail | 'loading' | 'stale' | 'failed' | null>(null)
  const request = useRef<AbortController | null>(null)
  useLayoutEffect(() => () => request.current?.abort(), [])

  const readTicket = async () => {
    if (!round || busy || request.current) return
    const controller = new AbortController()
    request.current = controller
    const epoch = auth.snapshot().epoch
    const current = () => !controller.signal.aborted && auth.snapshot().epoch === epoch
    setDetail('loading')
    try {
      const data = await fetchAuthenticatedJson<TicketDetail>(
        auth,
        `/api/board/tickets/${encodeURIComponent(round[1])}?expand=stage,execution`,
        { signal: controller.signal },
      )
      if (!current()) return
      const { ticket } = data
      if (
        ticket.id !== round[1] ||
        ticket.version !== Number(version) ||
        ticket.status !== 'waiting_human'
      ) {
        setDetail('stale')
      } else {
        // expand=execution contains metadata only. Load the actual, same-ticket
        // run on demand; never confuse an error or unrelated output with proof.
        if (data.execution?.id && data.execution.ticketId === ticket.id) {
          const { run } = await fetchAuthenticatedJson<{ run: TicketRun }>(
            auth,
            `/api/board/runs/${encodeURIComponent(data.execution.id)}`,
            { signal: controller.signal },
          )
          if (!current()) return
          if (run.ticketId !== ticket.id || run.id !== data.execution.id) {
            setDetail('stale')
            return
          }
          setDetail({ ...data, execution: run })
        } else setDetail({ ...data, execution: null })
      }
    } catch {
      if (current()) setDetail('failed')
    } finally {
      if (request.current === controller) request.current = null
    }
  }

  const full = typeof detail === 'object' ? detail : null
  const stage =
    full?.stage?.name ||
    (typeof item.metadata.stageName === 'string' ? item.metadata.stageName : null)
  const disabled = unavailable || !!busy || detail === 'loading' || detail === 'failed'
  return (
    <div className="min-w-0 space-y-2 px-3 pb-3 text-body text-fg [overflow-wrap:anywhere]">
      <div className="flex flex-wrap gap-x-2 text-meta text-muted">
        {priority && <span>{priority}</span>}
        {version != null && <span className="tabular-nums">版本 v{version}</span>}
        {stage && <span>{stage}</span>}
        <span>
          {item.metadata.approveTargetStatus === 'running'
            ? '批准后继续执行'
            : '批准后按流程推进或完成'}
        </span>
      </div>
      <div className="min-w-0 overflow-x-auto">
        <p className="whitespace-pre-wrap leading-relaxed">
          {full?.ticket.body || item.summary || '暂无任务说明'}
        </p>
      </div>
      {full && (
        <div className="rounded-lg bg-hover/60 px-2 py-1.5 text-meta">
          <strong>最近执行记录</strong>
          <p className="mt-1 whitespace-pre-wrap text-muted">
            {full.execution && full.execution.status !== 'succeeded'
              ? '最近一次执行尚未成功，请先核实。'
              : full.execution?.summary?.slice(0, 1000) ||
                '暂无可核实的执行摘要，请先补齐交付记录再决定。'}
          </p>
        </div>
      )}
      {detail === 'stale' ? (
        <div role="alert" className="text-meta text-warning">
          任务版本或状态已变更，请刷新后重新核对。
          <Button
            data-product-control
            variant="link"
            size="sm"
            className="max-sm:min-h-11"
            onClick={onRefresh}
          >
            刷新
          </Button>
        </div>
      ) : (
        <>
          {detail === 'failed' && (
            <output className="text-meta text-danger">未能读取完整任务，请重试。</output>
          )}
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            {round && !full && (
              <Button
                data-product-control
                variant="link"
                size="sm"
                className="mr-auto px-1 text-meta max-sm:min-h-11"
                disabled={!!busy}
                loading={detail === 'loading'}
                onClick={() => void readTicket()}
              >
                {detail === 'failed' ? '重新读取' : '查看完整任务'}
              </Button>
            )}
            {item.allowedActions.includes('deny') && (
              <Button
                data-product-control
                variant="secondary"
                size="sm"
                className="max-sm:min-h-11"
                disabled={disabled}
                loading={busy === 'deny'}
                onClick={() => onDecide('deny')}
              >
                退回
              </Button>
            )}
            <Button
              data-product-control
              variant="primary"
              size="sm"
              className="max-sm:min-h-11"
              disabled={disabled}
              loading={busy === 'approve'}
              onClick={() => onDecide('approve')}
            >
              批准
            </Button>
          </div>
        </>
      )}
    </div>
  )
}

export function AssistantDecisionQueue({
  auth,
  sharedHub,
}: {
  auth: AuthSession
  sharedHub?: PendingDecisionsHubHandle
}) {
  // Do not refetch on panel open; the capsule is already observing the shared list.
  const localHub = usePendingDecisionsHub({ auth, enabled: !sharedHub, pollIntervalMs: 0 })
  const hub = sharedHub ?? localHub
  const [owner, setOwner] = useState({ auth, generation: 0 })
  if (owner.auth !== auth) {
    setOwner({ auth, generation: owner.generation + 1 })
    return null
  }
  return <Queue key={`${owner.generation}:${hub.snapshot.authEpoch}`} auth={auth} hub={hub} />
}

function Queue({ auth, hub }: { auth: AuthSession; hub: PendingDecisionsHubHandle }) {
  const { snapshot, resolve, refresh } = hub
  const { authEpoch } = snapshot
  const [expanded, setExpanded] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [busy, setBusy] = useState<Submission | null>(null)
  const [failure, setFailure] = useState<{ id: string; message: string } | null>(null)
  const request = useRef<Submission | null>(null)
  useLayoutEffect(
    () => () => {
      request.current = null
    },
    [],
  )

  const listId = useId()
  const { rows, unavailable } = projectDecisionState(snapshot)
  // Optimistic removal in the shared hub must not tear down the last open row/error surface.
  if (busy && !rows.some((row) => row.id === busy.item.id)) {
    rows.splice(busy.index, 0, busy.item)
  }
  if (!rows.length && !failure && !unavailable) return null

  const decide = async (submission: Submission) => {
    const { item, action } = submission
    if (
      unavailable ||
      request.current ||
      auth.snapshot().epoch !== authEpoch ||
      !item.allowedActions.includes(action)
    )
      return
    request.current = submission
    setBusy(submission)
    setFailure(null)
    const current = () => request.current === submission && auth.snapshot().epoch === authEpoch
    const fail = (conflict = false) =>
      setFailure({
        id: item.id,
        message: conflict
          ? `「${item.title}」已变更或已被处理，请重新核对。`
          : `「${item.title}」提交失败，请重试。`,
      })
    try {
      // Preserve the composite decision id including @vN for the server-side CAS.
      const outcome = await resolve(item.id, action, {
        idempotencyKey: `web-assistant-${item.id}-${action}`,
        originChannel: 'web',
        ...(action === 'deny' ? { reason: '用户在个人助理中退回任务' } : {}),
      })
      if (!current() || outcome.staleAuth) return
      if (outcome.ok || outcome.conflict) setSelectedId(null)
      if (!outcome.ok) fail(outcome.conflict)
    } catch {
      if (current()) fail()
    } finally {
      if (current()) {
        request.current = null
        setBusy(null)
      }
    }
  }

  const reload = () => void refresh({ force: true })
  const inlineFailure =
    expanded && failure?.id === selectedId && rows.some((row) => row.id === selectedId)
  const notice = failure && (
    <div
      role="alert"
      className="flex items-center justify-between gap-2 px-3 py-1 text-meta text-danger"
    >
      <span className="min-w-0 [overflow-wrap:anywhere]">{failure.message}</span>
      <Button
        data-product-control
        variant="ghost"
        size="sm"
        className="max-sm:min-h-11"
        onClick={() => setFailure(null)}
      >
        知道了
      </Button>
    </div>
  )
  return (
    <section
      aria-label="项目待确认"
      data-testid="assistant-decision-queue"
      className="oc-surface-recessed min-w-0 shrink-0 rounded-xl text-fg"
    >
      {rows.length > 0 && (
        <button
          type="button"
          data-product-control
          aria-expanded={expanded}
          aria-controls={expanded ? listId : undefined}
          className={cn(toggleClass, 'min-h-12 font-medium')}
          onClick={() => setExpanded((value) => !value)}
        >
          <Layers aria-hidden size={17} strokeWidth={1.7} className="shrink-0 text-muted" />
          项目待确认
          <span className="rounded-full bg-accent-soft px-2 text-meta tabular-nums text-accent">{rows.length}</span>
          <span className="ml-auto text-meta text-muted">{expanded ? '收起' : '集中查看'}</span>
          {expanded ? (
            <ChevronDown aria-hidden size={15} />
          ) : (
            <ChevronRight aria-hidden size={15} />
          )}
        </button>
      )}
      {unavailable && (
        <div className="flex items-center justify-between gap-2 px-3 py-1 text-meta text-muted">
          <div>
            <output>项目待确认暂时无法同步</output>
            {rows.length > 0 && <p className="text-caption">当前为上次结果，同步后可操作。</p>}
          </div>
          <Button
            data-product-control
            variant="link"
            size="sm"
            className="max-sm:min-h-11"
            loading={snapshot.fetching}
            onClick={reload}
          >
            重试
          </Button>
        </div>
      )}
      {!inlineFailure && notice}
      {expanded && rows.length > 0 && (
        <ul id={listId} className="divide-y divide-border border-t border-border">
          {rows.map((item, index) => {
            const open = selectedId === item.id
            return (
              <li key={item.id} className="min-w-0">
                <button
                  type="button"
                  data-product-control
                  aria-expanded={open}
                  disabled={!!busy}
                  className={toggleClass}
                  onClick={() => setSelectedId(open ? null : item.id)}
                >
                  <ClipboardCheck aria-hidden size={15} className="shrink-0 text-muted" />
                  {!isRoutineProjectDecision(item) && (
                    <span className="shrink-0 text-caption text-warning">重要</span>
                  )}
                  <span
                    className={cn(
                      'min-w-0 flex-1',
                      open ? 'font-medium [overflow-wrap:anywhere]' : 'truncate',
                    )}
                  >
                    {item.title || '待核对任务'}
                  </span>
                  {open ? (
                    <ChevronDown aria-hidden size={14} />
                  ) : (
                    <ChevronRight aria-hidden size={14} />
                  )}
                </button>
                {open && (
                  <DecisionDetail
                    auth={auth}
                    item={item}
                    busy={busy?.action ?? null}
                    unavailable={unavailable}
                    onDecide={(action) => void decide({ item, index, action })}
                    onRefresh={reload}
                  />
                )}
                {open && inlineFailure && notice}
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
