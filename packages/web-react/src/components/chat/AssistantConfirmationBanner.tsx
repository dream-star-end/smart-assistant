import type {
  AssistantConfirmationResolveRequest,
  AssistantInflightItem,
  BrowserHandoffResumeWhen,
} from '@openclaude/protocol/browser'
import { AlertTriangle, Globe, Sparkles } from 'lucide-react'
import { useMemo, useRef, useState } from 'react'
import {
  type ResolveAssistantPendingDecisionResult,
  filterAndDedupeAssistantPendingDecisions,
} from '../../hooks/useAssistantPendingDecisions'
import type {
  AssistantPendingDecisionAction,
  AssistantPendingDecisionItem,
} from '../../lib/assistantMode'
import { cn } from '../../lib/utils'
import { looksLikeRawShellNoise } from '../tool/shellSummary'
import { Button } from '../ui/Button'
import type { AssistantBrowserTakeoverTarget } from './AssistantBrowserTakeoverModal'
import { isRoutineProjectDecision } from './assistantDecisionRouting'

export type AssistantConfirmationBannerProps = {
  items: readonly AssistantInflightItem[]
  resolveConfirmation: (
    confirmationId: string,
    action: AssistantConfirmationResolveRequest['action'],
  ) => Promise<boolean>
  pendingDecisions?: readonly AssistantPendingDecisionItem[]
  /** Opt in only when the assistant task tab exposes the queue for this account. */
  decisionQueueAvailable?: boolean
  resolvePendingDecision?: (
    id: string,
    decision: AssistantPendingDecisionAction,
  ) => Promise<ResolveAssistantPendingDecisionResult>
  onOpenBrowserTakeover?: (target: AssistantBrowserTakeoverTarget) => void
}

type BannerEntry =
  | {
      kind: 'assistant_confirmation'
      id: string
      item: AssistantInflightItem
      confirmationKind: 'risk' | 'budget'
    }
  | {
      kind: 'platform_decision'
      id: string
      decision: AssistantPendingDecisionItem
    }
  | {
      kind: 'browser_handoff'
      id: string
      decision: AssistantPendingDecisionItem
    }

function isNoiseLine(line: string): boolean {
  return (
    !line ||
    looksLikeRawShellNoise(line) ||
    /^(?:[A-Z]+_)+[A-Z_]+$|^(```|env [A-Z_]+=|lease\s+\S+)/.test(line)
  )
}

function firstCleanLine(value?: string): string {
  if (!value) return ''
  for (const raw of value.split('\n')) {
    const line = raw.trim()
    if (line && !isNoiseLine(line)) return line
  }
  return ''
}

function buildBrowserTakeoverTarget(
  decision: AssistantPendingDecisionItem,
  nonce: number,
): AssistantBrowserTakeoverTarget {
  const meta = decision.metadata ?? {}
  const url = typeof meta.url === 'string' && meta.url.trim() ? meta.url.trim() : undefined
  const handoffId = decision.sourceId?.trim() || decision.id
  const rawPrompt =
    typeof meta.continuePrompt === 'string'
      ? meta.continuePrompt
      : typeof meta.continue_prompt === 'string'
        ? meta.continue_prompt
        : undefined
  const continuePrompt = rawPrompt?.trim() || undefined
  const rawResumeWhen = meta.resumeWhen ?? meta.resume_when
  const resumeWhen =
    rawResumeWhen && typeof rawResumeWhen === 'object' && !Array.isArray(rawResumeWhen)
      ? (rawResumeWhen as BrowserHandoffResumeWhen)
      : undefined
  const agentId =
    typeof meta.agentId === 'string' && meta.agentId.trim() ? meta.agentId.trim() : undefined
  return {
    decisionId: decision.id,
    agentId,
    sessionId: decision.sessionId ?? null,
    title: firstCleanLine(decision.title) || '接管云端浏览器',
    reason: firstCleanLine(decision.summary) || undefined,
    handoffRequest: {
      nonce,
      takeover: true,
      expand: false,
      ...(url ? { url } : {}),
      ...(handoffId ? { handoffId } : {}),
      ...(continuePrompt ? { continuePrompt } : {}),
      ...(resumeWhen ? { resumeWhen } : {}),
    },
  }
}

export function AssistantConfirmationBanner({
  items,
  resolveConfirmation,
  pendingDecisions,
  decisionQueueAvailable = false,
  resolvePendingDecision,
  onOpenBrowserTakeover,
}: AssistantConfirmationBannerProps) {
  const entries = useMemo<BannerEntry[]>(() => {
    const list: BannerEntry[] = []
    for (const item of items) {
      if (item.state === 'needs_user' && item.confirmationId) {
        list.push({
          kind: 'assistant_confirmation',
          id: item.confirmationId,
          item,
          confirmationKind: item.confirmationKind === 'budget' ? 'budget' : 'risk',
        })
      }
    }
    const dedupedDecisions = filterAndDedupeAssistantPendingDecisions(pendingDecisions ?? [], items)
    for (const decision of dedupedDecisions) {
      if (decisionQueueAvailable && isRoutineProjectDecision(decision)) continue
      if (decision.source === 'browser_handoff') {
        list.push({ kind: 'browser_handoff', id: decision.id, decision })
      } else if (resolvePendingDecision) {
        list.push({ kind: 'platform_decision', id: decision.id, decision })
      }
    }
    return list
  }, [items, pendingDecisions, decisionQueueAvailable, resolvePendingDecision])

  const [submitting, setSubmitting] = useState<{ id: string; action: string } | null>(null)
  const [failedId, setFailedId] = useState<string | null>(null)
  const nonceRef = useRef(0)

  const [opened,setOpened] = useState<string | null>(null)
  // An unrelated project review must never mask an interactive turn.
  const lead = decisionQueueAvailable ? (entries.find(e =>
    e.kind !== 'platform_decision' || e.decision.source !== 'taskboard') ?? entries[0]) : entries[0]
  if (!lead) return null

  const busyAction = submitting && submitting.id === lead.id ? submitting.action : null
  const isBusy = busyAction !== null
  const hasError = failedId === lead.id
  const isBudget = lead.kind === 'assistant_confirmation' && lead.confirmationKind === 'budget'
  const isBrowserHandoff = lead.kind === 'browser_handoff'
  const useAccentSurface = isBudget || isBrowserHandoff

  const title =
    lead.kind === 'assistant_confirmation'
      ? firstCleanLine(lead.item.title) || (isBudget ? '高耗任务预算提醒' : '需要你的确认')
      : firstCleanLine(lead.decision.title) ||
        (isBrowserHandoff ? '需要人工接管浏览器' : '需要你的确认')

  const reason =
    lead.kind === 'assistant_confirmation'
      ? firstCleanLine(lead.item.needsUserReason) ||
        firstCleanLine(lead.item.liveHint) ||
        (isBudget
          ? '此任务预计耗时或资源消耗较高，可改用轻量快速执行或确认继续。'
          : '此操作涉及重要变更，请确认后再继续。')
      : firstCleanLine(lead.decision.summary) ||
        (isBrowserHandoff
          ? '当前网页需要你完成登录或验证，完成后可交还助理继续执行。'
          : '此操作需要你的批准后再继续。')

  const handleResolveConfirmation = async (action: AssistantConfirmationResolveRequest['action']) => {
    if (isBusy || lead.kind !== 'assistant_confirmation') return
    const targetId = lead.id
    setFailedId(null)
    setSubmitting({ id: targetId, action })
    try {
      const ok = await resolveConfirmation(targetId, action)
      if (!ok) setFailedId(targetId)
    } finally {
      setSubmitting((prev) => (prev?.id === targetId ? null : prev))
    }
  }

  const handleResolveDecision = async (decision: AssistantPendingDecisionAction) => {
    if (isBusy || lead.kind !== 'platform_decision' || !resolvePendingDecision) return
    const targetId = lead.id
    setFailedId(null)
    setSubmitting({ id: targetId, action: decision })
    try {
      const res = await resolvePendingDecision(targetId, decision)
      if (!res.ok && !res.conflict) setFailedId(targetId)
    } finally {
      setSubmitting((prev) => (prev?.id === targetId ? null : prev))
    }
  }

  const handleOpenTakeover = () => {
    if (lead.kind !== 'browser_handoff' || !onOpenBrowserTakeover) return
    const nextNonce = Math.max(Date.now(), nonceRef.current + 1)
    nonceRef.current = nextNonce
    onOpenBrowserTakeover(buildBrowserTakeoverTarget(lead.decision, nextNonce))
  }

  if (decisionQueueAvailable && lead.kind==='platform_decision' &&
      lead.decision.source==='taskboard' && opened!==lead.id) {
    return <div className="mx-auto mb-1 max-w-3xl px-3 sm:px-4" data-testid="assistant-confirmation-banner">
      <button type="button" data-product-control aria-expanded={false}
        onClick={()=>setOpened(lead.id)}
        className="flex min-h-11 w-full min-w-0 items-center gap-2 rounded-xl bg-warning-soft/50 px-3 text-meta text-warning focus-visible:ring-2 focus-visible:ring-ring sm:min-h-9">
        <AlertTriangle aria-hidden size={15} className="shrink-0" />
        <span className="shrink-0">{entries.length} 项重要确认</span>
        <span className="min-w-0 flex-1 truncate text-left text-muted">{title}</span>
        <span className="shrink-0">查看</span>
      </button>
    </div>
  }
  const kindAttr =
    lead.kind === 'assistant_confirmation' ? lead.confirmationKind : lead.kind

  return (
    <section
      data-testid="assistant-confirmation-banner"
      data-confirmation-kind={kindAttr}
      aria-label="待你确认的操作"
      className="mx-auto mb-2 max-w-3xl px-3 sm:px-4"
    >
      <div
        className={cn(
          'flex flex-col gap-2.5 rounded-2xl border px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between',
          useAccentSurface
            ? 'border-accent/35 bg-accent-soft/45'
            : 'border-warning/35 bg-warning-soft/45',
        )}
      >
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            {isBrowserHandoff ? (
              <Globe aria-hidden size={14} className="shrink-0 text-accent" />
            ) : isBudget ? (
              <Sparkles aria-hidden size={14} className="shrink-0 text-accent" />
            ) : (
              <AlertTriangle aria-hidden size={14} className="shrink-0 text-warning" />
            )}
            <span className="min-w-0 text-meta font-semibold text-fg [overflow-wrap:anywhere]">
              {title}
            </span>
            {entries.length > 1 && (
              <span
                data-testid="assistant-confirm-banner-count"
                className={cn(
                  'shrink-0 rounded-full px-2 py-0.5 text-caption font-medium tabular-nums',
                  useAccentSurface
                    ? 'bg-accent-soft text-accent'
                    : 'bg-warning-soft text-warning',
                )}
              >
                共 {entries.length} 项待确认
              </span>
            )}
          </div>
          <p className="text-body leading-snug text-muted [overflow-wrap:anywhere]">{reason}</p>
          {hasError && (
            <output className="block text-meta text-danger">未能提交你的选择，请重试</output>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
          {lead.kind === 'assistant_confirmation' && (
            <>
              <Button
                data-product-control
                data-testid="assistant-confirm-banner-cancel"
                variant="ghost"
                size="sm"
                disabled={isBusy}
                loading={busyAction === 'cancel'}
                onClick={() => void handleResolveConfirmation('cancel')}
              >
                取消
              </Button>
              {isBudget && (
                <Button
                  data-product-control
                  data-testid="assistant-confirm-banner-light"
                  variant="secondary"
                  size="sm"
                  disabled={isBusy}
                  loading={busyAction === 'confirm_light'}
                  onClick={() => void handleResolveConfirmation('confirm_light')}
                >
                  轻量快速执行
                </Button>
              )}
              <Button
                data-product-control
                data-testid="assistant-confirm-banner-confirm"
                variant="primary"
                size="sm"
                disabled={isBusy}
                loading={busyAction === 'confirm'}
                onClick={() => void handleResolveConfirmation('confirm')}
              >
                确认继续
              </Button>
            </>
          )}
          {lead.kind === 'platform_decision' && (
            <>
              {decisionQueueAvailable && lead.decision.source==='taskboard' && <Button
                data-product-control variant="ghost" size="sm" disabled={isBusy} onClick={()=>setOpened(null)}>收起</Button>}
              <Button
                data-product-control
                data-testid="assistant-decision-banner-deny"
                variant="ghost"
                size="sm"
                disabled={isBusy}
                loading={busyAction === 'deny'}
                onClick={() => void handleResolveDecision('deny')}
              >
                拒绝
              </Button>
              <Button
                data-product-control
                data-testid="assistant-decision-banner-approve"
                variant="primary"
                size="sm"
                disabled={isBusy}
                loading={busyAction === 'approve'}
                onClick={() => void handleResolveDecision('approve')}
              >
                批准
              </Button>
            </>
          )}
          {lead.kind === 'browser_handoff' && (
            <Button
              data-product-control
              data-testid="assistant-decision-banner-takeover"
              variant="primary"
              size="sm"
              disabled={!onOpenBrowserTakeover}
              onClick={handleOpenTakeover}
            >
              接管浏览器
            </Button>
          )}
        </div>
      </div>
    </section>
  )
}
