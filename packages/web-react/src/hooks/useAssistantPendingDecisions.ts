import type { AssistantInflightItem } from '@openclaude/protocol/browser'
import { useCallback, useEffect, useRef } from 'react'
import type {
  AssistantPendingDecisionAction,
  AssistantPendingDecisionItem,
} from '../lib/assistantMode'
import { onAssistantInflightPush } from '../lib/assistantPush'
import type { AuthSession } from '../lib/types'
import { usePendingDecisionsHub } from './usePendingDecisionsHub'

const FALLBACK_POLL_MS = 15_000
const WS_FALLBACK_POLL_MS = 60_000
const THROTTLE_MS = 2_000

/**
 * Filter platform pending decisions eligible for the unified Assistant Mode banner and
 * deduplicate against `assistant_confirmations` already present in `assistantInflight.items`.
 */
export function filterAndDedupeAssistantPendingDecisions(
  pendingDecisions: readonly AssistantPendingDecisionItem[],
  inflightItems: readonly AssistantInflightItem[],
): AssistantPendingDecisionItem[] {
  if (pendingDecisions.length === 0) return []
  const existingKeys = new Set<string>()
  for (const item of inflightItems) {
    if (item.state !== 'needs_user') continue
    if (item.confirmationId) existingKeys.add(item.confirmationId)
    if (item.id) existingKeys.add(item.id)
    if (item.jobId) existingKeys.add(item.jobId)
  }

  const seenDecisionIds = new Set<string>()
  const out: AssistantPendingDecisionItem[] = []
  for (const pd of pendingDecisions) {
    if (!pd || !pd.id || seenDecisionIds.has(pd.id)) continue
    if (pd.status && pd.status !== 'pending') continue
    if (pd.metadata?.requiresInteractiveAnswer === true) continue
    if (pd.source !== 'browser_handoff' && !pd.allowedActions.includes('approve')) continue

    const metaConfId =
      typeof pd.metadata?.confirmationId === 'string'
        ? pd.metadata.confirmationId
        : typeof pd.metadata?.confirmation_id === 'string'
          ? pd.metadata.confirmation_id
          : undefined
    if (
      existingKeys.has(pd.id) ||
      (pd.sourceId && existingKeys.has(pd.sourceId)) ||
      (metaConfId && existingKeys.has(metaConfId))
    ) {
      continue
    }
    seenDecisionIds.add(pd.id)
    out.push(pd)
  }
  return out
}

export type ResolveAssistantPendingDecisionResult = {
  ok: boolean
  conflict?: boolean
}

export function useAssistantPendingDecisions({
  enabled,
  auth,
  refreshTrigger,
  wsConnected,
  onResolved,
}: {
  enabled: boolean
  auth: AuthSession | null
  refreshTrigger?: number
  wsConnected?: boolean
  onResolved?: () => void
}) {
  const onResolvedRef = useRef(onResolved)
  onResolvedRef.current = onResolved

  const isActive = Boolean(enabled && auth)
  const pollIntervalMs = wsConnected ? WS_FALLBACK_POLL_MS : FALLBACK_POLL_MS
  const hub = usePendingDecisionsHub({
    auth,
    enabled: isActive,
    pollIntervalMs,
    wsConnected: Boolean(wsConnected),
  })

  useEffect(() => {
    if (!isActive) return
    return onAssistantInflightPush((detail) => {
      const reason = detail.frame?.reason
      if (reason === 'milestone' || reason === 'mark_read') return
      void hub.refresh({ silent: true, force: true })
    })
  }, [isActive, hub.refresh])

  const lastTrigger = useRef(refreshTrigger)
  useEffect(() => {
    if (isActive && refreshTrigger !== undefined && refreshTrigger !== lastTrigger.current) {
      void hub.refresh({ silent: true, throttle: true, throttleMs: THROTTLE_MS, trailing: true })
    }
    lastTrigger.current = refreshTrigger
  }, [isActive, refreshTrigger, hub.refresh])

  const refresh = useCallback(() => {
    if (!isActive) return
    void hub.refresh({ silent: true, force: true })
  }, [isActive, hub.refresh])

  const resolvePendingDecision = useCallback(
    async (
      id: string,
      decision: AssistantPendingDecisionAction,
    ): Promise<ResolveAssistantPendingDecisionResult> => {
      if (!isActive || !id) return { ok: false }
      const outcome = await hub.resolve(id, decision, {
        idempotencyKey: `web-assistant-${id}-${decision}`,
        originChannel: 'web',
        refreshOnError: true,
      })
      if (outcome.staleAuth) return { ok: false }
      if (outcome.ok) {
        onResolvedRef.current?.()
        return { ok: true }
      }
      if (outcome.conflict) {
        onResolvedRef.current?.()
        return { ok: false, conflict: true }
      }
      return { ok: false }
    },
    [isActive, hub.resolve],
  )

  return {
    items: (isActive ? hub.items : []) as AssistantPendingDecisionItem[],
    // A retained snapshot is useful for orientation but cannot feed an
    // actionable inline approval after the list request failed.
    retrySync: isActive && hub.snapshot.lastError ? refresh : undefined,
    resolvePendingDecision,
    refresh,
  }
}

export type AssistantPendingDecisionsState = ReturnType<typeof useAssistantPendingDecisions>
