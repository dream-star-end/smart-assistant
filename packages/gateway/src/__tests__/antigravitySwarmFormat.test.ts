import assert from 'node:assert/strict'
import test from 'node:test'
import type { SwarmSnapshot } from '@openclaude/protocol'
import {
  describeToolActivity,
  formatInterruptedMemberActivity,
  normalizeSwarmToolName,
  settleSwarmSnapshotTerminal,
} from '../engine/antigravitySwarmFormat.js'

test('describeToolActivity covers all swarm actions including title/models/model and strips MCP prefix', () => {
  assert.equal(normalizeSwarmToolName('mcp_openclaude-memory_swarm'), 'swarm')
  assert.equal(
    describeToolActivity('swarm', { action: 'title', title: '零硬伤科研深审流水线' }),
    '命名蜂群 · 零硬伤科研深审流水线',
  )
  assert.equal(describeToolActivity('swarm', { action: 'title' }), '设置蜂群标题')
  assert.equal(describeToolActivity('swarm', { action: 'add', name: 'author-ux' }), '招募蜂群成员 · @author-ux')
  assert.equal(describeToolActivity('swarm', { action: 'add' }), '招募蜂群成员')
  assert.equal(describeToolActivity('swarm', { action: 'models' }), '查询可用模型')
  assert.equal(describeToolActivity('swarm', { action: 'model', name: 'verifier' }), '切换成员模型 · @verifier')
  assert.equal(describeToolActivity('swarm', { action: 'kill', name: 'worker-1' }), '回收蜂群成员 · @worker-1')
  assert.equal(describeToolActivity('swarm', { action: 'status' }), '检查蜂群状态')
  assert.equal(describeToolActivity('mcp_openclaude-memory_swarm', { action: 'channel' }), '管理讨论频道')
  assert.equal(normalizeSwarmToolName('mcp__openclaude-memory__swarm_wait'), 'swarm_wait')
  assert.equal(
    normalizeSwarmToolName('ExecuteExtraTool', {
      tool_name: 'mcp__openclaude-memory__swarm_wait',
      params: { since: 4 },
    }),
    'swarm_wait',
  )
  assert.equal(
    normalizeSwarmToolName('mcp_ocbridge_ExecuteExtraTool', {
      tool_name: 'mcp__openclaude-memory__swarm',
      params: { action: 'status' },
    }),
    'swarm',
  )
  assert.equal(
    describeToolActivity('ExecuteExtraTool', {
      tool_name: 'mcp__openclaude-memory__swarm_wait',
      params: { since: 4 },
    }),
    '等待讨论板消息',
  )
  assert.equal(
    describeToolActivity('ExecuteExtraTool', {
      tool_name: 'mcp__openclaude-memory__swarm',
      params: { action: 'status' },
    }),
    '检查蜂群状态',
  )
  assert.equal(
    describeToolActivity('ExecuteExtraTool', {
      tool_name: 'mcp__openclaude-memory__post_message',
      params: { text: '[done]' },
    }),
    '发送讨论消息',
  )
})

test('describeToolActivity extracts concise sub-summaries for commands, search, and files while filtering long paths', () => {
  assert.equal(
    describeToolActivity('run_command', {
      CommandLine:
        "env HOME=/home/agent /home/agent/.local/bin/host 'export GIT_CONFIG_COUNT=1; cd /var/lib/docker/volumes/oc-v5-data-u3/_data/workspace/wt-swarm945-ux && npx vitest run packages/web-react/src/components/chat/SwarmBoard.test.tsx'",
      toolSummary: 'Run SwarmBoard vitest',
    }),
    '运行命令 · vitest',
  )
  assert.equal(
    describeToolActivity('run_command', {
      CommandLine: 'npm run check:ui-gates && npm run check:v5:e2e-selectors',
    }),
    '运行命令 · check:ui-gates',
  )
  assert.equal(
    describeToolActivity('run_command', {
      CommandLine: 'npx tsx scripts/check-file-size-ratchet.ts',
    }),
    '运行命令 · check-file-size-ratchet.ts',
  )
  assert.equal(
    describeToolActivity('run_command', {
      CommandLine: 'npm test',
      toolSummary: 'Unit test execution',
    }),
    '运行命令 · Unit test execution',
  )
  // Bare command without specific tool keyword or toolSummary keeps clean base label
  assert.equal(describeToolActivity('run_command', { CommandLine: 'npm test' }), '运行命令')
  assert.equal(
    describeToolActivity('grep_search', {
      Query: 'swarmUtils',
      SearchPath: '/home/agent/.openclaude/workspace/wt-swarm945-ux/packages/web-react/src/components/chat',
    }),
    '检索 · swarmUtils',
  )
  assert.equal(describeToolActivity('oc_grep', {}), '检索代码')
  assert.equal(
    describeToolActivity('edit_file', {
      Path: '/home/agent/.openclaude/workspace/wt-swarm945-ux/packages/web-react/src/components/chat/SwarmInlineCard.tsx',
    }),
    '编辑 SwarmInlineCard.tsx',
  )
  assert.equal(
    describeToolActivity('list_dir', {
      DirectoryPath: '/home/agent/.openclaude/workspace/wt-swarm945-ux/packages/web-react/src/components/chat',
    }),
    '浏览目录 · chat',
  )
  assert.equal(
    describeToolActivity('read_url_content', { Url: 'https://docs.example.com/api/v1/swarm' }),
    '抓取网页 · docs.example.com',
  )
})

test('settleSwarmSnapshotTerminal marks live members as interrupted with last activity context on interrupt', () => {
  assert.equal(formatInterruptedMemberActivity('运行命令 · vitest'), '已中断（停于：运行命令 · vitest）')
  assert.equal(formatInterruptedMemberActivity('等待讨论板消息'), '已中断')
  assert.equal(formatInterruptedMemberActivity(''), '已中断')

  const snap: SwarmSnapshot = {
    swarmId: '94500000-0000-4000-8000-000000000945',
    title: '测试中断态结算',
    phase: 'running',
    revision: 3,
    updatedAt: 1_000,
    members: [
      { name: 'coordinator', role: 'coordinator', status: 'waiting', stepCount: 2, activity: '等待讨论板消息', unreadCount: 0 },
      { name: 'author-ux', role: 'worker', status: 'working', stepCount: 8, activity: '运行命令 · vitest', unreadCount: 0 },
      { name: 'old-worker', role: 'worker', status: 'killed', stepCount: 4, activity: '已回收', unreadCount: 0 },
    ],
    channels: [{ name: 'main', memberCount: 3, postCount: 0 }],
    posts: [],
    totalPosts: 0,
  }

  const interrupted = settleSwarmSnapshotTerminal(snap, 'interrupted')
  assert.equal(interrupted.phase, 'interrupted')
  assert.equal(interrupted.members[0]?.status, 'waiting')
  assert.equal(interrupted.members[0]?.activity, '已中断')
  assert.equal(interrupted.members[1]?.status, 'waiting')
  assert.equal(interrupted.members[1]?.activity, '已中断（停于：运行命令 · vitest）')
  assert.equal(interrupted.members[2]?.status, 'killed')
  assert.equal(interrupted.members[2]?.activity, '已回收')

  const completed = settleSwarmSnapshotTerminal(snap, 'completed')
  assert.equal(completed.phase, 'completed')
  assert.equal(completed.members[1]?.activity, '运行命令 · vitest')
})
