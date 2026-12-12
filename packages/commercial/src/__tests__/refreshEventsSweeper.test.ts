/**
 * M6/P1-9 unit:refreshEventsSweeper 调度行为(不依赖 PG)。
 *
 * 通过注入 purgeFn + node:test mock.timers 验证:
 *   - intervalMs 触发 tick
 *   - runOnStart 控制 boot 时是否立即跑一次
 *   - stop 后 tick 不再调
 *   - purge 抛错被 onError 接住,不冒泡
 *   - retentionDays 默认 28
 */

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { startRefreshEventsSweeper } from '../account-pool/refreshEventsSweeper.js'

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 4; i++) await Promise.resolve()
}

describe('refreshEventsSweeper', () => {
  test('runOnStart=true 时 boot 立即跑一次', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] })
    const calls: number[] = []
    let resolveRan!: () => void
    const ran = new Promise<void>((r) => {
      resolveRan = r
    })
    const h = startRefreshEventsSweeper({
      retentionDays: 28,
      intervalMs: 60_000,
      runOnStart: true,
      purgeFn: async (d) => {
        calls.push(d)
        resolveRan()
        return 7
      },
    })
    await ran
    assert.equal(calls.length, 1)
    assert.equal(calls[0], 28)
    h.stop()
  })

  test('runOnStart=false(默认)时 boot 不跑', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] })
    const calls: number[] = []
    const h = startRefreshEventsSweeper({
      retentionDays: 28,
      intervalMs: 60_000,
      purgeFn: async (d) => {
        calls.push(d)
        return 0
      },
    })
    await flushMicrotasks()
    assert.equal(calls.length, 0)
    h.stop()
  })

  test('intervalMs 到点 tick', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] })
    let n = 0
    const h = startRefreshEventsSweeper({
      retentionDays: 28,
      intervalMs: 1000,
      purgeFn: async () => {
        n++
        return 0
      },
    })
    t.mock.timers.tick(999)
    await flushMicrotasks()
    assert.equal(n, 0)
    t.mock.timers.tick(1)
    await flushMicrotasks()
    assert.equal(n, 1, `expected 1 tick at 1000ms, got ${n}`)
    h.stop()
  })

  test('stop 后不再 tick', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] })
    let n = 0
    const h = startRefreshEventsSweeper({
      retentionDays: 28,
      intervalMs: 1000,
      purgeFn: async () => {
        n++
        return 0
      },
    })
    h.stop()
    t.mock.timers.tick(5000)
    await flushMicrotasks()
    assert.equal(n, 0)
  })

  test('purge 抛错走 onError,sweeper 不挂', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] })
    const errs: unknown[] = []
    let resolveErr!: () => void
    const gotErr = new Promise<void>((r) => {
      resolveErr = r
    })
    const h = startRefreshEventsSweeper({
      retentionDays: 28,
      intervalMs: 60_000,
      runOnStart: true,
      purgeFn: async () => {
        throw new Error('boom')
      },
      onError: (e) => {
        errs.push(e)
        resolveErr()
      },
    })
    await gotErr
    assert.equal(errs.length, 1)
    assert.equal((errs[0] as Error).message, 'boom')
    h.stop()
  })

  test('retentionDays 默认 28', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] })
    const calls: number[] = []
    let resolveRan!: () => void
    const ran = new Promise<void>((r) => {
      resolveRan = r
    })
    const h = startRefreshEventsSweeper({
      intervalMs: 60_000,
      runOnStart: true,
      purgeFn: async (d) => {
        calls.push(d)
        resolveRan()
        return 0
      },
    })
    await ran
    assert.equal(calls[0], 28)
    h.stop()
  })

  test('retentionDays <= 0 → 取下限 1', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] })
    const calls: number[] = []
    let resolveRan!: () => void
    const ran = new Promise<void>((r) => {
      resolveRan = r
    })
    const h = startRefreshEventsSweeper({
      retentionDays: 0,
      intervalMs: 60_000,
      runOnStart: true,
      purgeFn: async (d) => {
        calls.push(d)
        resolveRan()
        return 0
      },
    })
    await ran
    assert.equal(calls[0], 1)
    h.stop()
  })

  test('intervalMs < 1000 → 取下限 1000', async (t) => {
    // 防止 typo "5" 被解读成 5ms 把 DB 打爆
    t.mock.timers.enable({ apis: ['setInterval'] })
    let n = 0
    const h = startRefreshEventsSweeper({
      retentionDays: 28,
      intervalMs: 1, // 远低于下限
      purgeFn: async () => {
        n++
        return 0
      },
    })
    t.mock.timers.tick(999)
    await flushMicrotasks()
    assert.equal(n, 0)
    t.mock.timers.tick(1)
    await flushMicrotasks()
    assert.equal(n, 1)
    h.stop()
  })

  test('runNow 同步暴露,可被测试主动驱动', async () => {
    const calls: number[] = []
    const h = startRefreshEventsSweeper({
      retentionDays: 28,
      intervalMs: 60_000,
      purgeFn: async (d) => {
        calls.push(d)
        return 11
      },
    })
    const deleted = await h.runNow()
    assert.equal(deleted, 11)
    assert.deepEqual(calls, [28])
    h.stop()
  })
})
