/**
 * OCV5-980 Step 1 回归测试：
 * 1. 锁住 openclaude-memory 28 个常规工具 schema 体积上限（≤18,000 B），防止回弹至 29 KB；
 * 2. 验证纯函数 filterMemoryMcpTools 及真实 MCP stdio 进程对 OPENCLAUDE_MCP_MEMORY_DISABLE
 *    与 OPENCLAUDE_DELEGATION_DEPTH > 0 的静态按需收敛；
 * 3. 锁定 CCB getSearchExtraToolsMode 默认返回 'tst'（非核心/第三方 MCP 工具默认按需加载）。
 *
 * Run: npx tsx --test packages/mcp-memory/src/__tests__/toolSchemaSlim.test.ts
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

import {
  SUBAGENT_HIDDEN_MCP_TOOLS,
  TOOLS,
  filterMemoryMcpTools,
  parseDisabledMemoryMcpTools,
} from '../toolDefs.js'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')

describe('OCV5-980: MCP tool schema slimming & static filtering', () => {
  it('keeps JSON.stringify(TOOLS) UTF-8 size <= 18,000 B (target <= 17,500 B)', () => {
    const serialized = JSON.stringify(TOOLS)
    const bytes = Buffer.byteLength(serialized, 'utf8')
    assert.ok(
      bytes <= 18_000,
      `TOOLS schema bloated to ${bytes} B (> 18,000 B budget); trim verbose descriptions`,
    )
    assert.ok(
      bytes <= 17_500,
      `TOOLS schema is ${bytes} B (exceeds 17,500 B Step 1 target)`,
    )
  })

  it('parseDisabledMemoryMcpTools trims entries, drops blanks, and keeps non-empty names', () => {
    assert.deepEqual([...parseDisabledMemoryMcpTools(undefined)], [])
    assert.deepEqual([...parseDisabledMemoryMcpTools('  , , ')], [])
    assert.deepEqual(
      [...parseDisabledMemoryMcpTools(' request_review , , consult_advisor, nonexistent_tool ')],
      ['request_review', 'consult_advisor', 'nonexistent_tool'],
    )
  })

  it('filterMemoryMcpTools applies OPENCLAUDE_MCP_MEMORY_DISABLE without disturbing other tools', () => {
    const filtered = filterMemoryMcpTools(TOOLS, {
      disableRaw: ' request_review , create_reminder , , unknown_fake_tool ',
    })
    const names = filtered.map((t) => t.name)
    assert.equal(names.includes('request_review'), false)
    assert.equal(names.includes('create_reminder'), false)
    assert.equal(names.length, TOOLS.length - 2)
    assert.equal(names.includes('delegate_task'), true)
    assert.equal(names.includes('skill_search'), true)
    assert.equal(names.includes('list_reminders'), true)
  })

  it('filterMemoryMcpTools converges subagent tools when delegationDepth > 0 (except readOnly/eval)', () => {
    const subagent = filterMemoryMcpTools(TOOLS, { delegationDepth: 1 })
    const subNames = new Set(subagent.map((t) => t.name))
    for (const hidden of [
      'request_review',
      'consult_advisor',
      'create_reminder',
      'update_reminder',
      'delete_reminder',
      'task_approve',
    ]) {
      assert.equal(SUBAGENT_HIDDEN_MCP_TOOLS.has(hidden), true)
      assert.equal(subNames.has(hidden), false, `subagent should hide ${hidden}`)
    }
    assert.equal(subNames.has('delegate_task'), true)
    assert.equal(subNames.has('skill_search'), true)
    assert.equal(subNames.has('task_list'), true)
    assert.equal(subNames.has('list_reminders'), true)

    // Root session (depth=0) keeps all tools
    const rootList = filterMemoryMcpTools(TOOLS, { delegationDepth: 0 })
    assert.equal(rootList.length, TOOLS.length)

    // Advisor read-only or skill eval mode skips subagent hiding (preserves consult_advisor in read-only)
    const roSubagent = filterMemoryMcpTools(TOOLS, { delegationDepth: 1, advisorReadOnly: true })
    assert.equal(roSubagent.some((t) => t.name === 'consult_advisor'), true)

    const evalSubagent = filterMemoryMcpTools(TOOLS, { delegationDepth: 1, skillEvalMode: true })
    assert.equal(evalSubagent.length, TOOLS.length)
  })

  it('locks CCB getSearchExtraToolsMode default to "tst" (on-demand deferred MCP loading)', () => {
    const src = readFileSync(join(root, 'claude-code-best/src/utils/searchExtraTools.ts'), 'utf8')
    const fnMatch = /export function getSearchExtraToolsMode\(\): SearchExtraToolsMode \{([\s\S]*?)\n\}/.exec(src)
    assert.ok(fnMatch, 'getSearchExtraToolsMode definition must exist')
    assert.match(
      fnMatch[1]!,
      /return 'tst'\s*\/\/\s*default:/,
      'CCB SearchExtraTools must default to "tst" so third-party MCP tools stay deferred',
    )
    const runnerSrc = readFileSync(join(root, 'packages/gateway/src/subprocessRunner.ts'), 'utf8')
    assert.match(runnerSrc, /OPENCLAUDE_ENGINE:\s*'ccb'/, 'CCB subprocessRunner must pass OPENCLAUDE_ENGINE=ccb')
  })

  it('real MCP stdio ListTools honors OPENCLAUDE_MCP_MEMORY_DISABLE and OPENCLAUDE_DELEGATION_DEPTH > 0', { timeout: 60_000 }, async () => {
    const home = await mkdtemp(join(tmpdir(), 'oc-mcp-slim-'))
    const baseEnv: Record<string, string> = {
      PATH: process.env.PATH ?? '',
      HOME: home,
      OPENCLAUDE_HOME: home,
      OPENCLAUDE_AGENT_ID: 'main',
      OPENCLAUDE_ENGINE: 'ccb',
      OPENCLAUDE_GATEWAY_PORT: '9',
      OPENCLAUDE_GATEWAY_TOKEN: 'test-token',
    }
    const listWithEnv = async (extra: Record<string, string>): Promise<string[]> => {
      const transport = new StdioClientTransport({
        command: join(root, 'node_modules/.bin/tsx'),
        args: ['packages/mcp-memory/src/index.ts'],
        cwd: root,
        env: { ...baseEnv, ...extra },
        stderr: 'pipe',
      })
      const client = new Client({ name: 'tool-schema-slim-test', version: '1.0.0' }, { capabilities: {} })
      try {
        await client.connect(transport)
        const { tools } = await client.listTools()
        return tools.map((t) => t.name)
      } finally {
        await client.close()
      }
    }

    try {
      const disabledNames = await listWithEnv({
        OPENCLAUDE_DELEGATION_DEPTH: '0',
        OPENCLAUDE_MCP_MEMORY_DISABLE: ' send_to_agent, task_comment, , unknown_tool ',
      })
      assert.equal(disabledNames.includes('send_to_agent'), false)
      assert.equal(disabledNames.includes('task_comment'), false)
      assert.equal(disabledNames.includes('delegate_task'), true)
      assert.equal(disabledNames.includes('request_review'), true)

      const subagentNames = await listWithEnv({
        OPENCLAUDE_DELEGATION_DEPTH: '1',
      })
      for (const hidden of SUBAGENT_HIDDEN_MCP_TOOLS) {
        assert.equal(subagentNames.includes(hidden), false, `real MCP subagent must hide ${hidden}`)
      }
      assert.equal(subagentNames.includes('delegate_task'), true)
      assert.equal(subagentNames.includes('skill_search'), true)
      assert.equal(subagentNames.includes('list_reminders'), true)
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })
})
