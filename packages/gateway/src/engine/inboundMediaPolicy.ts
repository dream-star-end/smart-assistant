import type { TurnExecutionDescriptor } from '../modelAuthority.js'
import type { EngineAdapter } from './engineAdapter.js'

/** Guidance only: the prompt must still require a tool that is actually present. */
export function videoAttachmentMode(engineId?: string): 'video-tools' | 'review-copy' | 'unavailable' {
  if (engineId === 'codex') return 'video-tools'
  if (engineId === 'antigravity') return 'review-copy'
  return 'unavailable'
}

/** Hints and model aliases never grant local access. A supplied authority must
 * independently agree with the runner; a remote backend on either side vetoes it. */
export function supportsLocalNativeMedia(
  runner: Pick<EngineAdapter, 'executionTarget' | 'executionBackend' | 'engineId'>,
  authority?: Pick<TurnExecutionDescriptor, 'executionBackend' | 'engine'>,
): boolean {
  return runner.executionTarget?.kind !== 'remote' && !runner.executionBackend &&
    runner.engineId === 'codex' && !authority?.executionBackend &&
    (!authority || authority.engine === 'codex')
}
