import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test, type TestContext } from 'node:test'
import { CLUSTER_HUB_NODE_ID } from '@openclaude/protocol'
import {
  matchBridgeApiAllowlist,
  matchCommercialContainerApiProxy,
} from '../../bridgeApiAllowlist.js'
import { assistantDelegation } from '../../delegateAssistantBridge.js'
import { ASSISTANT_ROUTES, type AssistantRoutesIo } from '../../routes/assistant.js'
import { dispatchRoutes } from '../../routes/routeTable.js'
import { executeAssistantAction } from '../actions.js'
import { AssistantCallbackInbox } from '../callbackInbox.js'
import { AssistantClusterRuntime } from '../clusterRuntime.js'
import { DecisionRouter } from '../decisionRouter.js'
import { AssistantOperations } from '../operations.js'
import { snapshotPeekProjection } from './bootPeekProjection.js'

interface ClusterFixtureOptions {
  withCluster?: boolean
  withSteer?: boolean
}

async function createClusterFixture(t: TestContext, opts: ClusterFixtureOptions = {}) {
  const inbox = new AssistantCallbackInbox(':memory:')
  const dispatched: Array<{ goal: string; targetAgentId?: string; model?: string; operationId: string }> = []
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
              operationId: input.operationId,
            })
            return { jobId: `dlgjob-cluster-${seq}` }
          },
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

  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://localhost')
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

  return { call, dispatched, steered, pushes, inbox }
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

  // DELETE /api/assistant/cluster/nodes/:id
  const delNode = await f.call(`cluster/nodes/${nodeId}`, 'DELETE')
  assert.equal(delNode.status, 200)
  assert.equal(delNode.body.snapshot.nodes.some((n: any) => n.id === nodeId), false)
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

  // 403 on multi-hop delegation depth
  const depthErr = await f.call('cluster', 'GET', undefined, { 'x-delegation-depth': '1' })
  assert.equal(depthErr.status, 403)
  assert.equal(depthErr.body.code, 'ASSISTANT_ORCHESTRATOR_SINGLE_HOP_ONLY')
})

test('bridge API allowlist permits all 11 cluster routes for commercial proxy and rejects mismatches', () => {
  const allowed: Array<[string, string]> = [
    ['GET', '/api/assistant/cluster'],
    ['POST', '/api/assistant/cluster/seed'],
    ['POST', '/api/assistant/cluster/nodes'],
    ['PATCH', '/api/assistant/cluster/nodes/node_1-a'],
    ['DELETE', '/api/assistant/cluster/nodes/node_1-a'],
    ['POST', '/api/assistant/cluster/nodes/node_1-a/wake'],
    ['POST', '/api/assistant/cluster/nodes/node_1-a/steer'],
    ['POST', '/api/assistant/cluster/edges'],
    ['DELETE', '/api/assistant/cluster/edges/edge_1-a'],
    ['POST', '/api/assistant/cluster/edges/edge_1-a/test'],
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
    ['POST', '/api/assistant/cluster/nodes/../secret/wake'],
    ['POST', '/api/assistant/cluster/nodes/bad%20id/steer'],
    ['GET', '/api/assistant/cluster/edges'],
    ['PATCH', '/api/assistant/cluster/edges/edge-1'],
    ['GET', '/api/assistant/cluster/edges/edge-1/test'],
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
