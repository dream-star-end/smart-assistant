/**
 * 商业版关闭 Taskboard (OC_TASKBOARD_ENABLED=0) 时 MCP 静态隐藏与拒调测试。
 * Run: npx tsx --test packages/mcp-memory/src/__tests__/taskboardDisabledMcp.test.ts
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'

import { createMcpMemoryServer } from '../memoryServer.js'
import { createMcpSessionContext } from '../sessionContext.js'
import { TASKBOARD_MCP_TOOLS, TOOLS, filterMemoryMcpTools } from '../toolDefs.js'

const EXPECTED_TASKBOARD_TOOLS = [
  'task_create',
  'task_update',
  'task_comment',
  'task_list',
  'task_get',
  'task_approve',
  'present_task_approval',
] as const

async function withInMemoryServer<T>(
  envOverrides: Record<string, string | undefined>,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const env: NodeJS.ProcessEnv = {
    OPENCLAUDE_AGENT_ID: 'main',
    OPENCLAUDE_ENGINE: 'ccb',
    OPENCLAUDE_DELEGATION_DEPTH: '0',
    OPENCLAUDE_GATEWAY_PORT: '9',
    OPENCLAUDE_GATEWAY_TOKEN: 'test-token',
    ...envOverrides,
  }
  const ctx = createMcpSessionContext(env)
  const handle = createMcpMemoryServer(ctx)
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'taskboard-disabled-test', version: '1.0.0' }, { capabilities: {} })
  await Promise.all([handle.server.connect(serverTransport), client.connect(clientTransport)])
  try {
    return await fn(client)
  } finally {
    await client.close()
    await handle.server.close()
    handle.dispose()
  }
}

describe('OC_TASKBOARD_ENABLED=0 MCP taskboard tool hiding & rejection', () => {
  it('TASKBOARD_MCP_TOOLS covers all 7 task_* and present_task_approval tools', () => {
    assert.deepEqual([...TASKBOARD_MCP_TOOLS].sort(), [...EXPECTED_TASKBOARD_TOOLS].sort())
    const filtered = filterMemoryMcpTools(TOOLS, { taskboardDisabled: true })
    const remainingNames = new Set(filtered.map((t) => t.name))
    for (const toolName of EXPECTED_TASKBOARD_TOOLS) {
      assert.equal(remainingNames.has(toolName), false, `expected ${toolName} to be filtered out`)
    }
    assert.equal(filtered.length, TOOLS.length - EXPECTED_TASKBOARD_TOOLS.length)
    assert.equal(remainingNames.has('create_reminder'), true)
    assert.equal(remainingNames.has('delegate_task'), true)
  })

  it('hides all 7 taskboard tools in ListTools and rejects CallTool when OC_TASKBOARD_ENABLED=0', async () => {
    await withInMemoryServer({ OC_TASKBOARD_ENABLED: '0' }, async (client) => {
      const { tools } = await client.listTools()
      const names = new Set(tools.map((t) => t.name))
      for (const toolName of EXPECTED_TASKBOARD_TOOLS) {
        assert.equal(names.has(toolName), false, `ListTools must hide ${toolName}`)
      }
      assert.equal(names.has('create_reminder'), true)
      assert.equal(names.has('skill_list'), true)

      for (const toolName of EXPECTED_TASKBOARD_TOOLS) {
        const res = await client.callTool({ name: toolName, arguments: { id: 'OCV5-1' } })
        assert.equal(res.isError, true, `CallTool(${toolName}) must fail when disabled`)
        const text = JSON.stringify(res.content)
        assert.match(text, /OC_TASKBOARD_ENABLED=0/)
        assert.match(text, new RegExp(toolName))
      }
    })
  })

  it('retains taskboard tools when OC_TASKBOARD_ENABLED is unset or "1"', async () => {
    for (const flag of [undefined, '1']) {
      await withInMemoryServer(
        flag === undefined ? {} : { OC_TASKBOARD_ENABLED: flag },
        async (client) => {
          const { tools } = await client.listTools()
          const names = new Set(tools.map((t) => t.name))
          for (const toolName of EXPECTED_TASKBOARD_TOOLS) {
            assert.equal(
              names.has(toolName),
              true,
              `ListTools must keep ${toolName} when OC_TASKBOARD_ENABLED=${String(flag)}`,
            )
          }
        },
      )
    }
  })
})
