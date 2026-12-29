import { setTimeout as delay } from 'node:timers/promises'
import type { RecallProof } from './engine/semanticIndex.js'

type Observe = NonNullable<RecallProof['observe']>
type Corpus = Map<string, Float32Array>
type Flight = { live: () => boolean; result: Promise<Corpus | null> }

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
          const hold = e.retryAfterMs
          if (hold && Number.isFinite(hold) && hold > 0) {
            if (!this.retryAt.has(key) && this.retryAt.size >= 16) {
              const oldest = this.retryAt.keys().next().value
              if (oldest) this.retryAt.delete(oldest)
            }
            this.retryAt.set(key, Date.now() + hold)
          }
        }
      }
      throw error
    }
  }

  // A consumer can join only after verifying the exact same set of document
  // projections. Its query, score and final source checks remain its own.
  async documents(key: string, w: ReadWindow, send: () => Promise<Corpus>): Promise<Corpus | null> {
    while (w.live()) {
      const prior = this.pending.get(key)
      if (!prior?.live()) break
      w.observe('document_join')
      const result = await prior.result
      if (result) return result
      // The sender lost authority. Only a new live reader can start an RPC.
      // A transport failure rejects instead: never retry it here.
      if (!w.live() || !await w.verify()) return null
    }
    if (!w.live()) return null
    let abort!: () => void
    const cancelled = new Promise<null>(resolve => {
      abort = () => resolve(null)
      w.signal.addEventListener('abort', abort, { once: true })
    })
    const request = this.request('document', key, w, send)
      .then(data => w.live() ? data : null, error => {
        if (w.live()) throw error
        return null
      })
    const result = Promise.race([request, cancelled])
    this.pending.set(key, { live: w.live, result })
    try {
      return await result
    } finally {
      w.signal.removeEventListener('abort', abort)
      if (this.pending.get(key)?.result === result) this.pending.delete(key)
    }
  }
}
