/**
 * Tests for OCV5-945 Slice 2:
 *   - `/proc/meminfo` fallback when cgroup `memory.max === "max"` or cgroup is unreadable
 *   - `shmem` / `total_shmem` working-set clamping in cgroup v2 & v1
 *   - Soft (85%) / Hard (90%) watermark backoff + AbortSignal + readable rejection in
 *     local `awaitLocalAntigravitySwarmSlotIfActive` and remote `RemoteSwarmRuntime`
 *   - Default `--max-old-space-size=2048` injection without clobbering explicit settings
 *   - `processTreeSnapshot` `unreadablePids` subtree scoping (immune to sibling ephemeral PIDs)
 *   - `processTreeReaper` bounded `scheduleDeferredSwarmSlotRelease` forced slot release
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import {
  awaitSwarmMemoryGate,
  ensureDefaultMaxOldSpaceSize,
  parseProcMeminfoUsage,
  parseReclaimableFileCacheBytes,
  parseShmemBytes,
  readCgroupMemoryUsage,
  readCgroupMemoryUsageSync,
} from '../cgroupMemoryGuard.js'
import {
  awaitLocalAntigravitySwarmSlotIfActive,
  getLocalSwarmConcurrencyStateForTests,
  setLocalSwarmConcurrencyLimitForTests,
} from '../engine/antigravitySwarmConcurrency.js'
import { releaseSwarmSlotAfterBoundedReap } from '../engine/processTreeReaper.js'
import { snapshotDescendantProcessGroups, TURN_REAP_TAG_ENV } from '../engine/processTreeSnapshot.js'
import { RemoteSwarmRuntime } from '../remoteSwarmRuntime.js'

describe('cgroupMemoryGuard /proc/meminfo fallback & shmem working-set (OCV5-945)', () => {
  it('falls back to /proc/meminfo when cgroup v2 memory.max === "max" or cgroup files are unreadable', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oc-meminfo-fb-'))
    try {
      const v2CurrentPath = join(dir, 'memory.current')
      const v2MaxPath = join(dir, 'memory.max')
      const v1CurrentPath = join(dir, 'missing-v1-cur')
      const v1MaxPath = join(dir, 'missing-v1-max')
      const meminfoPath = join(dir, 'meminfo')

      await writeFile(v2CurrentPath, '536870912\n')
      await writeFile(v2MaxPath, 'max\n')
      await writeFile(
        meminfoPath,
        `${[
          'MemTotal:       16000000 kB',
          'MemFree:         1000000 kB',
          'MemAvailable:    4000000 kB',
          'Buffers:          500000 kB',
          'Cached:          3500000 kB',
          'Shmem:            250000 kB',
        ].join('\n')}\n`,
      )

      const paths = { v2CurrentPath, v2MaxPath, v1CurrentPath, v1MaxPath, meminfoPath }
      const asyncReading = await readCgroupMemoryUsage(paths)
      const syncReading = readCgroupMemoryUsageSync(paths, (p) => {
        try {
          return readFileSync(p, 'utf8')
        } catch {
          return null
        }
      })

      for (const r of [asyncReading, syncReading]) {
        assert.ok(r)
        assert.equal(r.version, 'meminfo')
        assert.equal(r.maxBytes, 16_000_000 * 1024)
        assert.equal(r.currentBytes, 12_000_000 * 1024)
        assert.equal(r.ratio, 0.75)
        assert.equal(r.shmemBytes, 250_000 * 1024)
      }

      // Also falls back to default /proc/meminfo when no custom cgroup paths are supplied
      const defaultFallback = readCgroupMemoryUsageSync(undefined, (p) => {
        if (p === '/proc/meminfo') {
          return 'MemTotal: 4000000 kB\nMemAvailable: 600000 kB\n'
        }
        return null
      })
      assert.ok(defaultFallback)
      assert.equal(defaultFallback.version, 'meminfo')
      assert.equal(defaultFallback.ratio, 0.85)

      // Legacy kernel without MemAvailable falls back to MemFree + Buffers + (Cached - Shmem)
      const legacy = parseProcMeminfoUsage(
        'MemTotal: 1000 kB\nMemFree: 100 kB\nBuffers: 50 kB\nCached: 300 kB\nShmem: 200 kB\n',
      )
      assert.ok(legacy)
      // available = 100 + 50 + (300 - 200) = 250 kB -> used = 750 kB -> 0.75
      assert.equal(legacy.ratio, 0.75)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('accounts for shmem / total_shmem in cgroup v2 and v1 so swapless tmpfs is never subtracted as reclaimable', async () => {
    const v2Stat = ['anon 500000000', 'inactive_file 400000000', 'shmem 350000000'].join('\n')
    assert.equal(parseShmemBytes(v2Stat, 'v2'), 350_000_000n)
    assert.equal(parseReclaimableFileCacheBytes(v2Stat, 'v2'), 50_000_000n)

    // shmem > inactive_file clamps reclaimable cache to 0n
    assert.equal(
      parseReclaimableFileCacheBytes('inactive_file 100000000\nshmem 250000000\n', 'v2'),
      0n,
    )

    // v1 prefers total_shmem over shmem
    const v1Stat = 'total_inactive_file 500000000\nshmem 100000000\ntotal_shmem 300000000\n'
    assert.equal(parseShmemBytes(v1Stat, 'v1'), 300_000_000n)
    assert.equal(parseReclaimableFileCacheBytes(v1Stat, 'v1'), 200_000_000n)

    const dir = await mkdtemp(join(tmpdir(), 'oc-cgroup-shmem-'))
    try {
      const v2CurrentPath = join(dir, 'memory.current')
      const v2MaxPath = join(dir, 'memory.max')
      const v2StatPath = join(dir, 'memory.stat')
      await writeFile(v2CurrentPath, '900000000\n')
      await writeFile(v2MaxPath, '1000000000\n')
      await writeFile(v2StatPath, `${v2Stat}\n`)

      const r = await readCgroupMemoryUsage({
        v2CurrentPath,
        v2MaxPath,
        v2StatPath,
        v1CurrentPath: join(dir, 'no-v1-cur'),
        v1MaxPath: join(dir, 'no-v1-max'),
      })
      assert.ok(r)
      assert.equal(r.version, 'v2')
      assert.equal(r.reclaimableCacheBytes, 50_000_000)
      assert.equal(r.shmemBytes, 350_000_000)
      assert.equal(r.currentBytes, 850_000_000)
      assert.equal(r.ratio, 0.85)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('injects default --max-old-space-size=2048 only when --max-old-space-size is not already configured', () => {
    assert.equal(ensureDefaultMaxOldSpaceSize(undefined), '--max-old-space-size=2048')
    assert.equal(ensureDefaultMaxOldSpaceSize(''), '--max-old-space-size=2048')
    assert.equal(
      ensureDefaultMaxOldSpaceSize('--enable-source-maps'),
      '--enable-source-maps --max-old-space-size=2048',
    )
    assert.equal(
      ensureDefaultMaxOldSpaceSize('--max-old-space-size=4096'),
      '--max-old-space-size=4096',
    )
    assert.equal(
      ensureDefaultMaxOldSpaceSize('--trace-warnings --max-old-space-size 3072'),
      '--trace-warnings --max-old-space-size 3072',
    )
  })
})

describe('Swarm memory gate in local & remote slot acquisition (OCV5-945)', () => {
  it('waits with AbortSignal backoff above 85% soft watermark and rejects with readable error above 90% hard watermark', async () => {
    setLocalSwarmConcurrencyLimitForTests(2)
    try {
      // 1. Soft watermark (88% -> 72%): waits briefly, then grants slot cleanly
      let samples = 0
      const statuses: string[] = []
      const holder: { release: (() => void) | null } = { release: null }
      const resSoft = await awaitLocalAntigravitySwarmSlotIfActive({
        compactionMode: 'on_full',
        keepaliveMs: 50,
        onStatus: (s) => statuses.push(s),
        onHeartbeat: () => {},
        setRelease: (fn) => {
          holder.release = fn
        },
        memoryGate: {
          maxWaitMs: 200,
          pollMs: 20,
          readMemoryUsage: () => {
            samples += 1
            const ratio = samples < 3 ? 0.88 : 0.72
            return {
              currentBytes: Math.round(ratio * 4_294_967_296),
              maxBytes: 4_294_967_296,
              ratio,
              version: 'meminfo',
            }
          },
        },
      })
      assert.equal(resSoft.waited, true)
      assert.ok(statuses.some((s) => s.includes('88.0%')))
      assert.equal(getLocalSwarmConcurrencyStateForTests().active, 1)
      holder.release?.()
      assert.equal(getLocalSwarmConcurrencyStateForTests().active, 0)

      // 2. AbortSignal cancels soft-watermark wait immediately and releases FIFO slot
      const ac = new AbortController()
      setTimeout(() => ac.abort(), 25)
      let abortRelease: (() => void) | null = 'sentinel' as unknown as () => void
      const t0 = Date.now()
      await assert.rejects(
        () =>
          awaitLocalAntigravitySwarmSlotIfActive({
            compactionMode: 'on_full',
            keepaliveMs: 50,
            signal: ac.signal,
            onStatus: () => {},
            onHeartbeat: () => {},
            setRelease: (fn) => {
              abortRelease = fn
            },
            memoryGate: {
              maxWaitMs: 10_000,
              pollMs: 25,
              readMemoryUsage: () => ({
                currentBytes: 3_900_000_000,
                maxBytes: 4_294_967_296,
                ratio: 0.91,
                version: 'v2',
              }),
            },
          }),
        /ANTIGRAVITY_SWARM_SLOT_CANCELLED/,
      )
      assert.ok(Date.now() - t0 < 2_000, 'AbortSignal must cancel memory gate promptly')
      assert.equal(abortRelease, null)
      assert.equal(getLocalSwarmConcurrencyStateForTests().active, 0)

      // 3. Sustained >90% hard watermark rejects with readable message and releases FIFO slot
      await assert.rejects(
        () =>
          awaitLocalAntigravitySwarmSlotIfActive({
            compactionMode: 'on_resumed',
            keepaliveMs: 50,
            onStatus: () => {},
            onHeartbeat: () => {},
            setRelease: () => {},
            memoryGate: {
              maxWaitMs: 45,
              pollMs: 15,
              readMemoryUsage: () => ({
                currentBytes: 4_080_218_931,
                maxBytes: 4_294_967_296,
                ratio: 0.95,
                version: 'meminfo',
              }),
            },
          }),
        /ANTIGRAVITY_SWARM_MEMORY_PRESSURE.*95\.0%.*90% 硬水位/,
      )
      assert.equal(getLocalSwarmConcurrencyStateForTests().active, 0)

      // 4. Between 85% and 90% (88%) sustained past maxWaitMs is allowed through (soft-only)
      const softSustained = await awaitSwarmMemoryGate({
        maxWaitMs: 35,
        pollMs: 15,
        readMemoryUsage: () => ({
          currentBytes: 880,
          maxBytes: 1000,
          ratio: 0.88,
          version: 'v2',
        }),
      })
      assert.equal(softSustained.waited, true)
    } finally {
      setLocalSwarmConcurrencyLimitForTests(null)
    }
  })

  it('RemoteSwarmRuntime acquireWorkerSlot enforces 90% hard memory gate without leaking slots or spinning', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oc-rsw-memgate-'))
    let executorRuns = 0
    const rt = new RemoteSwarmRuntime({
      rootBase: dir,
      maxParallelWorkers: 2,
      memoryGate: {
        maxWaitMs: 40,
        pollMs: 15,
        readMemoryUsage: () => ({
          currentBytes: 3_972_844_748,
          maxBytes: 4_294_967_296,
          ratio: 0.925,
          version: 'meminfo',
        }),
      },
      executor: {
        async runWorkerTurn() {
          executorRuns += 1
          return { text: 'should not run' }
        },
        async releaseWorkerSession() {},
      },
    })
    try {
      const sess = 'agent:main:webchat:dm:memgate-remote'
      rt.registerSession({
        sessionKey: sess,
        model: 'antigravity-gemini-4-neon-remote',
        workspaceCwd: dir,
      })
      await rt.handleToolCall({
        sessionKey: sess,
        callerMember: 'coordinator',
        tool: 'swarm',
        args: { action: 'add', name: 'w-oom', brief: 'Heavy task' },
      })

      const waited = await rt.handleToolCall({
        sessionKey: sess,
        callerMember: 'coordinator',
        tool: 'swarm_wait',
        args: { since: 1, timeout_ms: 2_000 },
      })
      assert.equal(executorRuns, 0, 'worker LLM turn must be blocked above 90% hard watermark')
      const posts = waited.posts as Array<{ text: string }>
      assert.ok(
        posts.some((p) => p.text.includes('REMOTE_SWARM_MEMORY_PRESSURE') && p.text.includes('92.5%')),
        `expected readable memory pressure error on board, got ${JSON.stringify(posts)}`,
      )
    } finally {
      await rt.shutdownAll()
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('Process-tree snapshot unreadablePids scoping & deferred slot release cap (OCV5-945)', () => {
  const mkStat = (pid: number, comm: string, ppid: number, pgrp: number, startTicks: number) =>
    `${pid} (${comm}) S ${ppid} ${pgrp} ${pgrp} 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 ${startTicks} 1000 100 18446744073709551615 0 0 0 0 0 0 0 0 0 0 0 0 17 0 0 0 0 0 0`

  it('ignores unreadablePids from unrelated sibling session ephemeral processes while preserving tracked subtree protection', () => {
    const tag = 'turn-tag-isolated-1'
    // Initial snapshot while rootPid=2000 and child=2001 are alive
    const seed = snapshotDescendantProcessGroups(2000, {
      turnReapTag: tag,
      selfPid: 100,
      selfPpid: 1,
      selfPgid: 100,
      readProcDir: () => ['100', '2000', '2001'],
      readProcStat: (pid) => {
        if (pid === 100) return mkStat(100, 'gateway', 1, 100, 10)
        if (pid === 2000) return mkStat(2000, 'agy', 100, 2000, 500)
        if (pid === 2001) return mkStat(2001, 'worker', 2000, 2001, 510)
        return null
      },
      readProcEnviron: (pid) =>
        pid === 2000 || pid === 2001 ? `${TURN_REAP_TAG_ENV}=${tag}\0` : '',
    })
    assert.equal(seed.scanIncomplete, undefined)
    assert.deepEqual(seed.descendantPgids, [2001])

    // Root 2000 & child 2001 exited cleanly, while unrelated sibling ephemeral PID 55555 vanished mid-scan (stat -> null)
    const afterExitWithUnrelatedVanished = snapshotDescendantProcessGroups(2000, {
      turnReapTag: tag,
      prevSnapshot: seed,
      selfPid: 100,
      selfPpid: 1,
      selfPgid: 100,
      readProcDir: () => ['100', '55555'],
      readProcStat: (pid) => (pid === 100 ? mkStat(100, 'gateway', 1, 100, 10) : null),
      readProcEnviron: () => '',
    })
    assert.equal(
      afterExitWithUnrelatedVanished.scanIncomplete,
      undefined,
      'unrelated sibling unreadable PID 55555 must NOT mark scanIncomplete',
    )
    assert.deepEqual(afterExitWithUnrelatedVanished.descendantPgids, [])

    // Tracked descendant PID 2001 transiently unreadable MUST still mark scanIncomplete=true
    const trackedTransientUnreadable = snapshotDescendantProcessGroups(2000, {
      turnReapTag: tag,
      prevSnapshot: seed,
      selfPid: 100,
      selfPpid: 1,
      selfPgid: 100,
      readProcDir: () => ['100', '2001'],
      readProcStat: (pid) => (pid === 100 ? mkStat(100, 'gateway', 1, 100, 10) : null),
      readProcEnviron: () => '',
    })
    assert.equal(trackedTransientUnreadable.scanIncomplete, true)
  })

  it('force-releases deferred swarm slot after maxDeferredReleaseAttempts when a residual child never drains', async () => {
    const fakeProc = Object.assign(new EventEmitter(), {
      pid: 4242,
      exitCode: 0,
      signalCode: null,
      killed: true,
      kill: () => true,
      stdin: null,
      stdout: null,
      stderr: null,
    }) as unknown as ChildProcess

    let slotReleased = false
    let forcedMeta: { pid: number | undefined; attempts: number; elapsedMs: number } | null = null
    const tag = 'turn-tag-stuck-dstate'

    const immediate = await releaseSwarmSlotAfterBoundedReap(
      fakeProc,
      () => true,
      () => {
        slotReleased = true
      },
      {
        naturalExitGraceMs: 0,
        termGraceMs: 20,
        killGraceMs: 20,
        backgroundRetryIntervalMs: 15,
        passivePollIntervalMs: 15,
        maxDeferredReleaseAttempts: 3,
        maxDeferredReleaseMs: 5_000,
        onForcedRelease: (info) => {
          forcedMeta = info
        },
        treeOpts: {
          platform: 'linux',
          turnReapTag: tag,
          selfPid: 100,
          selfPpid: 1,
          selfPgid: 100,
          kill: () => true,
          readProcDir: () => ['100', '4299'],
          readProcStat: (pid) => {
            if (pid === 100) return mkStat(100, 'gateway', 1, 100, 10)
            if (pid === 4299) return mkStat(4299, 'stuck-orphan', 1, 4299, 600)
            return null
          },
          readProcEnviron: (pid) => (pid === 4299 ? `${TURN_REAP_TAG_ENV}=${tag}\0` : ''),
        },
      },
    )

    assert.equal(immediate, false, 'initial bounded reap must defer while stuck child 4299 is alive')
    assert.equal(slotReleased, false)

    const deadline = Date.now() + 2_000
    while (!slotReleased && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15))
    }
    assert.equal(slotReleased, true, 'deferred reaper must force-release slot after retry cap')
    assert.ok(forcedMeta)
    assert.equal((forcedMeta as { attempts: number }).attempts, 3)
  })
})
