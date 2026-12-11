import type { ClientDeviceClass } from '@openclaude/client-core/chat/socketCore/outboundSendAndRetry'

export type { ClientDeviceClass }

/**
 * OCV5-1154 单一真源客户端设备分类口径（与 `useMdViewport` 视口断点严格一致）：
 * `<640px` (`max-width: 639px` / `639.98px`) -> `mobile`，
 * `<1024px` (`max-width: 1023px` / `1023.98px`) -> `tablet`，
 * 其余 -> `desktop`；无 `matchMedia` 时返回 `undefined`。
 *
 * `inbound.hello`、`inbound.message` (`chat.send`) 与 `FIRST_TEXT_PAINT*` 统一复用此函数，
 * 避免 640px/1024px 边界分叉或窄窗/分屏口径分裂。
 */
export function detectClientDeviceClass(): ClientDeviceClass | undefined {
  const mm =
    typeof window !== 'undefined'
      ? window.matchMedia
      : typeof globalThis !== 'undefined'
        ? (globalThis as { matchMedia?: (query: string) => { matches: boolean } }).matchMedia
        : undefined
  if (typeof mm !== 'function') {
    return undefined
  }
  try {
    if (mm('(max-width: 639px)').matches || mm('(max-width: 639.98px)').matches) {
      return 'mobile'
    }
    if (mm('(max-width: 1023px)').matches || mm('(max-width: 1023.98px)').matches) {
      return 'tablet'
    }
    return 'desktop'
  } catch {
    return undefined
  }
}
