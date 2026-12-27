import assert from 'node:assert/strict'
import { test } from 'node:test'
import { executeSwarmWaitTool } from '../remoteSwarm/boardWaiters.js'
import { interruptSessionWorkersOp } from '../remoteSwarm/operatorControl.js'
import type { RemoteSwarmOpsHost, SwarmSessionState } from '../remoteSwarm/types.js'

function barrier() {
  let release!: () => void
  const done = new Promise<void>((resolve) => { release = resolve })
  return { release, done }
}

for (const point of ['read', 'write'] as const) {
  test(`stop while the roster ${point} is pending keeps the first reason for this generation`, async () => {
    const entered = barrier()
    const unblock = barrier()
    const state = {
      sessionKey: 's', location: { swarmDir: 's' }, waiters: new Set(),
      workers: new Map(), interruptGeneration: 0, shuttingDown: false, boardSeqKnown: 5,
    } as unknown as SwarmSessionState
    const row = { phase: 'RUNNING', killed: false, channels: ['main'] }
    const roster = { members: { reader: row } }
    let writing = false
    const host = {
      sessions: new Map([['s', state]]),
      readRoster: async () => {
        if (point === 'read') { entered.release(); await unblock.done }
        return roster
      },
      mutateRoster: async (_state: SwarmSessionState, op: (r: typeof roster) => void) => {
        op(roster)
        if (point === 'write' && !writing) {
          writing = true
          entered.release()
          await unblock.done
        }
      },
      boardCache: { querySinceSeq: () => ({ posts: [], headSeq: 5 }) },
    } as unknown as RemoteSwarmOpsHost
    const keepAlive = setTimeout(() => unblock.release(), 5_000)
    try {
      const waiting = executeSwarmWaitTool(host, state, 'reader', { since: 5, timeout_ms: 1_000 })
      await entered.done
      await interruptSessionWorkersOp(host, 's', 'user_stop')
      await interruptSessionWorkersOp(host, 's', 'another_stop')
      row.phase = 'STOPPED'
      unblock.release()
      const result = await waiting
      assert.equal(result.woke, false)
      assert.equal(result.reason, 'user_stop')
      assert.equal(result.head_seq, 5)
      assert.equal(row.phase, 'STOPPED')
      assert.equal(state.waiters.size, 0)
      assert.equal(state.interruptGeneration, 2)
      const next = await executeSwarmWaitTool(host, state, 'coordinator', { since: 5 })
      assert.equal(next.reason, 'no_working_members')
    } finally {
      unblock.release()
      clearTimeout(keepAlive)
    }
  })
}
