/**
 * Local-only background work for the optional skill observer. Never caches
 * authorization or retains a completed index across turns. Bounded only by
 * concurrency, catalog size, and the background total observation timeout.
 */
import { createLimitRegistry } from '@openclaude/kernel'
import type { SkillMetadata } from '@openclaude/storage'
import { setImmediate as yieldToGateway } from 'node:timers/promises'
import { prepareSkillShadowRankers, type SkillShadowRankings } from './skillRetrievalShadow.js'

const limits = createLimitRegistry()
function bound(name: string, unit: string, value: number, rationale: string) {
  const id = 'gateway.skill_shadow.' + name
  limits.register({ id, domain: 'gateway.skill_shadow', tier: 'L2_budget', owner: 'gateway',
    onHit: 'backpressure', unit, value, rationale })
  return limits.resolve(id)
}

const observationMs = bound('observation_ms', 'ms', 2_000, 'Limit an entire background load, index and rank; never block a turn')
const slots = bound('concurrency', 'jobs', 2, 'Bound outstanding shadow work, including timed-out catalog I/O')
const queryChars = bound('query_chars', 'chars', 2048, 'Truncate oversized shadow inputs to a bounded prefix for telemetry sampling')
const catalogChars = bound('catalog_chars', 'chars', 512 * 1024, 'Bound transient token and n-gram index growth')

export interface ShadowInputs {
  loadSkills: (agentId: string) => Promise<SkillMetadata[]>
  rank?: (skills: readonly SkillMetadata[], query: string) => SkillShadowRankings | Promise<SkillShadowRankings>
  now: () => number
  /** Explicit callers with a tighter end-to-end deadline keep it. */
  totalMs?: number
}

type Stage = 'load' | 'prepare' | 'rank' | 'capacity' | 'stop'
interface Observation {
  status: 'ok' | 'timeout' | 'error'
  stage: Stage
  catalogSize: number
  elapsedMs: number
  loadMs: number
  prepareMs: number
  rankMs: number
  rankings?: SkillShadowRankings
}

export function makeSkillShadowWork({ loadSkills, rank, now, totalMs = observationMs }: ShadowInputs) {
  type Index = Awaited<ReturnType<typeof prepareSkillShadowRankers>>
  type Flight = { loadedAt?: number; size: number; ready: Promise<{ score: Index }> }
  const flights = new Map<string, Flight>()
  const pending = new Set<() => void>()

  function start(agentId: string, signal: AbortSignal) {
    const same = flights.get(agentId)
    if (same) return same
    // Install the flight synchronously. Even the initial catalog work runs
    // after yielding to the turn that caused the sample.
    const flight: Flight = { size: 0, ready: build() }
    flights.set(agentId, flight)
    return flight

    async function build() {
      try {
        await yieldToGateway()
        signal.throwIfAborted()
        const skills = await loadSkills(agentId)
        signal.throwIfAborted()
        flight.loadedAt = now()
        flight.size = skills.length
        if (JSON.stringify(skills).length > catalogChars) throw new Error('shadow catalog over budget')
        const score: Index = rank ? async (query) => rank(skills, query)
          : await prepareSkillShadowRankers(skills, signal)
        return { score }
      } finally {
        flights.delete(agentId)
      }
    }
  }

  function observe(agentId: string, query: string, started: number): Promise<Observation> {
    return new Promise(resolve => {
      const controller = new AbortController()
      let flight: Flight | undefined
      let rankStart: number | undefined
      let timer: ReturnType<typeof setTimeout> | undefined
      let sampleQuery = query.length > queryChars ? query.slice(0, queryChars) : query
      const expired = () => now() - started >= totalMs
      const stop = () => finish('error', 'stop')
      const stage = (): Stage => rankStart !== undefined ? 'rank'
        : flight?.loadedAt !== undefined ? 'prepare' : 'load'

      function finish(status: Observation['status'], phase: Stage, rankings?: SkillShadowRankings) {
        if (controller.signal.aborted) return
        if (timer) clearTimeout(timer)
        controller.abort()
        sampleQuery = ''
        const end = now()
        const loaded = Math.max(started, flight?.loadedAt ?? end)
        resolve({
          status, stage: phase, catalogSize: flight?.size ?? 0, rankings,
          elapsedMs: Math.max(0, end - started),
          loadMs: loaded - started,
          prepareMs: Math.max(0, (rankStart ?? end) - loaded),
          rankMs: Math.max(0, end - (rankStart ?? end)),
        })
      }
      function arm(ms: number) {
        if (timer) clearTimeout(timer)
        timer = setTimeout(() => finish('timeout', stage()), Math.max(0, ms))
        timer.unref?.()
      }
      if (pending.size >= slots) return finish('error', 'capacity')
      pending.add(stop)
      arm(totalMs)
      flight = start(agentId, controller.signal)
      void flight.ready.then(async ({ score }) => {
        if (controller.signal.aborted) return
        if (expired()) return finish('timeout', stage())
        rankStart = now()
        arm(totalMs - (rankStart - started))
        const rankings = await score(sampleQuery, controller.signal)
        sampleQuery = ''
        if (controller.signal.aborted) return
        if (expired()) return finish('timeout', 'rank')
        finish('ok', 'rank', rankings)
      }).catch(() => finish(expired() ? 'timeout' : 'error', stage()))
        // A late I/O completion cannot release another sample's slot or
        // spawn another scan; keep its permit until the work actually exits.
        .finally(() => pending.delete(stop))
    })
  }

  return { observe, stop: () => { for (const cancel of pending) cancel() } }
}
