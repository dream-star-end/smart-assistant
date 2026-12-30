// OCV5-593: one project's aggregate view. Reloads on a sys.studio_event push for this project
// (FE-6) and, as the fallback, polls every 3 s while the project is planning / running /
// composing (or a take is in flight) and the tab is visible.

import { useCallback, useEffect, useRef, useState } from 'react'

import { AuthEpochStaleError } from '../lib/api'
import { StudioApiError, studioApi } from '../lib/studio/api'
import { directorInProgress } from '../lib/studio/directorMessages'
import { onStudioPush } from '../lib/studio/push'
import { ACTIVE_STATUSES, type StudioProject, type StudioProjectView } from '../lib/studio/types'
import type { WorkflowGraphView } from '../lib/studio/workflowTypes'
import type { AuthSession } from '../lib/types'

export const STUDIO_POLL_MS = 3000
export const STUDIO_POLL_MAX_BACKOFF_MS = 30000
export const STUDIO_POLL_DEGRADED_THRESHOLD = 3

export type ProjectState =
  | { state: 'loading' }
  | { state: 'missing' }
  | { state: 'error'; error: unknown }
  | { state: 'ready'; view: StudioProjectView }

export function useStudioProject(auth: AuthSession, id: string) {
  const [state, setState] = useState<ProjectState>({ state: 'loading' })
  const [consecutiveErrors, setConsecutiveErrors] = useState(0)
  const [pollError, setPollError] = useState<unknown>(null)
  const seq = useRef(0)
  const pending = useRef<AbortController | null>(null)
  const inFlight = useRef(0)
  /** A push arrived while a request was out: its answer may predate the change, so go again. */
  const pushedDuring = useRef(false)
  const reloadRef = useRef<() => Promise<void>>(async () => {})

  const reload = useCallback(async () => {
    const mine = ++seq.current
    pending.current?.abort()
    const controller = new AbortController()
    pending.current = controller
    inFlight.current += 1
    try {
      const view = await studioApi.project(auth, id, controller.signal)
      if (mine === seq.current) {
        setState({ state: 'ready', view })
        setConsecutiveErrors(0)
        setPollError(null)
      }
    } catch (err) {
      if (mine !== seq.current || err instanceof AuthEpochStaleError) return
      if (err instanceof StudioApiError && err.status === 404) {
        setState({ state: 'missing' })
        setConsecutiveErrors(0)
        setPollError(null)
      } else {
        // Keep showing the last good view on a transient poll failure, but track consecutive errors.
        setState((cur) => {
          if (cur.state === 'ready') {
            setConsecutiveErrors((n) => n + 1)
            setPollError(err)
            return cur
          }
          return { state: 'error', error: err }
        })
      }
    } finally {
      if (pending.current === controller) pending.current = null
      inFlight.current -= 1
      if (inFlight.current === 0 && pushedDuring.current) {
        pushedDuring.current = false
        void reloadRef.current()
      }
    }
  }, [auth, id])
  reloadRef.current = reload

  // A poll tick never starts a second request while one is still out (code r1 P1): on a network
  // slower than the poll period every response would otherwise be superseded and dropped.
  const poll = useCallback(() => {
    if (inFlight.current === 0 && document.visibilityState === 'visible') void reload()
  }, [reload])

  useEffect(() => {
    setConsecutiveErrors(0)
    setPollError(null)
    void reload()
    return () => {
      ++seq.current
      pending.current?.abort()
      pushedDuring.current = false
    }
  }, [reload])

  /**
   * A reload that never overlaps one in flight (code r2 P1): while a request is out it runs once
   * more after it instead, so a slow network still lands every answer. Pushes and pages use it.
   */
  const refresh = useCallback(() => {
    if (inFlight.current > 0) pushedDuring.current = true
    else void reload()
  }, [reload])

  const retryNow = useCallback(() => {
    setConsecutiveErrors(0)
    setPollError(null)
    void reload()
  }, [reload])

  useEffect(
    () =>
      onStudioPush((d) => {
        if (d.projectId === null || d.projectId === id) refresh()
      }),
    [id, refresh],
  )

  // Refresh when coming back online or returning to a previously hidden tab (for standalone /studio).
  useEffect(() => {
    let hiddenAt: number | null = null
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        hiddenAt = Date.now()
      } else if (hiddenAt !== null && Date.now() - hiddenAt >= 2000) {
        hiddenAt = null
        refresh()
      } else {
        hiddenAt = null
      }
    }
    const onOnline = () => retryNow()
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('online', onOnline)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('online', onOnline)
    }
  }, [refresh, retryNow])

  // Single polling source for both legacy projects and DAG workflow nodes.
  const active =
    state.state === 'ready' &&
    (ACTIVE_STATUSES.has(state.view.project.status) ||
      state.view.takes.some((t) => t.status === 'queued' || t.status === 'running') ||
      directorInProgress(state.view.workflow?.directorTurns ?? []) ||
      state.view.workflow?.nodes.some((n) => n.status === 'queued' || n.status === 'running') ||
      // A paused project can have an in-flight director interpretation but no active take.
      state.view.annotations?.some(
        (a) => a.status === 'sent' && (!a.interpretation || a.interpretation.state === 'running'),
      ))
  const pollDelayMs =
    consecutiveErrors > 0
      ? Math.min(STUDIO_POLL_MAX_BACKOFF_MS, STUDIO_POLL_MS * 2 ** Math.min(3, consecutiveErrors))
      : STUDIO_POLL_MS
  useEffect(() => {
    if (!active) return
    const tick = window.setInterval(poll, pollDelayMs)
    const onVisible = () => poll()
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      window.clearInterval(tick)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [active, poll, pollDelayMs])

  /** Apply a server-returned project row (after PATCH / pause …) without a refetch. */
  const applyProject = useCallback((project: StudioProject) => {
    setState((cur) =>
      cur.state === 'ready' ? { state: 'ready', view: { ...cur.view, project } } : cur,
    )
  }, [])

  /**
   * Apply a local/server workflow graph update directly into the aggregate view and bump `seq`
   * so any older in-flight GET /projects/:id snapshot cannot overwrite newer graph mutations.
   */
  const applyWorkflow = useCallback((patch: Partial<WorkflowGraphView>) => {
    ++seq.current
    setState((cur) => {
      if (cur.state !== 'ready' || !cur.view.workflow) return cur
      return {
        state: 'ready',
        view: {
          ...cur.view,
          workflow: { ...cur.view.workflow, ...patch },
        },
      }
    })
  }, [])

  return {
    state,
    reload,
    refresh,
    retryNow,
    applyProject,
    applyWorkflow,
    consecutiveErrors,
    pollError,
  }
}
