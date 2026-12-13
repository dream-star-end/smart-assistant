import type { AssistantInflightWire } from '@openclaude/protocol/framesTypes'

export const ASSISTANT_INFLIGHT_PUSH_EVENT = 'oc:assistant-inflight-push'

export interface AssistantInflightPushDetail {
  /** Pushed `sys.assistant_inflight` frame, or `null` when the socket (re)opened. */
  frame: AssistantInflightWire | null
}

export function emitAssistantInflightPush(frame: AssistantInflightWire | null): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(
    new CustomEvent<AssistantInflightPushDetail>(ASSISTANT_INFLIGHT_PUSH_EVENT, {
      detail: { frame },
    }),
  )
}

/** Subscribe to assistant inflight WS push hints; returns unsubscribe. */
export function onAssistantInflightPush(
  fn: (detail: AssistantInflightPushDetail) => void,
): () => void {
  if (typeof window === 'undefined') return () => {}
  const listener = (e: Event) => {
    const detail = (e as CustomEvent<AssistantInflightPushDetail>).detail
    if (
      detail &&
      (detail.frame === null ||
        (typeof detail.frame === 'object' && detail.frame.type === 'sys.assistant_inflight'))
    ) {
      fn(detail)
    }
  }
  window.addEventListener(ASSISTANT_INFLIGHT_PUSH_EVENT, listener)
  return () => window.removeEventListener(ASSISTANT_INFLIGHT_PUSH_EVENT, listener)
}
