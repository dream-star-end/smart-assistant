/**
 * Standalone personal-edition worker. The only writable mount is its own
 * nonce-specific IPC directory. Don't import the gateway or a state store.
 */
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { listenTurnPlans } from '../transport/turnPlanServer.js'
import { planTurn } from './turnPlan.js'

const PUBLISH_TIMEOUT_MS = 60_000 // limit-registered: gateway.turn_plan.publish_ms
const RETIRE_GRACE_MS = 3_000

interface WorkerPaths {
  core: string
  ipc: string
  pointer: string
  pollMs?: number
  graceMs?: number
  publishMs?: number
  idleMs?: number
  drainMs?: number
}

export async function startTurnPlanServer(nonce: string, digest: string, paths: WorkerPaths) {
  if (!/^[a-f0-9]{24}$/.test(nonce) || !/^[a-f0-9]{64}$/.test(digest) ||
      createHash('sha256').update(await readFile(paths.core)).digest('hex') !== digest) {
    throw new Error('invalid turn planner generation')
  }
  // Invoke the actual program before advertising readiness. No model calls.
  if (planTurn([1, 128]).join(',') !== '32,8,2') throw new Error('turn planner self-test failed')

  let observed = false
  let supersededAt: number | undefined
  async function published() {
    try {
      const receipt = JSON.parse(await readFile(paths.pointer, 'utf8'))
      if (receipt?.planner === nonce && receipt.sha256 === digest) {
        observed = true
        supersededAt = undefined
        return true
      }
    } catch {
      // Removed, malformed or unavailable receipts cannot admit new work.
    }
    return false
  }
  const listener = await listenTurnPlans({
    path: join(paths.ipc, 'turn.sock'), hello: `hello ${nonce} ${digest}`,
    published, plan: planTurn, idleMs: paths.idleMs, drainMs: paths.drainMs,
  })
  try {
    await writeFile(join(paths.ipc, 'ready'), nonce, { flag: 'wx', mode: 0o600 })
  } catch (error) {
    listener.retire()
    throw error
  }

  // Only a successful publication can keep a staged generation. A failed
  // publisher doesn't need a separate reaper. Polls cannot overlap.
  const startup = setTimeout(() => {
    if (!observed) listener.retire()
  }, paths.publishMs ?? PUBLISH_TIMEOUT_MS)
  let checking = false
  async function check() {
    if (checking) return
    checking = true
    try {
      if (!await published() && observed) {
        supersededAt ??= performance.now()
        if (performance.now() - supersededAt >= (paths.graceMs ?? RETIRE_GRACE_MS)) listener.retire()
      }
    } finally { checking = false }
  }
  const monitor = setInterval(() => { void check() }, paths.pollMs ?? 1_000)
  void listener.closed.then(() => { clearTimeout(startup); clearInterval(monitor) })
  await check()
  return listener
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void startTurnPlanServer(process.argv[2], process.argv[3], {
    core: '/opt/openclaude/packages/gateway/dist/turn-core.mjs',
    ipc: '/ipc',
    pointer: '/receipts/current.json',
  }).catch(() => {
    process.stderr.write('turn planner startup failed\n')
    process.exitCode = 1
  })
}
