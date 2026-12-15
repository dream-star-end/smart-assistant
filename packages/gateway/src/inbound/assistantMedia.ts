import { isRemoteDriverExecutionBackend } from '@openclaude/protocol'
import { paths } from '@openclaude/storage'
import { isRegisteredAssistantOrchestrator } from '../engine/assistantOrchestratorHook.js'
import { isEngineLocalTurnExempt, type TurnExecutionDescriptor } from '../modelAuthority.js'
import { REMOTE_DRIVER_CONTRACT } from '../remotePool/driverContract.js'
import { DEFAULT_MAX_IMAGE_BYTES, materializeTrustedImagePath } from '../remotePool/remoteMediaMaterializer.js'
import type { AgentSession } from '../sessionTypes.js'
import type { SavedMedia } from './types.js'

export type AssistantImage = {
  type: 'image'
  source: { type: 'base64'; media_type: string; data: string }
}

export interface AssistantMedia {
  images: AssistantImage[]
  hint: string
}

// Only current inbound uploads, never paths recovered from instructions or history.
// Keep bytes on the turn payload, not in finalText, session metadata or a global cache.
export function prepareAssistantMedia(
  sessionKey: string,
  saved: readonly SavedMedia[],
  runner: Pick<AgentSession['runner'], 'capabilities' | 'executionBackend'>,
  authority?: TurnExecutionDescriptor,
): AssistantMedia | undefined {
  if (!saved.length || !isEngineLocalTurnExempt() || !isRegisteredAssistantOrchestrator(sessionKey) ||
      isRemoteDriverExecutionBackend(authority?.executionBackend ?? runner.executionBackend)) return
  const native = runner.capabilities.multimodalInput === 'native' && authority?.supportsVision !== false
  const images: AssistantImage[] = []
  const lines: string[] = []
  let remaining = DEFAULT_MAX_IMAGE_BYTES
  for (const file of saved) {
    if (file.kind !== 'image') continue
    const ref = `附件 ${file.mediaIndex + 1}（${file.path}）`
    if (!native) {
      lines.push(`${ref}：当前通道不支持图片输入。`)
      continue
    }
    if (images.length >= REMOTE_DRIVER_CONTRACT.media.maxImagesPerTurn || remaining <= 0) {
      lines.push(`${ref}：超出本轮图片上限，未附入。`)
      continue
    }
    try {
      const image = materializeTrustedImagePath(file.path, {
        trustedMediaRoots: [paths.uploadsDir],
        declaredMimeType: file.mimeType,
        maxImageBytes: remaining,
      })
      remaining -= image.data.length
      images.push({ type: 'image', source: { type: 'base64', media_type: image.mimeType, data: image.data } })
      lines.push(`${ref}：对应本轮第 ${images.length} 张可见图片。`)
    } catch {
      lines.push(`${ref}：图片不可读、格式不符或过大，未附入。`)
    }
  }
  if (lines.length) lines.push('看图、识字和解释请直接作答。未附入的图片不要猜测，请说明限制。不要仅为识图派单。')
  return { images, hint: lines.join('\n') }
}
