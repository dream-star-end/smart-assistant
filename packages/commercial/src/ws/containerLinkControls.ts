import { randomUUID } from 'node:crypto'
import type { Pool, QueryResult } from 'pg'
import { WebSocket } from 'ws'
import { containerLinkControlDelivered } from '../admin/metrics.js'
import { claimDueTurnControls, releaseTurnControlForRetry } from '../dispatch/turnControlStore.js'
import type { ContainerLinkRegistry } from './containerLink.js'
import { readContainerLinkControlTargets, type LinkCarrier, type ContainerLinkControlTarget as Target } from '../dispatch/turnDispatchStore.js'

interface Options {
  pool: Pool
  channel: string
  links: ContainerLinkRegistry | null
  legacy: Map<string, Set<WebSocket>>
  wake?: (carrier: LinkCarrier) => Promise<void>
  log?: { warn(message: string, fields?: Record<string, unknown>): void } | null
  paused?: boolean
}

/** The PG lease owns delivery. Link handles and browser subscriptions do not.
 * Dual-master step-down fences every async boundary via monotonic activationEpoch
 * and releases any just-claimed control rows before returning. */
export class ContainerLinkControls {
  private readonly owner = `master:${randomUUID()}`
  private readonly running = new Map<string, Promise<void>>()
  private readonly localRunning = new Map<string, Promise<void>>()
  private readonly localRerun = new Set<string>()
  private scanning: Promise<void> | null = null
  private stopped = false
  private active: boolean
  private activationEpoch = 0
  private readonly timer: ReturnType<typeof setInterval>
  constructor(private readonly options: Options) {
    this.active = !options.paused
    this.timer = setInterval(() => { void this.scan() }, 1000)
    this.timer.unref()
  }

  private isCurrent(epoch: number): boolean {
    return !this.stopped && this.active && this.activationEpoch === epoch
  }

  async setActive(active: boolean): Promise<void> {
    if (active) {
      if (this.stopped) return
      this.activationEpoch += 1
      this.active = true
      void this.scan()
      return
    }
    this.active = false
    this.activationEpoch += 1
    await Promise.allSettled([this.scanning, ...this.running.values()])
  }

  scan(): Promise<void> {
    if (this.stopped || !this.active) return Promise.resolve()
    if (this.scanning) return this.scanning
    const epoch = this.activationEpoch
    this.scanning = this.scanUsers(epoch).catch(error => {
      if (this.isCurrent(epoch)) this.options.log?.warn('container-link: control scan failed', { error })
    }).finally(() => { this.scanning = null })
    return this.scanning
  }

  private async scanUsers(epoch: number): Promise<void> {
    if (!this.isCurrent(epoch)) return
    if (!this.options.links) {
      for (const uid of this.options.legacy.keys()) {
        if (!this.isCurrent(epoch)) return
        await this.drain(BigInt(uid), epoch)
      }
      return
    }
    let after: string | null = null
    while (this.isCurrent(epoch)) {
      // sast-ignore: SEC-SAST-UNBOUNDED-LOOP-AWAIT -- bounded keyset-paginated user scan (LIMIT 100 per page, exits on <100 or epoch change)
      const page: QueryResult<{ user_id: string }> = await this.options.pool.query<{ user_id: string }>(
        `SELECT DISTINCT user_id FROM turn_control_requests
          WHERE status IN ('pending','leased') AND next_attempt_at<=NOW()
            AND (status='pending' OR lease_until<NOW())
            AND ($1::bigint IS NULL OR user_id>$1::bigint)
          ORDER BY user_id LIMIT 100`, [after],
      )
      if (!this.isCurrent(epoch)) return
      for (const row of page.rows) {
        if (!this.isCurrent(epoch)) return
        await this.drain(BigInt(row.user_id), epoch)
      }
      if (page.rows.length < 100) return
      after = String(page.rows.at(-1)!.user_id)
    }
  }

  drain(uid: bigint, epoch = this.activationEpoch): Promise<void> {
    if (!this.isCurrent(epoch)) return Promise.resolve()
    const key = String(uid)
    const prior = this.running.get(key)
    if (prior) return prior
    const work = this.deliver(uid, epoch).catch(error => {
      if (this.isCurrent(epoch)) {
        this.options.log?.warn('container-link: durable control drain failed', { uid: key, error })
      }
    }).finally(() => { this.running.delete(key) })
    this.running.set(key, work)
    return work
  }

  /** Deliver due durable controls for `uid` when this process already owns an
   * open transport to the user's container (e.g. a dual-master standby/canary
   * slot serving a directly routed canary user). Never scans other users and
   * never calls `wake()`; when active, delegates to leader `drain(uid)`. */
  drainLocalAttached(uid: bigint): Promise<void> {
    if (this.stopped) return Promise.resolve()
    if (this.active) return this.drain(uid)
    if (!this.hasOpenLocalTransport(uid)) return Promise.resolve()
    const key = String(uid)
    const prior = this.localRunning.get(key)
    if (prior) {
      this.localRerun.add(key)
      return prior
    }
    const work = this.deliverLocalLoop(uid, key).catch(error => {
      if (!this.stopped) {
        this.options.log?.warn('container-link: local durable control drain failed', { uid: key, error })
      }
    }).finally(() => { this.localRunning.delete(key) })
    this.localRunning.set(key, work)
    return work
  }

  private hasOpenLocalTransport(uid: bigint): boolean {
    if (!this.options.links) return this.legacyTransport(uid) !== null
    if (typeof this.options.links.hasOpenControlTransport === 'function') {
      return this.options.links.hasOpenControlTransport(uid)
    }
    return true
  }

  private async deliverLocalLoop(uid: bigint, key: string): Promise<void> {
    do {
      this.localRerun.delete(key)
      await this.deliverLocalOnce(uid)
    } while (!this.stopped && !this.active && this.localRerun.has(key) && this.hasOpenLocalTransport(uid))
  }

  private async deliverLocalOnce(uid: bigint): Promise<void> {
    let after: string | null = null
    do {
      if (this.stopped || this.active) return
      if (!this.hasOpenLocalTransport(uid)) return
      const targets: Target[] = this.options.links ? await this.targets(uid, after) : []
      if (this.stopped || this.active) return
      const carriers = new Map(targets.map(target => [target.control_id, target.container_id]))
      const ready = targets.filter(target => this.options.links!.controlTransport(uid, target.container_id))
      if (this.options.links ? ready.length > 0 : this.legacyTransport(uid) !== null) {
        const controls = await claimDueTurnControls(this.options.pool, {
          userId: uid, ownerId: this.owner, leaseMs: 15_000,
          ...(this.options.links ? { controlIds: ready.map(target => target.control_id), limit: 100 } : {}),
        })
        if (this.stopped) {
          for (const control of controls) {
            await releaseTurnControlForRetry(this.options.pool, control).catch(() => {})
          }
          return
        }
        for (const control of controls) {
          if (this.stopped) {
            await releaseTurnControlForRetry(this.options.pool, control).catch(() => {})
            continue
          }
          const live = this.options.links
            ? this.options.links.controlTransport(uid, carriers.get(control.controlId)!) : this.legacyTransport(uid)
          if (!live) { await releaseTurnControlForRetry(this.options.pool, control); continue }
          try {
            await new Promise<void>((resolve, reject) => live.send(
              JSON.stringify({ ...control.payload, controlId: control.controlId }), { binary: false },
              error => error ? reject(error) : resolve(),
            ))
            containerLinkControlDelivered.inc({ via: this.options.links ? 'link' : 'legacy' })
          } catch { await releaseTurnControlForRetry(this.options.pool, control) }
        }
      }
      if (!this.options.links || targets.length < 100) return
      after = targets.at(-1)!.control_id
    } while (!this.stopped && !this.active)
  }

  /** Prefer the exact turn's carrier. A prompt without a dispatch can use
   * the sole active carrier, but never guess between desktop and docker. */
  private async targets(uid: bigint, after: string | null): Promise<Target[]> {
    return readContainerLinkControlTargets(this.options.pool, uid, this.options.channel, after)
  }

  private legacyTransport(uid: bigint): WebSocket | null {
    return [...(this.options.legacy.get(String(uid)) ?? [])].find(socket => socket.readyState === WebSocket.OPEN) ?? null
  }

  private async deliver(uid: bigint, epoch: number): Promise<void> {
    let after: string | null = null
    do {
      if (!this.isCurrent(epoch)) return
      const targets: Target[] = this.options.links ? await this.targets(uid, after) : []
      if (!this.isCurrent(epoch)) return
      const carriers = new Map(targets.map(target => [target.control_id, target.container_id]))
      const ready = targets.filter(target => this.options.links!.controlTransport(uid, target.container_id))
      for (const cid of new Set(targets.filter(target => !ready.includes(target)).map(target => target.container_id))) {
        if (!this.isCurrent(epoch)) return
        void this.options.wake?.({ uid: String(uid), containerId: cid }).catch(error => {
          if (this.isCurrent(epoch)) {
            this.options.log?.warn('container-link: control wake failed', { uid: String(uid), containerId: cid, error })
          }
        })
      }
      if (!this.isCurrent(epoch)) return
      if (this.options.links ? ready.length > 0 : this.legacyTransport(uid) !== null) {
        const controls = await claimDueTurnControls(this.options.pool, {
          userId: uid, ownerId: this.owner, leaseMs: 15_000,
          ...(this.options.links ? { controlIds: ready.map(target => target.control_id), limit: 100 } : {}),
        })
        if (!this.isCurrent(epoch)) {
          for (const control of controls) {
            await releaseTurnControlForRetry(this.options.pool, control).catch(() => {})
          }
          return
        }
        for (const control of controls) {
          if (!this.isCurrent(epoch)) {
            await releaseTurnControlForRetry(this.options.pool, control).catch(() => {})
            continue
          }
          const live = !this.isCurrent(epoch) ? null : this.options.links
            ? this.options.links.controlTransport(uid, carriers.get(control.controlId)!) : this.legacyTransport(uid)
          if (!live) { await releaseTurnControlForRetry(this.options.pool, control); continue }
          try {
            await new Promise<void>((resolve, reject) => live.send(
              JSON.stringify({ ...control.payload, controlId: control.controlId }), { binary: false },
              error => error ? reject(error) : resolve(),
            ))
            containerLinkControlDelivered.inc({ via: this.options.links ? 'link' : 'legacy' })
          } catch { await releaseTurnControlForRetry(this.options.pool, control) }
        }
      }
      if (!this.options.links || targets.length < 100) return
      after = targets.at(-1)!.control_id
    } while (this.isCurrent(epoch))
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.active = false
    this.activationEpoch += 1
    clearInterval(this.timer)
    await Promise.allSettled([this.scanning, ...this.running.values(), ...this.localRunning.values()])
  }
}
