/**
 * OCV5-1228 Personal Assistant Orchestrator MCP tools unit tests.
 * Covers all 8 tools via InMemoryTransport + mock gateway HTTP server,
 * idempotent `operationId` derivation/passthrough (P0-3), `delegationDepth > 0`
 * single-hop enforcement (P0-5), parameter validation, `session_archive`
 * non-destructive semantics, and error formatting.
 *
 * Run: npx tsx --test packages/mcp-memory/src/__tests__/assistantTools.test.ts
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'

import { isAssistantOrchestratorMcpTool } from '@openclaude/protocol'
import { createMcpMemoryServer } from '../memoryServer.js'
import {
  deriveAssistantOperationId,
  handleAssistantDispatchAsync,
  handleAssistantSessionArchive,
  handleAssistantSessionCreate,
  handleAssistantSessionList,
  handleAssistantSessionPeek,
  handleAssistantSessionSendAsync,
  handleAssistantWorkerCancel,
  handleAssistantWorkerStatus,
  handleAssistantWorkerSteer,
} from '../memoryServerAssistant.js'
import type { McpMemorySession } from '../memoryServerSession.js'
import { createMcpSessionContext } from '../sessionContext.js'
import { MEMORY_MCP_ASSISTANT_TOOL_NAMES } from '../toolNames.js'

interface RecordedRequest {
  method: string
  url: string
  headers: Record<string, string | string[] | undefined>
  body: Record<string, unknown> | null
}

function parseTextJson(res: { content?: Array<{ type?: string; text?: string }> }): Record<string, unknown> {
  const text = res.content?.[0]?.text ?? ''
  return JSON.parse(text) as Record<string, unknown>
}

describe('assistant_* MCP tools (OCV5-1228)', () => {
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
          body: parsedBody,
        }
        recorded.push(entry)
        const reply = nextResponse
          ? nextResponse(entry)
          : { status: 200, body: { ok: true } }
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
      OPENCLAUDE_AGENT_ID: 'personal-butler',
      OPENCLAUDE_SESSION_KEY: 'agent:personal-butler:webchat:dm:sess-root-1',
      OPENCLAUDE_DELEGATION_DEPTH: '0',
      OPENCLAUDE_ENGINE: 'antigravity',
      OPENCLAUDE_GATEWAY_PORT: String(port),
      OPENCLAUDE_GATEWAY_TOKEN: 'test-gw-token',
      ...overrides,
    })
    return { ctx } as unknown as McpMemorySession
  }

  async function withInMemoryClient<T>(
    overrides: Record<string, string | undefined>,
    fn: (client: Client) => Promise<T>,
  ): Promise<T> {
    const ctx = createMcpSessionContext({
      OPENCLAUDE_AGENT_ID: 'personal-butler',
      OPENCLAUDE_SESSION_KEY: 'agent:personal-butler:webchat:dm:sess-root-1',
      OPENCLAUDE_DELEGATION_DEPTH: '0',
      OPENCLAUDE_ENGINE: 'antigravity',
      OPENCLAUDE_GATEWAY_PORT: String(port),
      OPENCLAUDE_GATEWAY_TOKEN: 'test-gw-token',
      ...overrides,
    })
    const handle = createMcpMemoryServer(ctx)
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'assistant-tools-test', version: '1.0.0' }, { capabilities: {} })
    await Promise.all([handle.server.connect(serverTransport), client.connect(clientTransport)])
    try {
      return await fn(client)
    } finally {
      await client.close()
      await handle.server.close()
      handle.dispose()
    }
  }

  it('ListTools exposes all 8 assistant_* tools at delegationDepth=0 and hides them at delegationDepth=1', async () => {
    await withInMemoryClient({ OPENCLAUDE_DELEGATION_DEPTH: '0' }, async (client) => {
      const { tools } = await client.listTools()
      const names = new Set(tools.map((t) => t.name))
      for (const name of MEMORY_MCP_ASSISTANT_TOOL_NAMES) {
        assert.equal(names.has(name), true, `expected ${name} in ListTools for root session`)
      }
    })

    await withInMemoryClient({ OPENCLAUDE_DELEGATION_DEPTH: '1' }, async (client) => {
      const { tools } = await client.listTools()
      const names = new Set(tools.map((t) => t.name))
      for (const name of MEMORY_MCP_ASSISTANT_TOOL_NAMES) {
        assert.equal(names.has(name), false, `expected ${name} hidden when delegationDepth > 0`)
      }
    })
  })

  it('keeps ordinary cross-session coordination distinct from the assistant end-turn hint', async () => {
    nextResponse = () => ({ status: 200, body: { ok: true, sessionCoordination: true, status: 'completed' } })
    const result = await handleAssistantSessionSendAsync(makeSession(), { sessionId: 'web-other', message: '继续' })
    const hint = String(parseTextJson(result).orchestratorHint)
    assert.match(hint, /不代表任务完成/)
    assert.doesNotMatch(hint, /结束本回合/)
  })

  it('dispatches all 8 tools to gateway with correct methods, paths, payloads, and orchestratorHint', async () => {
    recorded.length = 0
    nextResponse = (req) => {
      if (req.url === '/api/assistant/dispatch') {
        return {
          status: 200,
          body: {
            ok: true,
            operationId: req.body?.operationId,
            reused: false,
            jobId: 'dlgjob-101',
            agentId: 'coding-assistant',
            status: 'queued',
            message: '已派发后台任务',
          },
        }
      }
      if (req.url.startsWith('/api/assistant/inflight')) {
        return {
          status: 200,
          body: {
            ok: true,
            health: 'ok',
            runningCount: 1,
            needsUserCount: 0,
            unreadCompletedCount: 0,
            items: [{ id: 'dlgjob-101', kind: 'worker', agentId: 'coding-assistant', title: '修测试', state: 'running', liveHint: '正在运行单测' }],
            updatedAt: 1700000000000,
          },
        }
      }
      if (req.url === '/api/assistant/workers/dlgjob-101/cancel') {
        return { status: 200, body: { ok: true, jobId: 'dlgjob-101', status: 'cancelled' } }
      }
      if (req.url.startsWith('/api/assistant/sessions?')) {
        return { status: 200, body: { ok: true, sessions: [{ sessionId: 'sess-w1', title: '调研任务', archived: false }] } }
      }
      if (req.url === '/api/assistant/sessions/sess-w1/peek?limit=3') {
        return { status: 200, body: { ok: true, sessionId: 'sess-w1', messages: [{ role: 'assistant', preview: '已完成初稿' }] } }
      }
      if (req.url === '/api/assistant/sessions') {
        return { status: 201, body: { ok: true, sessionId: 'sess-w2', title: req.body?.title } }
      }
      if (req.url === '/api/assistant/sessions/sess-w2/send-async') {
        return { status: 202, body: { ok: true, sessionId: 'sess-w2', operationId: req.body?.operationId, status: 'queued' } }
      }
      if (req.url === '/api/assistant/sessions/sess-w2/archive') {
        return { status: 200, body: { ok: true, sessionId: 'sess-w2', archived: req.body?.archived, deleted: false } }
      }
      return { status: 404, body: { ok: false, error: 'unexpected path' } }
    }

    await withInMemoryClient({}, async (client) => {
      const dispatchRes = await client.callTool({
        name: 'assistant_dispatch_async',
        arguments: {
          goal: '帮我修复登录接口报错',
          context: '用户反馈 500 错误',
          targetAgentId: 'coding-assistant',
          effort: 'high',
          execMode: 'single_worker',
          notifyPolicy: 'quiet_pill',
          operationId: 'op-explicit-1',
        },
      })
      assert.notEqual(dispatchRes.isError, true)
      const dispatchJson = parseTextJson(dispatchRes as any)
      assert.equal(dispatchJson.jobId, 'dlgjob-101')
      assert.equal(dispatchJson.operationId, 'op-explicit-1')
      assert.match(String(dispatchJson.orchestratorHint), /立即用极简人话回复用户并结束本回合/)

      const statusRes = await client.callTool({
        name: 'assistant_worker_status',
        arguments: { jobId: 'dlgjob-101', includeCompleted: true },
      })
      assert.notEqual(statusRes.isError, true)
      assert.equal(parseTextJson(statusRes as any).runningCount, 1)

      const cancelRes = await client.callTool({
        name: 'assistant_worker_cancel',
        arguments: { jobId: 'dlgjob-101' },
      })
      assert.notEqual(cancelRes.isError, true)
      assert.equal(parseTextJson(cancelRes as any).status, 'cancelled')

      const listRes = await client.callTool({
        name: 'assistant_session_list',
        arguments: { includeArchived: false, limit: 10 },
      })
      assert.notEqual(listRes.isError, true)
      assert.equal(Array.isArray(parseTextJson(listRes as any).sessions), true)

      const peekRes = await client.callTool({
        name: 'assistant_session_peek',
        arguments: { sessionId: 'sess-w1', limit: 3 },
      })
      assert.notEqual(peekRes.isError, true)
      assert.equal(parseTextJson(peekRes as any).sessionId, 'sess-w1')

      const createRes = await client.callTool({
        name: 'assistant_session_create',
        arguments: {
          title: '竞品调研工作流',
          agentId: 'research-assistant',
          initialPrompt: '先搜集最近三个月动态',
          notifyPolicy: 'digest',
        },
      })
      assert.notEqual(createRes.isError, true)
      assert.equal(parseTextJson(createRes as any).sessionId, 'sess-w2')

      const sendRes = await client.callTool({
        name: 'assistant_session_send_async',
        arguments: {
          sessionId: 'sess-w2',
          message: '补充对比表格',
          notifyPolicy: 'immediate',
          operationId: 'op-send-1',
        },
      })
      assert.notEqual(sendRes.isError, true)
      assert.equal(parseTextJson(sendRes as any).operationId, 'op-send-1')

      // Default archived=true and never deletes data
      const archiveRes = await client.callTool({
        name: 'assistant_session_archive',
        arguments: { sessionId: 'sess-w2' },
      })
      assert.notEqual(archiveRes.isError, true)
      const archiveJson = parseTextJson(archiveRes as any)
      assert.equal(archiveJson.archived, true)
      assert.equal(archiveJson.deleted, false)

      // Unarchive (archived=false) is also supported
      const unarchiveRes = await client.callTool({
        name: 'assistant_session_archive',
        arguments: { sessionId: 'sess-w2', archived: false },
      })
      assert.notEqual(unarchiveRes.isError, true)
      assert.equal(parseTextJson(unarchiveRes as any).archived, false)
    })

    assert.equal(recorded.length, 9)
    assert.equal(recorded[0]!.method, 'POST')
    assert.equal(recorded[0]!.headers.authorization, 'Bearer test-gw-token')
    assert.equal(recorded[0]!.headers['x-delegation-depth'], '0')
    assert.equal(recorded[0]!.body?.operationId, 'op-explicit-1')
    assert.equal(recorded[1]!.method, 'GET')
    assert.equal(recorded[1]!.url, '/api/assistant/inflight?jobId=dlgjob-101&includeCompleted=true')
    assert.equal(recorded[2]!.url, '/api/assistant/workers/dlgjob-101/cancel')
    assert.equal(recorded[3]!.url, '/api/assistant/sessions?includeArchived=false&limit=10')
    assert.equal(recorded[4]!.url, '/api/assistant/sessions/sess-w1/peek?limit=3')
    assert.equal(recorded[5]!.url, '/api/assistant/sessions')
    assert.equal(recorded[6]!.url, '/api/assistant/sessions/sess-w2/send-async')
    assert.deepEqual(recorded[7]!.body, { archived: true })
    assert.deepEqual(recorded[8]!.body, { archived: false })
  })

  it('derives deterministic op-... operationId within 5s buckets and changes across buckets (P0-3)', async () => {
    const a = deriveAssistantOperationId({
      kind: 'dispatch',
      parentSessionKey: 'sess-p1',
      primaryText: '整理周报',
      targetId: 'office-assistant',
      nowMs: 10_100,
    })
    const b = deriveAssistantOperationId({
      kind: 'dispatch',
      parentSessionKey: 'sess-p1',
      primaryText: '整理周报',
      targetId: 'office-assistant',
      nowMs: 14_999,
    })
    const c = deriveAssistantOperationId({
      kind: 'dispatch',
      parentSessionKey: 'sess-p1',
      primaryText: '整理周报',
      targetId: 'office-assistant',
      nowMs: 15_000,
    })
    assert.equal(a.ok, true)
    assert.equal(b.ok, true)
    assert.equal(c.ok, true)
    if (a.ok && b.ok && c.ok) {
      assert.match(a.operationId, /^op-[0-9a-f]{24}$/)
      assert.equal(a.operationId, b.operationId)
      assert.notEqual(a.operationId, c.operationId)
    }

    // Also verify handler forwards identical derived operationId on retry within same 5s bucket
    recorded.length = 0
    nextResponse = (req) => ({
      status: 200,
      body: { ok: true, operationId: req.body?.operationId, reused: false },
    })
    const session = makeSession()
    await handleAssistantDispatchAsync(session, { goal: '分析日志' }, { nowMs: 20_050 })
    await handleAssistantDispatchAsync(session, { goal: '分析日志' }, { nowMs: 24_900 })
    await handleAssistantSessionSendAsync(session, { sessionId: 'sess-w9', message: '继续' }, { nowMs: 20_050 })
    await handleAssistantSessionSendAsync(session, { sessionId: 'sess-w9', message: '继续' }, { nowMs: 24_900 })

    assert.equal(recorded.length, 4)
    assert.equal(recorded[0]!.body?.operationId, recorded[1]!.body?.operationId)
    assert.match(String(recorded[0]!.body?.operationId), /^op-/)
    assert.equal(recorded[2]!.body?.operationId, recorded[3]!.body?.operationId)
    assert.notEqual(recorded[0]!.body?.operationId, recorded[2]!.body?.operationId)
  })

  it('blocks ALL 8 assistant tools when delegationDepth > 0 without hitting gateway (P0-5)', async () => {
    recorded.length = 0
    nextResponse = () => ({ status: 200, body: { ok: true } })

    const subSession = makeSession({ OPENCLAUDE_DELEGATION_DEPTH: '1' })
    const directResults = await Promise.all([
      handleAssistantDispatchAsync(subSession, { goal: 'nested' }),
      handleAssistantWorkerStatus(subSession, {}),
      handleAssistantWorkerCancel(subSession, { jobId: 'j1' }),
      handleAssistantSessionList(subSession, {}),
      handleAssistantSessionPeek(subSession, { sessionId: 's1' }),
      handleAssistantSessionCreate(subSession, { title: 't1' }),
      handleAssistantSessionSendAsync(subSession, { sessionId: 's1', message: 'hi' }),
      handleAssistantSessionArchive(subSession, { sessionId: 's1' }),
    ])
    for (const res of directResults) {
      assert.equal('isError' in res && res.isError, true)
      assert.match(res.content[0]!.text, /ASSISTANT_ORCHESTRATOR_SINGLE_HOP_ONLY/)
    }

    // Also verify via MCP CallTool bypass attempt (hidden tool called by name directly)
    await withInMemoryClient({ OPENCLAUDE_DELEGATION_DEPTH: '2' }, async (client) => {
      for (const name of MEMORY_MCP_ASSISTANT_TOOL_NAMES) {
        const res = await client.callTool({
          name,
          arguments: { goal: 'x', jobId: 'j1', sessionId: 's1', title: 't1', message: 'm1' },
        })
        assert.equal(res.isError, true, `CallTool(${name}) must be rejected at depth=2`)
        assert.match(JSON.stringify(res.content), /ASSISTANT_ORCHESTRATOR_SINGLE_HOP_ONLY/)
      }
    })
    assert.equal(recorded.length, 0, 'blocked depth > 0 calls must never reach gateway HTTP')
  })

  it('validates parameters and blocks self-session send-async without calling gateway', async () => {
    recorded.length = 0
    const s = makeSession()

    const invalidCases = await Promise.all([
      handleAssistantDispatchAsync(s, {}),
      handleAssistantDispatchAsync(s, { task: 'misplaced' }),
      handleAssistantDispatchAsync(s, { goal: 'ok', effort: 'turbo' }),
      handleAssistantDispatchAsync(s, { goal: 'ok', execMode: 'direct' }),
      handleAssistantDispatchAsync(s, { goal: 'ok', notifyPolicy: 'sms' }),
      handleAssistantDispatchAsync(s, { goal: 'ok', operationId: 123 }),
      handleAssistantWorkerStatus(s, { includeCompleted: 'yes' }),
      handleAssistantWorkerCancel(s, { jobId: '  ' }),
      handleAssistantSessionList(s, { limit: 0 }),
      handleAssistantSessionList(s, { limit: 51 }),
      handleAssistantSessionList(s, { includeArchived: 'true' }),
      handleAssistantSessionPeek(s, { sessionId: '' }),
      handleAssistantSessionPeek(s, { sessionId: 's1', limit: 11 }),
      handleAssistantSessionCreate(s, { title: '   ' }),
      handleAssistantSessionCreate(s, { title: 'ok', initialPrompt: 42 }),
      handleAssistantSessionSendAsync(s, { sessionId: s.ctx.sessionKey, message: 'loop!' }),
      handleAssistantSessionSendAsync(s, { sessionId: 's2', message: '' }),
      handleAssistantSessionArchive(s, { sessionId: 's2', archived: 'false' }),
    ])

    for (const res of invalidCases) {
      assert.equal('isError' in res && res.isError, true)
    }
    assert.equal(recorded.length, 0, 'validation errors must fail before HTTP call')
  })

  it('formats gateway HTTP errors, ok:false payloads, and transport errors cleanly', async () => {
    const s = makeSession()

    nextResponse = () => ({
      status: 403,
      body: { ok: false, code: 'ASSISTANT_SINGLE_HOP_FORBIDDEN', error: 'cross-session loop blocked' },
    })
    const err403 = await handleAssistantSessionSendAsync(s, { sessionId: 'sess-x', message: 'ping' })
    assert.equal('isError' in err403 && err403.isError, true)
    assert.match(err403.content[0]!.text, /ASSISTANT_SINGLE_HOP_FORBIDDEN/)
    assert.match(err403.content[0]!.text, /HTTP 403/)

    nextResponse = () => ({
      status: 200,
      body: { ok: false, error: 'operationId conflict with different goal' },
    })
    const errOkFalse = await handleAssistantDispatchAsync(s, { goal: 'conflict', operationId: 'op-dup' })
    assert.equal('isError' in errOkFalse && errOkFalse.isError, true)
    assert.match(errOkFalse.content[0]!.text, /operationId conflict with different goal/)

    // Unreachable port -> transport error formatting with ECONNREFUSED
    const deadSession = makeSession({ OPENCLAUDE_GATEWAY_PORT: '9' })
    const errNet = await handleAssistantWorkerStatus(deadSession, {})
    assert.equal('isError' in errNet && errNet.isError, true)
    assert.match(errNet.content[0]!.text, /个人助理网关请求失败/)
  })

  it('enforces OPENCLAUDE_ASSISTANT_ORCHESTRATOR=1 allowlist in ListTools and fail-closed CallTool', async () => {
    recorded.length = 0
    nextResponse = () => ({ status: 200, body: { ok: true, items: [] } })

    await withInMemoryClient(
      { OPENCLAUDE_ASSISTANT_ORCHESTRATOR: '1', OPENCLAUDE_REMOTE_SWARM_ENABLED: '1' },
      async (client) => {
        const { tools } = await client.listTools()
        const names = new Set(tools.map((t) => t.name))
        assert.ok(tools.length > 0)
        for (const t of tools) {
          assert.equal(isAssistantOrchestratorMcpTool(t.name), true, `unexpected tool listed: ${t.name}`)
        }
        assert.equal(names.has('assistant_dispatch_async'), true)
        assert.equal(names.has('assistant_confirmation_resolve'), true)
        assert.equal(names.has('task_approve'), true)
        assert.equal(names.has('memory_core_search'), true)
        const badDepth = await client.callTool({
          name: 'memory_core_search', arguments: { query: 'test', deep: 'true' },
        })
        assert.equal(badDepth.isError, true)
        assert.match(JSON.stringify(badDepth.content), /deep must be a boolean/)
        assert.equal(names.has('memory_session_search'), true)
        assert.equal(names.has('memory_archival_search'), true)
        assert.equal(names.has('media_search'), true)
        assert.equal(names.has('media_index'), false)
        assert.equal(names.has('oc_bash'), false)
        assert.equal(names.has('delegate_task'), false)
        assert.equal(names.has('skill_save'), false)
        assert.equal(names.has('skill_delete'), false)
        assert.equal(names.has('swarm'), false)

        for (const blocked of [
          'oc_bash',
          'oc_grep',
          'delegate_task',
          'delegate_tasks',
          'skill_save',
          'skill_delete',
          'media_index',
          'archival_add',
          'archival_delete',
          'swarm',
          'nonexistent_tool',
        ]) {
          const res = await client.callTool({ name: blocked, arguments: { command: 'ls', goal: 'x' } })
          assert.equal(res.isError, true, `${blocked} must be rejected in orchestrator mode`)
          assert.match(JSON.stringify(res.content), /ASSISTANT_ORCHESTRATOR_TOOL_FORBIDDEN/)
        }

        const okStatus = await client.callTool({ name: 'assistant_worker_status', arguments: {} })
        assert.notEqual(okStatus.isError, true)

        // Read-only memory tools are allowed and dispatched directly to memoryTools handlers
        for (const memTool of ['memory_core_search', 'memory_session_search', 'memory_archival_search']) {
          const emptyErr = await client.callTool({ name: memTool, arguments: { query: '   ' } })
          assert.equal(emptyErr.isError, true)
          assert.doesNotMatch(JSON.stringify(emptyErr.content), /ASSISTANT_ORCHESTRATOR_TOOL_FORBIDDEN/)

          const okSearch = await client.callTool({
            name: memTool,
            arguments: { query: 'ocv5-1252-phase2b-nonexistent-probe', limit: 3 },
          })
          assert.notEqual(okSearch.isError, true, `${memTool} should execute read-only search cleanly`)
        }
      },
    )

    // Positive control: normal/worker sessions retain full toolset and omit orchestrator-only memory tools
    await withInMemoryClient({ OPENCLAUDE_ASSISTANT_ORCHESTRATOR: '0' }, async (client) => {
      const { tools } = await client.listTools()
      const names = new Set(tools.map((t) => t.name))
      assert.equal(names.has('oc_bash'), true)
      assert.equal(names.has('delegate_task'), true)
      assert.equal(names.has('task_approve'), true)
      assert.equal(names.has('memory_core_search'), false)
    })
  })

  it('direct_reply instructs the orchestrator to answer now, not acknowledge a job', async () => {
    nextResponse = () => ({ status: 200, body: { ok: true, status: 'direct_reply', jobId: '' } })
    const result = await handleAssistantDispatchAsync(makeSession({ OPENCLAUDE_ASSISTANT_ORCHESTRATOR: '1' }), { goal: '总结这份文档' })
    assert.notEqual('isError' in result && result.isError, true, result.content[0]?.text)
    const reply = parseTextJson(result)
    assert.equal(reply.jobId, '')
    assert.match(String(reply.orchestratorHint), /直接给出答案/)
    assert.doesNotMatch(String(reply.orchestratorHint), /立即用极简人话回复用户并结束/)
  })

  it('dispatches exactly once when the gateway retires an idle socket during a memory lookup', async () => {
    const session = makeSession({ OPENCLAUDE_ASSISTANT_ORCHESTRATOR: '1' })
    nextResponse = () => ({ status: 200, body: { ok: true, items: [] } })
    const status = await handleAssistantWorkerStatus(session, {})
    assert.notEqual('isError' in status && status.isError, true, status.content[0]?.text)
    recorded.length = 0
    // Close the server side before the agent processes the peer's FIN. No sleep.
    server.closeIdleConnections()
    nextResponse = () => ({ status: 200, body: { ok: true, status: 'direct_reply', jobId: '' } })
    const result = await handleAssistantDispatchAsync(session, { goal: '总结这份文档' })
    assert.notEqual('isError' in result && result.isError, true, result.content[0]?.text)
    assert.equal(parseTextJson(result).status, 'direct_reply')
    assert.deepEqual(recorded.map(r => r.method), ['POST'])
  })

  it('refuses model confirmation on assistant_dispatch_async and returns confirmation guidance when requiresConfirmation=true', async () => {
    recorded.length = 0
    const s = makeSession({ OPENCLAUDE_ASSISTANT_ORCHESTRATOR: '1' })

    const invalidConfirmed = await handleAssistantDispatchAsync(s, { goal: '清理数据', confirmed: 'yes' })
    assert.equal('isError' in invalidConfirmed && invalidConfirmed.isError, true)
    assert.equal(recorded.length, 0)

    nextResponse = (req) => {
      if (!req.body?.confirmed) {
        return {
          status: 200,
          body: {
            ok: true,
            operationId: req.body?.operationId,
            reused: false,
            jobId: '',
            agentId: 'platform-admin-ops',
            status: 'needs_user',
            requiresConfirmation: true,
            confirmationReason: '涉及批量删除生产缓存，请先征得用户确认',
            message: '需要确认',
          },
        }
      }
      return {
        status: 200,
        body: {
          ok: true,
          operationId: req.body?.operationId,
          reused: false,
          jobId: 'dlgjob-confirmed-1',
          agentId: 'platform-admin-ops',
          status: 'queued',
          message: '已派发',
        },
      }
    }

    const needConfirmRes = await handleAssistantDispatchAsync(s, {
      goal: '清理缓存',
      operationId: 'op-confirm-1',
    })
    assert.notEqual('isError' in needConfirmRes && needConfirmRes.isError, true)
    const needConfirmJson = parseTextJson(needConfirmRes as any)
    assert.equal(needConfirmJson.requiresConfirmation, true)
    assert.match(String(needConfirmJson.orchestratorHint), /原确认卡/)
    assert.match(String(needConfirmJson.orchestratorHint), /涉及批量删除生产缓存/)

    const confirmedRes = await handleAssistantDispatchAsync(s, {
      goal: '清理缓存',
      operationId: 'op-confirm-2',
      confirmed: true,
    })
    assert.equal('isError' in confirmedRes && confirmedRes.isError, true)
    assert.equal(recorded.length, 1)
  })

  it('Phase 3A P0-2: assistant_worker_steer dispatches POST /api/assistant/workers/:jobId/steer, validates args, enforces single-hop, and exposes budget confirmation hint', async () => {
    recorded.length = 0
    nextResponse = (req) => {
      if (req.url === '/api/assistant/workers/dlgjob-live-1/steer') {
        return {
          status: 200,
          body: {
            ok: true,
            mode: 'cancel_and_redispatch',
            jobId: 'dlgjob-live-2',
            replacedJobId: 'dlgjob-live-1',
            agentId: 'coding-assistant',
            status: 'running',
            message: '已按你的最新补充要求调整后台任务并继续执行。',
          },
        }
      }
      if (req.url === '/api/assistant/dispatch') {
        return {
          status: 200,
          body: {
            ok: true,
            operationId: req.body?.operationId,
            reused: false,
            jobId: '',
            agentId: 'research-assistant',
            status: 'needs_user',
            confirmationId: 'cfm-budget-mcp',
            confirmationKind: 'budget',
            requiresConfirmation: true,
            confirmationReason: '该任务预计耗时较长且额度消耗较高',
            message: '需要确认预算',
          },
        }
      }
      return { status: 404, body: { ok: false, error: 'unexpected' } }
    }

    // Through real MCP InMemoryTransport in orchestrator mode
    await withInMemoryClient({ OPENCLAUDE_ASSISTANT_ORCHESTRATOR: '1' }, async (client) => {
      const { tools } = await client.listTools()
      assert.equal(tools.some((t) => t.name === 'assistant_worker_steer'), true)

      const steerRes = await client.callTool({
        name: 'assistant_worker_steer',
        arguments: { jobId: 'dlgjob-live-1', message: '补充增加边缘用例覆盖' },
      })
      assert.notEqual(steerRes.isError, true)
      const json = parseTextJson(steerRes as any)
      assert.equal(json.mode, 'cancel_and_redispatch')
      assert.equal(json.jobId, 'dlgjob-live-2')
      assert.equal(json.replacedJobId, 'dlgjob-live-1')
      assert.match(String(json.orchestratorHint), /立即用极简人话回复用户并结束本回合/)
    })
    assert.equal(recorded.length, 1)
    assert.equal(recorded[0]?.method, 'POST')
    assert.equal(recorded[0]?.url, '/api/assistant/workers/dlgjob-live-1/steer')
    assert.equal(recorded[0]?.body?.message, '补充增加边缘用例覆盖')
    assert.equal(recorded[0]?.body?.parentSessionKey, 'agent:personal-butler:webchat:dm:sess-root-1')

    // Validation & single-hop enforcement
    const rootSession = makeSession({ OPENCLAUDE_DELEGATION_DEPTH: '0' })
    const badEmpty = await handleAssistantWorkerSteer(rootSession, { jobId: 'dlgjob-live-1', message: '   ' })
    assert.equal('isError' in badEmpty && badEmpty.isError, true)
    const badNul = await handleAssistantWorkerSteer(rootSession, { jobId: 'dlgjob-live-1', message: 'a\0b' })
    assert.equal('isError' in badNul && badNul.isError, true)
    const badLong = await handleAssistantWorkerSteer(rootSession, {
      jobId: 'dlgjob-live-1',
      message: 'x'.repeat(16_001),
    })
    assert.equal('isError' in badLong && badLong.isError, true)

    const workerSession = makeSession({ OPENCLAUDE_DELEGATION_DEPTH: '1' })
    const hopBlocked = await handleAssistantWorkerSteer(workerSession, {
      jobId: 'dlgjob-live-1',
      message: '越权插话',
    })
    assert.equal('isError' in hopBlocked && hopBlocked.isError, true)
    assert.match(JSON.stringify(hopBlocked), /ASSISTANT_ORCHESTRATOR_SINGLE_HOP_ONLY/)

    // OCV5-1361: confirmation hint guides verbal resolution via assistant_confirmation_resolve (no budget/light copy)
    const cfmRes = await handleAssistantDispatchAsync(rootSession, {
      goal: '深度多维竞品研报',
      operationId: 'op-budget-mcp-1',
    })
    const cfmJson = parseTextJson(cfmRes as any)
    assert.match(String(cfmJson.orchestratorHint), /assistant_confirmation_resolve/)
    assert.doesNotMatch(String(cfmJson.orchestratorHint), /高耗任务预算|轻量快速执行/)

    // assistant_confirmation_resolve dispatches POST /api/assistant/confirmations/:id/resolve with userApprovalQuote
    recorded.length = 0
    nextResponse = () => ({ status: 200, body: { ok: true, confirmationId: 'cfm-1', action: 'confirm', resolvedVia: 'verbal_approval' } })
    const { handleAssistantConfirmationResolve } = await import('../memoryServerAssistant.js')
    const resolved = await handleAssistantConfirmationResolve(rootSession, {
      confirmationId: 'turn_permission:req-1',
      action: 'confirm',
      userApprovalQuote: '用户说同意继续执行',
    })
    assert.equal('isError' in resolved && resolved.isError, false)
    assert.equal(recorded.length, 1)
    assert.equal(recorded[0]?.method, 'POST')
    assert.equal(recorded[0]?.url, '/api/assistant/confirmations/turn_permission%3Areq-1/resolve')
    assert.equal(recorded[0]?.body?.action, 'confirm')
    assert.equal(recorded[0]?.body?.userApprovalQuote, '用户说同意继续执行')

    const missingQuote = await handleAssistantConfirmationResolve(rootSession, {
      confirmationId: 'cfm-1',
      action: 'confirm',
      userApprovalQuote: '   ',
    })
    assert.equal('isError' in missingQuote && missingQuote.isError, true)

    const workerResolveBlocked = await handleAssistantConfirmationResolve(workerSession, {
      confirmationId: 'cfm-1',
      action: 'confirm',
      userApprovalQuote: '同意',
    })
    assert.equal('isError' in workerResolveBlocked && workerResolveBlocked.isError, true)
    assert.match(JSON.stringify(workerResolveBlocked), /ASSISTANT_ORCHESTRATOR_SINGLE_HOP_ONLY/)
  })

  it('hides assistant_* tools in commercial non-orchestrator sessions and normalizes canonical sessionKey on peek/send/archive', async () => {
    // Commercial ordinary webchat session must hide assistant_* tools (avoids 100% 403 errors)
    await withInMemoryClient(
      {
        OPENCLAUDE_V3_MASTER_BASE_URL: 'http://127.0.0.1:18790',
        OPENCLAUDE_DELEGATION_DEPTH: '0',
      },
      async (client) => {
        const { tools } = await client.listTools()
        const names = new Set(tools.map((t) => t.name))
        for (const name of MEMORY_MCP_ASSISTANT_TOOL_NAMES) {
          assert.equal(names.has(name), false, `commercial ordinary session must hide ${name}`)
        }
      },
    )

    // Commercial assistant orchestrator retains assistant_* tools
    await withInMemoryClient(
      {
        OPENCLAUDE_V3_MASTER_BASE_URL: 'http://127.0.0.1:18790',
        OPENCLAUDE_ASSISTANT_ORCHESTRATOR: '1',
        OPENCLAUDE_DELEGATION_DEPTH: '0',
      },
      async (client) => {
        const { tools } = await client.listTools()
        const names = new Set(tools.map((t) => t.name))
        assert.equal(names.has('assistant_session_peek'), true)
      },
    )

    // Personal selfhost retains assistant_* tools for session coordination
    await withInMemoryClient(
      {
        OPENCLAUDE_V3_MASTER_BASE_URL: 'http://127.0.0.1:18790',
        OC_SELFHOST_ENGINE_LOCAL_TURNS: '1',
        OPENCLAUDE_DELEGATION_DEPTH: '0',
      },
      async (client) => {
        const { tools } = await client.listTools()
        const names = new Set(tools.map((t) => t.name))
        assert.equal(names.has('assistant_session_peek'), true)
      },
    )

    // Full canonical sessionKey passed to peek/send/archive is normalized to bare peerId
    recorded.length = 0
    nextResponse = () => ({ status: 200, body: { ok: true, sessionId: 'web-peer-99', messages: [] } })
    const s = makeSession({ OPENCLAUDE_ASSISTANT_ORCHESTRATOR: '1' })
    const peekRes = await handleAssistantSessionPeek(s, {
      sessionId: 'agent:main:webchat:dm:web-peer-99',
      limit: 3,
    })
    assert.notEqual('isError' in peekRes && peekRes.isError, true)
    assert.equal(recorded[0]?.url, '/api/assistant/sessions/web-peer-99/peek?limit=3')

    const archRes = await handleAssistantSessionArchive(s, {
      sessionId: 'agent:main:webchat:dm:web-peer-99',
      archived: true,
    })
    assert.notEqual('isError' in archRes && archRes.isError, true)
    assert.equal(recorded[1]?.url, '/api/assistant/sessions/web-peer-99/archive')

    // Self-loop guard catches both full sessionKey and bare peerId of current orchestrator session
    const selfLoop = await handleAssistantSessionSendAsync(s, {
      sessionId: 'sess-root-1',
      message: 'loop',
    })
    assert.equal('isError' in selfLoop && selfLoop.isError, true)
    assert.match(JSON.stringify(selfLoop), /ASSISTANT_ORCHESTRATOR_SINGLE_HOP_ONLY/)
  })
})
