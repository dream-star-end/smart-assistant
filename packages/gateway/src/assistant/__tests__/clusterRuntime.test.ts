import assert from 'node:assert/strict'
import { test } from 'node:test'
import Database from 'better-sqlite3'
import {
  CLUSTER_CYCLE_MAX_HOPS,
  CLUSTER_CYCLE_MIN_COOLDOWN_MINUTES,
  CLUSTER_HUB_NODE_ID,
  CLUSTER_MAX_NODES,
  type AssistantClusterMutateResponse,
  type AssistantClusterSnapshot,
  type AssistantComplexityTier,
  type AssistantRouteDecision,
} from '@openclaude/protocol'
import { AssistantError } from '../../contracts/assistantErrors.js'
import { AssistantCallbackInbox } from '../callbackInbox.js'
import { AssistantClusterRuntime } from '../clusterRuntime.js'
import { AssistantClusterStore } from '../clusterStore.js'

const UID = 'user-cluster-1'

interface DispatchCall {
  userId: string
  parentSessionKey: string
  goal: string
  context?: string
  targetAgentId?: string
  model?: string
  operationId: string
  jobId: string
}

function createHarness(initialNow = Date.UTC(2026, 4, 1, 9, 0, 0)) {
  let currentNow = initialNow
  const now = () => currentNow
  const advanceMs = (deltaMs: number) => {
    currentNow += deltaMs
  }

  const db = new Database(':memory:')
  const store = new AssistantClusterStore(db, { now })
  const inbox = new AssistantCallbackInbox(':memory:')
  inbox.setPrimarySession({
    userId: UID,
    sessionId: 'web-assistant-primary',
    agentId: 'main',
    title: '个人助理',
  })

  const dispatches: DispatchCall[] = []
  const pushes: Array<{ userId: string; jobId?: string }> = []
  const tierLookups: AssistantComplexityTier[] = []
  const warnings: unknown[] = []
  let jobSeq = 0

  const runtime = new AssistantClusterRuntime({
    store,
    inbox,
    now,
    resolveModelForTier: (tier) => {
      tierLookups.push(tier)
      if (tier === 'light') return 'fast-model-v1'
      if (tier === 'heavy') return 'heavy-model-v1'
      return 'standard-model-v1'
    },
    dispatchDelegate: async (input) => {
      const jobId = `job-cluster-${++jobSeq}`
      dispatches.push({ ...input, jobId })
      return { jobId }
    },
    emitPush: (userId, jobId) => {
      pushes.push({ userId, jobId })
    },
    warn: (err) => {
      warnings.push(err)
    },
  })

  const cleanup = () => {
    runtime.stop()
    inbox.close()
    db.close()
  }

  return {
    db,
    store,
    inbox,
    runtime,
    now,
    advanceMs,
    dispatches,
    pushes,
    tierLookups,
    warnings,
    cleanup,
  }
}

function makeRouteDecision(targetAgentId = 'personal-butler'): AssistantRouteDecision {
  return {
    source: 'heuristic_rules',
    latencyMs: 5,
    routeAction: 'delegate_async',
    routeActionConfidence: 0.9,
    specialistKey: 'ops_admin',
    specialistConfidence: 0.9,
    targetAgentId,
    complexityTier: 'standard',
    complexityConfidence: 0.8,
    execMode: 'single_worker',
    execModeConfidence: 0.9,
    recommendedModel: null,
    recommendedEffort: 'medium',
    notifyPolicy: 'immediate',
    riskAlert: true,
    riskProbability: 0.9,
    injectionRisk: false,
    injectionProbability: 0,
    escalatedByConfidence: false,
  }
}

test('clusterStore: hub invariant, starter seed idempotency, CRUD and cascade delete', (t) => {
  const h = createHarness()
  t.after(h.cleanup)

  const snap0 = h.store.getSnapshot(UID)
  assert.equal(snap0.ok, true)
  assert.equal(snap0.nodes.length, 1)
  const hub = snap0.nodes[0]!
  assert.equal(hub.id, CLUSTER_HUB_NODE_ID)
  assert.equal(hub.isHub, true)
  assert.equal(hub.x, 282)
  assert.equal(hub.y, 170)
  assert.equal(snap0.templates.length, 6)

  // Hub cannot be deleted or paused
  assert.throws(
    () => h.store.deleteNode(UID, CLUSTER_HUB_NODE_ID),
    (err: unknown) => err instanceof AssistantError && err.status === 400 && err.code === 'CLUSTER_HUB_IMMUTABLE',
  )
  assert.throws(
    () => h.store.patchNode(UID, CLUSTER_HUB_NODE_ID, { paused: true }),
    (err: unknown) => err instanceof AssistantError && err.status === 400 && err.code === 'CLUSTER_HUB_IMMUTABLE',
  )

  // Seed starter cluster: 5 classic nodes + 6 edges, all sleep + manual
  const seeded = h.store.seedStarterCluster(UID)
  assert.equal(seeded.createdCount, 5)
  assert.equal(seeded.snapshot.nodes.length, 6)
  assert.equal(seeded.snapshot.edges.length, 6)
  for (const node of seeded.snapshot.nodes) {
    assert.equal(node.status, 'sleep')
    assert.equal(node.scheduleMode, 'manual')
  }
  // Starter layout must keep generous pairwise separation (no card overlap)
  for (let i = 0; i < seeded.snapshot.nodes.length; i++) {
    for (let j = i + 1; j < seeded.snapshot.nodes.length; j++) {
      const a = seeded.snapshot.nodes[i]!
      const b = seeded.snapshot.nodes[j]!
      assert.ok(
        Math.abs(a.x - b.x) >= 264 || Math.abs(a.y - b.y) >= 160,
        `starter nodes ${a.id} and ${b.id} overlap`,
      )
    }
  }
  // Idempotent second seed
  const seededAgain = h.store.seedStarterCluster(UID)
  assert.equal(seededAgain.createdCount, 0)
  assert.equal(seededAgain.snapshot.nodes.length, 6)

  // Create node with templateKey + connectToNodeId -> must avoid colliding with any existing node
  const created = h.store.createNode(UID, {
    name: '论文雷达',
    templateKey: 'paper-radar',
    connectToNodeId: 'analyst',
  })
  assert.equal(created.node.icon, 'radar')
  assert.equal(created.node.modelTier, 'fast')
  assert.ok(created.createdEdge)
  assert.equal(created.createdEdge.fromNodeId, created.node.id)
  assert.equal(created.createdEdge.toNodeId, 'analyst')
  assert.equal(created.cycleDetected, false)
  for (const existing of seeded.snapshot.nodes) {
    assert.ok(
      Math.abs(created.node.x - existing.x) >= 264 || Math.abs(created.node.y - existing.y) >= 160,
      `auto-placed node collided with ${existing.id}`,
    )
  }

  // Patch node: interval schedule computes nextRunAt; pause clears it; resume recomputes it
  const patchedInterval = h.store.patchNode(UID, created.node.id, {
    x: 111.5,
    y: 222.5,
    scheduleMode: 'interval',
    intervalHours: 6,
    maxWakesPerDay: 12,
  })
  assert.equal(patchedInterval.x, 111.5)
  assert.equal(patchedInterval.y, 222.5)
  assert.equal(patchedInterval.maxWakesPerDay, 12)
  assert.equal(patchedInterval.nextRunAt, h.now() + 6 * 3_600_000)

  const paused = h.store.patchNode(UID, created.node.id, { paused: true })
  assert.equal(paused.status, 'paused')
  assert.equal(paused.nextRunAt, null)

  h.advanceMs(60_000)
  const resumed = h.store.patchNode(UID, created.node.id, { paused: false })
  assert.equal(resumed.status, 'sleep')
  assert.equal(resumed.nextRunAt, h.now() + 6 * 3_600_000)

  // Delete node cascades edges
  h.store.deleteNode(UID, created.node.id)
  assert.equal(h.store.getNode(UID, created.node.id), undefined)
  assert.equal(h.store.getEdge(UID, created.createdEdge.id), undefined)
  assert.throws(
    () => h.store.deleteNode(UID, created.node.id),
    (err: unknown) => err instanceof AssistantError && err.status === 404 && err.code === 'CLUSTER_NODE_NOT_FOUND',
  )
  assert.throws(
    () => h.store.deleteEdge(UID, 'edge-missing'),
    (err: unknown) => err instanceof AssistantError && err.status === 404 && err.code === 'CLUSTER_EDGE_NOT_FOUND',
  )
})

test('clusterStore: cycle detection clamps maxHops to 2 and cooldownMinutes to >=15, rejects self-loop and duplicates', (t) => {
  const h = createHarness()
  t.after(h.cleanup)

  const a = h.store.createNode(UID, { name: '节点A' }).node
  const b = h.store.createNode(UID, { name: '节点B' }).node

  // Self-loop forbidden
  assert.throws(
    () => h.store.createEdge(UID, { fromNodeId: a.id, toNodeId: a.id }),
    (err: unknown) => err instanceof AssistantError && err.status === 400 && err.code === 'CLUSTER_SELF_LOOP_FORBIDDEN',
  )

  // Forward edge: no cycle
  const ab = h.store.createEdge(UID, {
    fromNodeId: a.id,
    toNodeId: b.id,
    label: 'A到B',
    cooldownMinutes: 5,
    maxHops: 6,
  })
  assert.equal(ab.cycleDetected, false)
  assert.equal(ab.edge.maxHops, 6)
  assert.equal(ab.edge.cooldownMinutes, 5)

  // Duplicate edge rejected
  assert.throws(
    () => h.store.createEdge(UID, { fromNodeId: a.id, toNodeId: b.id }),
    (err: unknown) => err instanceof AssistantError && err.status === 409 && err.code === 'CLUSTER_EDGE_DUPLICATE',
  )

  // Reverse edge creates cycle: allowed, but guardrails strictly clamped!
  const ba = h.store.createEdge(UID, {
    fromNodeId: b.id,
    toNodeId: a.id,
    label: 'B回传A',
    cooldownMinutes: 3,
    maxHops: 8,
  })
  assert.equal(ba.cycleDetected, true)
  assert.equal(ba.clampedMaxHops, CLUSTER_CYCLE_MAX_HOPS)
  assert.equal(ba.edge.maxHops, CLUSTER_CYCLE_MAX_HOPS)
  assert.equal(ba.edge.cooldownMinutes, CLUSTER_CYCLE_MIN_COOLDOWN_MINUTES)

  // Max nodes cap enforced
  for (let i = 0; i < CLUSTER_MAX_NODES - 3; i++) {
    h.store.createNode(UID, { name: `节点-${i}` })
  }
  assert.throws(
    () => h.store.createNode(UID, { name: '超出上限节点' }),
    (err: unknown) => err instanceof AssistantError && err.status === 400 && err.code === 'CLUSTER_MAX_NODES_EXCEEDED',
  )
})

test('clusterRuntime: model tier mapping, daily wake circuit breaker, rolling day reset, and busy/paused guards', async (t) => {
  const h = createHarness()
  t.after(h.cleanup)

  const node = h.store.createNode(UID, {
    name: '哨兵',
    modelTier: 'heavy',
    maxWakesPerDay: 2,
  }).node

  // Wake 1
  const wake1 = await h.runtime.wakeNode(UID, node.id, { prompt: '检查重点仓库' })
  assert.equal(h.dispatches.length, 1)
  assert.equal(h.dispatches[0]!.model, 'heavy-model-v1')
  assert.deepEqual(h.tierLookups, ['heavy'])
  assert.match(h.dispatches[0]!.context ?? '', /HEARTBEAT_OK/)
  assert.equal(h.dispatches[0]!.parentSessionKey, 'agent:main:webchat:dm:web-assistant-primary')

  // Concurrent wake while running -> 409 CLUSTER_NODE_BUSY
  await assert.rejects(
    () => h.runtime.wakeNode(UID, node.id),
    (err: unknown) => err instanceof AssistantError && err.status === 409 && err.code === 'CLUSTER_NODE_BUSY',
  )

  // Milestone updates liveBubble
  h.runtime.onMilestone(wake1.jobId, '正在对比最近 20 个提交')
  assert.equal(h.store.getNode(UID, node.id)?.liveBubble, '正在对比最近 20 个提交')

  // Complete job 1
  assert.equal(await h.runtime.onJobTerminal(wake1.jobId, { state: 'completed', summary: '发现 1 条更新' }), true)
  assert.equal(h.store.getNode(UID, node.id)?.status, 'sleep')
  assert.equal(h.store.getNode(UID, node.id)?.wakesToday, 1)

  // Wake 2
  const wake2 = await h.runtime.wakeNode(UID, node.id)
  await h.runtime.onJobTerminal(wake2.jobId, { state: 'completed', summary: 'HEARTBEAT_OK' })
  assert.equal(h.store.getNode(UID, node.id)?.wakesToday, 2)

  // Wake 3 same day -> 429 CLUSTER_DAILY_WAKE_LIMIT + guardrail_block event
  await assert.rejects(
    () => h.runtime.wakeNode(UID, node.id),
    (err: unknown) => err instanceof AssistantError && err.status === 429 && err.code === 'CLUSTER_DAILY_WAKE_LIMIT',
  )
  const snapBlocked = h.runtime.getSnapshot(UID)
  assert.equal(snapBlocked.recentEvents[0]?.kind, 'guardrail_block')

  // Advance clock to next UTC day -> wakesToday rolls back to 0 and waking succeeds
  h.advanceMs(24 * 3_600_000)
  assert.equal(h.store.getNode(UID, node.id)?.wakesToday, 0)
  const wake3 = await h.runtime.wakeNode(UID, node.id)
  assert.equal(h.store.getNode(UID, node.id)?.wakesToday, 1)
  await h.runtime.onJobTerminal(wake3.jobId, { state: 'completed', summary: '次日正常' })

  // Paused node rejects wake
  h.store.patchNode(UID, node.id, { paused: true })
  await assert.rejects(
    () => h.runtime.wakeNode(UID, node.id),
    (err: unknown) => err instanceof AssistantError && err.status === 409 && err.code === 'CLUSTER_NODE_PAUSED',
  )
})

test('clusterRuntime: HEARTBEAT_OK silent skip vs always trigger and unknown job returns false', async (t) => {
  const h = createHarness()
  t.after(h.cleanup)

  assert.equal(await h.runtime.onJobTerminal('unrelated-job-999', { state: 'completed', summary: 'hi' }), false)

  const src = h.store.createNode(UID, { name: '源哨兵', modelTier: 'fast' }).node
  const quietDst = h.store.createNode(UID, { name: '非静默下游', modelTier: 'balanced' }).node
  const alwaysDst = h.store.createNode(UID, { name: '必达下游', modelTier: 'fast' }).node

  h.store.createEdge(UID, { fromNodeId: src.id, toNodeId: quietDst.id, label: '异常才交接', trigger: 'non_silent' })
  h.store.createEdge(UID, { fromNodeId: src.id, toNodeId: alwaysDst.id, label: '每次汇总', trigger: 'always' })

  const wake = await h.runtime.wakeNode(UID, src.id)
  assert.equal(h.dispatches.length, 1)

  // Complete with HEARTBEAT_OK -> quietDst skipped, alwaysDst woken!
  await h.runtime.onJobTerminal(wake.jobId, { state: 'completed', summary: '一切正常，HEARTBEAT_OK' })
  assert.equal(h.dispatches.length, 2)
  assert.equal(h.store.getNode(UID, quietDst.id)?.wakesToday, 0)
  assert.equal(h.store.getNode(UID, alwaysDst.id)?.wakesToday, 1)
})

test('clusterRuntime: cascade handoff, cycle max-hops anti-ping-pong breaker, and cooldown breaker', async (t) => {
  const h = createHarness()
  t.after(h.cleanup)

  const a = h.store.createNode(UID, { name: '节点A' }).node
  const b = h.store.createNode(UID, { name: '节点B' }).node

  const ab = h.store.createEdge(UID, {
    fromNodeId: a.id,
    toNodeId: b.id,
    label: 'A转B',
    cooldownMinutes: 10,
    maxHops: 2,
  }).edge
  // Cycle edge B -> A gets clamped to maxHops=2, cooldownMinutes=15
  const ba = h.store.createEdge(UID, {
    fromNodeId: b.id,
    toNodeId: a.id,
    label: 'B回A',
    cooldownMinutes: 0,
    maxHops: 5,
  }).edge
  assert.equal(ba.maxHops, 2)
  assert.equal(ba.cooldownMinutes, 15)

  // Hop 0: wake A
  const jobA0 = (await h.runtime.wakeNode(UID, a.id)).jobId
  assert.equal(h.dispatches.length, 1)

  // A completes with real finding -> fires A->B -> wakes B (hop 1)
  await h.runtime.onJobTerminal(jobA0, { state: 'completed', summary: '发现关键线索 #1' })
  assert.equal(h.dispatches.length, 2)
  const jobB1 = h.dispatches[1]!.jobId
  assert.match(h.dispatches[1]!.context ?? '', /发现关键线索 #1/)

  // B completes -> fires B->A -> wakes A (hop 2)
  await h.runtime.onJobTerminal(jobB1, { state: 'completed', summary: '反问 A 核实细节' })
  assert.equal(h.dispatches.length, 3)
  const jobA2 = h.dispatches[2]!.jobId

  // Advance past ab's 10m cooldown so we explicitly test the max-hops circuit breaker (hop 2 + 1 = 3 > 2)!
  h.advanceMs(11 * 60_000)
  await h.runtime.onJobTerminal(jobA2, { state: 'completed', summary: '继续试图回传 B' })
  // Must NOT wake B again (hop 3 > maxHops 2)
  assert.equal(h.dispatches.length, 3)
  const abAfterHopBlock = h.store.getEdge(UID, ab.id)!
  assert.match(abAfterHopBlock.history[0]?.blockedReason ?? '', /跳数超限/)
  assert.equal(h.runtime.getSnapshot(UID).recentEvents[0]?.kind, 'guardrail_block')

  // Now test cooldown breaker: wake A fresh (hop 0) right after ab fired (within 10 min)
  const freshA = (await h.runtime.wakeNode(UID, a.id)).jobId
  assert.equal(h.dispatches.length, 4)
  // Reset ab's lastFiredAt by firing once after cooldown, then immediately firing again
  await h.runtime.onJobTerminal(freshA, { state: 'completed', summary: '正常触发 A->B' })
  assert.equal(h.dispatches.length, 5)
  const freshB = h.dispatches[4]!.jobId
  await h.runtime.onJobTerminal(freshB, { state: 'completed', summary: 'HEARTBEAT_OK' })

  const firedAtBeforeBlock = h.store.getEdge(UID, ab.id)!.lastFiredAt!
  // Only 2 minutes pass (< 10 min cooldown)
  h.advanceMs(2 * 60_000)
  const freshA2 = (await h.runtime.wakeNode(UID, a.id)).jobId
  assert.equal(h.dispatches.length, 6)
  await h.runtime.onJobTerminal(freshA2, { state: 'completed', summary: '冷却期内再次触发' })
  // Blocked by cooldown!
  assert.equal(h.dispatches.length, 6)
  const abAfterCooldownBlock = h.store.getEdge(UID, ab.id)!
  assert.match(abAfterCooldownBlock.history[0]?.blockedReason ?? '', /冷却期未满/)
  // Blocked attempt must NOT overwrite lastFiredAt
  assert.equal(abAfterCooldownBlock.lastFiredAt, firedAtBeforeBlock)
})

test('clusterRuntime: steer persistence + live forwarding, testEdge, and scheduled tick()', async (t) => {
  const h = createHarness()
  t.after(h.cleanup)

  const worker = h.store.createNode(UID, {
    name: '代码守夜人',
    scheduleMode: 'interval',
    intervalHours: 1,
    maxWakesPerDay: 2,
  }).node
  const downstream = h.store.createNode(UID, { name: '深度研判员' }).node
  const edge = h.store.createEdge(UID, { fromNodeId: worker.id, toNodeId: downstream.id, label: '告警' }).edge

  // Not yet due -> tick does nothing
  await h.runtime.tick()
  assert.equal(h.dispatches.length, 0)

  // Advance 1 hour -> due -> tick wakes worker!
  h.advanceMs(3_600_000)
  await h.runtime.tick()
  assert.equal(h.dispatches.length, 1)
  const activeJobId = h.dispatches[0]!.jobId

  // Steer while running: persists into memory & logs AND forwards to steerActiveJob
  const liveSteers: Array<{ jobId: string; message: string }> = []
  await h.runtime.steerNode(
    UID,
    worker.id,
    { message: '优先关注 packages/gateway 的回归测试' },
    async (jobId, message) => {
      liveSteers.push({ jobId, message })
    },
  )
  assert.deepEqual(liveSteers, [{ jobId: activeJobId, message: '优先关注 packages/gateway 的回归测试' }])
  const afterSteer = h.store.getNode(UID, worker.id)!
  assert.match(afterSteer.memory, /优先关注 packages\/gateway 的回归测试/)
  assert.equal(afterSteer.logs[0]?.kind, 'steer')

  // Finish job -> testEdge wakes downstream and logs edge_fire
  await h.runtime.onJobTerminal(activeJobId, { state: 'completed', summary: 'HEARTBEAT_OK' })
  const tested = await h.runtime.testEdge(UID, edge.id)
  assert.ok(tested.jobId)
  assert.equal(h.dispatches.length, 2)
  assert.ok(tested.snapshot.recentEvents.some((e) => e.kind === 'edge_fire' && e.edgeId === edge.id))

  // Complete downstream and pause it -> testEdge rejected with 409
  await h.runtime.onJobTerminal(tested.jobId, { state: 'completed', summary: '链路正常' })
  h.store.patchNode(UID, downstream.id, { paused: true })
  await assert.rejects(
    () => h.runtime.testEdge(UID, edge.id),
    (err: unknown) => err instanceof AssistantError && err.status === 409 && err.code === 'CLUSTER_NODE_PAUSED',
  )
})

test('clusterRuntime: natural language commands, pending confirmation projection, and handleHttp validation', async (t) => {
  const h = createHarness()
  t.after(h.cleanup)

  // Command: seed starter cluster
  const cmdSeed = await h.runtime.handleCommand(UID, { text: '初始化推荐模板' })
  assert.equal(cmdSeed.ok, true)
  assert.match(cmdSeed.reply ?? '', /导入 5 个常驻岗位/)
  assert.equal(cmdSeed.snapshot.nodes.length, 6)

  // Command: recruit + connect
  const cmdRecruit = await h.runtime.handleCommand(UID, { text: '招一个「论文雷达」连给「深度研判员」' })
  assert.ok(cmdRecruit.createdNodeId)
  assert.ok(cmdRecruit.createdEdgeId)
  assert.match(cmdRecruit.reply ?? '', /论文雷达.*深度研判员/)

  // Command: wake by name
  const cmdWake = await h.runtime.handleCommand(UID, { text: '唤醒 情报哨兵' })
  assert.ok(cmdWake.jobId)
  assert.match(cmdWake.reply ?? '', /已唤醒「情报哨兵」/)

  // Command: pause all & resume all
  const cmdPause = await h.runtime.handleCommand(UID, { text: '全员暂停' })
  assert.match(cmdPause.reply ?? '', /已暂停/)
  assert.equal(cmdPause.snapshot.nodes.find((n) => n.isHub)?.status, 'sleep')
  assert.ok(cmdPause.snapshot.nodes.filter((n) => !n.isHub).every((n) => n.status === 'paused'))

  const cmdResume = await h.runtime.handleCommand(UID, { text: '恢复全部' })
  assert.match(cmdResume.reply ?? '', /已恢复/)
  assert.ok(cmdResume.snapshot.nodes.filter((n) => !n.isHub).every((n) => n.status !== 'paused'))

  // Pending confirmations projection: specific node via operationId + general confirmation on hub
  h.inbox.createConfirmation({
    confirmationId: 'cfm-steward-1',
    operationId: 'cluster:steward:op-1',
    userId: UID,
    parentSessionKey: 'agent:main:webchat:dm:web-assistant-primary',
    request: {
      goal: '向供应商发送月度账单确认邮件',
      parentSessionKey: 'agent:main:webchat:dm:web-assistant-primary',
      operationId: 'cluster:steward:op-1',
    },
    routeDecision: makeRouteDecision('personal-butler'),
    reason: '涉及对外发送邮件，需要你拍板',
    now: h.now(),
  })
  h.inbox.createConfirmation({
    confirmationId: 'cfm-hub-1',
    operationId: 'op-general-risk-1',
    userId: UID,
    parentSessionKey: 'agent:main:webchat:dm:web-assistant-primary',
    request: {
      goal: '发布生产版本 v5.2',
      parentSessionKey: 'agent:main:webchat:dm:web-assistant-primary',
      operationId: 'op-general-risk-1',
    },
    routeDecision: makeRouteDecision('coding-assistant'),
    reason: '生产发布高风险操作',
    now: h.now(),
  })

  const snapWithApprovals = (await h.runtime.handleHttp(
    'clusterGet',
    UID,
    '',
    {},
  )) as AssistantClusterSnapshot
  const stewardNode = snapWithApprovals.nodes.find((n) => n.id === 'steward')!
  const hubNode = snapWithApprovals.nodes.find((n) => n.id === CLUSTER_HUB_NODE_ID)!
  assert.equal(stewardNode.status, 'approval')
  assert.equal(stewardNode.approval?.confirmationId, 'cfm-steward-1')
  assert.equal(hubNode.status, 'approval')
  assert.equal(hubNode.approval?.confirmationId, 'cfm-hub-1')
  assert.equal(snapWithApprovals.stats.approvalCount, 2)

  // handleHttp validation & dispatch
  const httpCreated = (await h.runtime.handleHttp('clusterCreateNode', UID, '', {
    name: 'HTTP测试员',
    modelTier: 'balanced',
  })) as AssistantClusterMutateResponse
  assert.ok(httpCreated.createdNodeId)

  await assert.rejects(
    () => h.runtime.handleHttp('clusterCreateNode', UID, '', { name: '' }),
    (err: unknown) => err instanceof AssistantError && err.status === 400,
  )
  await assert.rejects(
    () => h.runtime.handleHttp('clusterPatchNode', UID, httpCreated.createdNodeId!, { maxWakesPerDay: 999 }),
    (err: unknown) => err instanceof AssistantError && err.status === 400 && err.code === 'INVALID_MAX_WAKES_PER_DAY',
  )
  await assert.rejects(
    () => h.runtime.handleHttp('clusterSteerNode', UID, httpCreated.createdNodeId!, { message: '   ' }),
    (err: unknown) => err instanceof AssistantError && err.status === 400 && err.code === 'INVALID_STEER_MESSAGE',
  )
  await assert.rejects(
    () => h.runtime.handleHttp('clusterCommand', UID, '', { text: '' }),
    (err: unknown) => err instanceof AssistantError && err.status === 400 && err.code === 'INVALID_COMMAND_TEXT',
  )
  await assert.rejects(
    () => h.runtime.handleHttp('unknownAction', UID, '', {}),
    (err: unknown) => err instanceof AssistantError && err.status === 400 && err.code === 'UNKNOWN_CLUSTER_ACTION',
  )

  await h.runtime.handleHttp('clusterDeleteNode', UID, httpCreated.createdNodeId!, {})
  assert.equal(h.store.getNode(UID, httpCreated.createdNodeId!), undefined)
})
