import assert from 'node:assert/strict'
import { test } from 'node:test'
import Database from 'better-sqlite3'
import {
  CLUSTER_COORD_MAX,
  CLUSTER_CYCLE_MAX_HOPS,
  CLUSTER_CYCLE_MIN_COOLDOWN_MINUTES,
  CLUSTER_HUB_NODE_ID,
  CLUSTER_MAX_NODES,
  type AssistantClusterMutateResponse,
  type AssistantComplexityTier,
  type AssistantRouteDecision,
} from '@openclaude/protocol'
import { AssistantError } from '../../contracts/assistantErrors.js'
import { AssistantCallbackInbox } from '../callbackInbox.js'
import {
  AssistantClusterRuntime,
  type AssistantClusterPorts,
  type ClusterJobLookupResult,
  type ClusterWakeRiskResult,
} from '../clusterRuntime.js'
import { AssistantClusterStore } from '../clusterStore.js'

const UID = 'user-cluster-1'

interface DispatchCall {
  userId: string
  parentSessionKey?: string
  goal: string
  context?: string
  targetAgentId?: string
  model?: string
  operationId: string
  jobId: string
}

interface HarnessOpts {
  initialNow?: number
  withPrimarySession?: boolean
  lookupJob?: (jobId: string) => ClusterJobLookupResult | undefined
  checkWakeRisk?: AssistantClusterPorts['checkWakeRisk']
  dispatchImpl?: (
    input: Parameters<AssistantClusterPorts['dispatchDelegate']>[0],
    seq: number,
  ) => Promise<{ jobId: string }>
}

function createHarness(opts: HarnessOpts = {}) {
  let currentNow = opts.initialNow ?? Date.UTC(2026, 4, 1, 9, 0, 0)
  const now = () => currentNow
  const advanceMs = (deltaMs: number) => {
    currentNow += deltaMs
  }

  const db = new Database(':memory:')
  const store = new AssistantClusterStore(db, { now })
  const inbox = new AssistantCallbackInbox(':memory:')
  if (opts.withPrimarySession !== false) {
    inbox.setPrimarySession({
      userId: UID,
      sessionId: 'web-assistant-primary',
      agentId: 'main',
      title: '个人助理',
    })
  }

  const dispatches: DispatchCall[] = []
  const pushes: Array<{ userId: string; jobId?: string }> = []
  const mainChatNotices: Array<{
    userId: string
    nodeId: string
    nodeName: string
    summary: string
    isError?: boolean
  }> = []
  const tierLookups: AssistantComplexityTier[] = []
  const warnings: unknown[] = []
  let jobSeq = 0

  const runtime = new AssistantClusterRuntime({
    store,
    inbox,
    now,
    lookupJob: opts.lookupJob,
    checkWakeRisk: opts.checkWakeRisk,
    notifyMainChat: (n) => mainChatNotices.push(n),
    resolveModelForTier: (tier) => {
      tierLookups.push(tier)
      if (tier === 'light') return 'fast-model-v1'
      if (tier === 'heavy') return 'heavy-model-v1'
      return 'standard-model-v1'
    },
    dispatchDelegate: async (input) => {
      const seq = ++jobSeq
      if (opts.dispatchImpl) {
        const res = await opts.dispatchImpl(input, seq)
        dispatches.push({ ...input, jobId: res.jobId })
        return res
      }
      const jobId = `job-cluster-${seq}`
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
    mainChatNotices,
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

test('clusterStore: hub invariant, starter seed idempotency, CRUD, coordinate bounds, and cascade delete', (t) => {
  const h = createHarness()
  t.after(h.cleanup)

  const snap0 = h.store.getSnapshot(UID)
  assert.equal(snap0.ok, true)
  assert.equal(snap0.nodes.length, 1)
  const hub = snap0.nodes[0]!
  assert.equal(hub.id, CLUSTER_HUB_NODE_ID)
  assert.equal(hub.isHub, true)

  assert.throws(
    () => h.store.deleteNode(UID, CLUSTER_HUB_NODE_ID),
    (err: unknown) => err instanceof AssistantError && err.status === 400 && err.code === 'CLUSTER_HUB_IMMUTABLE',
  )
  assert.throws(
    () => h.store.patchNode(UID, CLUSTER_HUB_NODE_ID, { paused: true }),
    (err: unknown) => err instanceof AssistantError && err.status === 400 && err.code === 'CLUSTER_HUB_IMMUTABLE',
  )
  assert.throws(
    () => h.store.createNode(UID, { name: '越界节点', x: CLUSTER_COORD_MAX + 1 }),
    (err: unknown) => err instanceof AssistantError && err.status === 400 && err.code === 'INVALID_COORDINATE',
  )

  const seeded = h.store.seedStarterCluster(UID)
  assert.equal(seeded.createdCount, 5)
  assert.equal(seeded.snapshot.nodes.length, 6)
  assert.equal(seeded.snapshot.edges.length, 6)
  for (let i = 0; i < seeded.snapshot.nodes.length; i++) {
    for (let j = i + 1; j < seeded.snapshot.nodes.length; j++) {
      const a = seeded.snapshot.nodes[i]!
      const b = seeded.snapshot.nodes[j]!
      assert.ok(Math.abs(a.x - b.x) >= 264 || Math.abs(a.y - b.y) >= 160)
    }
  }
  assert.equal(h.store.seedStarterCluster(UID).createdCount, 0)

  const created = h.store.createNode(UID, {
    name: '论文雷达',
    templateKey: 'paper-radar',
    connectToNodeId: 'analyst',
  })
  assert.equal(created.node.icon, 'radar')
  assert.ok(created.createdEdge)
  const patched = h.store.patchNode(UID, created.node.id, {
    x: 111.5,
    y: 222.5,
    scheduleMode: 'interval',
    intervalHours: 6,
    maxWakesPerDay: 12,
  })
  assert.equal(patched.nextRunAt, h.now() + 6 * 3_600_000)

  const paused = h.store.patchNode(UID, created.node.id, { paused: true })
  assert.equal(paused.status, 'paused')
  assert.equal(paused.nextRunAt, null)
  h.advanceMs(60_000)
  const resumed = h.store.patchNode(UID, created.node.id, { paused: false })
  assert.equal(resumed.status, 'sleep')
  assert.equal(resumed.nextRunAt, h.now() + 6 * 3_600_000)

  h.store.deleteNode(UID, created.node.id)
  assert.equal(h.store.getNode(UID, created.node.id), undefined)
  assert.equal(h.store.getEdge(UID, created.createdEdge.id), undefined)
})

test('clusterStore: cycle clamps all cycle edges, patchEdge clamps cycle, relayout single-revision, and timezone dayKey', (t) => {
  const h = createHarness({ initialNow: Date.UTC(2026, 4, 1, 15, 30, 0) }) // 23:30 UTC+8
  t.after(h.cleanup)

  // Timezone preference table test (UTC+8 resets at 16:00 UTC)
  h.db.exec(
    'CREATE TABLE assistant_preferences (user_id TEXT PRIMARY KEY, timezone_offset_minutes INTEGER NOT NULL)',
  )
  h.db.prepare('INSERT INTO assistant_preferences (user_id, timezone_offset_minutes) VALUES (?, ?)').run(UID, 480)

  const a = h.store.createNode(UID, { name: '节点A' }).node
  const b = h.store.createNode(UID, { name: '节点B' }).node
  h.store.recordNodeWake(UID, a.id, { jobId: 'j-tz', reason: 'tz check' })
  assert.equal(h.store.getNode(UID, a.id)?.wakesToday, 1)
  h.advanceMs(31 * 60_000) // 16:01 UTC = 00:01 next day CST
  assert.equal(h.store.getNode(UID, a.id)?.wakesToday, 0)

  assert.throws(
    () => h.store.createEdge(UID, { fromNodeId: a.id, toNodeId: a.id }),
    (err: unknown) => err instanceof AssistantError && err.code === 'CLUSTER_SELF_LOOP_FORBIDDEN',
  )
  const ab = h.store.createEdge(UID, {
    fromNodeId: a.id,
    toNodeId: b.id,
    label: 'A到B',
    cooldownMinutes: 5,
    maxHops: 6,
  })
  assert.equal(ab.cycleDetected, false)
  assert.throws(
    () => h.store.createEdge(UID, { fromNodeId: a.id, toNodeId: b.id }),
    (err: unknown) => err instanceof AssistantError && err.code === 'CLUSTER_EDGE_DUPLICATE',
  )

  // Adding B->A clamps BOTH B->A and existing A->B in the same transaction
  const ba = h.store.createEdge(UID, {
    fromNodeId: b.id,
    toNodeId: a.id,
    label: 'B回A',
    cooldownMinutes: 3,
    maxHops: 8,
  })
  assert.equal(ba.cycleDetected, true)
  assert.equal(ba.edge.maxHops, CLUSTER_CYCLE_MAX_HOPS)
  assert.equal(ba.edge.cooldownMinutes, CLUSTER_CYCLE_MIN_COOLDOWN_MINUTES)
  const abClamped = h.store.getEdge(UID, ab.edge.id)!
  assert.equal(abClamped.maxHops, CLUSTER_CYCLE_MAX_HOPS)
  assert.equal(abClamped.cooldownMinutes, CLUSTER_CYCLE_MIN_COOLDOWN_MINUTES)

  // patchEdge keeps cycle guardrails clamped
  const patched = h.store.patchEdge(UID, ab.edge.id, {
    label: 'A新标签',
    trigger: 'always',
    cooldownMinutes: 1,
    maxHops: 9,
  })
  assert.equal(patched.cycleDetected, true)
  assert.equal(patched.edge.label, 'A新标签')
  assert.equal(patched.edge.trigger, 'always')
  assert.equal(patched.edge.maxHops, CLUSTER_CYCLE_MAX_HOPS)
  assert.equal(patched.edge.cooldownMinutes, CLUSTER_CYCLE_MIN_COOLDOWN_MINUTES)

  // relayoutNodes bumps revision once and separates all nodes cleanly
  h.store.patchNode(UID, a.id, { x: 0, y: 0 })
  h.store.patchNode(UID, b.id, { x: 10, y: 10 })
  const revBefore = h.store.getSnapshot(UID).revision
  const relaid = h.store.relayoutNodes(UID)
  assert.equal(relaid.revision, revBefore + 1)
  for (let i = 0; i < relaid.nodes.length; i++) {
    for (let j = i + 1; j < relaid.nodes.length; j++) {
      const n1 = relaid.nodes[i]!
      const n2 = relaid.nodes[j]!
      assert.ok(Math.abs(n1.x - n2.x) >= 264 || Math.abs(n1.y - n2.y) >= 160)
    }
  }

  // Max nodes cap enforced
  for (let i = 0; i < CLUSTER_MAX_NODES - 3; i++) {
    h.store.createNode(UID, { name: `节点-${i}` })
  }
  assert.throws(
    () => h.store.createNode(UID, { name: '超出上限节点' }),
    (err: unknown) => err instanceof AssistantError && err.code === 'CLUSTER_MAX_NODES_EXCEEDED',
  )
})

test('clusterRuntime: P0-1 reconcile running nodes, P0-2 new user undefined parentKey, P0-3 TOCTOU lock & stale terminal', async (t) => {
  const jobMap = new Map<string, ClusterJobLookupResult>()
  let releaseDispatch!: () => void
  const gate = new Promise<void>((r) => {
    releaseDispatch = r
  })
  let slowOnce = true

  const h = createHarness({
    withPrimarySession: false,
    lookupJob: (jobId) => jobMap.get(jobId),
    dispatchImpl: async (_input, seq) => {
      if (slowOnce) {
        slowOnce = false
        await gate
      }
      return { jobId: `job-lock-${seq}` }
    },
  })
  t.after(h.cleanup)

  const node = h.store.createNode(UID, { name: '守夜人', scheduleMode: 'interval', intervalHours: 1 }).node

  // P0-3: concurrent wakeNode hits wakingNodes TOCTOU lock -> 409 CLUSTER_NODE_BUSY
  const p1 = h.runtime.wakeNode(UID, node.id)
  await assert.rejects(
    () => h.runtime.wakeNode(UID, node.id),
    (err: unknown) => err instanceof AssistantError && err.status === 409 && err.code === 'CLUSTER_NODE_BUSY',
  )
  releaseDispatch()
  const w1 = await p1
  assert.equal(w1.jobId, 'job-lock-1')
  // P0-2: new user without primary session passes undefined parentSessionKey
  assert.equal(h.dispatches[0]!.parentSessionKey, undefined)
  assert.equal(h.runtime.isClusterJob('job-lock-1'), true)
  assert.equal(h.runtime.isClusterJob('unknown-job'), false)

  // P0-3: stale terminal callback for old job does NOT overwrite active running status
  h.store.recordNodeTerminal(UID, node.id, { jobId: 'stale-old-job', status: 'sleep', summary: 'old' })
  const stillRunning = h.store.getNode(UID, node.id)!
  assert.equal(stillRunning.status, 'running')
  assert.equal(stillRunning.activeJobId, 'job-lock-1')

  // P0-1: non-startup tick within <120s leaves unknown job running; >=120s marks error & clears activeJobId
  await h.runtime.reconcileRunningNodes(false)
  assert.equal(h.store.getNode(UID, node.id)?.status, 'running')
  h.advanceMs(125_000)
  await h.runtime.reconcileRunningNodes(false)
  const afterTimeout = h.store.getNode(UID, node.id)!
  assert.equal(afterTimeout.status, 'error')
  assert.equal(afterTimeout.activeJobId, null)
  assert.match(afterTimeout.lastSummary ?? '', /失联/)

  // P0-1: startup reconcile immediately resets missing job, handles terminal job, and resets null activeJobId
  const n2 = h.store.createNode(UID, { name: '失联节点2' }).node
  const n3 = h.store.createNode(UID, { name: '终态节点3' }).node
  h.store.recordNodeWake(UID, n2.id, { jobId: 'gone-on-boot', reason: 'boot' })
  h.store.recordNodeWake(UID, n3.id, { jobId: 'done-on-boot', reason: 'boot' })
  jobMap.set('done-on-boot', { state: 'completed', summary: '已完成补收' })
  h.db.prepare("UPDATE assistant_cluster_nodes SET status='running', active_job_id=NULL WHERE user_id=? AND id=?").run(UID, node.id)

  await h.runtime.reconcileRunningNodes(true)
  assert.equal(h.store.getNode(UID, node.id)?.status, 'sleep')
  assert.equal(h.store.getNode(UID, n2.id)?.status, 'error')
  assert.equal(h.store.getNode(UID, n3.id)?.status, 'sleep')
  assert.equal(h.store.getNode(UID, n3.id)?.lastSummary, '已完成补收')
})

test('clusterRuntime: P0-4 steer rebind + error surfacing, P0-5 checkWakeRisk + confirm/reject + pendingApprovalCount', async (t) => {
  let blockRisk = true
  const h = createHarness({
    checkWakeRisk: ({ node, prompt }): ClusterWakeRiskResult | undefined => {
      if (!blockRisk) return undefined
      return {
        confirmationId: `cfm-${node.id}-1`,
        title: prompt.slice(0, 30),
        reason: '涉及高危外发操作',
        kind: 'risk',
        expiresAt: h.now() + 600_000,
      }
    },
  })
  t.after(h.cleanup)

  const node = h.store.createNode(UID, { name: '管家' }).node

  // P0-5: high-risk wake blocked before dispatch
  const pendingRes = await h.runtime.wakeNode(UID, node.id, { prompt: '外发账单邮件' })
  assert.equal(pendingRes.approvalPending, true)
  assert.equal(pendingRes.confirmationId, `cfm-${node.id}-1`)
  assert.equal(h.dispatches.length, 0)
  assert.equal(h.store.getNode(UID, node.id)?.logs[0]?.kind, 'approval')
  assert.equal(pendingRes.snapshot.recentEvents[0]?.kind, 'approval_pending')

  // P0-5: rejection logs approval entry
  h.runtime.onConfirmationRejected(UID, node.id, '用户取消发送')
  assert.match(h.store.getNode(UID, node.id)?.logs[0]?.text ?? '', /用户取消发送/)

  // P0-5: wakeConfirmedNode bypasses checkWakeRisk and dispatches
  const confirmedRes = await h.runtime.wakeConfirmedNode(UID, node.id, { prompt: '外发账单邮件' })
  assert.equal(h.dispatches.length, 1)
  assert.ok(confirmedRes.jobId)

  // P0-4: steer rebinds active_job_id and preserves jobMeta / isClusterJob
  const steerRebound = await h.runtime.steerNode(
    UID,
    node.id,
    { message: '改发测试组' },
    async (oldJobId) => ({ replacedJobId: oldJobId, newJobId: 'job-rebound-99' }),
  )
  assert.equal(steerRebound.reply, undefined)
  assert.equal(h.store.getNode(UID, node.id)?.activeJobId, 'job-rebound-99')
  assert.equal(h.runtime.isClusterJob('job-rebound-99'), true)

  // P0-4: STEER_CONFIRMATION_REQUIRED is NOT swallowed -> surfaces in reply & steer log
  const steerErr = await h.runtime.steerNode(
    UID,
    node.id,
    { message: '顺便删除旧数据' },
    async () => {
      throw new AssistantError(409, 'STEER_CONFIRMATION_REQUIRED')
    },
  )
  assert.match(steerErr.reply ?? '', /STEER_CONFIRMATION_REQUIRED/)
  assert.match(h.store.getNode(UID, node.id)?.logs[0]?.text ?? '', /STEER_CONFIRMATION_REQUIRED/)

  // P0-5: multiple confirmations on same node -> pendingApprovalCount = 2 and stats.approvalCount = total
  blockRisk = false
  for (const cid of ['cfm-h-1', 'cfm-h-2']) {
    h.inbox.createConfirmation({
      confirmationId: cid,
      operationId: `op-gen-${cid}`,
      userId: UID,
      parentSessionKey: 'agent:main:webchat:dm:web-assistant-primary',
      request: {
        goal: `高危动作 ${cid}`,
        parentSessionKey: 'agent:main:webchat:dm:web-assistant-primary',
        operationId: `op-gen-${cid}`,
      },
      routeDecision: makeRouteDecision('coding-assistant'),
      reason: '需要确认',
      now: h.now(),
    })
  }
  const snap = h.runtime.getSnapshot(UID)
  const hubNode = snap.nodes.find((n) => n.id === CLUSTER_HUB_NODE_ID)!
  assert.equal(hubNode.pendingApprovalCount, 2)
  assert.equal(snap.stats.approvalCount, 2)
})

test('clusterRuntime: P1-1 notifyMainChat, P1-2 error retry & backoff, P1-6 failed fire/hop persistence, P1-7 throttle, P2-1 paused cascade', async (t) => {
  let failNextDispatch = false
  const h = createHarness({
    dispatchImpl: async (_input, seq) => {
      if (failNextDispatch) {
        failNextDispatch = false
        throw new Error('upstream 503')
      }
      return { jobId: `job-p1-${seq}` }
    },
  })
  t.after(h.cleanup)

  const src = h.store.createNode(UID, {
    name: '巡检员',
    scheduleMode: 'interval',
    intervalHours: 1,
  }).node
  const dst = h.store.createNode(UID, { name: '研判员' }).node
  const edge = h.store.createEdge(UID, { fromNodeId: src.id, toNodeId: dst.id, label: '线索', maxHops: 1 }).edge

  // P1-7: onMilestone throttles emitPush to 800ms
  const w1 = await h.runtime.wakeNode(UID, src.id)
  const pushesBefore = h.pushes.length
  h.runtime.onMilestone(w1.jobId!, '进度 1')
  h.advanceMs(200)
  h.runtime.onMilestone(w1.jobId!, '进度 2')
  assert.equal(h.pushes.length - pushesBefore, 1)
  h.advanceMs(700)
  h.runtime.onMilestone(w1.jobId!, '进度 3')
  assert.equal(h.pushes.length - pushesBefore, 2)
  assert.equal(h.store.getNode(UID, src.id)?.liveBubble, '进度 3')

  // P1-6: failed downstream wake does NOT burn edge cooldown
  failNextDispatch = true
  await h.runtime.onJobTerminal(w1.jobId!, { state: 'completed', summary: '发现异常' })
  assert.equal(h.store.getEdge(UID, edge.id)?.lastFiredAt, null)

  // P1-1: hub non-silent & error notifyMainChat; hub HEARTBEAT_OK does NOT; non-hub does NOT
  assert.equal(h.mainChatNotices.length, 0)
  const hubSilent = await h.runtime.wakeNode(UID, CLUSTER_HUB_NODE_ID)
  await h.runtime.onJobTerminal(hubSilent.jobId!, { state: 'completed', summary: 'HEARTBEAT_OK' })
  assert.equal(h.mainChatNotices.length, 0)
  const hubDone = await h.runtime.wakeNode(UID, CLUSTER_HUB_NODE_ID)
  await h.runtime.onJobTerminal(hubDone.jobId!, { state: 'completed', summary: '今日早报已汇总' })
  assert.equal(h.mainChatNotices.length, 1)
  assert.equal(h.mainChatNotices[0]?.isError, undefined)
  const hubFail = await h.runtime.wakeNode(UID, CLUSTER_HUB_NODE_ID)
  await h.runtime.onJobTerminal(hubFail.jobId!, { state: 'failed', error: '执行超时' })
  assert.equal(h.mainChatNotices.length, 2)
  assert.equal(h.mainChatNotices[1]?.isError, true)

  // P2-1: paused node finishing in-flight job does NOT cascade outgoing edges
  const wPaused = await h.runtime.wakeNode(UID, src.id)
  h.store.patchNode(UID, src.id, { paused: true })
  const dispatchesBeforePausedDone = h.dispatches.length
  await h.runtime.onJobTerminal(wPaused.jobId!, { state: 'completed', summary: '在途产出' })
  assert.equal(h.dispatches.length, dispatchesBeforePausedDone)
  h.store.patchNode(UID, src.id, { paused: false })

  // P1-2: error status interval node is retried on tick; dispatch failure defers nextRunAt by 15m
  const wErr = await h.runtime.wakeNode(UID, src.id)
  await h.runtime.onJobTerminal(wErr.jobId!, { state: 'failed', error: '偶发失败' })
  assert.equal(h.store.getNode(UID, src.id)?.status, 'error')
  h.advanceMs(3_600_000)
  failNextDispatch = true
  const tickNow = h.now()
  await h.runtime.tick()
  assert.equal(h.store.getNode(UID, src.id)?.nextRunAt, tickNow + 15 * 60_000)
  h.advanceMs(15 * 60_000)
  await h.runtime.tick()
  assert.equal(h.store.getNode(UID, src.id)?.status, 'running')

  // P1-6: active_hop_depth survives restart (new runtime with empty jobMeta)
  h.store.recordNodeWake(UID, src.id, { jobId: 'job-hop-persisted', reason: 'relay', hopDepth: 1 })
  const restartedRuntime = new AssistantClusterRuntime({
    store: h.store,
    inbox: h.inbox,
    now: h.now,
    dispatchDelegate: async () => ({ jobId: 'should-not-fire' }),
  })
  t.after(() => restartedRuntime.stop())
  await restartedRuntime.onJobTerminal('job-hop-persisted', { state: 'completed', summary: '尝试第2跳' })
  assert.match(h.store.getEdge(UID, edge.id)?.history[0]?.blockedReason ?? '', /跳数超限/)
})

test('clusterRuntime: cascade handoff, max-hops & cooldown breakers, and legacy active_hop_depth migration', async (t) => {
  // Verify ALTER TABLE migration for legacy DB missing active_hop_depth
  const legacyDb = new Database(':memory:')
  t.after(() => legacyDb.close())
  legacyDb.exec(`CREATE TABLE assistant_cluster_nodes (
    user_id TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL,
    icon TEXT NOT NULL, is_hub INTEGER NOT NULL DEFAULT 0, target_agent_id TEXT NOT NULL,
    model_tier TEXT NOT NULL, duty TEXT NOT NULL, memory TEXT NOT NULL DEFAULT '',
    x REAL NOT NULL, y REAL NOT NULL, status TEXT NOT NULL DEFAULT 'sleep',
    schedule_mode TEXT NOT NULL DEFAULT 'manual', interval_hours INTEGER NOT NULL DEFAULT 24,
    next_run_at INTEGER, wakes_today INTEGER NOT NULL DEFAULT 0, wakes_day_key TEXT NOT NULL DEFAULT '',
    max_wakes_per_day INTEGER NOT NULL DEFAULT 20, active_job_id TEXT, live_bubble TEXT,
    last_summary TEXT, last_run_at INTEGER, logs_json TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (user_id, id)
  )`)
  const migratedStore = new AssistantClusterStore(legacyDb)
  assert.equal(migratedStore.ensureHub(UID).id, CLUSTER_HUB_NODE_ID)

  const h = createHarness()
  t.after(h.cleanup)

  const a = h.store.createNode(UID, { name: '节点A' }).node
  const b = h.store.createNode(UID, { name: '节点B' }).node
  const ab = h.store.createEdge(UID, { fromNodeId: a.id, toNodeId: b.id, label: 'A转B', cooldownMinutes: 10, maxHops: 2 }).edge
  h.store.createEdge(UID, { fromNodeId: b.id, toNodeId: a.id, label: 'B回A', cooldownMinutes: 0, maxHops: 5 })

  const jobA0 = (await h.runtime.wakeNode(UID, a.id)).jobId!
  await h.runtime.onJobTerminal(jobA0, { state: 'completed', summary: '线索 #1' })
  const jobB1 = h.dispatches[1]!.jobId
  await h.runtime.onJobTerminal(jobB1, { state: 'completed', summary: '反问 A' })
  const jobA2 = h.dispatches[2]!.jobId

  // Past clamped 15m cooldown -> hits max-hops breaker (hop 2 + 1 = 3 > 2)
  h.advanceMs(16 * 60_000)
  await h.runtime.onJobTerminal(jobA2, { state: 'completed', summary: '继续回传 B' })
  assert.equal(h.dispatches.length, 3)
  assert.match(h.store.getEdge(UID, ab.id)?.history[0]?.blockedReason ?? '', /跳数超限/)

  // Fresh hop 0 fires once, then within 2m is blocked by cooldown without changing lastFiredAt
  const freshA = (await h.runtime.wakeNode(UID, a.id)).jobId!
  await h.runtime.onJobTerminal(freshA, { state: 'completed', summary: '触发 A->B' })
  await h.runtime.onJobTerminal(h.dispatches[4]!.jobId, { state: 'completed', summary: 'HEARTBEAT_OK' })
  const firedAt = h.store.getEdge(UID, ab.id)!.lastFiredAt!
  h.advanceMs(2 * 60_000)
  const freshA2 = (await h.runtime.wakeNode(UID, a.id)).jobId!
  await h.runtime.onJobTerminal(freshA2, { state: 'completed', summary: '冷却期触发' })
  assert.equal(h.dispatches.length, 6)
  assert.equal(h.store.getEdge(UID, ab.id)!.lastFiredAt, firedAt)
})

test('clusterRuntime: P1-3 natural language commands, punctuation stripping, no hub bubble leak, and handleHttp', async (t) => {
  const h = createHarness()
  t.after(h.cleanup)

  // Seed with trailing punctuation; hub.liveBubble must remain null
  h.store.ensureHub(UID)
  h.store.updateNodeLiveBubble(UID, CLUSTER_HUB_NODE_ID, '旧残留气泡')
  const cmdSeed = await h.runtime.handleCommand(UID, { text: '初始化推荐模板。' })
  assert.equal(cmdSeed.snapshot.nodes.length, 6)
  assert.equal(cmdSeed.snapshot.nodes.find((n) => n.isHub)?.liveBubble, null)

  // Connect & disconnect two nodes
  const cmdConn = await h.runtime.handleCommand(UID, { text: '把情报哨兵连给简报主笔！' })
  assert.ok(cmdConn.createdEdgeId)
  const cmdDisc = await h.runtime.handleCommand(UID, { text: '断开情报哨兵和简报主笔。' })
  assert.match(cmdDisc.reply ?? '', /已断开/)
  assert.equal(h.store.getEdge(UID, cmdConn.createdEdgeId!), undefined)

  // Schedule set & off
  const cmdSched = await h.runtime.handleCommand(UID, { text: '代码守夜人每 6 小时巡检。' })
  assert.match(cmdSched.reply ?? '', /每 6 小时/)
  assert.equal(h.store.getNode(UID, 'watchdog')?.scheduleMode, 'interval')
  const cmdSchedOff = await h.runtime.handleCommand(UID, { text: '关闭代码守夜人定时！' })
  assert.match(cmdSchedOff.reply ?? '', /已关闭/)
  assert.equal(h.store.getNode(UID, 'watchdog')?.scheduleMode, 'manual')

  // Model tier & daily limit
  await h.runtime.handleCommand(UID, { text: '把深度研判员改成轻量。' })
  assert.equal(h.store.getNode(UID, 'analyst')?.modelTier, 'fast')
  await h.runtime.handleCommand(UID, { text: '代码守夜人每天最多唤醒 10 次。' })
  assert.equal(h.store.getNode(UID, 'watchdog')?.maxWakesPerDay, 10)

  // Single node pause, resume, wake with punctuation, delete
  await h.runtime.handleCommand(UID, { text: '暂停代码守夜人。' })
  assert.equal(h.store.getNode(UID, 'watchdog')?.status, 'paused')
  await h.runtime.handleCommand(UID, { text: '恢复代码守夜人！' })
  assert.equal(h.store.getNode(UID, 'watchdog')?.status, 'sleep')
  const cmdWake = await h.runtime.handleCommand(UID, { text: '唤醒情报哨兵。' })
  assert.ok(cmdWake.jobId)
  const cmdRecruit = await h.runtime.handleCommand(UID, { text: '招一个「测试验尸官」连给「深度研判员」。' })
  assert.ok(cmdRecruit.createdNodeId)
  await h.runtime.handleCommand(UID, { text: '删除测试验尸官。' })
  assert.equal(h.store.getNode(UID, cmdRecruit.createdNodeId!), undefined)

  // Relayout command & handleHttp clusterPatchEdge / clusterRelayout
  h.store.patchNode(UID, 'scout', { x: 0, y: 0 })
  const cmdRelayout = await h.runtime.handleCommand(UID, { text: '一键整理排版！' })
  assert.equal(cmdRelayout.snapshot.nodes.find((n) => n.id === 'scout')?.x, 282 - 370)

  const httpRelayout = (await h.runtime.handleHttp('clusterRelayout', UID, '', {})) as AssistantClusterMutateResponse
  assert.equal(httpRelayout.ok, true)
  const firstEdge = httpRelayout.snapshot.edges[0]!
  const httpPatchedEdge = (await h.runtime.handleHttp('clusterPatchEdge', UID, firstEdge.id, {
    label: '更新后的交接',
    trigger: 'always',
    cooldownMinutes: 20,
    maxHops: 3,
  })) as AssistantClusterMutateResponse
  assert.equal(httpPatchedEdge.snapshot.edges.find((e) => e.id === firstEdge.id)?.label, '更新后的交接')

  // Validation guards
  await assert.rejects(
    () => h.runtime.handleHttp('unknownAction', UID, '', {}),
    (err: unknown) => err instanceof AssistantError && err.status === 400 && err.code === 'UNKNOWN_CLUSTER_ACTION',
  )
})
