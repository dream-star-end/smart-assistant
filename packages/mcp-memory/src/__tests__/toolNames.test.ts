/**
 * TOOLS ↔ toolNames.ts 锁步测试。
 *
 * toolNames.ts 是 openclaude-memory MCP 工具名的单一权威表:index.ts(经 toolDefs.ts)
 * 与 web-react 的 MCP_OP_META 锁步测试都从它取名。本测试把 toolDefs.ts 的真实 TOOLS
 * 名单钉到该权威表——新增/改名/删工具漏改任一侧立即红(前端漏登记会把工具卡渲染成
 * 「记忆: <英文>」兜底标签,这是本 UX 批要根治的一类回归)。
 *
 * 之所以能直接 import 校验:TOOLS / SKILL_PROPOSE_TOOL 已抽到零副作用的 toolDefs.ts,
 * 不再埋在带顶层 server.connect 的 index.ts 里(index.ts import 即连 stdio transport)。
 *
 * Run: npx tsx --test packages/mcp-memory/src/__tests__/toolNames.test.ts
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { ASSISTANT_ORCHESTRATOR_MCP_TOOL_NAMES } from '@openclaude/protocol'
import { ASSISTANT_MCP_TOOLS, REMOTE_SWARM_TOOLS, SKILL_PROPOSE_TOOL, TOOLS } from '../toolDefs.js'
import {
  MEMORY_MCP_ASSISTANT_TOOL_NAMES,
  MEMORY_MCP_REMOTE_SWARM_TOOL_NAMES,
  MEMORY_MCP_TOOL_NAMES,
  MEMORY_MCP_TRAIN_ONLY_TOOL_NAMES,
} from '../toolNames.js'

describe('TOOLS ↔ toolNames.ts 锁步', () => {
  it('consult_advisor verification instruction preserves the user no-write exception', () => {
    const consult = TOOLS.find((tool) => tool.name === 'consult_advisor')!
    assert.match(consult.description, /用户禁止改文件或要求只读、只给建议时/)
    assert.match(consult.description, /验证只能用只读工具，交付只写回复/)
    assert.match(consult.description, /不得 Write、Edit 或通过命令、MCP、委派改文件/)
  })

  it('TOOLS 的 name 序列逐一等于 MEMORY_MCP_TOOL_NAMES(顺序即声明顺序)', () => {
    assert.deepEqual(
      TOOLS.map((t) => t.name),
      [...MEMORY_MCP_TOOL_NAMES],
    )
  })

  it('name 集合相等且无重名(顺序无关的二次保险)', () => {
    const names = TOOLS.map((t) => t.name)
    assert.deepEqual(new Set(names), new Set(MEMORY_MCP_TOOL_NAMES))
    assert.equal(new Set(names).size, names.length, 'TOOLS 内不得有重名')
    assert.equal(names.length, MEMORY_MCP_TOOL_NAMES.length)
  })

  it('skill_propose 归 TRAIN_ONLY(训练会话专属),不在常规集内', () => {
    assert.deepEqual([SKILL_PROPOSE_TOOL.name], [...MEMORY_MCP_TRAIN_ONLY_TOOL_NAMES])
    for (const n of MEMORY_MCP_TRAIN_ONLY_TOOL_NAMES) {
      assert.ok(
        !MEMORY_MCP_TOOL_NAMES.includes(n as (typeof MEMORY_MCP_TOOL_NAMES)[number]),
        `${n} 不应同时出现在常规工具集`,
      )
    }
  })

  it('REMOTE_SWARM_TOOLS 归远端蜂群专属,与 MEMORY_MCP_REMOTE_SWARM_TOOL_NAMES 锁步且不混入常规集', () => {
    assert.deepEqual(
      REMOTE_SWARM_TOOLS.map((t) => t.name),
      [...MEMORY_MCP_REMOTE_SWARM_TOOL_NAMES],
    )
    for (const n of MEMORY_MCP_REMOTE_SWARM_TOOL_NAMES) {
      assert.ok(
        !MEMORY_MCP_TOOL_NAMES.includes(n as (typeof MEMORY_MCP_TOOL_NAMES)[number]),
        `${n} 不应同时出现在常规工具集`,
      )
    }
  })

  it('ASSISTANT_MCP_TOOLS 与 MEMORY_MCP_ASSISTANT_TOOL_NAMES / protocol 锁步且不混入常规集', () => {
    assert.deepEqual([...MEMORY_MCP_ASSISTANT_TOOL_NAMES], [...ASSISTANT_ORCHESTRATOR_MCP_TOOL_NAMES])
    assert.deepEqual(
      ASSISTANT_MCP_TOOLS.map((t) => t.name),
      [...MEMORY_MCP_ASSISTANT_TOOL_NAMES],
    )
    assert.equal(new Set(ASSISTANT_MCP_TOOLS.map((t) => t.name)).size, ASSISTANT_MCP_TOOLS.length)
    for (const n of MEMORY_MCP_ASSISTANT_TOOL_NAMES) {
      assert.ok(
        !MEMORY_MCP_TOOL_NAMES.includes(n as (typeof MEMORY_MCP_TOOL_NAMES)[number]),
        `${n} 不应同时出现在常规工具集`,
      )
    }

    const dispatchTool = ASSISTANT_MCP_TOOLS.find((t) => t.name === 'assistant_dispatch_async')!
    assert.match(dispatchTool.description, /<2s/)
    assert.match(dispatchTool.description, /严禁替 Worker 写长篇技术方案/)
    assert.deepEqual(dispatchTool.inputSchema.required, ['goal'])

    const steerTool = ASSISTANT_MCP_TOOLS.find((t) => t.name === 'assistant_worker_steer')!
    assert.ok(steerTool, 'assistant_worker_steer must be registered in ASSISTANT_MCP_TOOLS')
    assert.deepEqual(steerTool.inputSchema.required, ['jobId', 'message'])

    const archiveTool = ASSISTANT_MCP_TOOLS.find((t) => t.name === 'assistant_session_archive')!
    assert.match(archiveTool.description, /不物理删除/)
    assert.deepEqual(archiveTool.inputSchema.required, ['sessionId'])
    assert.equal((archiveTool.inputSchema.properties as Record<string, any>).archived?.type, 'boolean')

    const clusterGet = ASSISTANT_MCP_TOOLS.find((t) => t.name === 'assistant_cluster_get')!
    const clusterMutate = ASSISTANT_MCP_TOOLS.find((t) => t.name === 'assistant_cluster_mutate')!
    const clusterOperate = ASSISTANT_MCP_TOOLS.find((t) => t.name === 'assistant_cluster_operate')!
    assert.ok(clusterGet && clusterMutate && clusterOperate, 'cluster MCP tools must be registered')
    assert.deepEqual(clusterMutate.inputSchema.required, ['action'])
    assert.deepEqual(clusterOperate.inputSchema.required, ['action'])
  })

  it('每个工具定义结构完整(name 为字符串 + 带 inputSchema)', () => {
    for (const t of [...TOOLS, SKILL_PROPOSE_TOOL, ...REMOTE_SWARM_TOOLS, ...ASSISTANT_MCP_TOOLS]) {
      assert.equal(typeof t.name, 'string')
      assert.ok(t.name.length > 0)
      assert.ok(t.inputSchema, `${t.name} 缺 inputSchema`)
    }
  })

  it('P1-3: REMOTE_SWARM_TOOLS schema 与运行时语义对齐 (main/channels/max_bytes/mentions_only/240s)', () => {
    const swarmTool = REMOTE_SWARM_TOOLS.find((t) => t.name === 'swarm')!
    const postTool = REMOTE_SWARM_TOOLS.find((t) => t.name === 'post_message')!
    const readTool = REMOTE_SWARM_TOOLS.find((t) => t.name === 'read_board')!
    const waitTool = REMOTE_SWARM_TOOLS.find((t) => t.name === 'swarm_wait')!

    const swarmProps = swarmTool.inputSchema.properties as Record<string, any>
    assert.equal(swarmProps.channels?.type, 'array')
    assert.equal(swarmProps.channels?.items?.type, 'string')

    const postProps = postTool.inputSchema.properties as Record<string, any>
    assert.match(postProps.channel?.description ?? '', /`main`/)
    assert.doesNotMatch(postProps.channel?.description ?? '', /`general`/)

    const readProps = readTool.inputSchema.properties as Record<string, any>
    assert.equal(readProps.max_bytes?.type, 'number')

    const waitProps = waitTool.inputSchema.properties as Record<string, any>
    assert.equal(waitProps.mentions_only?.type, 'boolean')
    assert.match(waitProps.timeout_seconds?.description ?? '', /240/)
  })
})
