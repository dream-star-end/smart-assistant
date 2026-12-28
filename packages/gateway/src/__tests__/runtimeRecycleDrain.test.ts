import * as assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { DelegateJobStore } from '../delegateJobs.js'
import {
  RuntimeRecycleDrainCoordinator,
  type RuntimeRecycleDrainDeps,
  attemptRuntimeRecycleDrain,
} from '../runtimeRecycleDrain.js'
import { RuntimeRecycleDrainingError, SessionManager, type AgentSession } from '../sessionManager.js'

function harness(overrides: Partial<RuntimeRecycleDrainDeps> = {}) {
  let now = 1_000
  let gatewayUntil = 0
  let sessionUntil = 0
  let gatewayReleases = 0
  let sessionReleases = 0
  let ingress = 0
  const ttlMs = 10_000

  const deps: RuntimeRecycleDrainDeps = {
    ttlMs,
    now: () => now,
    armGatewayDrain: (until) => {
      gatewayUntil = until
    },
    isGatewayDrainActive: (at) => gatewayUntil > at,
    releaseGatewayDrain: () => {
      gatewayUntil = 0
      gatewayReleases++
    },
    armSessionDrain: (ttl) => {
      sessionUntil = now + ttl
      return { accepted: true, activeTurns: 0 }
    },
    isSessionDrainActive: (at) => sessionUntil > at,
    releaseSessionDrain: () => {
      sessionUntil = 0
      sessionReleases++
    },
    activeIngress: () => ingress,
    countDurableRunning: async () => 0,
    ...overrides,
  }

  return {
    deps,
    setNow(value: number) {
      now = value
    },
    setIngress(value: number) {
      ingress = value
    },
    state: () => ({ gatewayUntil, sessionUntil, gatewayReleases, sessionReleases }),
  }
}

describe('planned runtime recycle drain', () => {
  test('双内存闸 + durable running 均空才返回 200,闸门保持 armed', async () => {
    const h = harness()
    const decision = await attemptRuntimeRecycleDrain(h.deps)
    assert.deepEqual(decision, { ok: true, status: 200, drainTtlMs: 10_000 })
    assert.ok(h.state().gatewayUntil > 1_000)
    assert.ok(h.state().sessionUntil > 1_000)
    assert.equal(h.state().gatewayReleases, 0)
    assert.equal(h.state().sessionReleases, 0)
  })

  test('in-memory active 或 durable running 均 409 并释放双闸', async () => {
    const ingress = harness()
    ingress.setIngress(1)
    const ingressDecision = await attemptRuntimeRecycleDrain(ingress.deps)
    assert.equal(ingressDecision.ok, false)
    assert.equal(ingressDecision.status, 409)
    assert.deepEqual(
      { gateway: ingress.state().gatewayUntil, session: ingress.state().sessionUntil },
      { gateway: 0, session: 0 },
    )

    const durable = harness({ countDurableRunning: async () => 2 })
    const durableDecision = await attemptRuntimeRecycleDrain(durable.deps)
    assert.equal(durableDecision.ok, false)
    assert.equal(durableDecision.status, 409)
    if (!durableDecision.ok) assert.equal(durableDecision.durableRunning, 2)
    assert.equal(durable.state().gatewayUntil, 0)
    assert.equal(durable.state().sessionUntil, 0)
  })

  test('SessionManager 拒绝或 SQLite await 期间新 ingress 均不得穿过 drain', async () => {
    const sessionBusy = harness({
      armSessionDrain: () => ({ accepted: false, activeTurns: 2 }),
    })
    const sessionDecision = await attemptRuntimeRecycleDrain(sessionBusy.deps)
    assert.equal(sessionDecision.ok, false)
    assert.equal(sessionDecision.status, 409)
    if (!sessionDecision.ok) assert.equal(sessionDecision.activeTurns, 2)
    assert.equal(sessionBusy.state().gatewayUntil, 0)

    const racedIngress = harness()
    racedIngress.deps.countDurableRunning = async () => {
      racedIngress.setIngress(1)
      return 0
    }
    const racedDecision = await attemptRuntimeRecycleDrain(racedIngress.deps)
    assert.equal(racedDecision.ok, false)
    assert.equal(racedDecision.status, 409)
    if (!racedDecision.ok) assert.equal(racedDecision.activeIngress, 1)
    assert.equal(racedIngress.state().gatewayUntil, 0)
    assert.equal(racedIngress.state().sessionUntil, 0)
  })

  test('durable state 读取失败时 fail-closed 503 并释放双闸', async () => {
    const h = harness({
      countDurableRunning: async () => {
        throw new Error('sqlite busy')
      },
    })
    assert.deepEqual(await attemptRuntimeRecycleDrain(h.deps), {
      ok: false,
      status: 503,
      reason: 'drain_state_unavailable',
    })
    assert.equal(h.state().gatewayUntil, 0)
    assert.equal(h.state().sessionUntil, 0)
  })

  test('await durable read 期间 TTL 过期不得返回 200', async () => {
    const h = harness()
    h.deps.countDurableRunning = async () => {
      h.setNow(11_001)
      return 0
    }
    assert.deepEqual(await attemptRuntimeRecycleDrain(h.deps), {
      ok: false,
      status: 503,
      reason: 'drain_fence_expired',
    })
    assert.equal(h.state().gatewayUntil, 0)
    assert.equal(h.state().sessionUntil, 0)
  })

  test('optional runningDelegateJobs 计入 409,缺省钩子不改 flag-off 形状', async () => {
    const withJobs = harness({ countRunningDelegateJobs: async () => 2 })
    const busy = await attemptRuntimeRecycleDrain(withJobs.deps)
    assert.equal(busy.ok, false)
    assert.equal(busy.status, 409)
    if (!busy.ok) {
      assert.equal(busy.runningDelegateJobs, 2)
      assert.equal(busy.durableRunning, 2)
    }

    const flagOff = harness()
    const ok = await attemptRuntimeRecycleDrain(flagOff.deps)
    assert.deepEqual(ok, { ok: true, status: 200, drainTtlMs: 10_000 })
    assert.equal('runningDelegateJobs' in ok, false)
  })

  test('freeze 在 await 前持有,409/503 释放,200 保留 holder', async () => {
    const holders = new Set<string>()
    const busy = harness({
      freezeDelegateDispatch: (holder) => {
        holders.add(holder)
      },
      thawDelegateDispatch: (holder) => {
        holders.delete(holder)
      },
      countDurableRunning: async () => 1,
    })
    const busyDecision = await attemptRuntimeRecycleDrain(busy.deps)
    assert.equal(busyDecision.ok, false)
    assert.equal(busyDecision.status, 409)
    assert.equal(holders.size, 0)

    const okHolders = new Set<string>()
    const ok = harness({
      freezeDelegateDispatch: (holder) => {
        okHolders.add(holder)
      },
      thawDelegateDispatch: (holder) => {
        okHolders.delete(holder)
      },
    })
    const okDecision = await attemptRuntimeRecycleDrain(ok.deps)
    assert.equal(okDecision.ok, true)
    assert.equal(okHolders.size, 1)
    if (okDecision.ok) assert.equal(typeof okDecision.freezeHolder, 'string')
  })

  test('freeze 后未预期抛错必须 thaw,不得留下哑 freeze', async () => {
    const holders = new Set<string>()
    const h = harness({
      freezeDelegateDispatch: (holder) => {
        holders.add(holder)
      },
      thawDelegateDispatch: (holder) => {
        holders.delete(holder)
      },
      armGatewayDrain: () => {
        throw new Error('boom')
      },
    })
    await assert.rejects(() => attemptRuntimeRecycleDrain(h.deps), /boom/)
    assert.equal(holders.size, 0)
  })

  test('ACK 前同步 peek 看到 running 则 409,即使 await count 返回 0', async () => {
    let running = 0
    const h = harness({
      freezeDelegateDispatch: () => {},
      thawDelegateDispatch: () => {},
      countRunningDelegateJobs: async () => {
        queueMicrotask(() => {
          running = 1
        })
        return 0
      },
      peekRunningDelegateJobs: () => running,
    })
    const decision = await attemptRuntimeRecycleDrain(h.deps)
    assert.equal(decision.ok, false)
    assert.equal(decision.status, 409)
    if (!decision.ok) assert.equal(decision.runningDelegateJobs, 1)
  })

  test('重叠握手串行化:后请求不得释放先请求已受理的双闸', async () => {
    const h = harness()
    let durableReads = 0
    let resolveRead: ((value: number) => void) | undefined
    h.deps.countDurableRunning = () => {
      durableReads++
      return new Promise<number>((resolve) => {
        resolveRead = resolve
      })
    }
    const coordinator = new RuntimeRecycleDrainCoordinator(h.deps)

    const first = coordinator.attempt()
    assert.equal(durableReads, 1)
    assert.deepEqual(await coordinator.attempt(), {
      ok: false,
      status: 409,
      reason: 'drain_in_progress',
    })
    assert.equal(durableReads, 1)

    resolveRead?.(0)
    assert.deepEqual(await first, { ok: true, status: 200, drainTtlMs: 10_000 })
    h.deps.countDurableRunning = async () => {
      durableReads++
      throw new Error('must not run while accepted fence is active')
    }
    assert.deepEqual(await coordinator.attempt(), {
      ok: false,
      status: 409,
      reason: 'drain_in_progress',
    })
    assert.equal(durableReads, 1)
    assert.equal(h.state().gatewayReleases, 0)
    assert.equal(h.state().sessionReleases, 0)

    // Once the retained fence really expires, a later supervisor may start a
    // fresh evaluation; its own failure then releases only that fresh attempt.
    h.setNow(11_001)
    assert.deepEqual(await coordinator.attempt(), {
      ok: false,
      status: 503,
      reason: 'drain_state_unavailable',
    })
    assert.equal(durableReads, 2)
    assert.equal(h.state().gatewayReleases, 1)
    assert.equal(h.state().sessionReleases, 1)
  })

  test('同 ownerToken 到期前原子续租保持双闸无空隙延续;异 owner 仍返 drain_in_progress', async () => {
    const freezes: Array<{ holder: string; expiresAt?: number }> = []
    const h = harness({
      freezeDelegateDispatch: (holder, expiresAt) => {
        freezes.push({ holder, expiresAt })
      },
      thawDelegateDispatch: () => {},
    })
    const coordinator = new RuntimeRecycleDrainCoordinator(h.deps)

    const initial = await coordinator.attempt({ ownerToken: 'roll:8482:gen1' })
    assert.equal(initial.ok, true)
    if (initial.ok) assert.equal(initial.supportsRetire, true)
    assert.equal(h.deps.isGatewayDrainActive(9_999), true)

    h.setNow(4_000)
    assert.deepEqual(await coordinator.attempt({ ownerToken: 'roll:8482:other' }), {
      ok: false,
      status: 409,
      reason: 'drain_in_progress',
    })
    assert.deepEqual(await coordinator.attempt(), {
      ok: false,
      status: 409,
      reason: 'drain_in_progress',
    })

    const renewed = await coordinator.attempt({ ownerToken: 'roll:8482:gen1' })
    assert.equal(renewed.ok, true)
    if (renewed.ok) assert.equal(renewed.renewed, true)
    assert.equal(h.deps.isGatewayDrainActive(10_500), true, '原 10s 到期点后双闸仍连续有效')
    assert.equal(h.deps.isSessionDrainActive(13_999), true)
    assert.equal(freezes.at(-1)?.expiresAt, 14_000)

    // 若续租瞬间同步 peek 发现 delegate job 已在运行,必须 fail-closed 409 并释放双闸与 freeze
    let runningDelegates = 1
    let thawedHolder: string | undefined
    const hBusy = harness({
      peekRunningDelegateJobs: () => runningDelegates,
      freezeDelegateDispatch: () => {},
      thawDelegateDispatch: (holder) => {
        thawedHolder = holder
      },
    })
    runningDelegates = 0
    const coordinatorBusy = new RuntimeRecycleDrainCoordinator(hBusy.deps)
    assert.equal((await coordinatorBusy.attempt({ ownerToken: 'roll:8482:gen2' })).ok, true)
    hBusy.setNow(5_000)
    runningDelegates = 2
    const busyRenew = await coordinatorBusy.attempt({ ownerToken: 'roll:8482:gen2' })
    assert.equal(busyRenew.ok, false)
    if (!busyRenew.ok) {
      assert.equal(busyRenew.status, 409)
      assert.equal(busyRenew.reason, 'active_turn')
      assert.equal(busyRenew.runningDelegateJobs, 2)
    }
    assert.equal(thawedHolder, 'drain:1000')
    assert.equal(hBusy.state().gatewayUntil, 0)
  })

  test('image rollback releases both gates and its delegate holder only after ACK, never another owner', async () => {
    const thawed: string[] = []
    const h = harness({
      freezeDelegateDispatch: () => {},
      thawDelegateDispatch: holder => { thawed.push(holder) },
    })
    const coord = new RuntimeRecycleDrainCoordinator(h.deps)
    const ownerToken = 'image:123:generation-a'
    const cancel = { ownerToken, mode: 'cancel' } as const
    const pending = coord.attempt({ ownerToken })
    assert.equal((await coord.attempt(cancel)).status, 409, 'pending owner is not yet cancellable')
    const prepared = await pending
    assert.ok(prepared.ok && prepared.supportsCancel && prepared.freezeHolder)
    const before = h.state()
    h.setNow(1_500)
    for (const other of [undefined, 'image:123:generation-b', 'stale-roll:123:generation-a']) {
      assert.equal((await coord.attempt({ mode: 'cancel', ownerToken: other })).status, 409)
    }
    assert.deepEqual(h.state(), before, 'invalid cancellation neither renews nor releases')
    assert.deepEqual(thawed, [])
    assert.deepEqual(await coord.attempt(cancel), { ok: true, status: 200, drainTtlMs: 0, cancelled: true })
    assert.deepEqual(h.state(), { gatewayUntil: 0, sessionUntil: 0, gatewayReleases: 1, sessionReleases: 1 })
    assert.deepEqual(thawed, [prepared.freezeHolder])
    assert.equal((await coord.attempt(cancel)).status, 503)
    assert.ok((await coord.attempt({ ownerToken: 'image:123:generation-b' })).ok)
    const newer = h.state()
    assert.equal((await coord.attempt(cancel)).status, 409)
    assert.deepEqual(h.state(), newer)
    assert.deepEqual(thawed, [prepared.freezeHolder])
  })

  test('only the original permanently retired owner proves a local-volume image handoff', async () => {
    const local = 'image:local-volumes:123:3a10a647-e558-4a5c-85ed-a26afa31b09f'
    const legacy = 'image:123:older'
    for (const ownerToken of [local, legacy, 'stale-roll:123:a']) {
      const coord = new RuntimeRecycleDrainCoordinator(harness().deps)
      assert.equal(coord.retiredWithLocalVolumes(), false)
      assert.ok((await coord.attempt({ ownerToken: local })).ok)
      assert.equal(coord.retiredWithLocalVolumes(), false)
      assert.ok((await coord.attempt({ ownerToken: local, mode: 'cancel' })).ok)
      assert.equal(coord.retiredWithLocalVolumes(), false)
      assert.ok((await coord.attempt({ ownerToken })).ok)
      const other = ownerToken === local ? legacy : local
      assert.equal((await coord.attempt({ ownerToken: other, mode: 'retire' })).ok, false)
      assert.equal(coord.retiredWithLocalVolumes(), false)
      assert.ok((await coord.attempt({ ownerToken, mode: 'retire' })).ok)
      assert.equal(coord.retiredWithLocalVolumes(), ownerToken === local)
      // Idempotent retire from another owner is NOT a new grant.
      assert.ok((await coord.attempt({ ownerToken: other, mode: 'retire' })).ok)
      assert.equal(coord.retiredWithLocalVolumes(), ownerToken === local)
    }
  })

  test('cancel cannot thaw legacy, expired, partially or permanently retired drains', async () => {
    for (const ownerToken of [undefined, 'stale-roll:123:a']) {
      const h = harness()
      const coord = new RuntimeRecycleDrainCoordinator(h.deps)
      const prep = await coord.attempt({ ownerToken })
      assert.ok(prep.ok && !prep.supportsCancel)
      assert.equal((await coord.attempt({ ownerToken, mode: 'cancel' })).status, 409)
      assert.equal(h.state().gatewayReleases, 0)
    }
    for (const state of ['expired', 'partial', 'retired']) {
      const h = harness({ isRetired: () => state === 'partial' })
      const coord = new RuntimeRecycleDrainCoordinator(h.deps)
      const ownerToken = 'image:123:retiring'
      assert.ok((await coord.attempt({ ownerToken })).ok)
      if (state === 'expired') h.setNow(11_001)
      if (state === 'retired') assert.ok((await coord.attempt({ ownerToken, mode: 'retire' })).ok)
      const before = h.state()
      assert.equal((await coord.attempt({ ownerToken, mode: 'cancel' })).status, state === 'expired' ? 503 : 409)
      assert.deepEqual(h.state(), before)
    }
  })

  test('200 attaches holder expiry at ACK now + ttlMs; pending freeze has none', async () => {
    const calls: Array<{ holder: string; expiresAt?: number }> = []
    const h = harness({
      freezeDelegateDispatch: (holder, expiresAt) => {
        calls.push({ holder, expiresAt })
      },
      thawDelegateDispatch: () => {},
    })
    const decision = await attemptRuntimeRecycleDrain(h.deps)
    assert.equal(decision.ok, true)
    if (decision.ok) assert.equal(decision.freezeHolder, 'drain:1000')
    assert.equal(calls.length, 2)
    assert.equal(calls[0]?.holder, 'drain:1000')
    assert.equal(calls[0]?.expiresAt, undefined)
    assert.equal(calls[1]?.holder, 'drain:1000')
    assert.equal(calls[1]?.expiresAt, 11_000)
  })

  test('二阶段永久 retire 闩锁:跨越 10s TTL 后真实 SessionManager(Cron submit/externalTurn)与 DelegateJobStore 持续永久拦截,release 不解除', async () => {
    let clock = 50_000
    let gatewayUntil = 0
    const sm = new SessionManager({
      agents: { main: { name: 'Main', model: 'claude-sonnet-4-6', workspace: '/tmp' } },
      channels: {},
    } as never)
    const cronSession = {
      sessionKey: 'agent:main:cron:dm:daily-job',
      agentId: 'main',
      channel: 'cron',
      peerKind: 'dm',
      peerId: 'daily-job',
      providerTag: 'ccb',
      ccbSessionId: null,
      turns: 0,
      lastUsedAt: clock,
      createdAt: clock,
      lock: Promise.resolve(),
      executionTarget: { kind: 'local' },
      runner: {
        engineId: 'ccb',
        isRunning: false,
        lastActivityAt: clock,
        nativeSessionId: null,
        submit: async () => {
          throw new Error('runner.submit must never execute after retire')
        },
        interrupt: () => false,
        shutdown: async () => {},
        updateConfig: () => {},
        getBoundRepoBinding: () => null,
        setGoalState: async () => {},
        waitForOutputDrain: async () => {},
      },
    } as unknown as AgentSession
    ;(sm as unknown as { sessions: Map<string, AgentSession> }).sessions.set(
      cronSession.sessionKey,
      cronSession,
    )

    const delegateStore = new DelegateJobStore({ sm: true, now: () => clock })
    const created = delegateStore.create('explorer', {
      queued: true,
      parentSessionKey: 'agent:main:webchat:dm:u1',
    })
    assert.equal('jobId' in created, true)
    if (!('jobId' in created)) throw new Error('expected queued delegate jobId')
    assert.equal(delegateStore.isDispatchFrozen(), false)

    const coordinator = new RuntimeRecycleDrainCoordinator({
      ttlMs: 10_000,
      now: () => clock,
      armGatewayDrain: (until) => {
        gatewayUntil = until
      },
      isGatewayDrainActive: (now) => gatewayUntil > now,
      releaseGatewayDrain: () => {
        if (!sm.isRuntimeRecycleRetired()) gatewayUntil = 0
      },
      retireGatewayDrain: () => {
        gatewayUntil = Number.MAX_SAFE_INTEGER
      },
      armSessionDrain: (ttl) => sm.armRuntimeRecycleDrain(ttl),
      isSessionDrainActive: (now) => sm.isRuntimeRecycleDraining(now),
      releaseSessionDrain: () => sm.releaseRuntimeRecycleDrain(),
      retireSessionDrain: () => sm.retireRuntimeRecycleDrain(),
      activeIngress: () => 0,
      countDurableRunning: async () => 0,
      countRunningDelegateJobs: () => delegateStore.countRunning(),
      peekRunningDelegateJobs: () => delegateStore.countRunning(),
      freezeDelegateDispatch: (holder, expiresAt) => delegateStore.freezeDispatch(holder, expiresAt),
      thawDelegateDispatch: (holder) => {
        delegateStore.thawDispatch(holder)
      },
    })

    // Phase 1 prepare
    const prepared = await coordinator.attempt({ ownerToken: 'stale-roll:944:gen-a' })
    assert.deepEqual(prepared, {
      ok: true,
      status: 200,
      drainTtlMs: 10_000,
      freezeHolder: 'drain:50000',
      supportsRetire: true,
    })

    // 异 owner 尝试 retire 被 409 拒绝且不释放 prepare 围栏
    assert.deepEqual(
      await coordinator.attempt({ ownerToken: 'stale-roll:944:wrong', mode: 'retire' }),
      { ok: false, status: 409, reason: 'drain_in_progress' },
    )

    // Phase 2 retire 永久闩死
    const retired = await coordinator.attempt({ ownerToken: 'stale-roll:944:gen-a', mode: 'retire' })
    assert.deepEqual(retired, {
      ok: true,
      status: 200,
      drainTtlMs: 0,
      freezeHolder: 'drain:50000',
      retired: true,
    })
    assert.equal(sm.isRuntimeRecycleRetired(), true)
    assert.equal(gatewayUntil, Number.MAX_SAFE_INTEGER)

    // 推进到 t = 12s(远超原 10s TTL),模拟 docker stop 慢停在途 15s 期间的 t = 12s:
    clock += 12_000
    sm.releaseRuntimeRecycleDrain() // 即使定时或异常回调触发 release 也必须是 no-op!
    assert.equal(sm.isRuntimeRecycleDraining(Date.now() + 3_600_000), true)
    assert.equal(delegateStore.isDispatchFrozen(), true)
    assert.deepEqual(delegateStore.claimQueued(created.jobId), {
      ok: false,
      reason: 'cutover_frozen',
    })

    await assert.rejects(
      sm.submit(cronSession, 'autonomous cron tick at t=12s', () => {}),
      RuntimeRecycleDrainingError,
    )
    await assert.rejects(sm.beginExternalTurn(cronSession), RuntimeRecycleDrainingError)

    // Master 重启或重试幂等补发 retire 仍返 200 retired:true;新 prepare 返 409 drain_in_progress
    assert.deepEqual(
      await coordinator.attempt({ ownerToken: 'restarted-master-token', mode: 'retire' }),
      {
        ok: true,
        status: 200,
        drainTtlMs: 0,
        freezeHolder: 'drain:50000',
        retired: true,
      },
    )
    assert.deepEqual(await coordinator.attempt({ ownerToken: 'restarted-master-token' }), {
      ok: false,
      status: 409,
      reason: 'drain_in_progress',
    })
  })
})
