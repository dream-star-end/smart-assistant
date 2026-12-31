import { attachHistoricalRemoteImagesToPayload } from './remotePool/remoteInboundMultimodal.js'
import {
  buildHistoricalContextPrompt as renderHistory,
  buildHistoricalContextRetries as renderRetries,
} from './contracts/replayHistory.js'
import { contextFeature } from './settings/contextGovernance.js'

/** Only synthetic replay and its overflow retries opt in; native threads and
 * the persisted model sidecar never consume this projection. */
export function buildHistoricalContextPrompt(
  messages: unknown[],
  currentUserText: string,
  maxHistoryChars?: number,
  maxPromptBytes?: number,
  includeCurrentUserText = true,
): string | null {
  return renderHistory(messages, currentUserText, maxHistoryChars, maxPromptBytes, includeCurrentUserText, {
    foldRepeatedToolOutputs: contextFeature('toolReplay'),
  })
}

export function buildHistoricalContextRetries(
  messages: unknown[], currentUserText: string, windows: readonly number[],
): string[] {
  return renderRetries(messages, currentUserText, windows, {
    foldRepeatedToolOutputs: contextFeature('toolReplay'),
  })
}

export type HistoricalTurnInput = string | Array<{ type: string; [key: string]: unknown }>

/** Preserve multimodal blocks exactly. History is semantic text, never another engine's tool protocol. */
export function buildHistoricalContextPayload(
  messages: unknown[],
  input: HistoricalTurnInput,
  maxPromptBytes?: number,
): HistoricalTurnInput | null {
  if (typeof input === 'string') {
    return buildHistoricalContextPrompt(messages, input, undefined, maxPromptBytes)
  }
  const currentText = input.filter((block) => block.type === 'text')
    .map((block) => typeof block.text === 'string' ? block.text : '').join('\n')
  // The original input remains present. Reserve its bytes before selecting a history suffix;
  // this also prevents a history block from pushing attachments past a transport's limit.
  const remaining = maxPromptBytes === undefined ? undefined
    : maxPromptBytes - Buffer.byteLength(JSON.stringify(input), 'utf8') - 32
  if (remaining !== undefined && remaining <= 0) return null
  const history = buildHistoricalContextPrompt(messages, currentText, undefined, remaining, false)
  return history ? [{ type: 'text', text: history }, ...input] : null
}

/** Preserve the original query for media selection, even when the payload
 * already contains a handoff, checkpoint or replay prefix. */
export function attachHistoricalContextImages(args: {
  historyMessages: readonly unknown[]
  currentUserInput: HistoricalTurnInput
  payload: HistoricalTurnInput
  executionBackend?: import('@openclaude/protocol').RemoteExecutionBackend | null
  supportsVision?: boolean
  runnerMultimodalInput?: 'native' | 'text-only'
}): HistoricalTurnInput {
  const input = args.currentUserInput
  const currentUserText = typeof input === 'string' ? input : input
    .filter((block) => block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text as string)
    .join('\n')
  return attachHistoricalRemoteImagesToPayload({
    payload: args.payload,
    historyMessages: args.historyMessages,
    currentUserText,
    executionBackend: args.executionBackend,
    supportsVision: args.supportsVision,
    runnerMultimodalInput: args.runnerMultimodalInput,
  })
}
