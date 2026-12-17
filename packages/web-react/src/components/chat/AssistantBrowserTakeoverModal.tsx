import { domainViews } from "../../hooks/domainViews";
import { useEffect, useMemo, useRef } from 'react'
import {
  type LiveBrowserHandoffRequest,
  getLiveBrowserHandbackFor,
  subscribeLiveBrowserHandback,
} from '../../lib/chat/inspectorState'
import type { AuthSession } from '../../lib/types'
import { LazyBoundary } from '../ChunkErrorBoundary'
import { useChatInteraction } from '../tool/context'
import { Modal } from '../ui/Modal'
import { Spinner } from '../ui/Spinner'
import { createRetryableLazy } from '../ui/retryableLazy'

const LiveBrowserStageLazy = createRetryableLazy(() =>
  domainViews().liveBrowser().then((m) => ({ default: m.LiveBrowserStage })),
)

export type AssistantBrowserTakeoverTarget = {
  handoffRequest: LiveBrowserHandoffRequest & { nonce: number }
  agentId?: string
  sessionId?: string | null
  decisionId?: string
  title?: string
  reason?: string
}

export type AssistantBrowserTakeoverModalProps = {
  target: AssistantBrowserTakeoverTarget | null
  auth: AuthSession | null
  defaultAgentId?: string
  running?: boolean
  onClose: () => void
  onHandoffSettled?: (nonce: number) => void
  onHandBackToComposer?: (draft: string) => void
  onHandbackComplete?: (target: AssistantBrowserTakeoverTarget) => void
  onDismiss?: (target: AssistantBrowserTakeoverTarget) => void
  onStopTurn?: () => void
}

export function AssistantBrowserTakeoverModal({
  target,
  auth,
  defaultAgentId = 'main',
  running,
  onClose,
  onHandoffSettled,
  onHandBackToComposer,
  onHandbackComplete,
  onDismiss,
  onStopTurn,
}: AssistantBrowserTakeoverModalProps) {
  const { sessionId = null } = useChatInteraction()
  const openedAtRef = useRef(0)
  const handledNonceRef = useRef<number | null>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const onHandbackCompleteRef = useRef(onHandbackComplete)
  onHandbackCompleteRef.current = onHandbackComplete
  const onDismissRef = useRef(onDismiss)
  onDismissRef.current = onDismiss

  const targetNonce = target?.handoffRequest.nonce ?? null
  const effectiveHandoffId = target
    ? target.handoffRequest.handoffId?.trim() ||
      target.decisionId?.trim() ||
      `assistant-takeover-${target.handoffRequest.nonce}`
    : null

  const normalizedHandoff = useMemo(() => {
    if (!target || !effectiveHandoffId) return null
    return {
      ...target.handoffRequest,
      handoffId: effectiveHandoffId,
      takeover: target.handoffRequest.takeover ?? true,
      expand: false,
    }
  }, [target, effectiveHandoffId])

  useEffect(() => {
    if (!target || targetNonce === null || !effectiveHandoffId) return
    openedAtRef.current = Date.now()
    handledNonceRef.current = null

    return subscribeLiveBrowserHandback(() => {
      if (handledNonceRef.current === targetNonce) return
      const matched =
        getLiveBrowserHandbackFor(sessionId, effectiveHandoffId) ??
        getLiveBrowserHandbackFor(null, effectiveHandoffId)
      if (!matched || matched.ts < openedAtRef.current) return
      handledNonceRef.current = targetNonce
      if (matched.completed === false) {
        onDismissRef.current?.(target)
      } else {
        onHandbackCompleteRef.current?.(target)
      }
      onCloseRef.current()
    })
  }, [target, targetNonce, effectiveHandoffId, sessionId])

  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen) return
    if (target && handledNonceRef.current !== target.handoffRequest.nonce) {
      handledNonceRef.current = target.handoffRequest.nonce
      onDismiss?.(target)
    }
    onClose()
  }

  const resolvedAgentId = target?.agentId?.trim() || defaultAgentId || 'main'

  return (
    <Modal
      open={Boolean(target)}
      onOpenChange={handleOpenChange}
      size="xl"
      fixedHeight
      mobile="fullscreen"
      title={target?.title || '接管云端浏览器'}
      description={
        target?.reason || '完成登录或验证后，点击「交还并继续」即可交还助理继续执行。'
      }
      bodyClassName="flex min-h-0 flex-1 flex-col overflow-y-auto p-0"
    >
      <div data-testid="assistant-browser-takeover-modal" className="min-w-0 flex-1">
        {target && auth && normalizedHandoff ? (
          <LazyBoundary
            fallback={
              <div
                data-testid="assistant-browser-takeover-loading"
                className="flex min-h-32 flex-col items-center justify-center gap-2 text-meta text-muted"
              >
                <Spinner size={18} />
                <span>正在加载实时云端浏览器…</span>
              </div>
            }
          >
            <LiveBrowserStageLazy
              agentId={resolvedAgentId}
              auth={auth}
              running={running}
              handoffRequest={normalizedHandoff}
              onHandoffSettled={onHandoffSettled}
              onHandBackToComposer={onHandBackToComposer}
              onStopTurn={onStopTurn}
            />
          </LazyBoundary>
        ) : null}
      </div>
    </Modal>
  )
}
