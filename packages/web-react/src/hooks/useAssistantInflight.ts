import type {
  AssistantConfirmationResolveRequest,
  AssistantInflightItem,
  AssistantInflightResponse,
  AssistantPreferences,
  AssistantWorkerRetryRequest,
} from '@openclaude/protocol/browser'
import type { AssistantInflightWire } from '@openclaude/protocol/framesTypes'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ApiError } from '../lib/api'
import {
  canTriggerAssistantDesktopNotify,
  createAssistantDesktopNotifier,
  getCachedAssistantPreferencesForEpoch,
} from '../lib/assistantDesktopNotify'
import {
  cancelAssistantWorker,
  fetchAssistantInflight,
  fetchAssistantPreferences,
  markAssistantInboxRead,
  resolveAssistantConfirmation,
  retryAssistantWorker,
  steerAssistantWorker,
} from '../lib/assistantMode'
import { onAssistantInflightPush } from '../lib/assistantPush'
import type { AuthSession } from '../lib/types'

const ACTIVE_POLL_MS = 5_000
const IDLE_POLL_MS = 15_000
const WS_FALLBACK_POLL_MS = 60_000
const THROTTLE_MS = 2_000

const isTerminalState = (state: AssistantInflightItem['state']) =>
  state === 'completed' || state === 'failed' || state === 'cancelled'

const isPageVisible = () =>
  typeof document === 'undefined' || document.visibilityState !== 'hidden'

function applyOptimisticMarkRead(
  data: AssistantInflightResponse,
  jobId: string,
): AssistantInflightResponse {
  let decremented = 0
  let changed = false
  const items = data.items.map((item) => {
    if (item.jobId !== jobId && item.id !== jobId) return item
    const wasUnread = item.unread === true || (item.unread === undefined && isTerminalState(item.state))
    if (wasUnread) decremented += 1
    if (item.unread !== false) {
      changed = true
      return { ...item, unread: false }
    }
    return item
  })
  if (!changed && decremented === 0) return data
  return {
    ...data,
    items,
    unreadCompletedCount: Math.max(0, data.unreadCompletedCount - decremented),
  }
}

function applyOptimisticMarkAllRead(data: AssistantInflightResponse): AssistantInflightResponse {
  const items = data.items.map((item) => (item.unread === false ? item : { ...item, unread: false }))
  return {
    ...data,
    items,
    unreadCompletedCount: 0,
  }
}

function applyOptimisticResolveConfirmation(
  data: AssistantInflightResponse,
  confirmationId: string,
): AssistantInflightResponse {
  let removedNeedsUser = 0
  let changed = false
  const items = data.items.filter((item) => {
    const matched =
      item.confirmationId === confirmationId ||
      (item.state === 'needs_user' && item.id === confirmationId)
    if (!matched) return true
    changed = true
    if (item.state === 'needs_user') removedNeedsUser += 1
    return false
  })
  if (!changed) return data
  return {
    ...data,
    items,
    needsUserCount: Math.max(0, data.needsUserCount - removedNeedsUser),
  }
}

export function useAssistantInflight({ enabled, auth, refreshTrigger, wsConnected }: {
  enabled: boolean
  auth: AuthSession | null
  refreshTrigger?: number
  wsConnected?: boolean
}) {
  const epoch = auth?.snapshot().epoch
  const owner = useMemo(() => (enabled && auth ? { auth, epoch } : null), [auth, enabled, epoch])
  const wsConnectedRef = useRef(Boolean(wsConnected))
  const [snapshot, setSnapshot] = useState<{
    owner: typeof owner
    data?: AssistantInflightResponse
    failed: boolean
    loading: boolean
  }>()
  const latestDataRef = useRef<{ owner: typeof owner; data?: AssistantInflightResponse }>({
    owner: null,
  })
  const controller = useRef<{
    owner: typeof owner
    refresh: (throttle?: boolean) => void
    reschedulePoll: () => void
    bumpMutation: () => number
    getMutationVersion: () => number
    resolving: Set<string>
    dismissNotice: (id?: string) => void
  } | null>(null)

  useEffect(() => {
    if (!owner) {
      latestDataRef.current = { owner: null }
      setSnapshot(undefined)
      return
    }
    latestDataRef.current = { owner }
    let disposed = false
    let busy = false
    let again = false
    let lastStart = 0
    let mutationVersion = 0
    let lastRunningCount = 0
    let throttleTimer: number | undefined
    let pollTimer: number | undefined
    let wasHidden = !isPageVisible()
    const desktopNotifier = createAssistantDesktopNotifier()
    const resolving = new Set<string>()
    let prefsFetchInFlight: Promise<AssistantPreferences | null> | null = null
    // Pushes are refresh hints, not results. A pull already in flight at the time
    // of a hint cannot confirm it. Keep distinct tasks when pushes are coalesced.
    let pullId = 0
    const pending = new Map<string, { frame: AssistantInflightWire; afterPull: number }>()

    const current = () => !disposed && owner.auth.snapshot().epoch === owner.epoch
    const cachedPrefs = () =>
      typeof owner.epoch === 'number' ? getCachedAssistantPreferencesForEpoch(owner.epoch) : null
    const finishNotices = (id: number, version: number, data?: AssistantInflightResponse) => {
      const ready = [...pending.entries()].filter(([, hint]) => hint.afterPull < id)
      if (!ready.length) return
      const flush = (prefs: AssistantPreferences | null) => {
        if (!current() || id !== pullId || version !== mutationVersion) return
        for (const [key, hint] of ready) {
          if (pending.get(key) !== hint) continue
          pending.delete(key)
          if (prefs && data && !resolving.has(key)) {
            desktopNotifier.notify(hint.frame, prefs, { items: data.items })
          }
        }
      }
      const cached = cachedPrefs()
      if (!data || cached) {
        flush(cached)
        return
      }
      if (!prefsFetchInFlight) {
        prefsFetchInFlight = fetchAssistantPreferences(owner.auth)
          .then((res) => (res?.ok && res.preferences ? res.preferences : null))
          .catch(() => null)
          .finally(() => {
            prefsFetchInFlight = null
          })
      }
      void prefsFetchInFlight.then((prefs) => flush(cachedPrefs() ?? prefs))
    }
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
      const delay = wsConnectedRef.current
        ? WS_FALLBACK_POLL_MS
        : lastRunningCount > 0 && isPageVisible()
          ? ACTIVE_POLL_MS
          : IDLE_POLL_MS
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
      const id = ++pullId
      lastStart = Date.now()
      const versionAtStart = mutationVersion
      setSnapshot((prev) => ({
        owner,
        loading: true,
        failed: prev?.owner === owner && prev.failed,
        data: prev?.owner === owner ? prev.data : undefined,
      }))
      try {
        const data = await fetchAssistantInflight(owner.auth)
        if (!data.ok || !Array.isArray(data.items)) throw new Error('Missing task list')
        if (!current()) return
        if (mutationVersion !== versionAtStart) {
          again = true
          return
        }
        lastRunningCount = data.runningCount
        latestDataRef.current = { owner, data }
        setSnapshot({ owner, data, failed: false, loading: false })
        finishNotices(id, versionAtStart, data)
      } catch {
        if (current() && mutationVersion === versionAtStart) {
          finishNotices(id, versionAtStart)
          setSnapshot((prev) => ({
            owner,
            data: prev?.owner === owner ? prev.data : undefined,
            failed: true,
            loading: false,
          }))
        }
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
        pending.clear()
        if (wasHidden) {
          wasHidden = false
          refresh(false)
        }
      } else {
        wasHidden = true
        if (!busy && throttleTimer === undefined) {
          scheduleNextPoll()
        }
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
      resolving,
      dismissNotice: (id) => {
        if (id) pending.delete(id)
        else {
          for (const [key, hint] of pending) {
            if (hint.frame.reason === 'callback') pending.delete(key)
          }
        }
      },
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }
    const offPush = onAssistantInflightPush((detail) => {
      if (!current()) return
      const frame = detail.frame
      const key = frame?.jobId?.trim()
      if (key && frame) {
        if (frame.reason === 'mark_read' || resolving.has(key)) pending.delete(key)
        else if (canTriggerAssistantDesktopNotify(frame)) pending.set(key, { frame, afterPull: pullId })
        else {
          // A later status change for the same task invalidates the older snapshot.
          const prev = pending.get(key)
          if (prev) pending.set(key, { frame: prev.frame, afterPull: pullId })
        }
      }
      refresh(false)
    })
    refresh()
    return () => {
      disposed = true
      controller.current = null
      clearTimers()
      pending.clear()
      resolving.clear()
      desktopNotifier.reset()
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
    if (refreshTrigger !== undefined && refreshTrigger !== lastTrigger.current) controller.current?.refresh(true)
    lastTrigger.current = refreshTrigger
  }, [refreshTrigger])

  const refresh = useCallback(() => {
    if (controller.current?.owner === owner) controller.current.refresh()
  }, [owner])

  const cancelWorker = useCallback(async (jobId: string, parentSessionId?: string) => {
    const request = controller.current
    if (!owner || !jobId || request?.owner !== owner || owner.auth.snapshot().epoch !== owner.epoch) return false
    try {
      const result = await cancelAssistantWorker(owner.auth, jobId, parentSessionId)
      if (controller.current !== request || owner.auth.snapshot().epoch !== owner.epoch || !result.ok) return false
      request.refresh()
      return true
    } catch {
      return false
    }
  }, [owner])

  const retryWorker = useCallback(async (jobId: string, options?: AssistantWorkerRetryRequest) => {
    const request = controller.current
    if (!owner || !jobId || request?.owner !== owner || owner.auth.snapshot().epoch !== owner.epoch) return false
    try {
      const result = await retryAssistantWorker(owner.auth, jobId, options)
      if (controller.current !== request || owner.auth.snapshot().epoch !== owner.epoch || !result.ok) return false
      request.refresh()
      return true
    } catch {
      return false
    }
  }, [owner])

  const steerWorker = useCallback(
    async (jobId: string, message: string, parentSessionId?: string) => {
      const request = controller.current
      const trimmed = message.trim()
      if (
        !owner ||
        !jobId ||
        !trimmed ||
        request?.owner !== owner ||
        owner.auth.snapshot().epoch !== owner.epoch
      ) {
        return false
      }
      try {
        const result = await steerAssistantWorker(owner.auth, jobId, trimmed, parentSessionId)
        if (controller.current !== request || owner.auth.snapshot().epoch !== owner.epoch || !result.ok) {
          return false
        }
        request.refresh()
        return true
      } catch (err: unknown) {
        if (
          err instanceof ApiError &&
          err.status === 409 &&
          controller.current === request &&
          owner.auth.snapshot().epoch === owner.epoch
        ) {
          request.refresh()
        }
        return false
      }
    },
    [owner],
  )

  const resolveConfirmation = useCallback(
    async (confirmationId: string, action: AssistantConfirmationResolveRequest['action']) => {
      const request = controller.current
      if (!owner || !confirmationId || request?.owner !== owner || owner.auth.snapshot().epoch !== owner.epoch) {
        return false
      }
      if (request.resolving.has(confirmationId)) return false
      request.resolving.add(confirmationId)
      request.dismissNotice(confirmationId)
      const prevData = latestDataRef.current.owner === owner ? latestDataRef.current.data : undefined
      const version = request.bumpMutation()
      if (prevData) {
        const nextData = applyOptimisticResolveConfirmation(prevData, confirmationId)
        latestDataRef.current = { owner, data: nextData }
        setSnapshot((prev) => (prev && prev.owner === owner ? { ...prev, data: nextData } : prev))
      } else {
        setSnapshot((prev) => {
          if (!prev || prev.owner !== owner || !prev.data) return prev
          const nextData = applyOptimisticResolveConfirmation(prev.data, confirmationId)
          latestDataRef.current = { owner, data: nextData }
          return { ...prev, data: nextData }
        })
      }
      const rollback = () => {
        if (controller.current !== request || owner.auth.snapshot().epoch !== owner.epoch) return
        if (prevData && request.getMutationVersion() === version) {
          latestDataRef.current = { owner, data: prevData }
          setSnapshot((prev) => (prev && prev.owner === owner ? { ...prev, data: prevData } : prev))
        }
        request.refresh()
      }
      try {
        const result = await resolveAssistantConfirmation(owner.auth, confirmationId, action)
        if (controller.current !== request || owner.auth.snapshot().epoch !== owner.epoch) return false
        if (!result.ok) {
          rollback()
          return false
        }
        if (action === 'confirm' || action === 'confirm_light') {
          request.refresh()
        }
        return true
      } catch {
        rollback()
        return false
      } finally {
        request.resolving.delete(confirmationId)
      }
    },
    [owner],
  )

  const markRead = useCallback(async (jobId: string) => {
    const request = controller.current
    if (!owner || !jobId || request?.owner !== owner || owner.auth.snapshot().epoch !== owner.epoch) return false
    request.dismissNotice(jobId)
    request.bumpMutation()
    setSnapshot((prev) => {
      if (!prev || prev.owner !== owner || !prev.data) return prev
      const nextData = applyOptimisticMarkRead(prev.data, jobId)
      latestDataRef.current = { owner, data: nextData }
      return { ...prev, data: nextData }
    })
    try {
      const result = await markAssistantInboxRead(owner.auth, { jobId })
      if (owner.auth.snapshot().epoch !== owner.epoch || !result.ok) return false
      return true
    } catch {
      if (controller.current === request && owner.auth.snapshot().epoch === owner.epoch) {
        request.refresh()
      }
      return false
    }
  }, [owner])

  const markAllRead = useCallback(async () => {
    const request = controller.current
    if (!owner || request?.owner !== owner || owner.auth.snapshot().epoch !== owner.epoch) return false
    request.dismissNotice()
    request.bumpMutation()
    setSnapshot((prev) => {
      if (!prev || prev.owner !== owner || !prev.data) return prev
      const nextData = applyOptimisticMarkAllRead(prev.data)
      latestDataRef.current = { owner, data: nextData }
      return { ...prev, data: nextData }
    })
    try {
      const result = await markAssistantInboxRead(owner.auth, { all: true })
      if (owner.auth.snapshot().epoch !== owner.epoch || !result.ok) return false
      return true
    } catch {
      if (controller.current === request && owner.auth.snapshot().epoch === owner.epoch) {
        request.refresh()
      }
      return false
    }
  }, [owner])

  const view = owner && snapshot?.owner === owner ? snapshot : undefined
  const data = view?.data
  return {
    data,
    items: data?.items ?? [],
    runningCount: data?.runningCount ?? 0,
    needsUserCount: data?.needsUserCount ?? 0,
    unreadCompletedCount: data?.unreadCompletedCount ?? 0,
    health: view?.failed ? ('degraded' as const) : (data?.health ?? 'ok'),
    loading: view?.loading ?? Boolean(owner),
    cancelWorker,
    retryWorker,
    steerWorker,
    resolveConfirmation,
    markRead,
    markAllRead,
    refresh,
  }
}

export type AssistantInflightState = ReturnType<typeof useAssistantInflight>
