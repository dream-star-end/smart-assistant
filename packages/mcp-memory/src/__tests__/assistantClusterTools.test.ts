/**
 * Personal Assistant Resident Agent Cluster MCP tools unit tests.
 * Covers `assistant_cluster_get`, `assistant_cluster_mutate` (single ops + batch ref resolution
 * + fail-fast partial reporting), `assistant_cluster_operate` (wake/steer/test_edge),
 * PATCH/DELETE HTTP transport with Content-Length, and `delegationDepth > 0` enforcement.
 *
 * Run: npx tsx --test packages/mcp-memory/src/__tests__/assistantClusterTools.test.ts
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'

import { createMcpMemoryServer } from '../memoryServer.js'
import {
  handleAssistantClusterGet,
  handleAssistantClusterMutate,
  handleAssistantClusterOperate,
} from '../memoryServerCluster.js'
import type { McpMemorySession } from '../memoryServerSession.js'
import { createMcpSessionContext } from '../sessionContext.js'

interface RecordedRequest {
  method: string
  url: string
  headers: Record<string, string | string[] | undefined>
  rawBody: string
  body: Record<string, unknown> | null
}

function parseTextJson(res: { content?: Array<{ type?: string; text?: string }> }): Record<
  string,
  unknown
> {
  const text = res.content?.[0]?.text ?? ''
  return JSON.parse(text) as Record<string, unknown>
}

function makeMockSnapshot() {
  return {
    ok: true,
    revision: 7,
    nodes: [
      {
        id: 'hub',
        name: '个人助理',
        role: '总控',
        icon: 'hub',
        isHub: true,
        targetAgentId: 'main',
        modelTier: 'balanced',
        duty: '汇总结论',
        memory: '长期核心偏好',
        x: 0,
        y: 0,
        status: 'sleep',
        scheduleMode: 'manual',
        intervalHours: 24,
        nextRunAt: null,
        wakesToday: 1,
        maxWakesPerDay: 20,
        activeJobId: null,
        liveBubble: null,
        lastSummary: '昨日已汇报',
        lastRunAt: 1700000000000,
        approval: null,
        pendingApprovalCount: 0,
        logs: [
          { id: 'l1', at: 1004, kind: 'done', text: '日志4' },
          { id: 'l2', at: 1003, kind: 'wake', text: '日志3' },
          { id: 'l3', at: 1002, kind: 'edge', text: '日志2' },
          { id: 'l4', at: 1001, kind: 'system', text: '日志1' },
        ],
        createdAt: 1000,
        updatedAt: 1004,
      },
      {
        id: 'node-radar',
        name: '告警哨兵',
        role: '监控',
        icon: 'radar',
        isHub: false,
        targetAgentId: 'platform-admin-ops',
        modelTier: 'fast',
        model: 'claude-sonnet-4-5',
        lastModel: 'claude-sonnet-4-5',
        lastRunId: 'crun_12345678',
        webhook: {
          enabled: true,
          hookId: 'cwh_aabbccddeeff',
          endpoint: '/api/assistant/cluster/webhooks/cwh_aabbccddeeff',
          requireSignature: false,
          promptTemplate: '',
          cooldownSeconds: 30,
          hasSecret: true,
          secretPreview: 'whsec_abcd••••',
          secret: 'whsec_must_never_leak',
          fireCount: 2,
          lastFiredAt: 1700000100000,
          lastStatus: 'ok',
        },
        duty: '每小时巡检线上告警',
        memory: '上次误报来自队列抖动',
        x: 320,
        y: 0,
        status: 'approval',
        scheduleMode: 'interval',
        intervalHours: 1,
        nextRunAt: 1700003600000,
        wakesToday: 3,
        maxWakesPerDay: 24,
        activeJobId: null,
        liveBubble: null,
        lastSummary: '发现缓存命中率骤降',
        lastRunAt: 1700000100000,
        approval: {
          confirmationId: 'cfm-cluster-1',
          title: '重启缓存节点',
          reason: '涉及线上重启',
          kind: 'risk',
          expiresAt: 1700010000000,
        },
        pendingApprovalCount: 1,
        logs: [
          { id: 'n1', at: 2005, kind: 'approval', text: '触发待拍板' },
          { id: 'n2', at: 2004, kind: 'wake', text: '定时唤醒' },
          { id: 'n3', at: 2003, kind: 'done', text: '巡检完成' },
          { id: 'n4', at: 2002, kind: 'silent', text: 'HEARTBEAT_OK' },
          { id: 'n5', at: 2001, kind: 'system', text: '节点创建' },
        ],
        createdAt: 2000,
        updatedAt: 2005,
      },
    ],
    edges: [
      {
        id: 'edge-1',
        fromNodeId: 'node-radar',
        toNodeId: 'hub',
        label: '高危告警上报',
        trigger: 'non_silent',
        cooldownMinutes: 10,
        maxHops: 4,
        lastFiredAt: 2004,
        history: [{ id: 'h1', at: 2004, text: '触发交接' }],
        createdAt: 2000,
        updatedAt: 2004,
      },
    ],
    recentEvents: [],
    templates: [{ key: 'code-watchdog', name: '代码守夜人' }],
    stats: {
      activeCount: 0,
      sleepingCount: 1,
      pausedCount: 0,
      approvalCount: 1,
      wakesToday: 4,
      dailyBudgetCap: 44,
    },
    updatedAt: 2005,
  }
}

describe('assistant_cluster_* MCP tools', () => {
  const recorded: RecordedRequest[] = []
  let nextResponse:
    | ((req: RecordedRequest) => { status: number; body: Record<string, unknown> | string })
    | null = null
  let server: ReturnType<typeof createServer>
  let port = 0

  before(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c) => chunks.push(c as Buffer))
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8')
        let parsedBody: Record<string, unknown> | null = null
        if (rawBody) {
          try {
            parsedBody = JSON.parse(rawBody) as Record<string, unknown>
          } catch {
            parsedBody = null
          }
        }
        const entry: RecordedRequest = {
          method: req.method ?? 'GET',
          url: req.url ?? '/',
          headers: req.headers,
          rawBody,
          body: parsedBody,
        }
        recorded.push(entry)
        const reply = nextResponse ? nextResponse(entry) : { status: 200, body: { ok: true } }
        res.writeHead(reply.status, { 'Content-Type': 'application/json' })
        res.end(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    port = (server.address() as AddressInfo).port
  })

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  function makeSession(overrides: Record<string, string | undefined> = {}): McpMemorySession {
    const ctx = createMcpSessionContext({
      OPENCLAUDE_AGENT_ID: 'main',
      OPENCLAUDE_SESSION_KEY: 'agent:main:webchat:dm:web-assistant-cluster-test',
      OPENCLAUDE_DELEGATION_DEPTH: '0',
      OPENCLAUDE_ASSISTANT_ORCHESTRATOR: '1',
      OPENCLAUDE_ENGINE: 'antigravity',
      OPENCLAUDE_GATEWAY_PORT: String(port),
      OPENCLAUDE_GATEWAY_TOKEN: 'test-cluster-token',
      ...overrides,
    })
    return { ctx } as unknown as McpMemorySession
  }

  async function withInMemoryClient<T>(
    overrides: Record<string, string | undefined>,
    fn: (client: Client) => Promise<T>,
  ): Promise<T> {
    const ctx = createMcpSessionContext({
      OPENCLAUDE_AGENT_ID: 'main',
      OPENCLAUDE_SESSION_KEY: 'agent:main:webchat:dm:web-assistant-cluster-test',
      OPENCLAUDE_DELEGATION_DEPTH: '0',
      OPENCLAUDE_ASSISTANT_ORCHESTRATOR: '1',
      OPENCLAUDE_ENGINE: 'antigravity',
      OPENCLAUDE_GATEWAY_PORT: String(port),
      OPENCLAUDE_GATEWAY_TOKEN: 'test-cluster-token',
      ...overrides,
    })
    const handle = createMcpMemoryServer(ctx)
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const client = new Client(
      { name: 'cluster-tools-test', version: '1.0.0' },
      { capabilities: {} },
    )
    await Promise.all([handle.server.connect(serverTransport), client.connect(clientTransport)])
    try {
      return await fn(client)
    } finally {
      await client.close()
      await handle.server.close()
      handle.dispose()
    }
  }

  it('assistant_cluster_get returns compact overview without nodeId and full node logs/memory/recentRuns with nodeId', async () => {
    recorded.length = 0
    nextResponse = (req) => {
      if (req.url === '/api/assistant/cluster/nodes/node-radar/runs?limit=5') {
        return {
          status: 200,
          body: {
            ok: true,
            nodeId: 'node-radar',
            runs: [
              {
                runId: 'crun_12345678',
                nodeId: 'node-radar',
                triggerKind: 'webhook',
                status: 'completed',
                model: 'claude-sonnet-4-5',
                stepCount: 3,
                toolCount: 1,
              },
            ],
          },
        }
      }
      return { status: 200, body: makeMockSnapshot() }
    }

    await withInMemoryClient({}, async (client) => {
      const overviewRes = await client.callTool({ name: 'assistant_cluster_get', arguments: {} })
      assert.notEqual(overviewRes.isError, true)
      const overview = parseTextJson(overviewRes as any)
      assert.equal(overview.ok, true)
      const nodes = overview.nodes as Array<Record<string, unknown>>
      assert.equal(nodes.length, 2)
      assert.equal(
        (nodes[1]!.recentLogs as unknown[]).length,
        3,
        'overview recentLogs must cap at 3',
      )
      assert.equal(nodes[1]!.memory, undefined, 'overview omits full memory text')
      assert.equal(nodes[1]!.pendingApprovalCount, 1)
      assert.equal(nodes[1]!.model, 'claude-sonnet-4-5')
      assert.equal(nodes[1]!.lastModel, 'claude-sonnet-4-5')
      assert.equal(nodes[1]!.lastRunId, 'crun_12345678')
      const overviewWh = nodes[1]!.webhook as Record<string, unknown>
      assert.equal(overviewWh.hookId, 'cwh_aabbccddeeff')
      assert.equal(overviewWh.secret, undefined, 'overview webhook must never leak plaintext secret')
      assert.equal((overview.edges as unknown[]).length, 1)
      assert.ok(overview.stats)
      assert.ok(overview.templates)

      const focusedRes = await client.callTool({
        name: 'assistant_cluster_get',
        arguments: { nodeId: 'node-radar' },
      })
      assert.notEqual(focusedRes.isError, true)
      const focused = parseTextJson(focusedRes as any)
      assert.equal(focused.focusedNodeId, 'node-radar')
      const node = focused.node as Record<string, unknown>
      assert.equal(node.memory, '上次误报来自队列抖动')
      assert.equal((node.logs as unknown[]).length, 5, 'focused view returns full logs')
      assert.equal((node.approval as Record<string, unknown>).confirmationId, 'cfm-cluster-1')
      assert.equal((node.webhook as Record<string, unknown>).secret, undefined)
      assert.equal((focused.connectedEdges as unknown[]).length, 1)
      assert.equal((focused.recentRuns as Array<Record<string, unknown>>).length, 1)
      assert.equal((focused.recentRuns as Array<Record<string, unknown>>)[0]!.runId, 'crun_12345678')

      const missingRes = await client.callTool({
        name: 'assistant_cluster_get',
        arguments: { nodeId: 'node-missing' },
      })
      assert.equal(missingRes.isError, true)
      assert.match(JSON.stringify(missingRes.content), /未找到常驻集群节点/)
    })

    assert.equal(recorded.length, 4)
    assert.equal(recorded[0]!.method, 'GET')
    assert.equal(recorded[0]!.url, '/api/assistant/cluster')
    assert.equal(recorded[2]!.url, '/api/assistant/cluster/nodes/node-radar/runs?limit=5')
  })

  it('shows scoped, bounded event summaries before raw reports, with counts independent of the preview', async () => {
    recorded.length = 0
    const item = {
      id: 'progress', state: 'following', kind: 'update', ownerNodeId: 'node-radar',
      nodeIds: ['node-radar'], latestNodeId: 'node-radar', latestRunId: 'run-3',
      title: '待确认', summary: '日常跟踪', nextStep: '检查回执', count: 5, merged: 3, updatedAt: 50,
    }
    const outcomes = [
      ...Array.from({ length: 10 }, (_, k) => ({ ...item, id: `old-${k}`, state: 'closed', updatedAt: 400 + k })),
      item,
      { ...item, id: 'urgent', kind: 'alert', state: 'open', title: '容量告警', updatedAt: 1,
        topic: 'disk-1', summary: '剩余空间不足'.repeat(120), evidence: '容量 95%',
        history: [{ text: 'internal-history' }], raw: 'internal-raw',
        ticket: { identifier: 'OPS-7', status: 'in_progress', body: 'internal-ticket-body' } },
      { ...item, id: 'question', kind: 'question', title: 'internal-question' },
      { ...item, id: 'reply', kind: 'reply', title: 'internal-reply' },
    ]
    const totals = { open: 1, following: 1, verify: 0, closed: 10, reports: 20, merged: 6 }
    nextResponse = () => ({ status: 200, body: {
      ...makeMockSnapshot(), outcomes, outcomeStats: { ...totals, hidden: 'internal-debug' },
      reports: [{ route: 'thread', text: 'internal-thread' }],
      tracking: [{ kind: 'reply', text: 'internal-reply' }],
    } })
    const result = parseTextJson(await handleAssistantClusterGet(makeSession(), {}))
    assert.deepEqual(result.outcomeStats, totals)
    const digest = result.outcomes as Array<Record<string, unknown>>
    assert.equal(digest.length, 10)
    assert.equal(result.outcomesTruncated, true)
    assert.deepEqual(digest.slice(0, 2).map(o => o.id), ['urgent', 'progress'])
    assert.equal(digest[0]?.ownerName, makeMockSnapshot().nodes[1]?.name)
    assert.equal(digest[0]?.latestRunId, 'run-3')
    assert.equal(digest[0]?.nextStep, '检查回执')
    assert.equal(digest[0]?.evidence, '容量 95%')
    assert.ok(String(digest[0]?.summary).length <= 240)
    assert.deepEqual(digest[0]?.ticket, { identifier: 'OPS-7', status: 'in_progress' })
    assert.doesNotMatch(JSON.stringify(result), /internal-/)
    assert.deepEqual(recorded.map(r => r.method), ['GET'])
  })

  it('focus includes owned and contributing events, without unrelated events, thread runs or global counts', async () => {
    const base = {
      id: 'owned', state: 'verify', kind: 'resolved', ownerNodeId: 'node-radar', title: '复验',
      latestNodeId: 'hub', latestRunId: 'run-93', nodeIds: ['hub'], updatedAt: 70,
    }
    nextResponse = (req) => req.url.includes('/runs') ? { status: 200, body: {
      runs: [{ runId: 'public' }, { runId: 'dm', summary: 'hidden-discussion' }],
      journal: [{ runId: 'dm', kind: 'reply', route: 'thread', text: 'hidden-reply' }],
    } } : { status: 200, body: {
      ...makeMockSnapshot(), outcomeStats: { open: 50, reports: 50 },
      outcomes: [base, { ...base, id: 'cross', ownerNodeId: 'hub', nodeIds: ['hub','node-radar'] },
        { ...base, id: 'hidden-unrelated', ownerNodeId: 'hub' }],
    } }
    const focused = parseTextJson(await handleAssistantClusterGet(makeSession(), { nodeId: 'node-radar' }))
    const digest = focused.outcomes as Array<Record<string, unknown>>
    assert.deepEqual(digest.map(o => o.id), ['owned', 'cross'])
    assert.equal(focused.outcomeStats, undefined)
    assert.deepEqual(focused.recentRuns, [{ runId: 'public' }])
    assert.doesNotMatch(JSON.stringify(focused), /hidden-/)
    nextResponse = () => ({ status: 200, body: makeMockSnapshot() })
    assert.equal(parseTextJson(await handleAssistantClusterGet(makeSession(), {})).outcomes, undefined)
  })

  it('outcomesOnly uses one scoped read with cumulative and first/latest time semantics, no raw logs or actor data', async () => {
    recorded.length = 0
    const snap = makeMockSnapshot()
    nextResponse = () => ({ status: 200, body: {
      ...snap,
      outcomes: [{ id: 'alert', kind: 'alert', state: 'following', ownerNodeId: 'node-radar', nodeIds: ['node-radar'],
        firstAt: 1000, updatedAt: 2000, summary: '证据 Bearer internal-sensitive', latestRunId: 'run-9' }],
      outcomeStats: { open: 0, following: 1, verify: 0, closed: 0, reports: 4, merged: 2 },
      reports: [{ text: 'internal-report' }], tracking: [{ text: 'internal-tracking' }],
    } })
    await withInMemoryClient({}, async client => {
      const response = await client.callTool({ name: 'assistant_cluster_get', arguments: { outcomesOnly: true } })
      const result = parseTextJson(response as any)
      assert.equal(result.outcomesAvailable, true)
      assert.equal((result.outcomeStats as Record<string, number>).reports, 4)
      assert.match(String(result.orchestratorHint), /累计/)
      const [entry] = result.outcomes as Array<Record<string, unknown>>
      assert.equal(entry!.firstAt, 1000)
      assert.equal(entry!.updatedAt, 2000)
      assert.doesNotMatch(JSON.stringify(result), /internal-|recentLogs|lastSummary|connectedEdges|memory/)
      const one = parseTextJson(await handleAssistantClusterGet(makeSession(), { outcomesOnly: true, nodeId: 'node-radar' }))
      assert.equal(one.focusedNodeId, 'node-radar')
      assert.equal(one.outcomeStats, undefined)
      assert.equal(one.node, undefined)
      assert.equal(one.recentRuns, undefined)
    })
    nextResponse = () => ({ status: 200, body: snap })
    const legacy = parseTextJson(await handleAssistantClusterGet(makeSession(), { outcomesOnly: true }))
    assert.equal(legacy.outcomesAvailable, false)
    assert.equal(legacy.outcomes, undefined)
    assert.equal(legacy.outcomeStats, undefined)
    assert.equal(legacy.nodes, undefined)
    const invalid = await handleAssistantClusterGet(makeSession(), { outcomesOnly: 'true' })
    assert.ok('isError' in invalid && invalid.isError)
    assert.deepEqual(recorded.map(r => r.url), Array(3).fill('/api/assistant/cluster'))
  })

  it('experience summaries count UI and customer regressions separately from internal work before truncation', async () => {
    recorded.length = 0
    const base = {
      id: 'issue', ownerNodeId: 'node-radar', kind: 'update', state: 'following', title: 'internal-title',
      summary: 'internal-summary', nextStep: 'internal-next', evidence: 'internal-evidence', updatedAt: 1000,
    }
    const ui = { kind: 'ui', before: '点击菜单保存', after: '底栏一键保存', impact: '少点一次' }
    const metric = {
      kind: 'metric', name: '首屏时间', unit: 'ms', before: 1200, after: 1400, target: 1500,
      better: 'lower', missed: false, regressed: true, impact: '首次打开多等 200 毫秒',
    }
    const missed = {
      ...metric, before: 1800, after: 1700, missed: true, regressed: false, impact: '仍超过目标 200 毫秒',
    }
    const stats = { open: 12, following: 4, verify: 1, closed: 1, reports: 51, merged: 5 }
    nextResponse = () => ({ status: 200, body: {
      ...makeMockSnapshot(), reviewPolicy: 'experience', outcomeStats: stats,
      tracking: [{ text: 'internal-watch' }], reports: [{ text: 'internal-report' }],
      outcomes: [
        ...Array.from({ length: 12 }, (_, i) => ({ ...base, id: `auto-${i}`, state: 'open', kind: 'alert' })),
        { ...base, id: 'verify', state: 'verify' },
        { ...base, id: 'recovered', state: 'closed', review: metric },
        { ...base, id: 'better', review: { ...metric, regressed: false, before: 1500 } },
        { ...base, id: 'ui', review: { ...ui, raw: 'internal-raw' } },
        { ...base, id: 'slower', review: metric },
        { ...base, id: 'missed', review: missed, ownerNodeId: 'hub' },
        { ...base, id: 'private', route: 'thread', review: ui },
      ],
    } })
    await withInMemoryClient({}, async client => {
      const res = await client.callTool({ name: 'assistant_cluster_get', arguments: { outcomesOnly: true } })
      const digest = parseTextJson(res as any)
      assert.equal(digest.reviewPolicy, 'experience')
      assert.equal(digest.reviewCount, 3)
      assert.equal(digest.backgroundCount, 14)
      assert.deepEqual(digest.outcomeStats, stats)
      assert.equal(digest.outcomesTruncated, undefined)
      const rows = digest.outcomes as Array<Record<string, unknown>>
      assert.deepEqual(rows.map(r => r.review), [ui, metric, missed])
      assert.doesNotMatch(JSON.stringify(digest), /internal-|lastSummary|recentLogs|auto-|private/)
      assert.match(String(digest.orchestratorHint), /技术跟进/)
    })
    const overview = parseTextJson(await handleAssistantClusterGet(makeSession(), {}))
    assert.equal(overview.reviewCount, 3)
    assert.doesNotMatch(JSON.stringify(overview), /internal-|recentLogs|lastSummary/)
    const nodes = overview.nodes as Array<Record<string, unknown>>
    assert.equal(nodes[1]?.pendingApprovalCount, 1, 'separate operation approvals survive')
    const focused = parseTextJson(await handleAssistantClusterGet(makeSession(), { nodeId: 'node-radar', outcomesOnly: true }))
    assert.equal(focused.reviewCount, 2)
    assert.equal(focused.outcomeStats, undefined)
    const details = parseTextJson(await handleAssistantClusterGet(makeSession(), { includeInternal: true }))
    assert.equal(details.reviewCount, 3)
    assert.match(JSON.stringify(details), /internal-report/)
    assert.equal(details.outcomesTruncated, true)
    const invalid = await handleAssistantClusterGet(makeSession(), { includeInternal: 'true' })
    assert.ok('isError' in invalid && invalid.isError)
    assert.deepEqual(recorded.map(r => r.method), ['GET','GET','GET','GET'])
  })

  it('quiet experience digest does not promote technical alerts or claims; explicit node detail stays available', async () => {
    const base = {
      id: 'storage', state: 'verify', ownerNodeId: 'node-radar', kind: 'alert',
      title: '磁盘恢复', summary: '建议核对', nextStep: '填写复验证据',
    }
    const snap = { ...makeMockSnapshot(), reviewPolicy: 'experience', outcomes: [base] }
    nextResponse = req => req.url.includes('/runs')
      ? { status: 200, body: { runs: [], journal: [{ kind: 'alert', text: '技术台账' }] } }
      : { status: 200, body: snap }
    const digest = parseTextJson(await handleAssistantClusterGet(makeSession(), { outcomesOnly: true }))
    assert.equal(digest.reviewCount, 0)
    assert.equal(digest.backgroundCount, 1)
    assert.deepEqual(digest.outcomes, [])
    assert.match(String(digest.orchestratorHint), /例行简报省略/)
    assert.doesNotMatch(JSON.stringify(digest), /磁盘恢复|填写复验证据|建议核对/)
    const focused = parseTextJson(await handleAssistantClusterGet(makeSession(), { nodeId: 'node-radar' }))
    assert.equal(focused.reviewCount, 0)
    assert.match(JSON.stringify(focused), /磁盘恢复/)
    assert.deepEqual(focused.reports, [{ kind: 'alert', text: '技术台账' }])
  })

  it('assistant_cluster_get stays fault-tolerant when recentRuns endpoint fails', async () => {
    recorded.length = 0
    nextResponse = (req) => {
      if (req.url.includes('/runs')) return { status: 500, body: { ok: false, error: 'db busy' } }
      return { status: 200, body: makeMockSnapshot() }
    }
    const s = makeSession()
    const res = await handleAssistantClusterGet(s, { nodeId: 'node-radar' })
    assert.notEqual('isError' in res && res.isError, true)
    const json = parseTextJson(res)
    assert.equal(json.focusedNodeId, 'node-radar')
    assert.equal(json.recentRuns, undefined)
  })

  it('preserves delivery modes and explicit worker turns; rejects invalid requests before sending', async () => {
    recorded.length = 0
    const s = makeSession()
    nextResponse = () => ({status:200,body:{ok:true,snapshot:makeMockSnapshot()}})
    await handleAssistantClusterMutate(s,{action:'create_node',templateKey:'alert-watch',reportMode:'escalate'})
    assert.equal(recorded[0]?.body?.reportMode,'escalate')
    await handleAssistantClusterMutate(s,{action:'update_node',nodeId:'n',reportMode:'copy'})
    assert.equal(recorded[1]?.body?.reportMode,'copy')
    await handleAssistantClusterOperate(s,{action:'wake_node',nodeId:'n',conversation:true,prompt:'上次结果'})
    assert.equal(recorded[2]?.body?.conversation,true)
    await handleAssistantClusterMutate(s,{action:'update_node',nodeId:'n',reportMode:'unknown'})
    await handleAssistantClusterOperate(s,{action:'wake_node',nodeId:'n',conversation:true})
    assert.equal(recorded.length,3)
  })

  it('assistant_cluster_mutate routes all single actions over POST/PATCH/DELETE with Content-Length', async () => {
    recorded.length = 0
    const snap = makeMockSnapshot()
    nextResponse = (req) => {
      if (req.method === 'POST' && req.url === '/api/assistant/cluster/nodes') {
        return { status: 200, body: { ok: true, createdNodeId: 'node-new-1', snapshot: snap } }
      }
      if (req.method === 'POST' && req.url === '/api/assistant/cluster/edges') {
        return {
          status: 200,
          body: { ok: true, createdEdgeId: 'edge-new-1', cycleDetected: false, snapshot: snap },
        }
      }
      return { status: 200, body: { ok: true, reply: '已执行', snapshot: snap } }
    }

    const s = makeSession()
    const actions: Array<Record<string, unknown>> = [
      {
        action: 'create_node',
        name: '日报官',
        role: '摘要',
        icon: 'pen',
        modelTier: 'fast',
        duty: '每天早8点汇总',
      },
      {
        action: 'update_node',
        nodeId: 'node-new-1',
        paused: true,
        scheduleMode: 'interval',
        intervalHours: 6,
      },
      { action: 'delete_node', nodeId: 'node-new-1' },
      {
        action: 'create_edge',
        fromNodeId: 'node-radar',
        toNodeId: 'hub',
        label: '上报',
        trigger: 'non_silent',
      },
      { action: 'update_edge', edgeId: 'edge-new-1', cooldownMinutes: 15, maxHops: 2 },
      { action: 'delete_edge', edgeId: 'edge-new-1' },
      { action: 'relayout' },
      { action: 'pause_all' },
      { action: 'resume_all' },
    ]

    for (const args of actions) {
      const res = await handleAssistantClusterMutate(s, args)
      assert.notEqual('isError' in res && res.isError, true, `failed for ${String(args.action)}`)
      const json = parseTextJson(res)
      assert.equal(json.ok, true)
      assert.equal(json.action, args.action)
      assert.ok(json.cluster)
    }

    assert.equal(recorded.length, 9)
    assert.equal(recorded[0]!.method, 'POST')
    assert.equal(recorded[0]!.url, '/api/assistant/cluster/nodes')
    assert.equal(
      Number(recorded[0]!.headers['content-length']),
      Buffer.byteLength(recorded[0]!.rawBody),
    )

    assert.equal(recorded[1]!.method, 'PATCH')
    assert.equal(recorded[1]!.url, '/api/assistant/cluster/nodes/node-new-1')
    assert.equal(
      Number(recorded[1]!.headers['content-length']),
      Buffer.byteLength(recorded[1]!.rawBody),
    )
    assert.deepEqual(recorded[1]!.body, {
      paused: true,
      scheduleMode: 'interval',
      intervalHours: 6,
    })

    assert.equal(recorded[2]!.method, 'DELETE')
    assert.equal(recorded[2]!.url, '/api/assistant/cluster/nodes/node-new-1')

    assert.equal(recorded[3]!.method, 'POST')
    assert.equal(recorded[3]!.url, '/api/assistant/cluster/edges')

    assert.equal(recorded[4]!.method, 'PATCH')
    assert.equal(recorded[4]!.url, '/api/assistant/cluster/edges/edge-new-1')
    assert.equal(
      Number(recorded[4]!.headers['content-length']),
      Buffer.byteLength(recorded[4]!.rawBody),
    )
    assert.deepEqual(recorded[4]!.body, { cooldownMinutes: 15, maxHops: 2 })

    assert.equal(recorded[5]!.method, 'DELETE')
    assert.equal(recorded[5]!.url, '/api/assistant/cluster/edges/edge-new-1')

    assert.equal(recorded[6]!.method, 'POST')
    assert.equal(recorded[6]!.url, '/api/assistant/cluster/relayout')

    assert.equal(recorded[7]!.method, 'POST')
    assert.equal(recorded[7]!.url, '/api/assistant/cluster/command')
    assert.deepEqual(recorded[7]!.body, { text: '全员暂停' })

    assert.equal(recorded[8]!.method, 'POST')
    assert.equal(recorded[8]!.url, '/api/assistant/cluster/command')
    assert.deepEqual(recorded[8]!.body, { text: '恢复全部' })
  })

  it('assistant_cluster_mutate supports model override/clear, configure_webhook, delete_webhook, and test_webhook operate', async () => {
    recorded.length = 0
    const snap = makeMockSnapshot()
    nextResponse = (req) => {
      if (req.method === 'POST' && req.url.endsWith('/webhook')) {
        return {
          status: 200,
          body: {
            ok: true,
            webhook: { enabled: true, hookId: 'cwh_001122334455', hasSecret: true },
            secret: 'whsec_created_once',
            snapshot: snap,
          },
        }
      }
      if (req.method === 'POST' && req.url.endsWith('/webhook/test')) {
        return {
          status: 200,
          body: { ok: true, jobId: 'job-wh-1', runId: 'crun_wh1234', snapshot: snap },
        }
      }
      return { status: 200, body: { ok: true, snapshot: snap } }
    }

    const s = makeSession()
    const createWithModel = await handleAssistantClusterMutate(s, {
      action: 'create_node',
      name: '指定模型节点',
      model: 'claude-opus-4-6',
    })
    assert.notEqual('isError' in createWithModel && createWithModel.isError, true)

    const clearModel = await handleAssistantClusterMutate(s, {
      action: 'update_node',
      nodeId: 'node-radar',
      model: '',
    })
    assert.notEqual('isError' in clearModel && clearModel.isError, true)

    const cfgWh = await handleAssistantClusterMutate(s, {
      action: 'configure_webhook',
      nodeId: 'node-radar',
      webhookEnabled: true,
      requireSignature: true,
      promptTemplate: '事件 {{type}}',
      cooldownSeconds: 60,
      rotateSecret: true,
    })
    assert.notEqual('isError' in cfgWh && cfgWh.isError, true)
    const cfgJson = parseTextJson(cfgWh)
    assert.equal(cfgJson.secret, 'whsec_created_once')
    assert.equal((cfgJson.webhook as Record<string, unknown>).hookId, 'cwh_001122334455')

    const testWh = await handleAssistantClusterOperate(s, {
      action: 'test_webhook',
      nodeId: 'node-radar',
      payload: { type: 'smoke' },
    })
    assert.notEqual('isError' in testWh && testWh.isError, true)
    assert.equal(parseTextJson(testWh).runId, 'crun_wh1234')

    const delWh = await handleAssistantClusterMutate(s, {
      action: 'delete_webhook',
      nodeId: 'node-radar',
    })
    assert.notEqual('isError' in delWh && delWh.isError, true)

    assert.equal(recorded.length, 5)
    assert.equal(recorded[0]!.body?.model, 'claude-opus-4-6')
    assert.deepEqual(recorded[1]!.body, { model: null })
    assert.equal(recorded[2]!.url, '/api/assistant/cluster/nodes/node-radar/webhook')
    assert.deepEqual(recorded[2]!.body, {
      enabled: true,
      requireSignature: true,
      promptTemplate: '事件 {{type}}',
      cooldownSeconds: 60,
      rotateSecret: true,
    })
    assert.equal(recorded[3]!.url, '/api/assistant/cluster/nodes/node-radar/webhook/test')
    assert.deepEqual(recorded[3]!.body, { payload: { type: 'smoke' } })
    assert.equal(recorded[4]!.method, 'DELETE')
    assert.equal(recorded[4]!.url, '/api/assistant/cluster/nodes/node-radar/webhook')
  })

  it('assistant_cluster_mutate batch resolves ref aliases across nodes, edges, and updates', async () => {
    recorded.length = 0
    let nodeSeq = 0
    const snap = makeMockSnapshot()
    nextResponse = (req) => {
      if (req.method === 'POST' && req.url === '/api/assistant/cluster/nodes') {
        nodeSeq += 1
        return {
          status: 200,
          body: { ok: true, createdNodeId: `created-${nodeSeq}`, snapshot: snap },
        }
      }
      if (req.method === 'POST' && req.url === '/api/assistant/cluster/edges') {
        return { status: 200, body: { ok: true, createdEdgeId: 'edge-batch-1', snapshot: snap } }
      }
      return { status: 200, body: { ok: true, snapshot: snap } }
    }

    const s = makeSession()
    const res = await handleAssistantClusterMutate(s, {
      action: 'batch',
      operations: [
        {
          action: 'create_node',
          ref: 'scout',
          name: '舆情侦察',
          icon: 'radar',
          modelTier: 'fast',
          duty: '扫描动态',
        },
        {
          action: 'create_node',
          ref: 'analyst',
          name: '研判员',
          icon: 'brain',
          modelTier: 'heavy',
          duty: '深挖线索',
          connectFromNodeId: 'scout',
          edgeLabel: '高价值线索',
        },
        { action: 'create_edge', fromNodeId: 'analyst', toNodeId: 'hub', label: '汇报结论' },
        { action: 'update_node', nodeId: 'scout', scheduleMode: 'interval', intervalHours: 6 },
        { action: 'relayout' },
      ],
    })

    assert.notEqual('isError' in res && res.isError, true)
    const json = parseTextJson(res)
    assert.equal(json.ok, true)
    assert.equal((json.completedSteps as unknown[]).length, 5)
    assert.deepEqual(json.refMap, { scout: 'created-1', analyst: 'created-2' })

    assert.equal(recorded.length, 5)
    assert.equal(recorded[1]!.body?.connectFromNodeId, 'created-1')
    assert.deepEqual(recorded[2]!.body, {
      fromNodeId: 'created-2',
      toNodeId: 'hub',
      label: '汇报结论',
    })
    assert.equal(recorded[3]!.method, 'PATCH')
    assert.equal(recorded[3]!.url, '/api/assistant/cluster/nodes/created-1')
    assert.equal(recorded[4]!.url, '/api/assistant/cluster/relayout')
  })

  it('assistant_cluster_mutate batch stops on first failure and returns completed steps + latest compact topology', async () => {
    recorded.length = 0
    const snap = makeMockSnapshot()
    nextResponse = (req) => {
      if (req.url === '/api/assistant/cluster/nodes') {
        return { status: 200, body: { ok: true, createdNodeId: 'created-ok', snapshot: snap } }
      }
      if (req.url === '/api/assistant/cluster/edges') {
        return {
          status: 400,
          body: { ok: false, code: 'EDGE_TARGET_NOT_FOUND', error: '目标节点不存在' },
        }
      }
      return { status: 200, body: { ok: true, snapshot: snap } }
    }

    const s = makeSession()
    const res = await handleAssistantClusterMutate(s, {
      action: 'batch',
      operations: [
        { action: 'create_node', ref: 'a', name: '节点A', duty: '巡检' },
        { action: 'create_edge', fromNodeId: 'a', toNodeId: 'ghost-node' },
        { action: 'relayout' },
      ],
    })

    assert.equal('isError' in res && res.isError, true)
    const json = parseTextJson(res)
    assert.equal(json.ok, false)
    assert.equal(json.failedStep, 1)
    assert.equal(json.failedAction, 'create_edge')
    assert.match(String(json.error), /EDGE_TARGET_NOT_FOUND/)
    assert.equal((json.completedSteps as unknown[]).length, 1)
    assert.deepEqual(json.refMap, { a: 'created-ok' })
    assert.ok(json.cluster, 'returns latest compact topology from last succeeded step')
    assert.equal(recorded.length, 2, 'must stop immediately and skip step 2 (relayout)')

    // Also enforces 20-step batch limit
    const tooMany = await handleAssistantClusterMutate(s, {
      action: 'batch',
      operations: Array.from({ length: 21 }, () => ({ action: 'relayout' })),
    })
    assert.equal('isError' in tooMany && tooMany.isError, true)
    assert.match(tooMany.content[0]!.text, /20/)
  })

  it('assistant_cluster_operate handles wake_node (normal + approvalPending), steer_node, and test_edge', async () => {
    recorded.length = 0
    const snap = makeMockSnapshot()
    nextResponse = (req) => {
      if (req.url === '/api/assistant/cluster/nodes/node-radar/wake') {
        return {
          status: 200,
          body: {
            ok: true,
            approvalPending: true,
            confirmationId: 'cfm-wake-9',
            reply: '高风险唤醒等待拍板',
            snapshot: snap,
          },
        }
      }
      if (req.url === '/api/assistant/cluster/nodes/node-radar/steer') {
        return { status: 200, body: { ok: true, reply: '已原地纠偏', snapshot: snap } }
      }
      if (req.url === '/api/assistant/cluster/edges/edge-1/test') {
        return {
          status: 200,
          body: { ok: true, jobId: 'job-edge-1', reply: '连线交接已触发', snapshot: snap },
        }
      }
      return { status: 404, body: { ok: false, error: 'unexpected' } }
    }

    await withInMemoryClient({}, async (client) => {
      const wakeRes = await client.callTool({
        name: 'assistant_cluster_operate',
        arguments: {
          action: 'wake_node',
          nodeId: 'node-radar',
          prompt: '重点排查缓存',
          reason: '用户触发',
        },
      })
      assert.notEqual(wakeRes.isError, true)
      const wakeJson = parseTextJson(wakeRes as any)
      assert.equal(wakeJson.approvalPending, true)
      assert.equal(wakeJson.confirmationId, 'cfm-wake-9')
      assert.match(String(wakeJson.orchestratorHint), /待用户拍板/)

      const steerRes = await client.callTool({
        name: 'assistant_cluster_operate',
        arguments: { action: 'steer_node', nodeId: 'node-radar', message: '改查数据库慢查询' },
      })
      assert.notEqual(steerRes.isError, true)
      assert.equal(parseTextJson(steerRes as any).reply, '已原地纠偏')

      const edgeRes = await client.callTool({
        name: 'assistant_cluster_operate',
        arguments: { action: 'test_edge', edgeId: 'edge-1' },
      })
      assert.notEqual(edgeRes.isError, true)
      assert.equal(parseTextJson(edgeRes as any).jobId, 'job-edge-1')
    })

    assert.equal(recorded.length, 3)
    assert.equal(recorded[0]!.url, '/api/assistant/cluster/nodes/node-radar/wake')
    assert.deepEqual(recorded[0]!.body, { prompt: '重点排查缓存', reason: '用户触发' })
    assert.equal(recorded[1]!.url, '/api/assistant/cluster/nodes/node-radar/steer')
    assert.deepEqual(recorded[1]!.body, { message: '改查数据库慢查询' })
    assert.equal(recorded[2]!.url, '/api/assistant/cluster/edges/edge-1/test')
  })

  it('blocks all 3 cluster tools at delegationDepth > 0 without calling gateway', async () => {
    recorded.length = 0
    const worker = makeSession({ OPENCLAUDE_DELEGATION_DEPTH: '1' })
    const results = await Promise.all([
      handleAssistantClusterGet(worker, {}),
      handleAssistantClusterMutate(worker, { action: 'relayout' }),
      handleAssistantClusterOperate(worker, { action: 'wake_node', nodeId: 'node-radar' }),
    ])
    for (const res of results) {
      assert.equal('isError' in res && res.isError, true)
      assert.match(res.content[0]!.text, /ASSISTANT_ORCHESTRATOR_SINGLE_HOP_ONLY/)
    }

    await withInMemoryClient({ OPENCLAUDE_DELEGATION_DEPTH: '2' }, async (client) => {
      for (const name of [
        'assistant_cluster_get',
        'assistant_cluster_mutate',
        'assistant_cluster_operate',
      ]) {
        const res = await client.callTool({ name, arguments: { action: 'relayout' } })
        assert.equal(res.isError, true)
        assert.match(JSON.stringify(res.content), /ASSISTANT_ORCHESTRATOR_SINGLE_HOP_ONLY/)
      }
    })
    assert.equal(recorded.length, 0)
  })

  it('rejects invalid arguments before issuing HTTP requests', async () => {
    recorded.length = 0
    const s = makeSession()
    const invalid = await Promise.all([
      handleAssistantClusterMutate(s, {}),
      handleAssistantClusterMutate(s, { action: 'unknown_action' }),
      handleAssistantClusterMutate(s, { action: 'create_node' }),
      handleAssistantClusterMutate(s, { action: 'update_node', nodeId: 'node-radar' }),
      handleAssistantClusterMutate(s, { action: 'update_edge', edgeId: 'edge-1' }),
      handleAssistantClusterMutate(s, {
        action: 'batch',
        operations: [{ action: 'batch', operations: [] }],
      }),
      handleAssistantClusterOperate(s, {
        action: 'steer_node',
        nodeId: 'node-radar',
        message: '  ',
      }),
      handleAssistantClusterOperate(s, { action: 'test_edge' }),
    ])
    for (const res of invalid) {
      assert.equal('isError' in res && res.isError, true)
    }
    assert.equal(recorded.length, 0)
  })
})
