import {
  type LimitRegistry,
  createDefaultKernelLimitRegistry,
  errMsg,
  redactText,
} from '@openclaude/kernel'
import type { AgentProcessState, OcpEnvelope, OcpTelemetryEvent } from '@openclaude/protocol/ocp'

// OCP-07 is an in-process stream, not the closed OCP-08 telemetry wire format.
type LimitHit = Extract<OcpTelemetryEvent, { event: 'limit.hit' }>
export type AgentOsEvent =
  | {
      kind: 'process.transition'
      processId: OcpEnvelope['process_id']
      fromState: AgentProcessState
      toState: AgentProcessState
      leaseEpoch: OcpEnvelope['lease_epoch']
      reason?: string
    }
  | {
      kind: 'tool.completed'
      traceId: string
      toolName: string
      ok: boolean
      durationMs: number
      artifactId?: string
    }
  | {
      kind: 'decision.resolved'
      decisionId: string
      resolution: string
      actorId: string
      traceId?: string
    }
  | {
      kind: LimitHit['event']
      limitId: LimitHit['limit_id']
      actual: number
      ceiling: number
      scope: string
      traceId?: string
    }
  | {
      kind: 'memory.superseded'
      namespace: string
      entityKey: string
      oldFactId: string
      newFactId: string
    }
  | {
      kind: 'world.updated'
      namespace: string
      projectId: string
      key: string
      version: number
      updatedBy: string
    }
  | {
      kind: 'rsi.evaluated'
      candidateId: string
      benchmarkId: string
      passed: boolean
      scoreDelta: number
    }

export type PublishedEvent = Readonly<
  AgentOsEvent & { seq: number; occurredAt: OcpTelemetryEvent['at'] }
>
type Kind = AgentOsEvent['kind']
type Topic = Kind | '*'
type EventFor<K extends Topic> = K extends '*'
  ? PublishedEvent
  : Extract<PublishedEvent, { kind: K }>
type Handler<E = PublishedEvent> = (event: E) => unknown
type DeadLetter = Readonly<{ seq: number; kind: Kind; message: string }>

export interface TypedEventBusOptions {
  now?: () => number
  registry?: LimitRegistry
  historyCapacity?: number
  deadLetterCapacity?: number
}

const defaults = createDefaultKernelLimitRegistry()
const retention = {
  domain: 'commercial.event_bus',
  owner: 'commercial-observability',
  tier: 'L2_budget',
  onHit: 'truncate_with_ref',
  unit: 'events',
} as const
export const EVENT_BUS_LIMIT_IDS = {
  history: 'commercial.event_bus.history',
  deadLetters: 'commercial.event_bus.dead_letters',
  query: 'kernel.output.list_page_max_items',
} as const
defaults.registerMany([
  {
    ...retention,
    id: EVENT_BUS_LIMIT_IDS.history,
    value: 1024,
    rationale: 'Bound per-bus memory while retaining a replay window for lagging consumers',
  },
  {
    ...retention,
    id: EVENT_BUS_LIMIT_IDS.deadLetters,
    value: 32,
    rationale: 'Keep only recent subscriber diagnostics during repeated delivery failures',
  },
])

class Ring<T> {
  private readonly entries: T[] = []
  private next = 0

  constructor(private readonly capacity: number) {}

  get size() {
    return this.entries.length
  }

  push(value: T) {
    if (!this.capacity) return
    this.entries[this.next] = value
    this.next = (this.next + 1) % this.capacity
  }

  recent(limit = this.capacity, matches?: (value: T) => boolean): T[] {
    const page: T[] = []
    for (let i = 1; i <= this.size && page.length < limit; i++) {
      const value = this.entries[(this.next + this.size - i) % this.size]
      if (!matches || matches(value)) page.push(value)
    }
    return page.reverse()
  }
}

export class TypedEventBus {
  private readonly subscribers = new Map<Topic, Set<Handler>>()
  private readonly history: Ring<PublishedEvent>
  private readonly errors: Ring<DeadLetter>
  private readonly now: () => number
  private readonly registry: LimitRegistry
  private publishedCount = 0
  private deliveredCount = 0
  private deadLetterCount = 0

  constructor(options: TypedEventBusOptions = {}) {
    this.now = options.now ?? Date.now
    this.registry = options.registry ?? defaults
    this.history = new Ring(this.bound(EVENT_BUS_LIMIT_IDS.history, options.historyCapacity))
    this.errors = new Ring(this.bound(EVENT_BUS_LIMIT_IDS.deadLetters, options.deadLetterCapacity))
  }

  private bound(id: string, requested?: number): number {
    const limits = this.registry.has(id) ? this.registry : defaults
    if (requested === undefined) return Math.floor(limits.resolve(id))
    return Math.floor(Math.min(requested, limits.enforce(id, requested).cap))
  }

  subscribe<K extends Topic>(kind: K, handler: Handler<EventFor<K>>): () => void {
    const bucket = this.subscribers.get(kind) ?? new Set<Handler>()
    this.subscribers.set(kind, bucket)
    // Each registration has its own identity. Only publish dispatches into this topic's bucket.
    const listener: Handler = (event) => handler(event as EventFor<K>)
    bucket.add(listener)
    return () => {
      bucket.delete(listener)
    }
  }

  /** seq is local to this bus, not a process journal's event_seq. Never await subscribers here. */
  publish(input: AgentOsEvent): PublishedEvent {
    const event = Object.freeze({ ...input, seq: ++this.publishedCount, occurredAt: this.now() })
    this.history.push(event)
    const exact = this.subscribers.get(event.kind)
    const wildcard = this.subscribers.get('*')
    for (const handler of [...(exact ?? []), ...(wildcard ?? [])]) {
      void this.deliver(handler, event)
    }
    return event
  }

  private async deliver(handler: Handler, event: PublishedEvent) {
    try {
      const result = handler(event)
      if (result && typeof result === 'object' && 'then' in result) await result
      this.deliveredCount++
    } catch (error) {
      this.deadLetterCount++
      let message: string
      try {
        message = redactText(errMsg(error))
      } catch {
        // Even a thrown value with a broken toString must not cause an unhandled rejection.
        message = 'Unreadable subscriber error'
      }
      this.errors.push(Object.freeze({ seq: event.seq, kind: event.kind, message }))
    }
  }

  /** Newest matching page, in ascending sequence order, exclusive of the supplied cursor. */
  queryRecent(query: { kind?: Kind; sinceSeq?: number; limit?: number } = {}): PublishedEvent[] {
    const { kind, sinceSeq = 0, limit } = query
    return this.history.recent(
      this.bound(EVENT_BUS_LIMIT_IDS.query, limit),
      (event) => event.seq > sinceSeq && (!kind || event.kind === kind),
    )
  }

  getDeadLetters() {
    return this.errors.recent()
  }

  getStats() {
    return {
      publishedCount: this.publishedCount,
      deliveredCount: this.deliveredCount,
      deadLetterCount: this.deadLetterCount,
      subscriberCount: [...this.subscribers.values()].reduce((n, bucket) => n + bucket.size, 0),
      historySize: this.history.size,
    }
  }
}

export function createTypedEventBus(options?: TypedEventBusOptions): TypedEventBus {
  return new TypedEventBus(options)
}

export type ActionTrigger = { action: 'alert'; subjectId: string } & (
  | { trigger: 'limit.hit'; event: Extract<AgentOsEvent, { kind: 'limit.hit' }> }
  | { trigger: 'process.failed'; event: Extract<AgentOsEvent, { kind: 'process.transition' }> }
)

/** An /actions consumer decides whether to act; routing itself has no side effects. */
export function routeActionEvent(event: AgentOsEvent): ActionTrigger | null {
  if (event.kind === 'limit.hit')
    return { action: 'alert', trigger: event.kind, subjectId: event.limitId, event }
  if (event.kind === 'process.transition' && event.toState === 'FAILED')
    return { action: 'alert', trigger: 'process.failed', subjectId: event.processId, event }
  return null
}
