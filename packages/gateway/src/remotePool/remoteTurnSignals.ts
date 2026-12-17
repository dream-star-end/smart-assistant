import type { EngineEvent, TurnSummary } from '../engine/engineEvents.js'
import type { ModelProgressEmitter } from '../engine/modelProgressEmitter.js'

/** Fresh per submission; acceptance and the eventual terminal summary settle independently. */
export function createRemoteTurnSignals() {
  const pendingPermissions = new Map<
    string,
    { resolve: (response: Record<string, unknown>) => void; reject: (err: Error) => void }
  >()
  const rejectPendingPermissions = (reason: string): void => {
    for (const waiter of pendingPermissions.values()) {
      waiter.reject(new Error(reason))
    }
    pendingPermissions.clear()
  }
  let resolveSubmitted!: () => void
  let rejectSubmitted!: (err: Error) => void
  let submittedSettled = false
  const submitted = new Promise<void>((res, rej) => {
    resolveSubmitted = () => {
      if (!submittedSettled) {
        submittedSettled = true
        res()
      }
    }
    rejectSubmitted = (err: Error) => {
      if (!submittedSettled) {
        submittedSettled = true
        rej(err)
      }
    }
  })

  let resolveSummary!: (value: TurnSummary | null) => void
  const summary = new Promise<TurnSummary | null>((res) => {
    resolveSummary = res
  })

  return {
    pendingPermissions, rejectPendingPermissions,
    submitted, resolveSubmitted, rejectSubmitted, summary, resolveSummary,
  }
}

export function observeRemoteModelProgress(
  modelProgress: ModelProgressEmitter,
  event: EngineEvent,
): void {
  if (event.kind === 'block') {
    if (event.block.kind === 'thinking') {
      modelProgress.markThinkingStart()
    } else if (event.block.kind === 'text' || event.block.kind === 'tool_use') {
      modelProgress.markContentOrTool()
    }
  } else if (event.kind === 'tool_use_detected') {
    modelProgress.markContentOrTool()
  } else if (event.kind === 'final' || event.kind === 'error') {
    modelProgress.finalize()
  }
}
