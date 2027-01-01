// OCV5-593 FE-6: studio activity pushed over the chat socket (`sys.studio_event`, OCV5-591
// A2-1c-2) reaches the open project page as a window event. A push is only a hint to reload the
// project view; polling stays as the fallback.

import type { ToastFn } from '../../components/ui/Toast'
import type { AuthSession } from '../types'
import { parseStudioPath, studioHref } from './path'

export const STUDIO_PUSH_EVENT = 'oc:studio-push'
const STUDIO_PUSH_CHANNEL = 'oc:studio-push-bc'
const TAB_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`

export interface StudioPushDetail {
  /** The project that changed; null when the socket (re)opened and anything may have changed. */
  projectId: string | null
}

interface BroadcastPushPayload extends StudioPushDetail {
  sender: string
}

function dispatchLocalStudioPush(projectId: string | null): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(
    new CustomEvent<StudioPushDetail>(STUDIO_PUSH_EVENT, { detail: { projectId } }),
  )
}

export function emitStudioPush(projectId: string | null): void {
  dispatchLocalStudioPush(projectId)
  if (typeof BroadcastChannel === 'function') {
    try {
      const ch = new BroadcastChannel(STUDIO_PUSH_CHANNEL)
      ch.postMessage({ projectId, sender: TAB_ID } satisfies BroadcastPushPayload)
      ch.close()
    } catch {
      /* private mode / unsupported */
    }
  }
}

/** Subscribe to pushes (same-tab window event + cross-tab BroadcastChannel); returns the unsubscribe. */
export function onStudioPush(fn: (detail: StudioPushDetail) => void): () => void {
  const listener = (e: Event) => {
    const detail = (e as CustomEvent<StudioPushDetail>).detail
    if (detail && (detail.projectId === null || typeof detail.projectId === 'string')) fn(detail)
  }
  window.addEventListener(STUDIO_PUSH_EVENT, listener)
  let bc: BroadcastChannel | null = null
  if (typeof BroadcastChannel === 'function') {
    try {
      bc = new BroadcastChannel(STUDIO_PUSH_CHANNEL)
      bc.onmessage = (e: MessageEvent<BroadcastPushPayload>) => {
        const detail = e.data
        if (
          detail &&
          detail.sender !== TAB_ID &&
          (detail.projectId === null || typeof detail.projectId === 'string')
        ) {
          fn({ projectId: detail.projectId })
        }
      }
    } catch {
      bc = null
    }
  }
  return () => {
    window.removeEventListener(STUDIO_PUSH_EVENT, listener)
    if (bc) {
      try {
        bc.close()
      } catch {
        /* ignore */
      }
    }
  }
}

// Only the authenticated live socket enters here. Window/BC reload hints, including those from
// other accounts, never carry delivery data and cannot create notifications. Keep bigint ids as
// strings: the server can commit a lower id after a higher one, so a high-water mark loses films.
const RECENT_DELIVERIES = 64

export function createStudioDeliveryNotices(
  userId: string, auth: AuthSession, epoch: number, toast: ToastFn, refreshInbox: () => void,
) {
  const key = `oc:studio-delivered:${userId}`
  const seen = new Set<string>()
  const active = new Map<AbortController, number>()
  let disposed = false
  const current = () => !disposed && auth.snapshot().epoch === epoch && !!auth.snapshot().token

  function receive(owner: string, projectId: string, id: string) {
    if (owner !== userId || !current() || typeof id !== 'string' || !/^[1-9]\d*$/.test(id) || seen.has(id)) return
    const route = parseStudioPath(studioHref({ kind: 'project', id: projectId, page: 'board' }))
    if (route?.kind !== 'project' || route.id !== projectId) return
    // All execution links share this handler. Refresh each tab's own badge once.
    seen.add(id)
    if (seen.size > RECENT_DELIVERIES) seen.delete(seen.values().next().value!)
    refreshInbox()
    if (document.visibilityState === 'hidden') return

    const show = () => {
      if (!current() || document.visibilityState === 'hidden') return
      try {
        const ids = localStorage.getItem(key)?.split(',') ?? []
        if (ids.includes(id)) return
        localStorage.setItem(key, [id, ...ids.slice(0, RECENT_DELIVERIES - 1)].join(','))
      } catch {
        // Restricted storage: the in-tab guard still works.
      }
      // Actionable toasts normally persist. The inbox is durable; this hint is temporary.
      const notice = new AbortController()
      active.set(notice, window.setTimeout(() => {
        active.delete(notice)
        notice.abort()
      }, 8000))
      toast('媒体工坊有新成片', 'success', {
        signal: notice.signal,
        actionLabel: '打开工坊',
        onAction: () => {
          if (!current() || notice.signal.aborted) return
          window.open(studioHref({ ...route, film: true }), '_blank', 'noopener,noreferrer')
        },
      })
    }
    // Serialize read + claim across simultaneously visible windows when available.
    if (navigator.locks?.request) void navigator.locks.request(key, show).catch(show)
    else show()
  }

  return {
    receive,
    dispose() {
      disposed = true
      for (const [notice, timer] of active) {
        window.clearTimeout(timer)
        notice.abort()
      }
      active.clear()
    },
  }
}
