import type { AssistantDispatchResponse } from '@openclaude/protocol'
import type { DelegateJobSnapshot } from '../delegateJobs.js'
import { createLogger } from '../logger.js'

const failureLog = createLogger({ module: 'runtime' })

const terminalHooks = new WeakMap<object, (job: DelegateJobSnapshot) => void>()

export function registerAssistantTerminalHook(
  host: object,
  handler: (job: DelegateJobSnapshot) => void,
) {
  terminalHooks.set(host, handler)
}

export function notifyAssistantDelegateTerminal(host: object, job: DelegateJobSnapshot) {
  try {
    terminalHooks.get(host)?.(job)
  } catch (err) {
    failureLog.warn('assistant_terminal_hook_failed', {
      errorType: err instanceof Error ? err.name : typeof err,
    })
  }
}

export function mapTerminalState(
  state: DelegateJobSnapshot['state'],
): AssistantDispatchResponse['status'] {
  if (state === 'completed') return 'completed'
  if (state === 'cancelled') return 'cancelled'
  return 'failed'
}
