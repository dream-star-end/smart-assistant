/**
 * OCP-07 Commercial Runtime Event Bus Singleton Hub.
 *
 * Exposes a process-wide TypedEventBus singleton, fail-safe typed emitters for
 * live commercial hot paths, and a read-only observability snapshot combining
 * bus delivery statistics with recent high-priority action triggers.
 */
import { type LimitRegistry, createLimitRegistry } from '@openclaude/kernel'
import {
  type ActionTrigger,
  type AgentOsEvent,
  type PublishedEvent,
  type TypedEventBus,
  type TypedEventBusOptions,
  createTypedEventBus,
  routeActionEvent,
} from './typedEventBus.js'

export const RUNTIME_EVENT_BUS_LIMIT_IDS = {
  recentActionTriggers: 'commercial.runtime_event_bus.recent_action_triggers',
} as const

const runtimeBusLimits: LimitRegistry = createLimitRegistry({
  initial: [
    {
      id: RUNTIME_EVENT_BUS_LIMIT_IDS.recentActionTriggers,
      domain: 'commercial.runtime_event_bus',
      tier: 'L2_budget',
      unit: 'events',
      owner: 'commercial-observability',
      onHit: 'truncate_with_ref',
      tunable: true,
      value: 32,
      rationale:
        'Bound retained high-priority routed action trigger records for admin runtime diagnostics',
    },
  ],
})

export interface RuntimeActionTriggerRecord {
  readonly seq: number
  readonly occurredAt: number
  readonly action: ActionTrigger['action']
  readonly trigger: ActionTrigger['trigger']
  readonly subjectId: string
}

export interface RuntimeEventBusSnapshot {
  readonly stats: ReturnType<TypedEventBus['getStats']>
  readonly recentActionTriggers: readonly RuntimeActionTriggerRecord[]
}

export interface RuntimeEventBusResetOptions extends TypedEventBusOptions {
  readonly actionTriggerCapacity?: number
}

let singletonBus: TypedEventBus | null = null
let unsubscribeActionTracker: (() => void) | null = null
let recentTriggers: RuntimeActionTriggerRecord[] = []
let triggerCapacity = Math.floor(
  runtimeBusLimits.resolve(RUNTIME_EVENT_BUS_LIMIT_IDS.recentActionTriggers),
)

function resolveTriggerCapacity(registry: LimitRegistry | undefined, requested?: number): number {
  const id = RUNTIME_EVENT_BUS_LIMIT_IDS.recentActionTriggers
  const limits = registry?.has(id) ? registry : runtimeBusLimits
  if (requested === undefined) return Math.floor(limits.resolve(id))
  const safe = Math.max(0, Math.floor(requested))
  return Math.floor(Math.min(safe, limits.enforce(id, safe).cap))
}

function attachActionTracker(bus: TypedEventBus): () => void {
  return bus.subscribe('*', (event) => {
    const routed = routeActionEvent(event)
    if (!routed || triggerCapacity <= 0) return
    recentTriggers.push(
      Object.freeze({
        seq: event.seq,
        occurredAt: event.occurredAt,
        action: routed.action,
        trigger: routed.trigger,
        subjectId: routed.subjectId,
      }),
    )
    if (recentTriggers.length > triggerCapacity) {
      recentTriggers.splice(0, recentTriggers.length - triggerCapacity)
    }
  })
}

function initializeBus(options: RuntimeEventBusResetOptions = {}): TypedEventBus {
  if (unsubscribeActionTracker) {
    unsubscribeActionTracker()
    unsubscribeActionTracker = null
  }
  recentTriggers = []
  triggerCapacity = resolveTriggerCapacity(options.registry, options.actionTriggerCapacity)
  const bus = createTypedEventBus(options)
  unsubscribeActionTracker = attachActionTracker(bus)
  singletonBus = bus
  return bus
}

export function getRuntimeEventBus(): TypedEventBus {
  return singletonBus ?? initializeBus()
}

export function resetRuntimeEventBusForTests(
  options: RuntimeEventBusResetOptions = {},
): TypedEventBus {
  return initializeBus(options)
}

function publishFailSafe(event: AgentOsEvent): PublishedEvent | null {
  try {
    return getRuntimeEventBus().publish(event)
  } catch {
    return null
  }
}

export function emitRuntimeProcessTransition(
  input: Omit<Extract<AgentOsEvent, { kind: 'process.transition' }>, 'kind'>,
): PublishedEvent | null {
  return publishFailSafe({ kind: 'process.transition', ...input })
}

export function emitRuntimeDecisionResolved(
  input: Omit<Extract<AgentOsEvent, { kind: 'decision.resolved' }>, 'kind'>,
): PublishedEvent | null {
  return publishFailSafe({ kind: 'decision.resolved', ...input })
}

export function emitRuntimeLimitHit(
  input: Omit<Extract<AgentOsEvent, { kind: 'limit.hit' }>, 'kind'>,
): PublishedEvent | null {
  return publishFailSafe({ kind: 'limit.hit', ...input })
}

export function emitRuntimeRsiEvaluated(
  input: Omit<Extract<AgentOsEvent, { kind: 'rsi.evaluated' }>, 'kind'>,
): PublishedEvent | null {
  return publishFailSafe({ kind: 'rsi.evaluated', ...input })
}

export function emitRuntimeMemorySuperseded(
  input: Omit<Extract<AgentOsEvent, { kind: 'memory.superseded' }>, 'kind'>,
): PublishedEvent | null {
  return publishFailSafe({ kind: 'memory.superseded', ...input })
}

export function emitRuntimeWorldUpdated(
  input: Omit<Extract<AgentOsEvent, { kind: 'world.updated' }>, 'kind'>,
): PublishedEvent | null {
  return publishFailSafe({ kind: 'world.updated', ...input })
}

export function emitRuntimeToolCompleted(
  input: Omit<Extract<AgentOsEvent, { kind: 'tool.completed' }>, 'kind'>,
): PublishedEvent | null {
  return publishFailSafe({ kind: 'tool.completed', ...input })
}

export function getRuntimeEventBusSnapshot(limit?: number): RuntimeEventBusSnapshot {
  const bus = getRuntimeEventBus()
  const cap = limit === undefined ? triggerCapacity : Math.max(0, Math.min(limit, triggerCapacity))
  return {
    stats: bus.getStats(),
    recentActionTriggers: cap === 0 ? [] : recentTriggers.slice(-cap),
  }
}
