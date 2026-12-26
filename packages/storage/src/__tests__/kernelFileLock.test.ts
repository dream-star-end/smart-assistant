import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import {
  KernelFileLockBusyError,
  acquireKernelFileLock,
  isKernelFileLockBusyError,
} from '../kernelFileLock.js'
import { MemoryBarrierTimeoutError, MemoryDir } from '../memoryDir.js'
import { paths } from '../paths.js'

describe('acquireKernelFileLock', () => {
  it('serializes contenders on one stable inode and releases via stdin EOF', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oc-kernel-lock-'))
    const path = join(dir, 'auto-dream.lock')
    const first = await acquireKernelFileLock(path, 1_000)

    const original = await stat(path)
    let secondAcquired = false
    const waiting = acquireKernelFileLock(path, 2_000).then((lock) => {
      secondAcquired = true
      return lock
    })
    try {
      // Observe an actual kernel refusal rather than inferring contention from a sleep.
      await assert.rejects(acquireKernelFileLock(path, 50), isKernelFileLockBusyError)
      assert.equal(secondAcquired, false)
      await first.release()
      const second = await waiting
      const current = await stat(path)
      assert.equal(current.dev, original.dev)
      assert.equal(current.ino, original.ino)
      await second.release()
    } finally {
      await first.release()
      await (await waiting).release()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('fails off after the bounded acquire timeout with KernelFileLockBusyError', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oc-kernel-lock-timeout-'))
    const path = join(dir, 'auto-dream.lock')
    const first = await acquireKernelFileLock(path, 1_000)
    try {
      await assert.rejects(acquireKernelFileLock(path, 50), (err: unknown) => {
        assert.ok(err instanceof KernelFileLockBusyError)
        assert.equal(err.code, 'EFLOCK_BUSY')
        assert.equal(isKernelFileLockBusyError(err), true)
        assert.match(err.message, /flock|timeout/i)
        return true
      })
      assert.equal(isKernelFileLockBusyError(new Error('unrelated failure')), false)
    } finally {
      await first.release()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('throws KernelFileLockBusyError when exclusive acquire times out against a shared holder', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oc-kernel-lock-shared-busy-'))
    const path = join(dir, 'memory-barrier.lock')
    const shared = await acquireKernelFileLock(path, 1_000, 'shared')
    try {
      await assert.rejects(acquireKernelFileLock(path, 50, 'exclusive'), (err: unknown) => {
        assert.ok(err instanceof KernelFileLockBusyError)
        assert.equal(err.code, 'EFLOCK_BUSY')
        assert.equal(isKernelFileLockBusyError(err), true)
        assert.match(err.message, /lock busy/i)
        return true
      })
    } finally {
      await shared.release()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('throws KernelFileLockBusyError on win32 acquire timeout', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oc-kernel-lock-win32-busy-'))
    const path = join(dir, 'memory-barrier.lock')
    const first = await acquireKernelFileLock(path, 1_000, 'exclusive', {
      platform: 'win32',
      pid: 101,
      pidAlive: () => true,
    })
    try {
      await assert.rejects(
        acquireKernelFileLock(path, 60, 'exclusive', {
          platform: 'win32',
          pid: 102,
          pidAlive: () => true,
        }),
        (err: unknown) => {
          assert.ok(err instanceof KernelFileLockBusyError)
          assert.equal(err.code, 'EFLOCK_BUSY')
          assert.equal(isKernelFileLockBusyError(err), true)
          assert.match(err.message, /flock|timeout/i)
          return true
        },
      )
    } finally {
      await first.release()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('allows concurrent shared holders and fences an exclusive contender', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oc-kernel-lock-shared-'))
    const path = join(dir, 'memory-barrier.lock')
    const first = await acquireKernelFileLock(path, 1_000, 'shared')
    const second = await acquireKernelFileLock(path, 1_000, 'shared')
    let exclusiveAcquired = false
    const exclusivePromise = acquireKernelFileLock(path, 2_000, 'exclusive').then((lock) => {
      exclusiveAcquired = true
      return lock
    })
    try {
      await assert.rejects(acquireKernelFileLock(path, 50, 'exclusive'), isKernelFileLockBusyError)
      assert.equal(exclusiveAcquired, false)
      await first.release()
      await assert.rejects(acquireKernelFileLock(path, 50, 'exclusive'), isKernelFileLockBusyError)
      assert.equal(exclusiveAcquired, false, 'all shared holders must leave first')
      await second.release()
      const exclusive = await exclusivePromise
      assert.equal(exclusiveAcquired, true)
      await exclusive.release()
    } finally {
      await first.release()
      await second.release()
      await (await exclusivePromise).release()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('retries foreground shared-barrier contention within one bounded budget', async () => {
    const agentId = `kernel-barrier-retry-${randomUUID()}`
    const lockPath = paths.agentMemoryBarrier(agentId)
    const exclusive = await acquireKernelFileLock(lockPath, 1_000, 'exclusive')
    let attempts = 0
    let release: Promise<void> | undefined
    const mem = new MemoryDir(agentId, {
      ...paths,
      agentMemoryBarrier(id) {
        assert.equal(id, agentId)
        // Release on the second attempt: a single successful fast path cannot pass this case.
        if (++attempts === 2) release = exclusive.release()
        return lockPath
      },
    })
    try {
      const shared = await mem.acquireSharedBarrier({
        totalBudgetMs: 1_000,
        perAttemptMs: 60,
        retryDelayMs: 20,
      })
      await shared.release()
      assert.ok(attempts >= 2)
    } finally {
      await release
      await exclusive.release().catch(() => {})
      await rm(paths.agentDir(agentId), { recursive: true, force: true })
    }
  })

  it('keeps a hard total budget and throws a typed timeout under long contention', async () => {
    const agentId = `kernel-barrier-timeout-${randomUUID()}`
    const lockPath = paths.agentMemoryBarrier(agentId)
    const exclusive = await acquireKernelFileLock(lockPath, 1_000, 'exclusive')
    try {
      await assert.rejects(
        new MemoryDir(agentId).acquireSharedBarrier({
          totalBudgetMs: 180,
          perAttemptMs: 50,
          retryDelayMs: 10,
        }),
        (err: unknown) =>
          err instanceof MemoryBarrierTimeoutError && err.code === 'MEMORY_BARRIER_TIMEOUT',
      )
    } finally {
      await exclusive.release()
      await rm(paths.agentDir(agentId), { recursive: true, force: true })
    }
  })
})
