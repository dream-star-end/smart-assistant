import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createConnection, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { startTurnPlanServer } from '../session/turnPlanServer.js'
import { planned, withTurnPlanner } from '../session/turnPlanner.js'
import { listenTurnPlans } from '../transport/turnPlanServer.js'

const digest = createHash('sha256').update('sealed').digest('hex')
const a = 'a'.repeat(24)
const b = 'b'.repeat(24)

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'oc-plan-'))
  const pointer = join(root, 'current.json')
  const core = join(root, 'turn-core.mjs')
  const sockets = new Set<Socket>()
  const workers: Awaited<ReturnType<typeof startTurnPlanServer>>[] = []
  t.after(async () => {
    for (const socket of sockets) socket.destroy()
    for (const worker of workers) worker.retire()
    await Promise.all(workers.map(worker => worker.closed))
    await rm(root, { recursive: true, force: true })
  })
  await writeFile(core, 'sealed')
  async function publish(planner: string, sha256 = digest) {
    await writeFile(pointer + '.new', JSON.stringify({ planner, sha256 }))
    await rename(pointer + '.new', pointer)
  }
  async function launch(nonce: string, timing: { publishMs?: number; drainMs?: number; idleMs?: number } = {}) {
    const ipc = join(root, nonce)
    await mkdir(ipc)
    const worker = await startTurnPlanServer(nonce, digest, {
      ipc, core, pointer, pollMs: 10, graceMs: 30, ...timing,
    })
    workers.push(worker)
    assert.equal(await readFile(join(ipc, 'ready'), 'utf8'), nonce)
    const path = join(ipc, 'turn.sock')
    function connect() {
      const socket = createConnection(path)
      sockets.add(socket)
      const chunks = socket[Symbol.asyncIterator]()
      let tail = ''
      async function line() {
        while (!tail.includes('\n')) {
          const { value, done } = await chunks.next()
          if (done) return undefined
          tail += value.toString()
        }
        const end = tail.indexOf('\n')
        const reply = tail.slice(0, end)
        tail = tail.slice(end + 1)
        return reply
      }
      return { socket, line }
    }
    return { ...worker, path, connect }
  }
  return { root, pointer, core, publish, launch }
}

test('planner validates its artifact and admits neither unpublished nor mismatched sockets', { timeout: 5000 }, async t => {
  const { root, core, pointer, launch, publish } = await fixture(t)
  const paths = { ipc: root, core, pointer }
  await assert.rejects(startTurnPlanServer(a, '0'.repeat(64), paths), /invalid/)
  await assert.rejects(startTurnPlanServer('bad', digest, paths), /invalid/)
  await assert.rejects(access(join(root, 'ready')), { code: 'ENOENT' })
  const stage = await launch(a, { publishMs: 250 })
  assert.equal(await stage.connect().line(), undefined)
  await publish(a, '0'.repeat(64))
  assert.equal(await stage.connect().line(), undefined)
  await stage.closed
  await assert.rejects(access(stage.path), { code: 'ENOENT' })
})

test('new image takes independent work, previous socket drains under its pinned identity', { timeout: 5000 }, async t => {
  const { publish, launch } = await fixture(t)
  const first = await launch(a)
  await publish(a)
  const old = first.connect()
  assert.equal(await old.line(), `hello ${a} ${digest}`)
  old.socket.write('[1,')
  const second = await launch(b)
  await publish(b)
  const current = second.connect()
  assert.equal(await current.line(), `hello ${b} ${digest}`)
  current.socket.write('[1,128]\n[2,0,2,0,0,0]\nping\n')
  assert.equal(await current.line(), '[32,8,2]')
  assert.equal(await current.line(), '[1,1]')
  assert.equal(await current.line(), 'pong')
  // Wait until the old Unix listener is actually closed, not just superseded.
  while (await access(first.path).then(() => true, () => false)) await delay(10)
  old.socket.write('128]\nping\n')
  assert.equal(await old.line(), '[32,8,2]')
  assert.equal(await old.line(), 'pong')
  old.socket.end()
  await first.closed
  current.socket.write('ping\n')
  assert.equal(await current.line(), 'pong')
})

test('invalid frames disconnect just the caller; no partial request renews an idle lease', { timeout: 5000 }, async t => {
  const { publish, launch } = await fixture(t)
  await publish(a)
  const worker = await launch(a, { idleMs: 150 })
  for (const bad of ['oops', '[1,-1]', '[1,0.1]', '[1,9007199254740992]', '[1,"secret"]',
    JSON.stringify(Array(17).fill(1)), 'x'.repeat(513), '[9000]']) {
    const client = worker.connect()
    assert.equal(await client.line(), `hello ${a} ${digest}`)
    client.socket.write(bad + '\n')
    assert.equal(await client.line(), undefined)
  }
  const idle = worker.connect()
  assert.equal(await idle.line(), `hello ${a} ${digest}`)
  const closed = new Promise<void>(resolve => idle.socket.once('close', () => resolve()))
  const trickle = setInterval(() => idle.socket.write(' '), 25)
  try {
    // A racing trickle on Linux may observe a reset instead of an orderly EOF.
    assert.equal(await idle.line().catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ECONNRESET' && err.code !== 'EPIPE') throw err
    }), undefined)
    await closed
  } finally { clearInterval(trickle) }
})

test('an obsolete worker retires even if a peer never releases its socket', { timeout: 5000 }, async t => {
  const { publish, launch } = await fixture(t)
  await publish(a)
  const worker = await launch(a, { drainMs: 100 })
  const client = worker.connect()
  assert.equal(await client.line(), `hello ${a} ${digest}`)
  await publish(b)
  await worker.closed
  assert.equal(await client.line(), undefined)
})

test('real planner client pins A through B and falls back without restarting a submit', { timeout: 5000 }, async t => {
  const { root, publish, launch } = await fixture(t)
  const first = await launch(a, { drainMs: 500 })
  await launch(b)
  await publish(a)
  const target = (nonce: string) => ({ nonce, digest, release: 'rel-' + nonce.slice(0, 12) })
  const stats = { open: 0, remote: 0, localFallbacks: 0 }
  let submits = 0
  await withTurnPlanner(target(a), stats, async () => {
    submits++
    assert.deepEqual(await planned([1, 128]), [32, 8, 2])
    assert.equal(stats.remote, 1)
    await publish(b)
    await withTurnPlanner(target(b), stats, async () => {
      submits++
      assert.deepEqual(await planned([2, 0, 2, 0, 1, 0]), [1, 0])
      assert.deepEqual(stats, { open: 2, remote: 2, localFallbacks: 0 })
    }, root)
    assert.deepEqual(await planned([2, 0, 2, 0, 0, 0]), [1, 1])
    assert.deepEqual(stats, { open: 1, remote: 3, localFallbacks: 0 })
    // A no longer accepts clients, and its final transport has now failed.
    await first.closed
    assert.deepEqual(await planned([1, 128]), [32, 8, 2])
    assert.deepEqual(stats, { open: 0, remote: 3, localFallbacks: 1 })
  }, root)
  assert.equal(submits, 2)
  // An endpoint returning the wrong digest is not allowed to serve the call.
  await withTurnPlanner({ ...target(b), digest: '0'.repeat(64) }, stats, async () => {
    assert.deepEqual(await planned([2, 0, 2, 1, 0, 0]), [0, 0])
  }, root)
  assert.deepEqual(stats, { open: 0, remote: 3, localFallbacks: 2 })
})

test('a valid planning socket can tighten but never extend host budgets or authorize a retry', { timeout: 5000 }, async t => {
  const { root } = await fixture(t)
  const directory = join(root, a)
  await mkdir(directory)
  const target = { nonce: a, digest, release: `rel-${a.slice(0, 12)}` }
  const stats = { open: 0, remote: 0, localFallbacks: 0 }
  const frames: number[][] = []
  const worker = await listenTurnPlans({
    directory, nonce: a, digest, published: async () => true,
    plan(input) {
      frames.push([...input])
      if (input[0] === 2) return [1, 1]
      return input[1] === 128 ? [16, 4, 1] : [100, 8, 1]
    },
  })
  try {
    await withTurnPlanner(target, stats, async () => {
      assert.deepEqual(await planned([1, 128]), [16, 4, 1])
      assert.deepEqual(await planned([2, 0, 2, 1, 0, 0]), [0, 0])
      assert.deepEqual(stats, { open: 0, remote: 1, localFallbacks: 1 })
      // A rejected connection stays local for the rest of the same submit.
      assert.deepEqual(await planned([1, 128]), [32, 8, 2])
    }, root)
    await withTurnPlanner(target, stats, async () => {
      assert.deepEqual(await planned([1, 256]), [64, 16, 4])
      assert.equal(stats.open, 0)
    }, root)
    assert.deepEqual(frames, [[1, 128], [2, 0, 2, 1, 0, 0], [1, 256]])
  } finally {
    worker.retire()
    await worker.closed
  }
})
