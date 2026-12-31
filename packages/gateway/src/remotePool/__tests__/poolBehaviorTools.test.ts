import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { remotePoolBackendOf, type RemotePoolBinding } from '@openclaude/protocol'
import type { OpenClaudeConfig } from '@openclaude/storage'
import { collectConfiguredMcpTools } from '../../learningContextBuilder.js'
import { RemoteContainerLane } from '../containerLane.js'
import { RemoteEngineAdapter } from '../remoteEngineAdapter.js'
import { handleLaneHostPermission } from '../remoteToolHostLifecycle.js'

function bindingFor(engine: 'codex' | 'antigravity'): RemotePoolBinding {
  const upstreamModel = engine === 'codex' ? 'gpt-6.3-astra' : 'gemini-4-neon'
  return {
    version: 4, backendKind: 'remote-driver-v4', operationId: randomUUID(), runId: randomUUID(),
    uid: '3', containerDbId: '42', dockerId: 'fixture', sessionKey: 'agent:main:webchat:dm:pool-tools',
    canonicalModel: engine === 'codex' ? 'gpt-6.3-astra-remote' : 'antigravity-gemini-4-neon-remote',
    upstreamModel, engineId: engine, driverId: engine, authorityEngine: engine, driverVersion: '1.0.0',
    driverDigest: 'a'.repeat(64), coreDigest: 'b'.repeat(64), probeFingerprint: 'c'.repeat(64),
    manifestSha256: 'd'.repeat(64), generation: '1', profileId: randomUUID(), authEpoch: 'epoch-1',
    capability: 'e'.repeat(64), expiresAt: Date.now() + 600_000,
  }
}

for (const engine of ['codex', 'antigravity'] as const) {
  test(`T01 ${engine}: warm adapter updates the actual catalog A → B → A without retaining withdrawn tools`, async t => {
    const binding = bindingFor(engine)
    const root = await mkdtemp(join(tmpdir(), 'pool-tools-'))
    const config: OpenClaudeConfig = {
      version: 1, gateway: { bind: '127.0.0.1', port: 0, accessToken: '' },
      auth: { mode: 'subscription', claudeCodePath: root }, channels: { webchat: { enabled: true } },
      defaults: { permissionMode: 'default', model: binding.canonicalModel },
      toolsets: { A: ['one'], B: ['two'], shared: [], 'A,shared': ['two'] },
      // The dot requires an opaque wire alias; resolving it checks the compiled mapping.
      mcpServers: [{ id: 'one', tools: ['Read.A'] }, { id: 'two', tools: ['Read.B'] }],
    }
    let opened = 0
    let closed = 0
    // Substitute the external tools only; the adapter, lane, MCP filter, warm
    // invalidation, compiled catalog and alias lookup are the production path.
    const adapter: RemoteEngineAdapter = new RemoteEngineAdapter({
      agentId: 'main', agentBaseDir: root, sessionKey: binding.sessionKey, model: binding.canonicalModel,
      config, executionBackend: remotePoolBackendOf(binding), agentToolsets: ['shared', 'A'],
    }, {
      binding, keyring: new Map(), executionRoot: root, standbyPool: false,
      call: async () => { throw new Error('preheat must not use remote RPC') },
      toolContextFactory: async () => ({
        profile: { cwd: root, mcpConfigPath: null, settingsPath: null, disallowedTools: [] },
        env: {}, platformPrompt: 'isolated tools', cleanup() {},
      }),
      hostFactory: () => {
        opened++
        const { configuredTools } = collectConfiguredMcpTools({
          config, agentToolsets: lane.toolsets, effectiveProvider: undefined, readOnly: false,
        })
        return {
          async tools() {
            return configuredTools.map(name => ({ name, description: name, inputSchema: { type: 'object' } }))
          },
          async execute() { throw new Error('preheat must not execute tools') },
          async close() { closed++ },
        }
      },
    })
    // Remote lane lifetime belongs to its binding, never local turn hints.
    assert.equal('retireIdleForTurn' in adapter, false)
    const { lane } = adapter as unknown as { lane: RemoteContainerLane }
    assert.ok(lane instanceof RemoteContainerLane)
    t.after(async () => {
      try { await adapter.restartForConfigChange() }
      finally { await rm(root, { recursive: true, force: true }) }
    })
    async function expectOnly(name: string, hosts: number) {
      await adapter.preheat()
      assert.equal(lane.resolveClientToolName('t0'), name)
      assert.equal(lane.resolveClientToolName('t1'), 't1', 'the withdrawn tool must not be in the catalog')
      assert.equal(opened, hosts)
      assert.equal(closed, hosts - 1)
    }
    await expectOnly('Read.A', 1)
    adapter.setToolsets(['A', 'shared'])
    await expectOnly('Read.A', 1)
    const selection = ['B']
    adapter.setToolsets(selection)
    selection.push('A')
    await expectOnly('Read.B', 2)
    assert.deepEqual(adapter.toolsets, ['B'])
    adapter.setToolsets(['shared', 'A'])
    await expectOnly('Read.A', 3)
    adapter.setToolsets(['A,shared'])
    await expectOnly('Read.B', 4)
  })
}

test('T02 remote Codex rejects native MCP approval RPC; ordinary ToolHost questions are still interactive', async () => {
  const dir = fileURLToPath(new URL('../../../../../scripts/agent-remote/', import.meta.url))
  const raw = execFileSync('python3', ['-I', '-B', '-c', `
import json, sys
sys.path.insert(0, sys.argv[1])
from drivers import codex
print(json.dumps(codex.decode('native', sys.stdin.buffer.read(), {})))
`, dir], {
    input: JSON.stringify({
      id: 1, method: 'mcpServer/elicitation/request',
      params: {
        mode: 'form', message: 'confirm', serverName: 'fixture', requestedSchema: { type: 'object', properties: {} },
        _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'read' },
      },
    }),
    encoding: 'utf8',
  })
  const decoded = JSON.parse(raw)
  assert.deepEqual(decoded.securityEvents, [{
    kind: 'disallowedItem', reason: 'server_request_rejected', itemType: 'mcpServer/elicitation/request',
  }])
  assert.deepEqual(decoded.controlReplies, [])
  assert.equal(decoded.pendingToolRequest, undefined)

  const question = { tool_name: 'AskUserQuestion', tool_use_id: 'question-1', input: { questions: [{ question: 'Color?' }] } }
  const abort = new AbortController()
  const answer = { behavior: 'allow', updatedInput: { answers: { 'Color?': 'Blue' } } }
  const reply = await handleLaneHostPermission({
    raw: question, isStopping: () => false, turn: {
      abort, cancelRequested: false, onPermission: async request => {
        assert.equal(request.toolName, question.tool_name)
        assert.deepEqual(request.input, question.input)
        return answer
      },
    },
  })
  assert.deepEqual(reply, { ...answer, toolUseID: question.tool_use_id })
  abort.abort()
  await assert.rejects(handleLaneHostPermission({
    raw: question, isStopping: () => false,
    turn: { abort, cancelRequested: false, onPermission: async () => answer },
  }), /REMOTE_PERMISSION_PROMPT_UNSUPPORTED/)
})
