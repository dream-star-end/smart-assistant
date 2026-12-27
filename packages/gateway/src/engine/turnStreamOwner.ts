/**
 * One resident rendezvous, not a second runner or an engine registry. The
 * submitter selects a stream executor before a possibly asynchronous lease
 * renewal. Only the owner of that exact attempt may consume the selection.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { CcbMessageParser } from '../ccbMessageParser.js'
import type { CodexTurnProgram } from './codexTurnProgram.js'

type Stream = typeof CcbMessageParser
type Binding = { owner: object; stream: Stream; codex?: CodexTurnProgram }
const attempts = new AsyncLocalStorage<{ binding?: Binding }>()

export async function withTurnStream<T>(
  owner: object, stream: Stream, run: () => Promise<T>, codex?: CodexTurnProgram,
): Promise<T> {
  const slot: { binding?: Binding } = { binding: { owner, stream, codex } }
  try {
    return await attempts.run(slot, run)
  } finally {
    // A cancelled renewal, failed admission or non-stream engine may not
    // consume the slot. Never retain an AgentSession in a detached async task.
    slot.binding = undefined
  }
}

// For an independently verified protocol only, retain the resident parser
// and all resident session code. Selection never comes from a global pointer.
export function withPinnedProgram<T>(owner: object, program: CodexTurnProgram | undefined, run: () => Promise<T>) {
  return program ? withTurnStream(owner, CcbMessageParser, run, program) : run()
}

type StreamOptions = ConstructorParameters<Stream>[0]

export function openTurnStream(options: StreamOptions): CcbMessageParser {
  return openTurnExecution(options).parser
}

export function openTurnExecution(options: StreamOptions) {
  const slot = attempts.getStore()
  if (!slot?.binding || slot.binding.owner !== options.sessionTotals) {
    return { parser: new CcbMessageParser(options), codex: undefined }
  }
  const { stream: Selected, codex } = slot.binding
  slot.binding = undefined
  // The adapter owns this instance until its last late event. No fallback to
  // a different generation on a constructor error, and no lookup per frame.
  return { parser: new Selected(options), codex }
}
