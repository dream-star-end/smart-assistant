/** OCV5-1185 P1-3B: Zero-DOM send/retry flows moved to @openclaude/client-core/chat/socketCore/outboundSendAndRetry; Web DOM viewport helper kept here. */
import type { ClientDeviceClass } from '@openclaude/client-core/chat/socketCore/outboundSendAndRetry'

export * from '@openclaude/client-core/chat/socketCore/outboundSendAndRetry'

/**
 * 协同 OCV5-1154 客户端设备分类口径（与 `useMdViewport` 视口断点严格一致）：
 * `<640px` mobile、`<1024px` tablet、余 desktop；无 `window` / `matchMedia` 时返回 `undefined` 省略字段。
 */
export function detectClientDeviceClass(): ClientDeviceClass | undefined {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return undefined
  }
  try {
    if (
      window.matchMedia('(max-width: 639px)').matches ||
      window.matchMedia('(max-width: 639.98px)').matches
    ) {
      return 'mobile'
    }
    if (
      window.matchMedia('(max-width: 1023px)').matches ||
      window.matchMedia('(max-width: 1023.98px)').matches
    ) {
      return 'tablet'
    }
    return 'desktop'
  } catch {
    return undefined
  }
}
