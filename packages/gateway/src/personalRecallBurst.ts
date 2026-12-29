import { setTimeout as delay } from 'node:timers/promises'
import type { RecallProof } from './engine/semanticIndex.js'

type Observe = NonNullable<RecallProof['observe']>
type Corpus = Map<string, Float32Array>
type Flight = {
  controller: AbortController
  waiters: Set<ReadWindow>
  settled: boolean
  anyLive: () => boolean
  result: Promise<Corpus | null>
}

export type ReadWindow = {
  live: () => boolean
  signal: AbortSignal
  deadline: number
  observe: Observe
  verify: () => Promise<boolean>
}

// One per owner + memory revision. No raw text, credential, decision or
// previous turn authority is stored in the backpressure keys.
export class RecallBurst {
  private readonly pending = new Map<string, Flight>()
  private readonly retryAt = new Map<string, number>()

  private rememberRetryAfter(key: string, hold: number | undefined): void {
    if (!hold || !Number.isFinite(hold) || hold <= 0) return
    if (!this.retryAt.has(key) && this.retryAt.size >= 16) {
      const oldest = this.retryAt.keys().next().value
      if (oldest) this.retryAt.delete(oldest)
    }
    this.retryAt.set(key, Date.now() + hold)
  }

  // Only a provider-specified hold for the exact request is observed. Do not
  // spend query quota while the cold document batch is known to be blocked.
  async admit(queryKey: string, batchKey: string, w: ReadWindow): Promise<boolean> {
    const at = Math.max(this.retryAt.get(queryKey) ?? 0, this.retryAt.get(batchKey) ?? 0)
    const ms = at - Date.now()
    if (ms <= 0) return w.live()
    if (at >= w.deadline) {
      w.observe('rate_deferred')
      return false
    }
    w.observe('rate_wait')
    await delay(ms, undefined, { signal: w.signal })
    return w.live() && await w.verify() && w.live()
  }

  async request<T>(kind: 'document' | 'query', key: string, w: ReadWindow, send: () => Promise<T>): Promise<T> {
    w.observe(kind === 'document' ? 'document_request' : 'query_request')
    try {
      return await send()
    } catch (error) {
      if (w.live()) {
        w.observe(kind === 'document' ? 'document_failed' : 'query_failed')
        const e = error as { status?: number; retryAfterMs?: number } | null
        if (e?.status === 429) {
          w.observe('rate_limited')
          this.rememberRetryAfter(key, e.retryAfterMs)
        }
      }
      throw error
    }
  }

  // A consumer can join only after verifying the exact same set of document
  // projections. Its query, score and final source checks remain its own.
  // The shared RPC uses its own AbortController and is only aborted once every
  // active waiter has cancelled or lost authority.
  async documents(
    key: string,
    w: ReadWindow,
    send: (sharedSignal: AbortSignal) => Promise<Corpus>,
    onComplete?: (batch: Corpus) => void,
  ): Promise<Corpus | null> {
    const awaitFlight = async (flight: Flight): Promise<Corpus | null> => {
      let abort!: () => void
      const cancelled = new Promise<null>(resolve => {
        abort = () => {
          flight.waiters.delete(w)
          if (!flight.settled && !flight.anyLive() && !flight.controller.signal.aborted) {
            flight.controller.abort()
          }
          resolve(null)
        }
        if (w.signal.aborted) abort()
        else w.signal.addEventListener('abort', abort, { once: true })
      })
      try {
        const result = await Promise.race([flight.result, cancelled])
        return w.live() ? result : null
      } finally {
        w.signal.removeEventListener('abort', abort)
        flight.waiters.delete(w)
        if (!flight.settled && !flight.anyLive() && !flight.controller.signal.aborted) {
          flight.controller.abort()
        }
      }
    }

    while (w.live()) {
      const prior = this.pending.get(key)
      if (!prior || prior.settled || prior.controller.signal.aborted || !prior.anyLive()) break
      w.observe('document_join')
      prior.waiters.add(w)
      const result = await awaitFlight(prior)
      if (result) return result
      // The shared flight produced null (all waiters left) or caller cancelled.
      // A transport failure rejects instead: never retry it here.
      if (!w.live() || !await w.verify()) return null
    }
    if (!w.live()) return null

    const controller = new AbortController()
    const waiters = new Set<ReadWindow>([w])
    const anyLive = () => {
      for (const waiter of waiters) {
        if (waiter.live()) return true
      }
      return false
    }
    const flight: Flight = {
      controller,
      waiters,
      settled: false,
      anyLive,
      result: Promise.resolve(null),
    }
    const request = (async (): Promise<Corpus | null> => {
      w.observe('document_request')
      try {
        const data = await send(controller.signal)
        if (!anyLive()) return null
        onComplete?.(data)
        return data
      } catch (error) {
        const liveWaiter = [...waiters].find(item => item.live())
        if (liveWaiter) {
          liveWaiter.observe('document_failed')
          const e = error as { status?: number; retryAfterMs?: number } | null
          if (e?.status === 429) {
            liveWaiter.observe('rate_limited')
            this.rememberRetryAfter(key, e.retryAfterMs)
          }
          throw error
        }
        return null
      } finally {
        flight.settled = true
        if (this.pending.get(key) === flight) this.pending.delete(key)
      }
    })()
    // Prevent unhandled rejection if every waiter exits before a late rejection.
    void request.catch(() => null)
    flight.result = request
    this.pending.set(key, flight)
    return awaitFlight(flight)
  }
}
