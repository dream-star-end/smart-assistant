import type { AssistantInflightItem } from '@openclaude/protocol/browser'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ApiError } from '../lib/api'
import {
  type AssistantPendingDecisionAction,
  type AssistantPendingDecisionItem,
  fetchAssistantPendingDecisions,
  resolveAssistantPendingDecision,
} from '../lib/assistantMode'
import { onAssistantInflightPush } from '../lib/assistantPush'
import type { AuthSession } from '../lib/types'

const FALLBACK_POLL_MS = 15_000
const WS_FALLBACK_POLL_MS = 60_000
const THROTTLE_MS = 2_000

const isPageVisible = () =>
  typeof document === 'undefined' || document.visibilityState !== 'hidden'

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
  const epoch = auth?.snapshot().epoch
  const owner = useMemo(() => (enabled && auth ? { auth, epoch } : null), [auth, enabled, epoch])
  const wsConnectedRef = useRef(Boolean(wsConnected))
  const onResolvedRef = useRef(onResolved)
  onResolvedRef.current = onResolved

  const [snapshot, setSnapshot] = useState<{
    owner: typeof owner
    items: AssistantPendingDecisionItem[]
  }>()
  const latestItemsRef = useRef<{ owner: typeof owner; items: AssistantPendingDecisionItem[] }>({
    owner: null,
    items: [],
  })
  const controller = useRef<{
    owner: typeof owner
    refresh: (throttle?: boolean) => void
    reschedulePoll: () => void
    bumpMutation: () => number
    getMutationVersion: () => number
  } | null>(null)

  useEffect(() => {
    if (!owner) {
      latestItemsRef.current = { owner: null, items: [] }
      setSnapshot(undefined)
      return
    }
    latestItemsRef.current = { owner, items: [] }
    let disposed = false
    let busy = false
    let again = false
    let lastStart = 0
    let mutationVersion = 0
    let throttleTimer: number | undefined
    let pollTimer: number | undefined
    let wasHidden = !isPageVisible()

    const current = () => !disposed && owner.auth.snapshot().epoch === owner.epoch
    const clearTimers = () => {
      window.clearTimeout(throttleTimer)
      throttleTimer = undefined
      window.clearTimeout(pollTimer)
      pollTimer = undefined
    }
    const scheduleNextPoll = () => {
      window.clearTimeout(pollTimer)
      pollTimer = undefined
      if (!current()) return
      const delay = wsConnectedRef.current ? WS_FALLBACK_POLL_MS : FALLBACK_POLL_MS
      pollTimer = window.setTimeout(() => {
        pollTimer = undefined
        void pull()
      }, delay)
    }

    const pull = async () => {
      if (!current()) return
      if (busy) {
        again = true
        return
      }
      clearTimers()
      busy = true
      lastStart = Date.now()
      const versionAtStart = mutationVersion
      try {
        const items = await fetchAssistantPendingDecisions(owner.auth)
        if (!current()) return
        if (mutationVersion !== versionAtStart) {
          again = true
          return
        }
        latestItemsRef.current = { owner, items }
        setSnapshot({ owner, items })
      } catch {
        // Degrade silently so platform pending-decisions errors never disrupt Assistant Mode.
      } finally {
        busy = false
        if (current()) {
          if (again) {
            again = false
            refresh(true)
          } else {
            scheduleNextPoll()
          }
        }
      }
    }

    function refresh(throttle = false) {
      if (!current()) return
      clearTimers()
      const wait = throttle ? lastStart + THROTTLE_MS - Date.now() : 0
      if (wait > 0) {
        throttleTimer = window.setTimeout(() => {
          throttleTimer = undefined
          void pull()
        }, wait)
      } else {
        void pull()
      }
    }

    const onVisibilityChange = () => {
      if (!current()) return
      if (isPageVisible()) {
        if (wasHidden) {
          wasHidden = false
          refresh(false)
        }
      } else {
        wasHidden = true
      }
    }

    controller.current = {
      owner,
      refresh,
      reschedulePoll: () => {
        if (!busy && throttleTimer === undefined && current()) {
          scheduleNextPoll()
        }
      },
      bumpMutation: () => {
        mutationVersion += 1
        return mutationVersion
      },
      getMutationVersion: () => mutationVersion,
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }
    const offPush = onAssistantInflightPush((detail) => {
      const reason = detail.frame?.reason
      if (reason === 'milestone' || reason === 'mark_read') return
      if (current()) refresh(false)
    })
    refresh()
    return () => {
      disposed = true
      controller.current = null
      clearTimers()
      offPush()
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
    }
  }, [owner])

  const prevWsConnected = useRef(Boolean(wsConnected))
  useEffect(() => {
    const next = Boolean(wsConnected)
    wsConnectedRef.current = next
    if (prevWsConnected.current !== next) {
      prevWsConnected.current = next
      controller.current?.reschedulePoll()
    }
  }, [wsConnected])

  const lastTrigger = useRef(refreshTrigger)
  useEffect(() => {
    if (refreshTrigger !== undefined && refreshTrigger !== lastTrigger.current) {
      controller.current?.refresh(true)
    }
    lastTrigger.current = refreshTrigger
  }, [refreshTrigger])

  const refresh = useCallback(() => {
    if (controller.current?.owner === owner) controller.current.refresh()
  }, [owner])

  const resolvePendingDecision = useCallback(
    async (
      id: string,
      decision: AssistantPendingDecisionAction,
    ): Promise<ResolveAssistantPendingDecisionResult> => {
      const request = controller.current
      if (!owner || !id || request?.owner !== owner || owner.auth.snapshot().epoch !== owner.epoch) {
        return { ok: false }
      }
      const prevItems = latestItemsRef.current.owner === owner ? latestItemsRef.current.items : []
      const version = request.bumpMutation()
      const nextItems = prevItems.filter((item) => item.id !== id)
      latestItemsRef.current = { owner, items: nextItems }
      setSnapshot({ owner, items: nextItems })

      try {
        await resolveAssistantPendingDecision(owner.auth, id, decision)
        if (controller.current !== request || owner.auth.snapshot().epoch !== owner.epoch) {
          return { ok: false }
        }
        onResolvedRef.current?.()
        return { ok: true }
      } catch (err: unknown) {
        if (controller.current !== request || owner.auth.snapshot().epoch !== owner.epoch) {
          return { ok: false }
        }
        if (err instanceof ApiError && err.status === 409) {
          request.refresh(false)
          onResolvedRef.current?.()
          return { ok: false, conflict: true }
        }
        if (request.getMutationVersion() === version) {
          latestItemsRef.current = { owner, items: prevItems }
          setSnapshot({ owner, items: prevItems })
        }
        request.refresh(false)
        return { ok: false }
      }
    },
    [owner],
  )

  const items = owner && snapshot?.owner === owner ? snapshot.items : []
  return {
    items,
    resolvePendingDecision,
    refresh,
  }
}

export type AssistantPendingDecisionsState = ReturnType<typeof useAssistantPendingDecisions>
