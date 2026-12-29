import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'

const home = mkdtempSync(join(tmpdir(), 'oc-mcp-core-abort-'))
process.env.OPENCLAUDE_HOME = home
process.env.OC_MEMORY_POLICY_HOME = home
const { paths, writeMemoryTurnPolicy } = await import('@openclaude/storage')
const { createMcpMemoryServer } = await import('../memoryServer.js')
const { createMcpSessionContext } = await import('../sessionContext.js')
assert.equal(paths.home, home)
after(() => rmSync(home, { recursive: true, force: true }))

for (const deep of [false, true]) {
  test(`MCP cancellation reaches in-flight Core embeddings (deep=${deep})`, async t => {
    const agent = deep ? 'archive' : 'ordinary'
    const key = `agent:${agent}:webchat:dm:fixture`
    await writeMemoryTurnPolicy(key, { allowed: true, reason: 'explicit_continuity' })
    const dir = join(home, 'agents', agent, 'memory')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'ocean.md'),
      '---\nname: Harbor\ndescription: seaside\ntype: feedback\n---\nThe lighthouse is blue.')
    const ctx = createMcpSessionContext({
      OPENCLAUDE_AGENT_ID: agent, OPENCLAUDE_SESSION_KEY: key,
      OPENCLAUDE_ASSISTANT_ORCHESTRATOR: '1', OPENCLAUDE_ENGINE: 'antigravity',
      OC_SELFHOST_ENGINE_LOCAL_TURNS: '1', EMBEDDING_PROVIDER: 'gemini',
      EMBEDDING_API_KEY: 'fixture-only', EMBEDDING_MODEL: 'gemini-embedding-2', EMBEDDING_DIMENSIONS: '1536',
    })
    const handle = createMcpMemoryServer(ctx)
    const [a, b] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'cancel-test', version: '1' }, { capabilities: {} })
    const cancel = new AbortController()
    const sent: AbortSignal[] = []
    // A rejected client promise alone is not evidence of cancellation downstream.
    t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
      assert.ok(init.signal)
      sent.push(init.signal)
      cancel.abort('stop core lookup')
      await setImmediate()
      init.signal.throwIfAborted()
      return Response.json({ embedding: { values: Array(1536).fill(1) } })
    })
    try {
      await Promise.all([handle.server.connect(b), client.connect(a)])
      await assert.rejects(client.callTool({
        name: 'memory_core_search', arguments: { query: '海边负责指引船只的建筑什么颜色？', deep },
      }, undefined, { signal: cancel.signal }), /stop core lookup/)
      await setImmediate()
      assert.ok(sent.length > 0)
      assert.ok(sent.every(s => s.aborted), 'the model request must stop before its own timeout')
    } finally {
      await client.close()
      await handle.server.close()
      handle.dispose()
    }
  })
}

test('P2: MCP cancellation signal forwards to project_search', async t => {
  const ctx = createMcpSessionContext({
    OPENCLAUDE_AGENT_ID: 'main',
    OPENCLAUDE_SESSION_KEY: 'agent:main:webchat:dm:proj-cancel',
    OPENCLAUDE_PROJECT_ID: '11111111-1111-4111-8111-111111111111',
    OC_PROJECT_CONTEXT: '1',
    OC_P5_PROJECT_SEARCH: '1',
    OPENCLAUDE_GATEWAY_TOKEN: 'fixture-token',
  })
  const handle = createMcpMemoryServer(ctx)
  const [a, b] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'cancel-proj-test', version: '1' }, { capabilities: {} })
  const cancel = new AbortController()
  const sent: AbortSignal[] = []
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    assert.ok(init.signal)
    sent.push(init.signal)
    cancel.abort('stop project search')
    await setImmediate()
    init.signal.throwIfAborted()
    return Response.json({ hits: [] })
  })
  try {
    await Promise.all([handle.server.connect(b), client.connect(a)])
    await assert.rejects(
      client.callTool({ name: 'project_search', arguments: { query: 'roadmap' } }, undefined, { signal: cancel.signal }),
      /stop project search/,
    )
    await setImmediate()
    assert.equal(sent.length, 1)
    assert.equal(sent[0]!.aborted, true)
  } finally {
    await client.close()
    await handle.server.close()
    handle.dispose()
  }
})
