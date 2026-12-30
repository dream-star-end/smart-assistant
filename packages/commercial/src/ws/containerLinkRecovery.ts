import { setTimeout as delay } from 'node:timers/promises'
import type { Queryable } from '../dispatch/turnDispatchStore.js'
import { containerLinkRebuilt, containerLinkReconnect } from '../admin/metrics.js'
import { readContainerLinkDispatches, scanContainerLinkCarriers, type LinkCarrier, type LinkDispatch } from './containerLinkRecoveryStore.js'

// The read-only activation scan has its own small budget, not one per page or per dial.
const MAX_SCAN_RETRIES = 3
const TRANSIENT_SCAN_CODES = new Set([
  '40001', '40P01', '55P03', '53300', '57P01', '57P02', '57P03', '08000', '08001', '08003', '08006',
  'ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN',
])

function retryableScanError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const { retryable, code } = error as { retryable?: unknown; code?: unknown }
  if (typeof retryable === 'boolean') return retryable
  return typeof code === 'string' && TRANSIENT_SCAN_CODES.has(code)
}

type Entry = {
  attempts: number
  work?: Promise<void>
  again: boolean
  exhausted: boolean
  keepAlive: boolean
  connectedAt?: number
}

// Successful, immediately flapping transports still consume the failure budget.
// Reset lazily on loss, not on dial: no timers or permanent listeners per link.
const stableWindowMs = 60_000
export function carrierRetryDelayMs(baseMs: number, attempts: number, jitter = Math.random()): number {
  const exponential = baseMs * 2 ** Math.min(attempts, 24)
  return Math.round(Math.min(16_000, exponential) * (0.85 + 0.15 * jitter))
}
export interface ContainerLinkRecoveryOptions {
  pool: Queryable
  channel: string
  attach(carrier: LinkCarrier, rows: LinkDispatch[], signal: AbortSignal, keepAlive?: boolean): Promise<'rebuilt' | 'attached' | 'vanished' | 'pending'>
  drain(): Promise<void>
  log?: { info?(message: string, fields?: Record<string, unknown>): void; warn?(message: string, fields?: Record<string, unknown>): void } | null
  retryMs?: number
  spacingMs?: number
  maxAttempts?: number
  now?: () => number
  paused?: boolean
}

/** Independent backoffs, serial dials. Work is fenced per activation epoch. */
export class ContainerLinkRecovery {
  private readonly abort = new AbortController()
  private readonly entries = new Map<string, Entry>()
  private tail: Promise<void> = Promise.resolve()
  private readonly pending = new Set<Promise<void>>()
  private scan: Promise<void> | null = null
  private scanned = false
  private active: boolean
  private activationEpoch = 0
  private runAbort: AbortController | null = null
  constructor(private readonly options: ContainerLinkRecoveryOptions) {
    this.active = !options.paused
    if (this.active) this.runAbort = new AbortController()
  }

  private currentSignal(): AbortSignal {
    if (!this.runAbort) this.runAbort = new AbortController()
    return this.runAbort.signal
  }
  private isCurrent(epoch: number, signal: AbortSignal): boolean {
    return !this.abort.signal.aborted && this.active && this.activationEpoch === epoch && !signal.aborted
  }

  /** Dual-master activation/step-down gate: deactivating aborts in-flight dials/delays and awaits drain. */
  async setActive(active: boolean): Promise<void> {
    if (active) {
      if (this.abort.signal.aborted) return
      if (this.active) { void this.start(); return }
      this.activationEpoch += 1
      this.runAbort = new AbortController()
      this.active = true
      void this.start()
      return
    }
    this.active = false
    this.activationEpoch += 1
    this.runAbort?.abort()
    this.runAbort = null
    // Snapshot the old scan and queue before permitting a new leader to own them.
    const draining = this.drain()
    this.scan = null
    this.scanned = false
    this.entries.clear()
    await draining
  }

  start(): Promise<void> {
    if (!this.active || this.abort.signal.aborted || this.scanned) return Promise.resolve()
    if (this.scan) return this.scan
    const epoch = this.activationEpoch
    const signal = this.currentSignal()
    this.scan = this.scanOpen(epoch, signal).then(() => {
      if (this.isCurrent(epoch, signal)) this.scanned = true
    }).catch(error => {
      if (this.isCurrent(epoch, signal)) this.options.log?.warn?.('container-link: startup scan failed', { error })
    }).finally(() => {
      if (this.isCurrent(epoch, signal)) this.scan = null
    })
    return this.scan
  }
  /** A refresh joins any current scan and never resets dial budgets. */
  rescan(): Promise<void> {
    if (this.scan) return this.scan
    this.scanned = false
    return this.start()
  }
  private async scanOpen(epoch: number, signal: AbortSignal): Promise<void> {
    let after: LinkCarrier | null = null
    let retries = 0
    while (this.isCurrent(epoch, signal)) {
      let page: LinkCarrier[]
      try {
        page = await scanContainerLinkCarriers(this.options.pool, this.options.channel, after)
      } catch (error) {
        if (!this.isCurrent(epoch, signal)) return
        if (retries >= MAX_SCAN_RETRIES || !retryableScanError(error)) throw error
        const waitMs = (this.options.retryMs ?? 1000) * 2 ** retries
        retries++
        this.options.log?.warn?.('container-link: retrying startup scan', { error, epoch, retries, waitMs })
        await delay(waitMs, undefined, { signal })
        continue // Preserve the last completed page; never replay its successful attaches.
      }
      if (!this.isCurrent(epoch, signal)) return
      for (const carrier of page) {
        if (!this.isCurrent(epoch, signal)) return
        await this.enqueue(carrier, false, false, epoch, signal)
      }
      if (page.length < 100) return
      after = page[page.length - 1]!
    }
  }
  lost(uid: bigint, containerId: number): void {
    if (!this.active || this.abort.signal.aborted) return
    const entry = this.entries.get(`${uid}:${containerId}`)
    if (entry?.connectedAt !== undefined) {
      if ((this.options.now?.() ?? performance.now()) - entry.connectedAt >= stableWindowMs) {
        entry.attempts = 0
        entry.exhausted = false
      }
      entry.connectedAt = undefined
    }
    void this.enqueue({ uid: String(uid), containerId }, true)
  }
  /** Durable work may need a carrier even when no dispatch is still open. */
  wake(carrier: LinkCarrier): Promise<void> {
    if (!this.active || this.abort.signal.aborted) return Promise.resolve()
    return this.enqueue(carrier, false, true)
  }
  private enqueue(
    carrier: LinkCarrier,
    retry: boolean,
    keepAlive = false,
    epoch = this.activationEpoch,
    signal = this.currentSignal(),
  ): Promise<void> {
    if (!this.isCurrent(epoch, signal)) return Promise.resolve()
    const key = `${carrier.uid}:${carrier.containerId}`
    let entry = this.entries.get(key)
    if (!entry) {
      entry = { attempts: 0, again: false, exhausted: false, keepAlive: false }
      this.entries.set(key, entry)
    }
    entry.keepAlive ||= keepAlive
    if (entry.exhausted) return Promise.resolve()
    if (entry.work) { entry.again ||= retry; return entry.work }
    if (retry && entry.attempts >= (this.options.maxAttempts ?? 8)) {
      entry.exhausted = true
      this.report('exhausted', carrier, entry.attempts)
      return Promise.resolve()
    }
    const current = entry
    let counted = false
    const countAttempt = () => {
      if (retry && !counted) { counted = true; current.attempts++; this.report('attempt', carrier, current.attempts) }
    }
    const dial = async () => {
      if (!this.isCurrent(epoch, signal)) return
      await this.options.drain()
      if (!this.isCurrent(epoch, signal)) return
      const rows = await readContainerLinkDispatches(this.options.pool, carrier)
      if (!this.isCurrent(epoch, signal) || (rows.length === 0 && !current.keepAlive)) return
      const result = await this.options.attach(carrier, rows, signal, current.keepAlive)
      if (!this.isCurrent(epoch, signal)) return
      // A live desktop may register its tunnel after startup. Keep its dial budget.
      if (result === 'pending') { current.again = true; return }
      if (result === 'vanished') { current.again = false; this.report('vanished', carrier, current.attempts); return }
      countAttempt()
      // A loss reported while attaching already ended this link. A wake
      // reusing an existing connection must not move its stability window.
      if (!current.again) current.connectedAt ??= this.options.now?.() ?? performance.now()
      if (result === 'rebuilt') containerLinkRebuilt.inc({})
      if (retry) this.report('success', carrier, current.attempts)
      this.options.log?.info?.('container-link: rebuilt', { ...carrier, result, container_link_rebuilt_total: result === 'rebuilt' ? 1 : 0 })
    }
    const wait = retry
      ? carrierRetryDelayMs(this.options.retryMs ?? 1000, current.attempts)
      : (this.options.spacingMs ?? 100)
    const work = delay(wait, undefined, { signal }).then(() => {
      if (!this.isCurrent(epoch, signal)) return
      const attempt = this.tail.then(dial)
      this.tail = attempt.catch(() => {})
      return attempt
    }).catch(error => {
      if (!this.isCurrent(epoch, signal)) return
      countAttempt()
      current.again = true
      this.report('error', carrier, current.attempts)
      this.options.log?.warn?.('container-link: recovery failed', { ...carrier, error })
    }).finally(() => {
      current.work = undefined
      this.pending.delete(work)
      if (current.again) {
        current.again = false
        if (this.isCurrent(epoch, signal)) void this.enqueue(carrier, true, false, epoch, signal)
      }
    })
    current.work = work
    this.pending.add(work)
    return work
  }
  private report(outcome: string, carrier: LinkCarrier, attempt: number): void {
    containerLinkReconnect.inc({ outcome })
    this.options.log?.info?.('container-link: reconnect', { ...carrier, outcome, attempt, container_link_reconnect_total: 1 })
  }
  stop(): void {
    this.active = false
    this.activationEpoch += 1
    this.runAbort?.abort()
    this.runAbort = null
    this.abort.abort()
  }
  async drain(): Promise<void> { await Promise.allSettled([this.scan, this.tail, ...this.pending]) }
}
