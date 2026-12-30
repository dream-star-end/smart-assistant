import { createConnection } from 'node:net'
import { AsyncLocalStorage } from 'node:async_hooks'
import { planTurn } from '../session/turnPlan.js'

export type PlanTarget = { nonce: string; digest: string; release: string }
export type PlanStats = { remote: number; localFallbacks: number; open: number }
const current = new AsyncLocalStorage<{ link?: ReturnType<typeof connectPlanner> }>()

// One connection per submit; the socket itself is the old worker's lease.
// It may carry pure calculations only. Never retry or re-dispatch a model
// request after disconnect. A failed socket stays local for the whole call.
function connectPlanner(target: PlanTarget, stats: PlanStats, directory: string) {
  if (!/^[a-f0-9]{24}$/.test(target.nonce) || !/^[a-f0-9]{64}$/.test(target.digest)) return
  const socket = createConnection({ path: directory + '/' + target.nonce + '/turn.sock' })
  socket.unref()
  stats.open++
  let ready = false, ended = false, buffer = ''
  let pending: { input: number[]; resolve: (result?: number[]) => void } | undefined
  let deadline: ReturnType<typeof setTimeout> | undefined
  const ping = setInterval(() => {
    if (ready && !pending && !socket.write('ping\n')) close()
  }, 30_000).unref()
  function close() {
    if (ended) return
    ended = true
    stats.open--
    clearInterval(ping)
    clearTimeout(deadline)
    socket.destroy()
    pending?.resolve()
    pending = undefined
  }
  function send() {
    if (!pending || ended || !ready) return
    if (!socket.write(JSON.stringify(pending.input) + '\n')) close()
  }
  function line(value: string) {
    if (!ready) {
      if (value !== 'hello ' + target.nonce + ' ' + target.digest) return close()
      ready = true
      if (!pending) clearTimeout(deadline)
      return send()
    }
    if (value === 'pong') return
    if (!pending) return close()
    let output: unknown
    try { output = JSON.parse(value) } catch { return close() }
    if (!Array.isArray(output) || output.length > 3 ||
      !output.every(n => Number.isSafeInteger(n) && n >= 0)) return close()
    clearTimeout(deadline)
    const request = pending
    pending = undefined
    request.resolve(output)
  }
  socket.once('error', close).once('close', close).once('end', close)
  socket.setEncoding('utf8')
  socket.on('data', chunk => {
    buffer += chunk
    if (buffer.length > 1024) return close()
    while (!ended && buffer.includes('\n')) {
      const index = buffer.indexOf('\n')
      line(buffer.slice(0, index))
      buffer = buffer.slice(index + 1)
    }
  })
  deadline = setTimeout(close, 1000).unref()
  return {
    stats, close,
    request(input: number[]) {
      if (ended || pending) return undefined
      return new Promise<number[] | undefined>(resolve => {
        pending = { input, resolve }
        clearTimeout(deadline)
        deadline = setTimeout(close, 60).unref()
        send()
      })
    },
  }
}

export async function withTurnPlanner<T>(
  target: PlanTarget | undefined, stats: PlanStats, invoke: () => Promise<T>,
  directory = '/run/oc/platform/turn-generations',
): Promise<T> {
  let link: ReturnType<typeof connectPlanner>
  if (target) {
    try { link = connectPlanner(target, stats, directory) } catch { stats.localFallbacks++ }
  }
  const scope = { link }
  try { return await current.run(scope, invoke) }
  finally { scope.link = undefined; link?.close() }
}

export async function planned(input: number[]): Promise<number[]> {
  const fallback = planTurn(input)
  const link = current.getStore()?.link
  if (!link) return fallback
  const result = await link.request(input)
  // A worker can tighten an allowed attempt, never increase the host's retry
  // authority, context budget, or number of attempts. Reject malformed plans.
  if (!result || result.length !== fallback.length || (input[0] === 2 && result[1]! > result[0]!) ||
      result.some((v, i) => v > fallback[i]! || (input[0] === 1 && (v === 0 || (i > 0 && v > result[i-1]!))))) {
    link.stats.localFallbacks++
    link.close()
    return fallback
  }
  link.stats.remote++
  return result
}
