/**
 * Local-only work for the optional skill observer. Never cache authorization or
 * retain a completed index. The caller reports total wall time; the historical
 * 50 ms end-to-end SLA is independent of the query-only deadline.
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

const observationMs = bound('observation_ms', 'ms', 2_000, 'Limit an entire background load, index, rank and verification; never block a turn')
const slots = bound('concurrency', 'jobs', 2, 'Bound outstanding shadow work, including timed-out catalog I/O')
const queryChars = bound('query_chars', 'chars', 2048, 'Reject oversized shadow inputs rather than silently comparing truncated prompts')
const catalogChars = bound('catalog_chars', 'chars', 512 * 1024, 'Bound transient token and n-gram index growth')

export interface ShadowInputs {
  loadSkills: (agentId: string) => Promise<SkillMetadata[]>
  rank?: (skills: readonly SkillMetadata[], query: string) => SkillShadowRankings | Promise<SkillShadowRankings>
  now: () => number
  rankMs: number
  /** Explicit callers with a tighter end-to-end deadline keep it. */
  totalMs?: number
}

type Stage = 'load' | 'prepare' | 'rank' | 'verify' | 'changed' | 'capacity' | 'oversize' | 'stop'
interface Observation {
  status: 'ok' | 'timeout' | 'error'
  stage: Stage
  catalogSize: number
  elapsedMs: number
  loadMs: number
  prepareMs: number
  rankMs: number
  verifyMs: number
  rankings?: SkillShadowRankings
}

function snapshot(skills: readonly SkillMetadata[]) {
  // Metadata only. Include the source/version and visibility scope, not just
  // winning names: a changed document can also alter the other documents' IDF.
  return JSON.stringify(skills)
}

export function makeSkillShadowWork({ loadSkills, rank, now, rankMs, totalMs = observationMs }: ShadowInputs) {
  type Index = Awaited<ReturnType<typeof prepareSkillShadowRankers>>
  type Flight = { loadedAt?: number; size: number; ready: Promise<{ version: string; score: Index }> }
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
        const version = snapshot(skills)
        if (version.length > catalogChars) throw new Error('shadow catalog over budget')
        const score: Index = rank ? async (query) => rank(skills, query)
          : await prepareSkillShadowRankers(skills, signal)
        return { version, score }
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
      let verifyStart: number | undefined
      let timer: ReturnType<typeof setTimeout> | undefined
      const expired = () => now() - started >= totalMs
      const stop = () => finish('error', 'stop')
      const stage = () => verifyStart !== undefined ? 'verify' : rankStart !== undefined ? 'rank'
        : flight?.loadedAt !== undefined ? 'prepare' : 'load'

      function finish(status: Observation['status'], phase: Stage, rankings?: SkillShadowRankings) {
        if (controller.signal.aborted) return
        if (timer) clearTimeout(timer)
        controller.abort()
        query = ''
        const end = now()
        const loaded = Math.max(started, flight?.loadedAt ?? end)
        resolve({
          status, stage: phase, catalogSize: flight?.size ?? 0, rankings,
          elapsedMs: Math.max(0, end - started),
          loadMs: loaded - started,
          prepareMs: Math.max(0, (rankStart ?? end) - loaded),
          rankMs: Math.max(0, (verifyStart ?? end) - (rankStart ?? end)),
          verifyMs: Math.max(0, end - (verifyStart ?? end)),
        })
      }
      function arm(ms: number) {
        if (timer) clearTimeout(timer)
        timer = setTimeout(() => finish('timeout', stage()), ms)
        timer.unref?.()
      }
      if (pending.size >= slots) return finish('error', 'capacity')
      if (query.length > queryChars) return finish('error', 'oversize')
      pending.add(stop)
      arm(totalMs)
      flight = start(agentId, controller.signal)
      void flight.ready.then(async ({ score, version }) => {
        if (controller.signal.aborted) return
        if (expired()) return finish('timeout', stage())
        rankStart = now()
        arm(Math.min(rankMs, totalMs - (rankStart - started)))
        const rankings = await score(query, controller.signal)
        query = ''
        if (controller.signal.aborted) return
        if (expired() || now() - rankStart > rankMs) return finish('timeout', 'rank')
        verifyStart = now()
        arm(totalMs - (verifyStart - started))
        // No reuse here: revoke, delete, edit and source swaps during ranking
        // invalidate the observation before names leave the process.
        const current = await loadSkills(agentId)
        if (controller.signal.aborted) return
        const unchanged = snapshot(current) === version
        if (expired()) return finish('timeout', 'verify')
        if (!unchanged) return finish('error', 'changed')
        finish('ok', 'verify', rankings)
      }).catch(() => finish(expired() ? 'timeout' : 'error', stage()))
        // A late I/O completion cannot release another sample's slot or
        // spawn another scan; keep its permit until the work actually exits.
        .finally(() => pending.delete(stop))
    })
  }

  return { observe, stop: () => { for (const cancel of pending) cancel() } }
}
