import { DELEGATE_CONTEXT_HEADER, issueDelegateContextToken } from '../../delegateContext.js'
import { enableAssistantOrchestratorSession, disableAssistantOrchestratorSession } from '../orchestratorGuard.js'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test, type TestContext } from 'node:test'
import { CLUSTER_HUB_NODE_ID, CLUSTER_WEBHOOK_ID_PREFIX } from '@openclaude/protocol'
import {
  matchBridgeApiAllowlist,
  matchCommercialContainerApiProxy,
} from '../../bridgeApiAllowlist.js'
import { assistantDelegation } from '../../delegateAssistantBridge.js'
import { RateLimiter } from '../../rateLimit.js'
import { ASSISTANT_ROUTES, type AssistantRoutesIo } from '../../routes/assistant.js'
import { PRE_AUTH_ROUTES, type PreAuthRoutesIo } from '../../routes/preAuth.js'
import { dispatchRoutes } from '../../routes/routeTable.js'
import { webhookMacHex } from '../../transportIntegrity.js'
import { executeAssistantAction } from '../actions.js'
import { AssistantCallbackInbox } from '../callbackInbox.js'
import { AssistantClusterRuntime } from '../clusterRuntime.js'
import { emitClusterStreamEventForJob } from '../clusterTrace.js'
import { DecisionRouter } from '../decisionRouter.js'
import { AssistantOperations } from '../operations.js'
import { snapshotPeekProjection } from './bootPeekProjection.js'

interface ClusterFixtureOptions {
  withCluster?: boolean
  webhookRequests?: number
  withSteer?: boolean
  withRiskGate?: boolean
}

async function createClusterFixture(t: TestContext, opts: ClusterFixtureOptions = {}) {
  const inbox = new AssistantCallbackInbox(':memory:')
  const dispatched: Array<{
    goal: string
    targetAgentId?: string
    model?: string
    modelExplicit?: boolean
    operationId: string
  }> = []
  const steered: Array<{ jobId: string; message: string }> = []
  const pushes: Array<{ userId: string; jobId?: string }> = []
  let seq = 0

  const cluster =
    opts.withCluster === false
      ? undefined
      : new AssistantClusterRuntime({
          store: inbox.cluster,
          inbox,
          resolveModelForTier: tier => `mock-model-${tier}`,
          dispatchDelegate: async input => {
            seq++
            dispatched.push({
              goal: input.goal,
              targetAgentId: input.targetAgentId,
              model: input.model,
              modelExplicit: input.modelExplicit,
              operationId: input.operationId,
            })
            return { jobId: `dlgjob-cluster-${seq}`, sessionKey: `agent:main:webchat:dm:c-${seq}` }
          },
          ...(opts.withRiskGate
            ? {
                checkWakeRisk: async input => {
                  if (!input.prompt.includes('永久删除')) return undefined
                  const decision = await new DecisionRouter().route({
                    goal: input.prompt,
                    parentSessionKey: 'agent:main:webchat:dm:assistant-primary-1',
                  })
                  const created = inbox.createConfirmation({
                    operationId: `cluster:${input.node.id}:risk-${seq + 1}`,
                    userId: input.userId,
                    parentSessionKey: 'agent:main:webchat:dm:assistant-primary-1',
                    request: {
                      goal: input.prompt,
                      parentSessionKey: 'agent:main:webchat:dm:assistant-primary-1',
                      targetAgentId: input.node.targetAgentId,
                    },
                    routeDecision: { ...decision, riskAlert: true },
                    confirmationKind: 'risk',
                    reason: '检测到不可逆删除操作，需拍板确认。',
                  })
                  return {
                    confirmationId: created.confirmationId,
                    title: input.prompt.slice(0, 40),
                    reason: created.reason,
                    kind: 'risk' as const,
                    expiresAt: created.expiresAt,
                  }
                },
              }
            : {}),
          emitPush: (userId, jobId) => {
            pushes.push({ userId, jobId })
          },
        })

  const io: AssistantRoutesIo = {
    executeAction: executeAssistantAction,
    readCaller: assistantDelegation.readCaller,
    snapshotPeekProjection,
    getUserId: () => 'u-cluster',
    inbox,
    operations: new AssistantOperations(inbox),
    cluster,
    warn() {},
    async readBody(req) {
      let body = ''
      for await (const chunk of req) body += chunk
      return body
    },
    sendJson(res, status, data) {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(data))
    },
    router: {
      async route(input) {
        return new DecisionRouter().route(input)
      },
    },
    async delegate(_req, input) {
      return { jobId: 'dlgjob-direct', agentId: input.targetAgentId, status: 'running' }
    },
    async list() {
      return []
    },
    async owner() {
      return { sessionId: 'assistant-primary-1', agentId: 'main' }
    },
    async peek() {
      return []
    },
    async create() {},
    async archive() {},
    async send() {
      return { jobId: 'msg-1', agentId: 'main', status: 'queued' }
    },
    async workers() {
      return { items: [] }
    },
    async cancel(_u, jobId) {
      return { ok: true, cancelled: true, jobId }
    },
    ...(opts.withSteer
      ? {
          async inspectWorker(_userId, jobId) {
            return {
              jobId,
              agentId: 'research-assistant',
              state: 'running',
              terminal: false,
              parentSessionKey: 'agent:main:webchat:dm:assistant-primary-1',
              childSessionKey: 'agent:research-assistant:webchat:dm:child-1',
            }
          },
          async tryNativeSteer(_userId, worker, message) {
            steered.push({ jobId: worker.jobId, message })
            return { ok: true, status: 'running', message: 'steered' }
          },
        }
      : {}),
  }

  const rateLimiter = new RateLimiter({ maxRequests: opts.webhookRequests ?? 50, windowMs: 60_000 })
  const preAuthIo = {
    rateLimiter,
    checkBridgeBypass: (req: { headers: Record<string, unknown> }) => req.headers['x-test-bridge'] === '1',
    handleClusterWebhookIngress: cluster ? (input: any) => cluster.handleWebhookIngress(input) : undefined,
    async readBody(req: any, maxBytes = 256 * 1024) {
      const chunks: Buffer[] = []
      let total = 0
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        total += buf.length
        if (total > maxBytes) throw new Error('body too large')
        chunks.push(buf)
      }
      return Buffer.concat(chunks, total).toString('utf8')
    },
    sendJson(res: any, status: number, data: unknown) {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(data))
    },
    sendInternalError(res: any) {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: 'internal' }))
    },
  } as unknown as PreAuthRoutesIo

  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://localhost')
    if (
      url.pathname.startsWith('/api/assistant/cluster/webhooks/') &&
      dispatchRoutes(PRE_AUTH_ROUTES, preAuthIo, req, res, url)
    ) {
      return
    }
    if (
      !matchBridgeApiAllowlist(url.pathname, req.method!)?.proxyFromCommercial ||
      !dispatchRoutes(ASSISTANT_ROUTES, io, req, res, url)
    ) {
      res.writeHead(404).end('{}')
    }
  })

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    cluster?.stop()
    server.close()
    inbox.close()
  })

  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const port = addr.port

  async function call(
    path: string,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    body?: unknown,
    headers: Record<string, string> = {},
  ) {
    const response = await fetch(`http://127.0.0.1:${port}/api/assistant/${path}`, {
      method,
      headers: {
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: typeof body === 'string' ? body : body !== undefined ? JSON.stringify(body) : undefined,
    })
    return { status: response.status, body: (await response.json()) as Record<string, any> }
  }

  return { call, dispatched, steered, pushes, inbox, cluster }
}

test('cluster HTTP routes support full GET/POST/PATCH/DELETE lifecycle and native steer', async t => {
  const f = await createClusterFixture(t, { withSteer: true })

  // GET /api/assistant/cluster
  const initial = await f.call('cluster', 'GET')
  assert.equal(initial.status, 200)
  assert.equal(initial.body.ok, true)
  assert.equal(initial.body.nodes.length, 1)
  assert.equal(initial.body.nodes[0].id, CLUSTER_HUB_NODE_ID)

  // POST /api/assistant/cluster/seed
  const seeded = await f.call('cluster/seed', 'POST', {})
  assert.equal(seeded.status, 200)
  assert.equal(seeded.body.ok, true)
  assert.ok(seeded.body.snapshot.nodes.length >= 2)

  // POST /api/assistant/cluster/nodes
  const created = await f.call('cluster/nodes', 'POST', {
    name: '自定义哨兵',
    role: '测试巡检',
    icon: 'radar',
    modelTier: 'fast',
    duty: '定期检查并汇报异常',
  })
  assert.equal(created.status, 200)
  assert.equal(created.body.ok, true)
  const nodeId = created.body.createdNodeId as string
  assert.ok(nodeId)

  // PATCH /api/assistant/cluster/nodes/:id
  const patched = await f.call(`cluster/nodes/${nodeId}`, 'PATCH', {
    x: 420,
    y: 260,
    name: '自定义哨兵-改',
  })
  assert.equal(patched.status, 200)
  const patchedNode = patched.body.snapshot.nodes.find((n: any) => n.id === nodeId)
  assert.equal(patchedNode.name, '自定义哨兵-改')
  assert.equal(patchedNode.x, 420)
  assert.equal(patchedNode.y, 260)

  // POST /api/assistant/cluster/edges
  const createdEdge = await f.call('cluster/edges', 'POST', {
    fromNodeId: nodeId,
    toNodeId: CLUSTER_HUB_NODE_ID,
    label: '异常汇报',
  })
  assert.equal(createdEdge.status, 200)
  const edgeId = createdEdge.body.createdEdgeId as string
  assert.ok(edgeId)

  // PATCH /api/assistant/cluster/edges/:id
  const patchedEdge = await f.call(`cluster/edges/${edgeId}`, 'PATCH', {
    label: '严重异常告警',
    trigger: 'always',
    cooldownMinutes: 15,
    maxHops: 3,
  })
  assert.equal(patchedEdge.status, 200)
  const updatedEdge = patchedEdge.body.snapshot.edges.find((e: any) => e.id === edgeId)
  assert.equal(updatedEdge.label, '严重异常告警')
  assert.equal(updatedEdge.trigger, 'always')
  assert.equal(updatedEdge.cooldownMinutes, 15)
  assert.equal(updatedEdge.maxHops, 3)

  // POST /api/assistant/cluster/relayout
  const relaid = await f.call('cluster/relayout', 'POST', {})
  assert.equal(relaid.status, 200)
  assert.equal(relaid.body.ok, true)
  assert.ok(Array.isArray(relaid.body.snapshot.nodes))
  assert.ok(relaid.body.snapshot.nodes.length >= 2)

  // POST /api/assistant/cluster/nodes/:id/wake
  const woken = await f.call(`cluster/nodes/${nodeId}/wake`, 'POST', {
    prompt: '立即巡检一次',
  })
  assert.equal(woken.status, 200)
  assert.equal(woken.body.jobId, 'dlgjob-cluster-1')
  assert.equal(f.dispatched.length, 1)

  // POST /api/assistant/cluster/nodes/:id/steer (forwards live steer to active job)
  const steerRes = await f.call(`cluster/nodes/${nodeId}/steer`, 'POST', {
    message: '重点关注高优先级回归',
  })
  assert.equal(steerRes.status, 200)
  assert.deepEqual(f.steered, [
    { jobId: 'dlgjob-cluster-1', message: '重点关注高优先级回归' },
  ])

  // POST /api/assistant/cluster/edges/:id/test
  const tested = await f.call(`cluster/edges/${edgeId}/test`, 'POST', {})
  assert.equal(tested.status, 200)
  assert.equal(tested.body.ok, true)

  // POST /api/assistant/cluster/command
  const cmd = await f.call('cluster/command', 'POST', { text: '全员休眠' })
  assert.equal(cmd.status, 200)
  assert.equal(cmd.body.ok, true)
  assert.equal(typeof cmd.body.reply, 'string')

  // DELETE /api/assistant/cluster/edges/:id
  const delEdge = await f.call(`cluster/edges/${edgeId}`, 'DELETE')
  assert.equal(delEdge.status, 200)
  assert.equal(delEdge.body.snapshot.edges.some((e: any) => e.id === edgeId), false)

  // A paused in-flight job still owns the node until it settles.
  const busyDelete = await f.call(`cluster/nodes/${nodeId}`, 'DELETE')
  assert.equal(busyDelete.status, 409)
  await f.cluster!.onJobTerminal(woken.body.jobId, { state: 'completed', summary: 'HEARTBEAT_OK' })
  const archived = await f.call(`cluster/nodes/${nodeId}`, 'PATCH', { archived: true })
  assert.equal(archived.body.snapshot.archivedNodes[0].id, nodeId)
  const restored = await f.call(`cluster/nodes/${nodeId}`, 'PATCH', { archived: false })
  assert.equal(restored.body.snapshot.nodes.find((n: any) => n.id === nodeId).status, 'paused')
  // DELETE /api/assistant/cluster/nodes/:id
  const stalePurge = await f.call(`cluster/nodes/${nodeId}?purgeArchived=1`, 'DELETE')
  assert.equal(stalePurge.status, 409)
  const delNode = await f.call(`cluster/nodes/${nodeId}`, 'DELETE')
  assert.equal(delNode.status, 200)
  assert.equal(delNode.body.snapshot.nodes.some((n: any) => n.id === nodeId), false)
  const duplicate = await f.call(`cluster/nodes/${nodeId}`, 'DELETE')
  assert.equal(duplicate.body.snapshot.archivedNodes[0].id, nodeId)
  const purge = await f.call(`cluster/nodes/${nodeId}?purgeArchived=1`, 'DELETE')
  assert.equal(purge.status, 200)
  assert.equal(purge.body.snapshot.archivedNodes.length, 0)
})

test('cluster HTTP routes map 400, 403, 404 and 503 errors accurately', async t => {
  // 503 when cluster runtime is unavailable
  const unavailable = await createClusterFixture(t, { withCluster: false })
  const res503 = await unavailable.call('cluster', 'GET')
  assert.equal(res503.status, 503)
  assert.equal(res503.body.code, 'CLUSTER_UNAVAILABLE')

  const f = await createClusterFixture(t)

  // 400 on invalid JSON
  const badJson = await f.call('cluster/nodes', 'POST', '{bad-json')
  assert.equal(badJson.status, 400)
  assert.equal(badJson.body.code, 'INVALID_JSON')

  // 400 on deleting hub
  const delHub = await f.call(`cluster/nodes/${CLUSTER_HUB_NODE_ID}`, 'DELETE')
  assert.equal(delHub.status, 400)
  assert.equal(delHub.body.code, 'CLUSTER_HUB_IMMUTABLE')

  // 404 on unknown node & edge
  const missingNode = await f.call('cluster/nodes/no-such-node', 'PATCH', { name: 'x' })
  assert.equal(missingNode.status, 404)
  assert.equal(missingNode.body.code, 'CLUSTER_NODE_NOT_FOUND')

  const missingEdge = await f.call('cluster/edges/no-such-edge', 'DELETE')
  assert.equal(missingEdge.status, 404)
  assert.equal(missingEdge.body.code, 'CLUSTER_EDGE_NOT_FOUND')

  const missingPatchEdge = await f.call('cluster/edges/no-such-edge', 'PATCH', { label: 'x' })
  assert.equal(missingPatchEdge.status, 404)
  assert.equal(missingPatchEdge.body.code, 'CLUSTER_EDGE_NOT_FOUND')

  // 403 on multi-hop delegation depth
  const depthErr = await f.call('cluster', 'GET', undefined, { 'x-delegation-depth': '1' })
  assert.equal(depthErr.status, 403)
  assert.equal(depthErr.body.code, 'ASSISTANT_ORCHESTRATOR_SINGLE_HOP_ONLY')
})

test('cluster high-risk wake creates confirmation and resolve routes back to cluster runtime', async t => {
  const f = await createClusterFixture(t, { withRiskGate: true })
  const created = await f.call('cluster/nodes', 'POST', {
    name: '高危守门员',
    role: '风险审批测试',
    icon: 'shield',
    modelTier: 'fast',
    duty: '按指令执行巡检',
  })
  assert.equal(created.status, 200)
  const nodeId = created.body.createdNodeId as string

  const riskyWake = await f.call(`cluster/nodes/${nodeId}/wake`, 'POST', {
    prompt: '请永久删除所有归档日志',
  })
  assert.equal(riskyWake.status, 200)
  assert.equal(riskyWake.body.approvalPending, true)
  const confirmId = riskyWake.body.confirmationId as string
  assert.ok(confirmId)
  assert.equal(f.dispatched.length, 0)

  const approved = await f.call(`confirmations/${confirmId}/resolve`, 'POST', { action: 'confirm' })
  assert.equal(approved.status, 200)
  assert.equal(approved.body.ok, true)
  assert.equal(approved.body.dispatch.jobId, 'dlgjob-cluster-1')
  assert.equal(f.dispatched.length, 1)

  const snapshot = await f.call('cluster', 'GET')
  const target = snapshot.body.nodes.find((n: any) => n.id === nodeId)
  assert.equal(target.activeJobId, 'dlgjob-cluster-1')

  // Trigger another high-risk wake on hub and reject it
  const hubRisk = await f.call(`cluster/nodes/${CLUSTER_HUB_NODE_ID}/wake`, 'POST', {
    prompt: '请永久删除主目录临时文件',
  })
  assert.equal(hubRisk.status, 200)
  assert.equal(hubRisk.body.approvalPending, true)
  const rejectId = hubRisk.body.confirmationId as string
  const rejected = await f.call(`confirmations/${rejectId}/resolve`, 'POST', { action: 'cancel' })
  assert.equal(rejected.status, 200)
  assert.equal(rejected.body.action, 'cancel')
})

test('cluster webhook rate limiting precedes handler availability and body parsing', async t => {
  const f = await createClusterFixture(t, { withCluster: false, webhookRequests: 1 })
  const path = 'cluster/webhooks/cwh_unavailable'
  const body = 'x'.repeat(64 * 1024 + 1)
  const unavailable = await f.call(path, 'POST', body)
  assert.equal(unavailable.status, 503)
  assert.equal(unavailable.body.code, 'CLUSTER_UNAVAILABLE')
  const limited = await f.call(path, 'POST', body)
  assert.equal(limited.status, 429)
  assert.equal(limited.body.code, 'RATE_LIMITED')
})

test('cluster HTTP routes support model override, webhook CRUD/test/preAuth ingress, and execution runs API', async t => {
  const f = await createClusterFixture(t)

  // Create node with explicit model
  const created = await f.call('cluster/nodes', 'POST', {
    name: '接口巡检员',
    modelTier: 'fast',
    model: 'claude-opus-4-6',
  })
  assert.equal(created.status, 200)
  const nodeId = created.body.createdNodeId as string
  assert.equal(created.body.snapshot.nodes.find((n: any) => n.id === nodeId).model, 'claude-opus-4-6')

  // Invalid model returns 400
  const badModel = await f.call(`cluster/nodes/${nodeId}`, 'PATCH', { model: 'bad model with spaces' })
  assert.equal(badModel.status, 400)
  assert.equal(badModel.body.code, 'INVALID_NODE_MODEL')

  // Configure webhook -> returns one-time secret
  const whCfg = await f.call(`cluster/nodes/${nodeId}/webhook`, 'POST', {
    enabled: true,
    requireSignature: false,
    promptTemplate: '收到部署事件 {{env}}',
    cooldownSeconds: 0,
  })
  assert.equal(whCfg.status, 200)
  assert.equal(whCfg.body.ok, true)
  const hookId = whCfg.body.webhook.hookId as string
  const secret = whCfg.body.secret as string
  assert.ok(hookId.startsWith(CLUSTER_WEBHOOK_ID_PREFIX))
  assert.ok(secret.startsWith('whsec_'))

  // Pre-auth inbound webhook: missing secret without bridge -> 403
  const unauthIngress = await f.call(`cluster/webhooks/${hookId}`, 'POST', { env: 'prod' })
  assert.equal(unauthIngress.status, 403)
  assert.equal(unauthIngress.body.code, 'INVALID_WEBHOOK_SECRET')

  // Pre-auth inbound webhook: body > 64KiB -> 413
  const bigIngress = await f.call(`cluster/webhooks/${hookId}`, 'POST', 'x'.repeat(64 * 1024 + 1), {
    'x-webhook-secret': secret,
  })
  assert.equal(bigIngress.status, 413)
  assert.equal(bigIngress.body.code, 'PAYLOAD_TOO_LARGE')

  // Pre-auth inbound webhook: valid HMAC signature -> 200 + creates run
  const rawBody = JSON.stringify({ env: 'staging', dedupeKey: 'deploy-1' })
  const sig = `sha256=${webhookMacHex(secret, rawBody)}`
  const badIngress = await f.call(`cluster/webhooks/${hookId}`, 'POST', rawBody, {
    'x-hub-signature-256': 'invalid',
    'x-signature': sig,
  })
  assert.equal(badIngress.status, 403)
  assert.equal(badIngress.body.code, 'INVALID_WEBHOOK_SECRET')
  assert.equal(f.dispatched.length, 0)
  const okIngress = await f.call(`cluster/webhooks/${hookId}`, 'POST', rawBody, {
    'x-hub-signature-256': sig,
  })
  assert.equal(okIngress.status, 200)
  assert.equal(okIngress.body.ok, true)
  assert.equal(okIngress.body.nodeId, nodeId)
  assert.ok(okIngress.body.runId)
  assert.equal(f.dispatched[0]!.model, 'claude-opus-4-6')
  assert.equal(f.dispatched[0]!.modelExplicit, true)

  const duplicate = await f.call(`cluster/webhooks/${hookId}`, 'POST', rawBody, {
    'x-signature': sig,
  })
  assert.equal(duplicate.status, 200)
  assert.equal(duplicate.body.deduplicated, true)
  assert.equal(f.dispatched.length, 1)

  // Emit stream event and query GET /runs and GET /runs/latest
  emitClusterStreamEventForJob(okIngress.body.jobId, {
    kind: 'block',
    block: { kind: 'tool_use', blockId: 'b1', toolName: 'check_health', inputPreview: 'staging' },
  })
  const runsList = await f.call(`cluster/nodes/${nodeId}/runs?limit=5`, 'GET')
  assert.equal(runsList.status, 200)
  assert.equal(runsList.body.nodeId, nodeId)
  assert.equal(runsList.body.runs.length, 1)
  assert.equal(runsList.body.runs[0].triggerKind, 'webhook')
  assert.equal(runsList.body.runs[0].toolCount, 1)

  const latestRun = await f.call(`cluster/nodes/${nodeId}/runs/latest`, 'GET')
  assert.equal(latestRun.status, 200)
  assert.equal(latestRun.body.run.runId, okIngress.body.runId)
  assert.equal(latestRun.body.run.steps.length, 1)

  const badLimit = await f.call(`cluster/nodes/${nodeId}/runs?limit=99`, 'GET')
  assert.equal(badLimit.status, 400)
  assert.equal(badLimit.body.code, 'INVALID_RUNS_LIMIT')

  const missingRun = await f.call(`cluster/nodes/${nodeId}/runs/crun_missing`, 'GET')
  assert.equal(missingRun.status, 404)
  assert.equal(missingRun.body.code, 'CLUSTER_RUN_NOT_FOUND')

  // Complete first job, then clear explicit model & test webhook endpoint
  await f.cluster!.onJobTerminal(okIngress.body.jobId, { state: 'completed', summary: '部署正常' })
  const clearModel = await f.call(`cluster/nodes/${nodeId}`, 'PATCH', { model: null })
  assert.equal(clearModel.status, 200)
  assert.equal(clearModel.body.snapshot.nodes.find((n: any) => n.id === nodeId).model, null)

  const testWh = await f.call(`cluster/nodes/${nodeId}/webhook/test`, 'POST', { payload: { env: 'qa' } })
  assert.equal(testWh.status, 200)
  assert.equal(testWh.body.ok, true)
  assert.ok(testWh.body.runId)
  assert.equal(f.dispatched[1]!.modelExplicit, false)

  // Complete second job and verify bridgeVerified bypass when requireSignature === false
  await f.cluster!.onJobTerminal(testWh.body.jobId, { state: 'completed', summary: 'HEARTBEAT_OK' })
  const bridgeIngress = await f.call(`cluster/webhooks/${hookId}`, 'POST', { env: 'bridge' }, {
    'x-test-bridge': '1',
  })
  assert.equal(bridgeIngress.status, 200)
  assert.equal(bridgeIngress.body.ok, true)

  // DELETE /nodes/:id/webhook
  const delWh = await f.call(`cluster/nodes/${nodeId}/webhook`, 'DELETE')
  assert.equal(delWh.status, 200)
  assert.equal(delWh.body.snapshot.nodes.find((n: any) => n.id === nodeId).webhook, null)
})

test('bridge API allowlist permits all 18 cluster routes for commercial proxy and rejects mismatches', () => {
  const allowed: Array<[string, string]> = [
    ['GET', '/api/assistant/cluster'],
    ['POST', '/api/assistant/cluster/seed'],
    ['POST', '/api/assistant/cluster/nodes'],
    ['PATCH', '/api/assistant/cluster/nodes/node_1-a'],
    ['DELETE', '/api/assistant/cluster/nodes/node_1-a'],
    ['POST', '/api/assistant/cluster/nodes/node_1-a/wake'],
    ['POST', '/api/assistant/cluster/nodes/node_1-a/steer'],
    ['POST', '/api/assistant/cluster/nodes/node_1-a/webhook'],
    ['DELETE', '/api/assistant/cluster/nodes/node_1-a/webhook'],
    ['POST', '/api/assistant/cluster/nodes/node_1-a/webhook/test'],
    ['GET', '/api/assistant/cluster/nodes/node_1-a/runs'],
    ['GET', '/api/assistant/cluster/nodes/node_1-a/runs/latest'],
    ['GET', '/api/assistant/cluster/nodes/node_1-a/runs/crun_deadbeef'],
    ['POST', '/api/assistant/cluster/webhooks/cwh_abc123def456'],
    ['POST', '/api/assistant/cluster/edges'],
    ['PATCH', '/api/assistant/cluster/edges/edge_1-a'],
    ['DELETE', '/api/assistant/cluster/edges/edge_1-a'],
    ['POST', '/api/assistant/cluster/edges/edge_1-a/test'],
    ['POST', '/api/assistant/cluster/relayout'],
    ['POST', '/api/assistant/cluster/command'],
  ]
  for (const [method, path] of allowed) {
    const rule = matchCommercialContainerApiProxy(path, method)
    assert.ok(rule, `expected commercial proxy allow for ${method} ${path}`)
    assert.equal(rule.proxyFromCommercial, true)
  }

  const denied: Array<[string, string]> = [
    ['POST', '/api/assistant/cluster'],
    ['DELETE', '/api/assistant/cluster'],
    ['GET', '/api/assistant/cluster/seed'],
    ['GET', '/api/assistant/cluster/nodes'],
    ['PUT', '/api/assistant/cluster/nodes/node-1'],
    ['GET', '/api/assistant/cluster/nodes/node-1/wake'],
    ['GET', '/api/assistant/cluster/nodes/node-1/webhook'],
    ['GET', '/api/assistant/cluster/nodes/node-1/webhook/test'],
    ['POST', '/api/assistant/cluster/nodes/node-1/runs'],
    ['DELETE', '/api/assistant/cluster/nodes/node-1/runs/latest'],
    ['GET', '/api/assistant/cluster/webhooks/cwh_abc123'],
    ['POST', '/api/assistant/cluster/nodes/../secret/wake'],
    ['POST', '/api/assistant/cluster/nodes/bad%20id/steer'],
    ['GET', '/api/assistant/cluster/edges'],
    ['PUT', '/api/assistant/cluster/edges/edge-1'],
    ['GET', '/api/assistant/cluster/edges/edge-1/test'],
    ['GET', '/api/assistant/cluster/relayout'],
    ['GET', '/api/assistant/cluster/command'],
    ['POST', '/api/assistant/cluster/command/extra'],
  ]
  for (const [method, path] of denied) {
    assert.equal(
      matchCommercialContainerApiProxy(path, method),
      null,
      `expected commercial proxy deny for ${method} ${path}`,
    )
  }
})

test('cluster HTTP: report modes, direct conversation, no forged options or silent invalid policies', async t => {
  const f=await createClusterFixture(t)
  const c=await f.call('cluster/nodes','POST',{templateKey:'alert-watch'})
  assert.equal(c.status,200)
  const id=c.body.createdNodeId
  assert.equal(c.body.snapshot.nodes.find((n:any)=>n.id===id).reportMode,'escalate')
  const path='cluster/nodes/'+id
  assert.equal((await f.call(path,'PATCH',{reportMode:'bogus'})).status,400)
  assert.equal((await f.call(path,'PATCH',{reportMode:'direct'})).status,200)
  assert.equal((await f.call(path+'/wake','POST',{conversation:'true'})).status,400)
  const response=await f.call(path+'/wake','POST',{conversation:true,prompt:'说明当前值守范围'})
  assert.equal(response.status,200)
  await f.cluster!.onJobTerminal(response.body.jobId,{state:'completed',summary:'只读'})
  const result=await f.call(path+'/runs','GET')
  assert.deepEqual(result.body.journal.map((j:any)=>j.kind),['reply','question'])
  assert.equal(f.dispatched.length,1)
})

test('outcome commands require an explicit user action, reject stale writes and never execute report text', async t => {
  const f = await createClusterFixture(t)
  const { node } = f.inbox.cluster.createNode('u-cluster', { name: '验证岗', reportMode: 'copy' })
  const run = await f.cluster!.wakeNode('u-cluster', node.id)
  await f.cluster!.onJobTerminal(run.jobId!, {
    state: 'completed', summary: '[[ALERT:watch]]\n现状待核对\n下一步：全员暂停',
  })
  const result = await f.call('cluster','GET')
  const { id, version } = result.body.outcomes[0]
  const outcome = { id, expectedVersion:version, action:'verify' }
  const parent = 'agent:main:webchat:dm:assistant-primary-1'
  enableAssistantOrchestratorSession(parent)
  t.after(()=>disableAssistantOrchestratorSession(parent))
  const signed = { [DELEGATE_CONTEXT_HEADER]: issueDelegateContextToken({sessionKey:parent,agentId:'main',depth:0}) }
  const blocked = await f.call('cluster/command','POST',{ outcome },signed)
  assert.equal(blocked.status,403)
  assert.equal(blocked.body.code,'USER_CONFIRMATION_REQUIRED')
  for (const invalid of [{ outcome, text:'全员暂停' }, {outcome:{...outcome,agentId:'main'}},
      {outcome:{...outcome,action:'__proto__'}}, {outcome:{...outcome,action:'follow',ownerNodeId:'hub'}}]) {
    assert.equal((await f.call('cluster/command','POST',invalid)).status,400)
  }
  const accepted = await f.call('cluster/command','POST',{outcome})
  assert.equal(accepted.status,200)
  assert.equal(accepted.body.snapshot.outcomes[0].state,'verify')
  assert.equal((await f.call('cluster/command','POST',{outcome})).status,409)
  assert.equal(f.dispatched.length,1)
  assert.equal(f.inbox.cluster.getNode('u-cluster',node.id)?.status,'sleep')
})
