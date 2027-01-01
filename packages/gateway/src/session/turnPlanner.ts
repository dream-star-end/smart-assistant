// The session owns the pinned connection and the local ceiling on every plan.
// This is a resident module: overlapping generations must share the same ALS.
import { AsyncLocalStorage } from 'node:async_hooks'
import { connectPlanner } from '../transport/turnPlanClient.js'
import { planTurn } from './turnPlan.js'

export type PlanTarget = { nonce: string; digest: string; release: string }
export type PlanStats = { remote: number; localFallbacks: number; open: number }
const current = new AsyncLocalStorage<{ link: ReturnType<typeof connectPlanner>; stats: PlanStats }>()

export async function withTurnPlanner<T>(
  target: PlanTarget | undefined, stats: PlanStats, invoke: () => Promise<T>,
  directory = '/run/oc/platform/turn-generations',
): Promise<T> {
  let link: ReturnType<typeof connectPlanner>
  if (target) {
    try { link = connectPlanner(target, stats, directory) } catch { stats.localFallbacks++ }
  }
  const scope = { link, stats }
  try { return await current.run(scope, invoke) }
  finally { scope.link = undefined; link?.close() }
}

export async function planned(input: number[]): Promise<number[]> {
  const fallback = planTurn(input)
  const scope = current.getStore()
  if (!scope?.link) return fallback
  const { link, stats } = scope
  const result = await link.request(input)
  // A worker can tighten an allowed attempt, never increase the host's retry
  // authority, context budget, or number of attempts. Reject malformed plans.
  if (!result || result.length !== fallback.length || (input[0] === 2 && result[1]! > result[0]!) ||
      result.some((v, i) => v > fallback[i]! || (input[0] === 1 && (v === 0 || (i > 0 && v > result[i-1]!))))) {
    stats.localFallbacks++
    link.close()
    return fallback
  }
  stats.remote++
  return result
}
