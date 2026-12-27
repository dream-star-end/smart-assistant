import type { ModelPlacement } from '../billing/modelCatalog.js'

/**
 * OCV5-721: Transition-period remote brain pool models automatically display with a " 远端" suffix
 * so users and operators can clearly distinguish remote-pool models from local models in the picker.
 */
export function formatRemoteModelDisplayName(
  displayName: string,
  placement?: ModelPlacement,
  modelId?: string,
): string {
  const isRemote =
    placement === 'remote_pool' || (typeof modelId === 'string' && modelId.endsWith('-remote'))
  if (!isRemote) return displayName
  const trimmed = displayName.trim()
  if (trimmed.endsWith(' 远端') || trimmed.endsWith('（远端）') || trimmed.endsWith('(远端)')) {
    return displayName
  }
  return `${trimmed} 远端`
}
