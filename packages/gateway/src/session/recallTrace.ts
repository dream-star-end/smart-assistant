import type { RecallProof } from '../engine/semanticIndex.js'

type Observer = NonNullable<RecallProof['observe']>
type Event = Parameters<Observer>[0]

/** One aggregate per actual lookup. Do not emit input, hashes, identities or the
 * selected file. A successful provider request is not proof of adoption. */
export function recallTrace() {
  const counts: Partial<Record<Event, number>> = {}
  let mode: 'implicit' | 'explicit' | undefined
  const observe: Observer = event => {
    counts[event] = (counts[event] ?? 0) + 1
  }
  return {
    bind(implicit: boolean): Observer {
      mode = implicit ? 'implicit' : 'explicit'
      return observe
    },
    snapshot(delivered: number, completed: boolean) {
      if (!mode || !Object.keys(counts).length) return
      return { mode, ...counts, hintProvided: delivered > 0, turnCompleted: completed }
    },
  }
}
