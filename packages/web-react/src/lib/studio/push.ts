// OCV5-593 FE-6: studio activity pushed over the chat socket (`sys.studio_event`, OCV5-591
// A2-1c-2) reaches the open project page as a window event. A push is only a hint to reload the
// project view; polling stays as the fallback.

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
