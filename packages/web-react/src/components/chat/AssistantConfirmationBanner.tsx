import type { AssistantConfirmationResolveRequest, AssistantInflightItem } from '@openclaude/protocol/browser'
import { AlertTriangle } from 'lucide-react'
import { useMemo, useState } from 'react'
import { looksLikeRawShellNoise } from '../tool/shellSummary'
import { Button } from '../ui/Button'

export type AssistantConfirmationBannerProps = {
  items: readonly AssistantInflightItem[]
  resolveConfirmation: (
    confirmationId: string,
    action: AssistantConfirmationResolveRequest['action'],
  ) => Promise<boolean>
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

export function AssistantConfirmationBanner({
  items,
  resolveConfirmation,
}: AssistantConfirmationBannerProps) {
  const pending = useMemo(
    () => items.filter((item) => item.state === 'needs_user' && Boolean(item.confirmationId)),
    [items],
  )
  const [submitting, setSubmitting] = useState<{
    id: string
    action: AssistantConfirmationResolveRequest['action']
  } | null>(null)
  const [failedId, setFailedId] = useState<string | null>(null)

  const lead = pending[0]
  if (!lead || !lead.confirmationId) return null

  const confirmationId = lead.confirmationId
  const busyAction = submitting && submitting.id === confirmationId ? submitting.action : null
  const isBusy = busyAction !== null
  const hasError = failedId === confirmationId

  const title = firstCleanLine(lead.title) || '需要你的确认'
  const reason =
    firstCleanLine(lead.needsUserReason) ||
    firstCleanLine(lead.liveHint) ||
    '此操作涉及重要变更，请确认后再继续。'

  const handleResolve = async (action: AssistantConfirmationResolveRequest['action']) => {
    if (isBusy) return
    setFailedId(null)
    setSubmitting({ id: confirmationId, action })
    try {
      const ok = await resolveConfirmation(confirmationId, action)
      if (!ok) setFailedId(confirmationId)
    } finally {
      setSubmitting((prev) => (prev?.id === confirmationId ? null : prev))
    }
  }

  return (
    <div
      data-testid="assistant-confirmation-banner"
      role="region"
      aria-label="待你确认的操作"
      className="mx-auto mb-2 max-w-3xl px-3 sm:px-4"
    >
      <div className="flex flex-col gap-2.5 rounded-2xl border border-warning/35 bg-warning-soft/45 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <AlertTriangle aria-hidden size={14} className="shrink-0 text-warning" />
            <span className="min-w-0 text-meta font-semibold text-fg [overflow-wrap:anywhere]">
              {title}
            </span>
            {pending.length > 1 && (
              <span
                data-testid="assistant-confirm-banner-count"
                className="shrink-0 rounded-full bg-warning-soft px-2 py-0.5 text-caption font-medium tabular-nums text-warning"
              >
                共 {pending.length} 项待确认
              </span>
            )}
          </div>
          <p className="text-body leading-snug text-muted [overflow-wrap:anywhere]">{reason}</p>
          {hasError && (
            <output className="block text-meta text-danger">未能提交你的选择，请重试</output>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5 sm:flex-nowrap">
          <Button
            data-product-control
            data-testid="assistant-confirm-banner-cancel"
            variant="ghost"
            size="sm"
            disabled={isBusy}
            loading={busyAction === 'cancel'}
            onClick={() => void handleResolve('cancel')}
          >
            取消
          </Button>
          <Button
            data-product-control
            data-testid="assistant-confirm-banner-confirm"
            variant="primary"
            size="sm"
            disabled={isBusy}
            loading={busyAction === 'confirm'}
            onClick={() => void handleResolve('confirm')}
          >
            确认继续
          </Button>
        </div>
      </div>
    </div>
  )
}
