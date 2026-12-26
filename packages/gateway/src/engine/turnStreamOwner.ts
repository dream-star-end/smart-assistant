/**
 * One resident rendezvous, not a second runner or an engine registry. The
 * submitter selects a stream executor before a possibly asynchronous lease
 * renewal. Only the owner of that exact attempt may consume the selection.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { CcbMessageParser } from '../ccbMessageParser.js'

type Stream = typeof CcbMessageParser
type Binding = { owner: object; stream: Stream }
const attempts = new AsyncLocalStorage<{ binding?: Binding }>()

export async function withTurnStream<T>(owner: object, stream: Stream, run: () => Promise<T>): Promise<T> {
  const slot: { binding?: Binding } = { binding: { owner, stream } }
  try {
    return await attempts.run(slot, run)
  } finally {
    // A cancelled renewal, failed admission or non-stream engine may not
    // consume the slot. Never retain an AgentSession in a detached async task.
    slot.binding = undefined
  }
}

export function openTurnStream(options: ConstructorParameters<Stream>[0]): CcbMessageParser {
  const slot = attempts.getStore()
  if (!slot?.binding || slot.binding.owner !== options.sessionTotals) return new CcbMessageParser(options)
  const { stream: Selected } = slot.binding
  slot.binding = undefined
  // The adapter owns this instance until its last late event. No fallback to
  // a different generation on a constructor error, and no lookup per frame.
  return new Selected(options)
}
