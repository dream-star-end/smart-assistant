import { classifyNotifyLane, isDelegateParentEngine, type DelegateParentEngine, type JobTerminal, type NotifyLane } from '@openclaude/protocol/delegation'
import type { DelegateJobSnapshot } from '../delegateJobs.js'

export function parseParentEngine(raw: unknown): DelegateParentEngine | undefined {
  return isDelegateParentEngine(raw) ? raw : undefined
}

export function isHeartbeatSilentOutput(text: unknown): boolean {
  return typeof text === 'string' && text.trim() === 'HEARTBEAT_OK'
}

export function resultOkFromSnapshot(job: DelegateJobSnapshot): boolean | undefined {
  const ok = job.result?.body?.ok
  if (ok === false) return false
  if (ok === true) return true
  return undefined
}

export function isJobTerminalFailure(event: JobTerminal): boolean {
  if (event.state !== 'completed') return true
  if (event.failureClass) return true
  if (event.resultOk === false) return true
  return false
}

export function injectPayloadFromJobTerminal(event: JobTerminal): { output?: string; error?: string } {
  if (isJobTerminalFailure(event)) {
    return { error: event.failureDetail || event.resultRef || 'delegate failed' }
  }
  return { output: event.resultRef }
}

export function laneForCallback(
  callback: DelegateJobSnapshot['callback'],
  engine: DelegateParentEngine | undefined,
): NotifyLane {
  if (callback === 'none') return 'skipped_silent'
  if (callback === 'stdout-wait') return 'stdout-wait'
  // Cron origin-session inject targets the webchat tape, not the parent
  // engine stdin. A CCB/Codex cron child and the origin session are
  // different process lifetimes — InlinePush would write the dead child.
  if (callback === 'cron-origin-inject') return 'resume-inject'
  if (!engine) return 'resume-inject'
  return classifyNotifyLane(engine)
}
