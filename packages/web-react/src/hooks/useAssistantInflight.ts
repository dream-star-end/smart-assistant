import type { AssistantInflightResponse } from '@openclaude/protocol'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { cancelAssistantWorker, fetchAssistantInflight } from '../lib/assistantMode'
import type { AuthSession } from '../lib/types'

const POLL_MS = 15_000
const THROTTLE_MS = 2_000

export function useAssistantInflight({ enabled, auth, refreshTrigger }: {
  enabled: boolean
  auth: AuthSession | null
  refreshTrigger?: number
}) {
  const epoch = auth?.snapshot().epoch
  const owner = useMemo(() => enabled && auth ? { auth, epoch } : null, [auth, enabled, epoch])
  const [snapshot, setSnapshot] = useState<{
    owner: typeof owner
    data?: AssistantInflightResponse
    failed: boolean
    loading: boolean
  }>()
  const controller = useRef<{
    owner: typeof owner
    refresh: (throttle?: boolean) => void
  } | null>(null)

  useEffect(() => {
    if (!owner) {
      setSnapshot(undefined)
      return
    }
    let disposed = false
    let busy = false
    let again = false
    let lastStart = 0
    let timer: number | undefined
    const current = () => !disposed && owner.auth.snapshot().epoch === owner.epoch
    const pull = async () => {
      if (!current()) return
      if (busy) {
        again = true
        return
      }
      busy = true
      lastStart = Date.now()
      setSnapshot(prev => ({
        owner, loading: true, failed: prev?.owner === owner && prev.failed,
        data: prev?.owner === owner ? prev.data : undefined,
      }))
      try {
        const data = await fetchAssistantInflight(owner.auth)
        if (!data.ok || !Array.isArray(data.items)) throw new Error('Missing task list')
        if (current()) setSnapshot({ owner, data, failed: false, loading: false })
      } catch {
        if (current()) setSnapshot(prev => ({ owner, data: prev?.owner === owner ? prev.data : undefined, failed: true, loading: false }))
      } finally {
        busy = false
        if (current() && again) {
          again = false
          refresh(true)
        }
      }
    }
    function refresh(throttle = false) {
      if (!current()) return
      const wait = throttle ? lastStart + THROTTLE_MS - Date.now() : 0
      window.clearTimeout(timer)
      if (wait > 0) timer = window.setTimeout(pull, wait)
      else void pull()
    }
    controller.current = { owner, refresh }
    refresh()
    const interval = window.setInterval(() => refresh(), POLL_MS)
    return () => {
      disposed = true
      controller.current = null
      window.clearInterval(interval)
      window.clearTimeout(timer)
    }
  }, [owner])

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

  const view = owner && snapshot?.owner === owner ? snapshot : undefined
  const data = view?.data
  return {
    data, items: data?.items ?? [], runningCount: data?.runningCount ?? 0,
    needsUserCount: data?.needsUserCount ?? 0, unreadCompletedCount: data?.unreadCompletedCount ?? 0,
    health: view?.failed ? 'degraded' as const : data?.health ?? 'ok',
    loading: view?.loading ?? Boolean(owner), cancelWorker, refresh,
  }
}
