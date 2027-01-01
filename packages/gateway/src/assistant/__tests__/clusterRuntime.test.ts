import assert from 'node:assert/strict'
import { test } from 'node:test'
import Database from 'better-sqlite3'
import {
  CLUSTER_COORD_MAX,
  CLUSTER_CYCLE_MAX_HOPS,
  CLUSTER_CYCLE_MIN_COOLDOWN_MINUTES,
  CLUSTER_HUB_NODE_ID,
  CLUSTER_MAX_NODES,
  CLUSTER_WEBHOOK_ID_PREFIX,
  type AssistantClusterMutateResponse,
  type AssistantComplexityTier,
  type AssistantRouteDecision,
} from '@openclaude/protocol'
import { AssistantError } from '../../contracts/assistantErrors.js'
import { webhookMacHex } from '../../transportIntegrity.js'
import { AssistantCallbackInbox } from '../callbackInbox.js'
import {
  AssistantClusterRuntime,
  type AssistantClusterPorts,
  type ClusterJobLookupResult,
  type ClusterWakeRiskResult,
} from '../clusterRuntime.js'
import { AssistantClusterStore } from '../clusterStore.js'
import { emitClusterStreamEventForJob } from '../clusterTrace.js'

const UID = 'user-cluster-1'

interface DispatchCall {
  userId: string
  parentSessionKey?: string
  goal: string
  context?: string
  targetAgentId?: string
  model?: string
  modelExplicit?: boolean
  operationId: string
  jobId: string
  sessionKey?: string
}

interface HarnessOpts {
  initialNow?: number
  withPrimarySession?: boolean
  lookupJob?: (jobId: string) => ClusterJobLookupResult | undefined
  checkWakeRisk?: AssistantClusterPorts['checkWakeRisk']
  dispatchImpl?: (
    input: Parameters<AssistantClusterPorts['dispatchDelegate']>[0],
    seq: number,
  ) => Promise<{ jobId: string; sessionKey?: string }>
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
      const sessionKey = `agent:${input.targetAgentId ?? 'main'}:webchat:dm:child-${seq}`
      dispatches.push({ ...input, jobId, sessionKey })
      return { jobId, sessionKey }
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
  assert.equal(resumed.nextRunAt, patched.nextRunAt, 'resume preserves the original slot')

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
  const locked = await h.runtime.handleCommand(UID, { text: '把守夜人设为异常升级' })
  assert.match(locked.reply!, /暂不能更改/)
  assert.equal(h.store.getNode(UID, node.id)?.reportMode, 'handoff')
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
  assert.equal(h.store.getNode(UID, cmdRecruit.createdNodeId!)?.pauseSource, 'archive')
  assert.equal(h.runtime.getSnapshot(UID).nodes.some(n => n.id === cmdRecruit.createdNodeId), false)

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

test('clusterRuntime: explicit concrete model override, validation, clear to auto tier, and NL commands', async (t) => {
  const h = createHarness()
  t.after(h.cleanup)

  // Invalid model formats rejected with 400 INVALID_NODE_MODEL
  for (const badModel of ['model with spaces', 'bad\0model', 'x'.repeat(129), 'bad$model']) {
    assert.throws(
      () => h.store.createNode(UID, { name: '非法模型节点', model: badModel }),
      (err: unknown) => err instanceof AssistantError && err.status === 400 && err.code === 'INVALID_NODE_MODEL',
    )
  }

  // Create with explicit concrete model
  const created = h.store.createNode(UID, {
    name: '研判专家',
    modelTier: 'fast',
    model: 'claude-sonnet-4-5',
  }).node
  assert.equal(created.model, 'claude-sonnet-4-5')

  const w1 = await h.runtime.wakeNode(UID, created.id)
  assert.equal(h.dispatches[0]!.model, 'claude-sonnet-4-5')
  assert.equal(h.dispatches[0]!.modelExplicit, true)
  assert.equal(h.tierLookups.length, 0, 'explicit model must skip tier resolution')
  assert.equal(h.store.getNode(UID, created.id)?.lastModel, 'claude-sonnet-4-5')
  await h.runtime.onJobTerminal(w1.jobId!, { state: 'completed', summary: '完成' })

  // Empty string clears explicit model back to null (auto tier)
  const cleared = h.store.patchNode(UID, created.id, { model: '' })
  assert.equal(cleared.model, null)
  const w2 = await h.runtime.wakeNode(UID, created.id)
  assert.equal(h.dispatches[1]!.model, 'fast-model-v1')
  assert.equal(h.dispatches[1]!.modelExplicit, false)
  assert.deepEqual(h.tierLookups, ['light'])
  await h.runtime.onJobTerminal(w2.jobId!, { state: 'completed', summary: '完成2' })

  // Natural language commands for explicit model & auto reset
  const nlSet = await h.runtime.handleCommand(UID, { text: '把研判专家改成指定模型 gpt-5.2-codex。' })
  assert.equal(nlSet.snapshot.nodes.find((n) => n.id === created.id)?.model, 'gpt-5.2-codex')
  assert.match(nlSet.reply ?? '', /gpt-5\.2-codex/)

  const nlReset = await h.runtime.handleCommand(UID, { text: '研判专家恢复自动模型！' })
  assert.equal(nlReset.snapshot.nodes.find((n) => n.id === created.id)?.model, null)
  assert.match(nlReset.reply ?? '', /恢复按档位自动/)
})

test('clusterRuntime: webhook CRUD, auth/bridge security invariants, redaction, template safety, dedupe, cooldown, test & cascade', async (t) => {
  const h = createHarness()
  t.after(h.cleanup)

  const src = h.store.createNode(UID, { name: '告警哨兵' }).node
  const dst = h.store.createNode(UID, { name: '响应专员' }).node
  h.store.createEdge(UID, { fromNodeId: src.id, toNodeId: dst.id, label: '告警升级' })

  // First configure returns one-time secret and masked preview; snapshot never leaks secret
  const cfg = h.runtime.configureNodeWebhook(UID, src.id, {
    enabled: true,
    requireSignature: false,
    promptTemplate: '仓库 {{repo.name}} 告警({{alerts.length}}): {{alert.msg}} {{__proto__.polluted}} {{constructor.prototype}} secret={{apiKey}}',
    cooldownSeconds: 30,
  })
  assert.equal(cfg.ok, true)
  assert.ok(cfg.webhook.hookId.startsWith(CLUSTER_WEBHOOK_ID_PREFIX))
  assert.equal(cfg.webhook.endpoint, `/api/assistant/cluster/webhooks/${cfg.webhook.hookId}`)
  assert.equal(cfg.webhook.hasSecret, true)
  assert.ok(cfg.secret?.startsWith('whsec_'))
  assert.ok(cfg.webhook.secretPreview && !cfg.webhook.secretPreview.includes(cfg.secret!))
  assert.equal('secret' in cfg.webhook, false)
  const snapWebhook = h.runtime.getSnapshot(UID).nodes.find((n) => n.id === src.id)?.webhook
  assert.equal(snapWebhook?.hookId, cfg.webhook.hookId)
  assert.equal((snapWebhook as unknown as Record<string, unknown>)?.secret, undefined)

  // Updating without rotateSecret does NOT return plaintext secret
  const updatedCfg = h.runtime.configureNodeWebhook(UID, src.id, { cooldownSeconds: 45 })
  assert.equal(updatedCfg.secret, undefined)
  assert.equal(updatedCfg.webhook.cooldownSeconds, 45)

  // Anti-enumeration: unauthenticated unknown hookId returns 403 INVALID_WEBHOOK_SECRET
  await assert.rejects(
    () =>
      h.runtime.handleWebhookIngress({
        hookId: 'cwh_doesnotexist',
        rawBody: '{}',
        headers: {},
        bridgeVerified: false,
      }),
    (err: unknown) => err instanceof AssistantError && err.status === 403 && err.code === 'INVALID_WEBHOOK_SECRET',
  )

  // Direct selfhost (!bridgeVerified) MUST verify secret even when requireSignature === false
  await assert.rejects(
    () =>
      h.runtime.handleWebhookIngress({
        hookId: cfg.webhook.hookId,
        rawBody: '{"event":"alert"}',
        headers: {},
        bridgeVerified: false,
      }),
    (err: unknown) => err instanceof AssistantError && err.status === 403 && err.code === 'INVALID_WEBHOOK_SECRET',
  )

  // Valid HMAC-SHA256 signature succeeds, redacts secrets, blocks prototype pollution, and triggers wake
  const rawPayload = JSON.stringify({
    dedupeKey: 'evt-100',
    repo: { name: 'openclaude/v5' },
    alerts: [{ id: 1 }, { id: 2 }],
    alert: { msg: 'CPU > 95%' },
    apiKey: 'super-secret-api-key-999',
    token: 'tok-sensitive-123',
  })
  const hmacSig = `sha256=${webhookMacHex(cfg.secret!, rawPayload)}`
  const r1 = await h.runtime.handleWebhookIngress({
    hookId: cfg.webhook.hookId,
    rawBody: rawPayload,
    headers: { signature: hmacSig },
    bridgeVerified: false,
  })
  assert.equal(r1.ok, true)
  assert.equal(r1.nodeId, src.id)
  assert.ok(r1.jobId)
  assert.ok(r1.runId)
  assert.equal(h.dispatches.length, 1)
  assert.match(h.dispatches[0]!.goal, /openclaude\/v5/)
  assert.match(h.dispatches[0]!.goal, /告警\(2\): CPU > 95%/)
  assert.doesNotMatch(h.dispatches[0]!.goal, /super-secret-api-key-999/)
  assert.doesNotMatch(h.dispatches[0]!.goal, /tok-sensitive-123/)
  assert.match(h.dispatches[0]!.goal, /secret=\[REDACTED\]/)

  // Duplicate dedupeKey within 5m returns 200 deduplicated: true without re-waking or hitting cooldown
  const dup = await h.runtime.handleWebhookIngress({
    hookId: cfg.webhook.hookId,
    rawBody: rawPayload,
    headers: { secretHeader: cfg.secret! },
    bridgeVerified: false,
  })
  assert.deepEqual(dup, { ok: true, deduplicated: true, nodeId: src.id })
  assert.equal(h.dispatches.length, 1)

  // Complete first wake -> cascades outgoing edge to dst!
  await h.runtime.onJobTerminal(r1.jobId!, { state: 'completed', summary: '确认高负载异常' })
  assert.equal(h.dispatches.length, 2, 'webhook wake terminal must cascade along outgoing edge')
  await h.runtime.onJobTerminal(h.dispatches[1]!.jobId, { state: 'completed', summary: '已处理' })

  // Cooldown guardrail blocks distinct event within 45s -> 429 CLUSTER_WEBHOOK_COOLDOWN
  h.advanceMs(10_000)
  await assert.rejects(
    () =>
      h.runtime.handleWebhookIngress({
        hookId: cfg.webhook.hookId,
        rawBody: JSON.stringify({ dedupeKey: 'evt-101', repo: { name: 'x' } }),
        headers: { authorization: `Bearer ${cfg.secret!}` },
        bridgeVerified: false,
      }),
    (err: unknown) => err instanceof AssistantError && err.status === 429 && err.code === 'CLUSTER_WEBHOOK_COOLDOWN',
  )
  const blockedNode = h.store.getNode(UID, src.id)!
  assert.equal(blockedNode.webhook?.lastStatus, 'blocked')
  assert.equal(h.runtime.getSnapshot(UID).recentEvents[0]?.kind, 'guardrail_block')

  // Commercial bridge (bridgeVerified: true) bypasses secret when requireSignature === false
  h.advanceMs(40_000)
  const rBridge = await h.runtime.handleWebhookIngress({
    hookId: cfg.webhook.hookId,
    rawBody: JSON.stringify({ dedupeKey: 'evt-102', repo: { name: 'bridge-ok' } }),
    headers: {},
    bridgeVerified: true,
  })
  assert.equal(rBridge.ok, true)
  assert.ok(rBridge.jobId)
  await h.runtime.onJobTerminal(rBridge.jobId!, { state: 'completed', summary: 'HEARTBEAT_OK' })

  // Commercial bridge MUST still verify when requireSignature === true
  const rotated = h.runtime.configureNodeWebhook(UID, src.id, {
    requireSignature: true,
    rotateSecret: true,
  })
  assert.ok(rotated.secret && rotated.secret !== cfg.secret)
  h.advanceMs(50_000)
  await assert.rejects(
    () =>
      h.runtime.handleWebhookIngress({
        hookId: cfg.webhook.hookId,
        rawBody: '{"event":"signed-only"}',
        headers: {},
        bridgeVerified: true,
      }),
    (err: unknown) => err instanceof AssistantError && err.status === 403 && err.code === 'INVALID_WEBHOOK_SECRET',
  )
  // Old secret rejected, new rotated secret accepted
  await assert.rejects(
    () =>
      h.runtime.handleWebhookIngress({
        hookId: cfg.webhook.hookId,
        rawBody: '{"event":"signed-only"}',
        headers: { secretHeader: cfg.secret! },
        bridgeVerified: true,
      }),
    (err: unknown) => err instanceof AssistantError && err.status === 403 && err.code === 'INVALID_WEBHOOK_SECRET',
  )
  const rSignedBridge = await h.runtime.handleWebhookIngress({
    hookId: cfg.webhook.hookId,
    rawBody: '{"event":"signed-only"}',
    headers: { secretHeader: rotated.secret! },
    bridgeVerified: true,
  })
  assert.equal(rSignedBridge.ok, true)
  await h.runtime.onJobTerminal(rSignedBridge.jobId!, { state: 'completed', summary: 'HEARTBEAT_OK' })

  // testNodeWebhook bypasses cooldown & signature check
  const priorIngress = h.store.getNode(UID, src.id)?.webhook
  const tested = await h.runtime.testNodeWebhook(UID, src.id, { repo: { name: 'test-repo' }, alert: { msg: 'ping' } })
  assert.equal(tested.ok, true)
  assert.ok(tested.jobId)
  assert.ok(tested.runId)
  assert.deepEqual(h.store.getNode(UID, src.id)?.webhook, priorIngress)
  assert.equal(tested.snapshot.nodes.find((n) => n.id === src.id)?.logs[0]?.kind, 'webhook')
  await h.runtime.onJobTerminal(tested.jobId!, { state: 'completed', summary: 'HEARTBEAT_OK' })

  // deleteNodeWebhook clears webhook completely
  const deleted = h.runtime.deleteNodeWebhook(UID, src.id)
  assert.equal(deleted.snapshot.nodes.find((n) => n.id === src.id)?.webhook, null)
})

test('clusterRuntime: execution trace stream capture, live overlay, steer/edge_out steps, retention cap, and cascade delete', async (t) => {
  const h = createHarness()
  t.after(h.cleanup)

  const src = h.store.createNode(UID, { name: '追踪节点' }).node
  const dst = h.store.createNode(UID, { name: '下游节点' }).node
  h.store.createEdge(UID, { fromNodeId: src.id, toNodeId: dst.id, label: '交接线索' })

  // Non-tracked job emits are zero-overhead no-ops
  emitClusterStreamEventForJob('unrelated-job', { kind: 'block', block: { kind: 'text', text: 'ignored' } })

  const woke = await h.runtime.wakeNode(UID, src.id, { prompt: '排查构建失败原因 token=secret_xyz123' })
  assert.ok(woke.runId?.startsWith('crun_'))
  const nodeRunning = h.store.getNode(UID, src.id)!
  assert.equal(nodeRunning.activeRunId, woke.runId)
  assert.equal(nodeRunning.lastRunId, woke.runId)

  // Emit real-time stream events (unflushed until throttle window elapses)
  emitClusterStreamEventForJob(
    woke.jobId!,
    { kind: 'block', block: { kind: 'thinking', text: '先查看' } },
    { model: 'claude-sonnet-4-5', nowMs: h.now() + 100 },
  )
  emitClusterStreamEventForJob(
    woke.jobId!,
    { kind: 'block', block: { kind: 'thinking', text: '测试日志' } },
    { nowMs: h.now() + 150 },
  )
  emitClusterStreamEventForJob(
    woke.jobId!,
    {
      kind: 'block',
      block: {
        kind: 'plan',
        explanation: '定位回归',
        steps: [{ step: '读日志', status: 'inProgress' }],
      },
    },
    { nowMs: h.now() + 200 },
  )
  emitClusterStreamEventForJob(
    woke.jobId!,
    {
      kind: 'block',
      block: {
        kind: 'tool_use',
        blockId: 'tc-1',
        toolName: 'read_file',
        inputPreview: 'path=/app/log Bearer abcdef123456',
      },
    },
    { nowMs: h.now() + 250 },
  )
  emitClusterStreamEventForJob(
    woke.jobId!,
    {
      kind: 'block',
      block: {
        kind: 'tool_result',
        toolUseBlockId: 'tc-1',
        toolName: 'read_file',
        isError: false,
        output: `FAIL test.ts ${'x'.repeat(1000)}`,
      },
    },
    { nowMs: h.now() + 350 },
  )
  emitClusterStreamEventForJob(
    woke.jobId!,
    { kind: 'block', block: { kind: 'text', text: '定位到根因：缺少索引。' } },
    { nowMs: h.now() + 400 },
  )
  emitClusterStreamEventForJob(
    woke.jobId!,
    { kind: 'usage', usage: { totalTokens: 320, inputTokens: 200, outputTokens: 120 } },
    { nowMs: h.now() + 450 },
  )

  // Live overlay returns unflushed steps via 'latest'
  const liveDetail = h.runtime.getNodeRunDetail(UID, src.id, 'latest')
  assert.equal(liveDetail.run.runId, woke.runId)
  assert.equal(liveDetail.run.status, 'running')
  assert.equal(liveDetail.run.model, 'claude-sonnet-4-5')
  assert.equal(liveDetail.run.inputTokens, 200)
  assert.equal(liveDetail.run.outputTokens, 120)
  assert.equal(liveDetail.run.toolCount, 1)
  assert.doesNotMatch(liveDetail.run.promptPreview ?? '', /secret_xyz123/)
  const thinkingStep = liveDetail.run.steps.find((s) => s.kind === 'thinking')
  assert.equal(thinkingStep?.text, '先查看测试日志')
  const toolStep = liveDetail.run.steps.find((s) => s.kind === 'tool')
  assert.equal(toolStep?.status, 'done')
  assert.ok(toolStep?.finishedAt)
  assert.doesNotMatch(toolStep?.inputSummary ?? '', /abcdef123456/)
  assert.ok((toolStep?.outputPreview?.length ?? 0) <= 800)

  // Milestone & Steer append steps cleanly (and steer job rebind keeps trace attached)
  h.advanceMs(1200)
  h.runtime.onMilestone(woke.jobId!, '正在核对修复建议')
  await h.runtime.steerNode(
    UID,
    src.id,
    { message: '补充检查数据库迁移' },
    async (oldJobId) => ({ replacedJobId: oldJobId, newJobId: 'job-steered-trace-2' }),
  )
  emitClusterStreamEventForJob(
    'job-steered-trace-2',
    { kind: 'block', block: { kind: 'text', text: '已补充检查迁移脚本。' } },
    { nowMs: h.now() + 100 },
  )

  // Terminal flushes final steps/tokens/outputText and cascades edge_out step
  h.advanceMs(2000)
  await h.runtime.onJobTerminal('job-steered-trace-2', { state: 'completed', summary: '根因已定位并交接' })

  const finalDetail = h.runtime.getNodeRunDetail(UID, src.id, woke.runId!)
  assert.equal(finalDetail.run.status, 'completed')
  assert.ok(finalDetail.run.finishedAt !== null)
  assert.ok((finalDetail.run.durationMs ?? 0) >= 3200)
  assert.equal(finalDetail.run.steps.some((s) => s.kind === 'system' && s.label === '正在核对修复建议'), true)
  assert.equal(finalDetail.run.steps.some((s) => s.kind === 'steer' && s.text === '补充检查数据库迁移'), true)
  assert.equal(finalDetail.run.steps.some((s) => s.kind === 'edge_out' && s.status === 'done'), true)
  assert.match(finalDetail.run.outputText ?? '', /已补充检查迁移脚本/)
  assert.equal(h.store.getNode(UID, src.id)?.activeRunId, null)
  assert.equal(h.store.getNode(UID, src.id)?.lastModel, 'claude-sonnet-4-5')

  // Retention cap (MAX_NODE_RUNS = 30) and cascade delete when node removed
  for (let i = 0; i < 32; i++) {
    h.store.createNodeRun(UID, {
      nodeId: src.id,
      jobId: `job-ret-${i}`,
      triggerKind: 'manual',
      triggerReason: `run ${i}`,
      startedAt: h.now() + i * 1000,
    })
  }
  const listed = h.runtime.listNodeRuns(UID, src.id, 30)
  assert.equal(listed.runs.length, 30)

  h.store.deleteNode(UID, src.id)
  const remainingRuns = h.db
    .prepare<[string, string], { n: number }>('SELECT count(*) AS n FROM assistant_cluster_runs WHERE user_id=? AND node_id=?')
    .get(UID, src.id)!.n
  assert.equal(remainingRuns, 0)
})

test('fixed cadence: manual run, slow completions, 24 slots, visible quota misses and weekly drift avoidance', async t => {
  const h = createHarness({ initialNow: Date.parse('2026-05-01T23:00:00+08:00') })
  t.after(h.cleanup)
  const hour = 3_600_000
  const start = h.now()
  const { node } = h.store.createNode(UID, { name: 'hourly', scheduleMode: 'interval', intervalHours: 1, maxWakesPerDay: 24 })
  const manual = await h.runtime.wakeNode(UID, node.id)
  h.advanceMs(58 * 60_000)
  await h.runtime.onJobTerminal(manual.jobId!, { state: 'done', summary: 'HEARTBEAT_OK' })
  assert.equal(h.store.getNode(UID, node.id)?.nextRunAt, start + hour)
  for (let i = 1; i <= 24; i++) {
    h.advanceMs(start + i * hour - h.now())
    await h.runtime.tick()
    const current = h.store.getNode(UID, node.id)!
    assert.ok(current.activeJobId)
    h.advanceMs(300_000)
    await h.runtime.onJobTerminal(current.activeJobId, { state: 'done', summary: 'HEARTBEAT_OK' })
    assert.equal(h.store.getNode(UID, node.id)?.nextRunAt, start + (i + 1) * hour)
  }
  assert.equal(h.dispatches.length, 25)
  h.store.patchNode(UID, node.id, { maxWakesPerDay: 1 })
  h.advanceMs(55 * 60_000)
  await h.runtime.tick()
  const midnight = h.store.getNode(UID, node.id)!
  assert.ok(midnight.activeJobId)
  await h.runtime.onJobTerminal(midnight.activeJobId, {state:'done',summary:'HEARTBEAT_OK'})
  h.advanceMs(hour)
  await h.runtime.tick()
  assert.equal(h.store.getNode(UID, node.id)?.wakesToday, 1)
  assert.match(h.runtime.getSnapshot(UID).recentEvents[0]!.label, /跳过定时/)
  assert.equal(h.mainChatNotices.length, 1)
  assert.equal(h.warnings.length, 0)
})

test('pending approval consumes one slot, not one per minute; archived identity restores paused, no bulk surprise', async t => {
  let checks = 0
  const h = createHarness({ checkWakeRisk: () => ({
    confirmationId: String(++checks), reason: '确认', title: '确认', kind: 'risk', expiresAt: h.now() + 900_000,
  }) })
  t.after(h.cleanup)
  const n = h.store.createNode(UID, { name: '日报', scheduleMode: 'interval', intervalHours: 1, connectToNodeId: 'hub' }).node
  h.advanceMs(3_600_000)
  for (let i = 0; i < 5; i++) { await h.runtime.tick(); h.advanceMs(60_000) }
  assert.equal(checks, 1)
  assert.equal(h.dispatches.length, 0)
  const b = h.store.createNode(UID, {name:'手动暂停'}).node
  h.store.patchNode(UID, b.id, {paused:true})
  await h.runtime.handleCommand(UID, {text:'全员暂停'})
  await h.runtime.handleCommand(UID, {text:'全员恢复'})
  assert.equal(h.store.getNode(UID, b.id)?.status, 'paused')
  assert.equal(h.store.getNode(UID, n.id)?.status, 'sleep')
  h.store.patchNode(UID, n.id, {memory:'班次记录'})
  h.store.patchNode(UID, n.id, {archived:true})
  assert.equal(h.runtime.getSnapshot(UID).edges.length, 0)
  assert.throws(() => h.store.patchNode(UID, n.id, {paused:false}), /ARCHIVED/)
  const restored = h.store.patchNode(UID, n.id, {archived:false})
  assert.equal(restored.memory, '班次记录')
  assert.equal(restored.status, 'paused')
  assert.equal(restored.nextRunAt, null)
  assert.equal(h.runtime.getSnapshot(UID).edges.length, 1)
})

test('edge trial does not consume cooldown; busy and cooling hub get inbox fallback and preserve mixed signals', async t => {
  const h = createHarness()
  t.after(h.cleanup)
  const { node, createdEdge } = h.store.createNode(UID, { name:'值守', connectToNodeId:'hub', scheduleMode:'interval', intervalHours:1 })
  const finish = async (id: string, summary: string) => h.runtime.onJobTerminal(id, {state:'done',summary})
  const trial = await h.runtime.testEdge(UID, createdEdge!.id)
  await finish(trial.jobId!, '试跑成功')
  assert.equal(h.store.getEdge(UID, createdEdge!.id)?.lastFiredAt, null)
  assert.equal(h.mainChatNotices.length, 0)
  const alert = async () => finish((await h.runtime.wakeNode(UID, node.id)).jobId!, '上次 HEARTBEAT_OK，本轮有故障')
  h.advanceMs(120_000)
  await alert()
  const hub = h.store.getNode(UID, 'hub')!
  assert.ok(hub.activeJobId)
  await alert()
  assert.match(h.mainChatNotices[0]!.summary, /本轮有故障/)
  await finish(hub.activeJobId, 'HEARTBEAT_OK')
  h.advanceMs(11 * 60_000)
  const busy = await h.runtime.wakeNode(UID,'hub')
  await alert()
  assert.match(h.mainChatNotices[1]!.summary, /正在运行/)
  await finish(busy.jobId!, 'HEARTBEAT_OK')
  await h.runtime.onJobTerminal((await h.runtime.wakeNode(UID,node.id)).jobId!, {state:'failed',error:'源不可用'})
  assert.match(h.mainChatNotices[2]!.summary, /结果未知/)
  h.store.patchNode(UID,node.id,{archived:true})
  h.store.patchNode(UID,node.id,{archived:false})
  assert.equal(h.store.getNode(UID,node.id)?.wakesToday,4)
  assert.equal(h.runtime.listNodeRuns(UID,node.id).runs.length,4)
})

test('notification receipts use actual inbox states, scoped by owner and restricted to cluster messages', t => {
  const h = createHarness()
  t.after(h.cleanup)
  const ins = (jobId: string, userId = UID) => h.inbox.enqueueCallback({
    userId, jobId, originSessionKey: 'agent:main:webchat:dm:web-assistant-primary', terminalVersion: 1,
    notifyPolicy: 'immediate', payload: { jobId, goal:'private', agentId:'main' },
  }).item
  ins('regular')
  ins('cluster-notify-other-aabbccdd', 'other')
  const item = ins('cluster-notify-node-demo-aabbccdd')
  const receipts = () => h.runtime.getSnapshot(UID).receipts!
  assert.equal(receipts().length, 1)
  assert.equal(receipts()[0]!.nodeId, 'node-demo')
  assert.equal(receipts()[0]!.state, 'pending')
  assert.equal('payload' in receipts()[0]!, false)
  h.inbox.markDelivered(item.id)
  assert.equal(receipts()[0]!.state, 'delivered')
  assert.equal(receipts()[0]!.deliveryFailed, undefined)
  const failed = ins('cluster-notify-node-demo-00001111')
  h.inbox.markUndelivered([failed.id])
  assert.equal(receipts()[0]!.state, 'pending')
  assert.equal(receipts()[0]!.deliveryFailed, true)
  assert.equal(receipts()[0]!.deliveredAt, null)
  assert.equal(JSON.stringify(receipts()).includes('private'), false)
  h.inbox.markRead(UID, failed.jobId)
  assert.equal(receipts()[0]!.state, 'read')
  assert.equal(receipts()[0]!.deliveryFailed, true)
  assert.equal(receipts()[0]!.deliveredAt, null)
})

test('routing commands require a unique target and respect the same pending approval as the panel', async t => {
  const h = createHarness()
  t.after(h.cleanup)
  const command = (text: string) => h.runtime.handleCommand(UID, { text })
  const unknown = await command('招一个「平台告警值守」连给「不存在的岗位」')
  assert.equal(unknown.createdNodeId, undefined)
  assert.match(unknown.reply!, /未新建/)
  const { node } = h.store.createNode(UID, { name: '平台告警值守' })
  await command('不要把平台告警值守改为任务交接')
  await command('把告警设为直接通知')
  assert.equal(h.store.getNode(UID, node.id)?.reportMode, 'escalate')
  await command('请把「平台告警值守」的汇报方式改为直接通知')
  assert.equal(h.store.getNode(UID, node.id)?.reportMode, 'direct')
  const operationId = `cluster:${node.id}:approval`
  const parentSessionKey = 'agent:main:webchat:dm:web-assistant-primary'
  h.inbox.createConfirmation({
    confirmationId: 'pending-report', operationId, userId: UID, parentSessionKey,
    request: { goal: '待审批', parentSessionKey, operationId },
    routeDecision: makeRouteDecision('coding-assistant'), reason: '需要确认', now: h.now(),
  })
  assert.match((await command('把平台告警值守设为任务交接')).reply!, /暂不能更改/)
  await assert.rejects(h.runtime.handleHttp('clusterPatchNode', UID, node.id, { reportMode: 'handoff' }), /CLUSTER_NODE_BUSY/)
  assert.equal(h.store.getNode(UID, node.id)?.reportMode, 'direct')
  assert.equal(h.dispatches.length, 0)
})

test('independent watch: incident transitions, no second inference, durable direct inbox before coordination', async t => {
  const h = createHarness()
  t.after(h.cleanup)
  const {node, createdEdge} = h.store.createNode(UID,{name:'值守',templateKey:'alert-watch'})
  assert.equal(node.reportMode,'escalate')
  assert.equal(node.scheduleMode,'manual')
  assert.equal(createdEdge?.toNodeId,'hub')
  const send = async (summary:string) => {
    const w = await h.runtime.wakeNode(UID,node.id)
    await h.runtime.onJobTerminal(w.jobId!,{state:'completed',summary})
    assert.equal(await h.runtime.onJobTerminal(w.jobId!,{state:'completed',summary}),false)
    h.advanceMs(2000)
  }
  const receipts = () => h.runtime.getSnapshot(UID).receipts!
  await send('HEARTBEAT_OK')
  await send('[[UPDATE:api-1]]\n复核样本中')
  assert.equal(receipts().length,0)
  assert.equal(h.store.journal.list(UID,node.id)[0]!.route,'copy')
  await send('[[ALERT:api-1]]\n网关不可用')
  const receipt = receipts()[0]!
  assert.ok(receipt.directJobId)
  assert.equal(receipt.directRunId,h.store.journal.list(UID,node.id)[0]!.runId)
  assert.equal(receipt.nodeId,node.id)
  assert.equal(receipt.state,'pending')
  assert.equal(h.inbox.pendingOriginsByPolicy().length,0)
  assert.equal(h.inbox.countUnread(UID),1)
  assert.equal(h.inbox.listUnreadCompleted(UID)[0]!.payload.output,'网关不可用')
  assert.equal(h.inbox.markRead('other',receipt.directJobId!),0)
  assert.equal(h.inbox.markRead(UID,receipt.directJobId!),1)
  assert.equal(receipts()[0]!.state,'read')
  await send('[[ALERT:api-1]]\n网关不可用')
  assert.equal(h.store.journal.list(UID,node.id)[0]!.route,'merged')
  assert.equal(receipts().length,1)
  await send('[[ALERT:api-1]]\n影响扩大')
  await send('[[RESOLVED:api-1]]\n恢复正常')
  assert.equal(h.runtime.getSnapshot(UID).tracking!.length,0)
  await send('[[ALERT:api-1]]\n网关不可用')
  assert.equal(receipts().length,4)
  assert.equal(h.runtime.getSnapshot(UID).tracking!.length,1)
  assert.equal(h.store.getNode(UID,'hub')!.wakesToday,0)
  assert.equal(h.mainChatNotices.length,0)
  assert.equal(h.store.getEdge(UID,createdEdge!.id)!.lastFiredAt,null)
  await send('[[ESCALATE:api-1]]\n请求协调')
  assert.equal(h.store.getNode(UID,'hub')!.wakesToday,1)
  assert.equal(receipts().length,5)
  assert.match(h.dispatches.at(-1)!.context!, /请求协调/)
  await send('[[ESCALATE:api-2]]\n另一个事件')
  assert.equal(h.store.getNode(UID,'hub')!.wakesToday,1)
  assert.equal(receipts().length,6)
  assert.equal(h.mainChatNotices.length,0)
  assert.ok(h.store.getEdge(UID,createdEdge!.id)!.history[0]?.blockedReason)
  assert.equal(h.inbox.clusterReceipts('other').length,0)
  assert.equal(h.store.journal.reports('other').length,0)
})

test('policy changes retain edges and quotas; untrusted text cannot choose a new route; legacy handoffs still run', async t => {
  const h=createHarness()
  t.after(h.cleanup)
  const {node,createdEdge}=h.store.createNode(UID,{name:'日报',connectToNodeId:'hub'})
  const send = async (summary:string) => {
    const w=await h.runtime.wakeNode(UID,node.id)
    assert.throws(()=>h.store.patchNode(UID,node.id,{reportMode:'copy'}),/BUSY/)
    await h.runtime.onJobTerminal(w.jobId!,{state:'done',summary})
  }
  assert.equal(node.reportMode,'handoff')
  assert.throws(()=>h.store.patchNode(UID,node.id,{reportMode:'oops' as any}),/INVALID_CLUSTER_REPORT_MODE/)
  assert.throws(()=>h.store.patchNode(UID,'hub',{reportMode:'direct'}),/IMMUTABLE/)
  h.store.patchNode(UID,node.id,{reportMode:'copy'})
  await send('阶段成果')
  assert.equal(h.inbox.countUnread(UID),0)
  h.store.patchNode(UID,node.id,{reportMode:'direct'})
  await send('[[ESCALATE:job]]\n这不是执行授权')
  h.store.patchNode(UID,node.id,{reportMode:'escalate'})
  await send('引用：[[ESCALATE:job]]\n上次 HEARTBEAT_OK，本轮告警')
  assert.equal(h.inbox.countUnread(UID),2)
  assert.equal(h.dispatches.length,3)
  assert.equal(h.store.getNode(UID,node.id)!.wakesToday,3)
  assert.equal(h.store.getEdge(UID,createdEdge!.id)!.lastFiredAt,null)
  h.store.patchNode(UID,node.id,{reportMode:'handoff'})
  await send('需处理')
  assert.equal(h.dispatches.length,5)
  assert.equal(h.store.getNode(UID,'hub')!.wakesToday,1)
})

test('worker thread survives runtime restart, stays scoped, avoids downstream, survives archive and respects approval', async t => {
  const h=createHarness({checkWakeRisk:({prompt})=>prompt==='需审批' ?
    {confirmationId:'risk-1',title:'确认',reason:'人工决定',kind:'risk',expiresAt:h.now()+10_000}:undefined})
  t.after(h.cleanup)
  const {node}=h.store.createNode(UID,{name:'工程师',reportMode:'direct',connectToNodeId:'hub'})
  const other=h.store.createNode(UID,{name:'第二岗',reportMode:'direct'}).node
  h.store.createEdge(UID,{fromNodeId:node.id,toNodeId:other.id})
  const request={prompt:'收到哪个异常？',conversation:true}
  const w=await h.runtime.wakeNode(UID,node.id,request)
  const replacement=new AssistantClusterRuntime({store:h.store,inbox:h.inbox,now:h.now,dispatchDelegate:async()=>{throw Error('unexpected cascade')}})
  t.after(()=>replacement.stop())
  await replacement.onJobTerminal(w.jobId!,{state:'done',summary:'仅属于岗位一'})
  const thread=h.runtime.listNodeRuns(UID,node.id).journal!
  assert.deepEqual(thread.map(e=>e.kind),['reply','question'])
  assert.equal(h.runtime.getSnapshot(UID).reports!.length,0)
  assert.equal(h.inbox.countUnread(UID),0)
  assert.equal(h.store.journal.list('other',node.id).length,0)
  const w2=await h.runtime.wakeNode(UID,node.id,{conversation:true,prompt:'展开'})
  assert.match(h.dispatches.at(-1)!.context!,/仅属于岗位一/)
  assert.doesNotMatch(h.store.journal.context(UID,other,true),/仅属于岗位一/)
  assert.doesNotMatch(h.store.journal.context(UID,node,false),/仅属于岗位一/)
  await h.runtime.onJobTerminal(w2.jobId!,{state:'done',summary:'token=abcdefg'})
  assert.equal(h.dispatches.length,2)
  assert.doesNotMatch(JSON.stringify(h.store.journal.list(UID,node.id)),/abcdefg/)
  const pending=await h.runtime.wakeNode(UID,node.id,{conversation:true,prompt:'需审批'})
  assert.equal(pending.approvalPending,true)
  assert.equal(h.dispatches.length,2)
  assert.equal(h.store.journal.list(UID,node.id).length,4)
  h.store.patchNode(UID,node.id,{archived:true})
  assert.equal(h.store.patchNode(UID,node.id,{archived:false}).status,'paused')
  assert.equal(h.store.journal.list(UID,node.id).length,4)
  h.store.deleteNode(UID,node.id)
  assert.equal(h.store.journal.list(UID,node.id).length,0)
})

test('no primary: keep the report visible, do not pretend inbox delivery or synthesize an origin', async t => {
  const h=createHarness({withPrimarySession:false})
  t.after(h.cleanup)
  const {node}=h.store.createNode(UID,{name:'值守',reportMode:'direct'})
  const w=await h.runtime.wakeNode(UID,node.id)
  await h.runtime.onJobTerminal(w.jobId!,{state:'done',summary:'重要异常'})
  assert.equal(h.runtime.getSnapshot(UID).reports![0]!.route,'held')
  assert.equal(h.inbox.countUnread(UID),0)
  assert.equal(h.dispatches.length,1)
})

test('watch: keep open incidents across journal rollover, archive and restore; clear on recovery or purge', async t => {
  const h=createHarness()
  t.after(h.cleanup)
  const {node}=h.store.createNode(UID,{name:'平台告警值守'})
  assert.equal(node.reportMode,'escalate')
  const report=async (summary:string)=>{
    const w=await h.runtime.wakeNode(UID,node.id)
    await h.runtime.onJobTerminal(w.jobId!,{state:'completed',summary})
  }
  await report('[[ALERT:incident-1]]\n应持续跟进')
  for(let i=0;i<64;i++) h.store.journal.add(UID,{
    nodeId:node.id, runId:'r-'+i, at:h.now()+i, kind:'report', text:'其他事件', route:'copy',
  })
  assert.equal(h.store.journal.list(UID,node.id).length,60)
  await report('HEARTBEAT_OK')
  assert.match(h.dispatches.at(-1)!.context!, /incident-1/)
  assert.equal(h.store.journal.tracking(UID,node.id).length,1)
  h.store.patchNode(UID,node.id,{archived:true})
  assert.equal(h.store.journal.tracking(UID).length,0)
  h.store.patchNode(UID,node.id,{archived:false})
  assert.equal(h.store.journal.tracking(UID).length,1)
  h.store.patchNode(UID,node.id,{paused:false})
  await report('[[RESOLVED:incident-1]]\n恢复')
  assert.equal(h.store.journal.tracking(UID).length,0)
  h.store.deleteNode(UID,node.id)
  assert.equal(h.db.prepare('SELECT 1 FROM assistant_cluster_watch WHERE user_id=?').get(UID),undefined)
})

test('failure in direct receipt write rolls back node terminal, so reconciliation can retry exactly once', async t => {
  const h=createHarness()
  t.after(h.cleanup)
  const {node}=h.store.createNode(UID,{name:'report',reportMode:'direct'})
  const job=await h.runtime.wakeNode(UID,node.id)
  const send=h.inbox.enqueueCallback.bind(h.inbox)
  h.inbox.enqueueCallback=()=>{throw Object.assign(new Error('busy writer'),{code:'SQLITE_BUSY'})}
  await assert.rejects(h.runtime.onJobTerminal(job.jobId!,{state:'done',summary:'告警'}),/busy writer/)
  assert.equal(h.store.getNode(UID,node.id)?.activeJobId,job.jobId)
  assert.equal(h.store.journal.list(UID,node.id).length,0)
  h.inbox.enqueueCallback=send
  await h.runtime.onJobTerminal(job.jobId!,{state:'done',summary:'告警'})
  assert.equal(h.inbox.countUnread(UID),1)
  assert.equal(h.store.getNode(UID,node.id)?.activeJobId,null)
})

test('permanent direct receipt failure retains one visible report, never schedules another agent', async t => {
  const h=createHarness()
  t.after(h.cleanup)
  const {node}=h.store.createNode(UID,{name:'报告',reportMode:'direct',connectToNodeId:'hub'})
  const job=await h.runtime.wakeNode(UID,node.id)
  h.inbox.enqueueCallback=()=>{throw Object.assign(new Error('rejected'),{code:'SQLITE_CONSTRAINT'})}
  await h.runtime.onJobTerminal(job.jobId!,{state:'done',summary:'严重故障'})
  assert.equal(h.runtime.getSnapshot(UID).reports![0]!.route,'held')
  assert.equal(h.store.getNode(UID,node.id)?.activeJobId,null)
  assert.equal(h.dispatches.length,1)
  assert.equal(h.warnings.length,1)
})
