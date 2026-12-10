import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { SwarmSnapshot } from '@openclaude/protocol'
import {
  ROUNDTABLE_DURABLE_DEFAULT_MAX_BYTES,
  SWARM_DURABLE_DEFAULT_MAX_BYTES,
  buildDurableSwarmBoardInput,
  formatSwarmWorkingDetail,
} from '../antigravitySwarmFormat.js'

function makeBaseSnapshot(overrides: Partial<SwarmSnapshot> = {}): SwarmSnapshot {
  return {
    swarmId: 'rt-format-1',
    title: '架构评审圆桌',
    phase: 'running',
    boardMode: 'roundtable',
    revision: 3,
    updatedAt: 1_765_000_000_000,
    startedAt: 1_765_000_000_000,
    members: [
      { name: 'm1', role: 'worker', status: 'waiting', stepCount: 1, unreadCount: 0 },
      { name: 'm2', role: 'worker', status: 'working', stepCount: 1, unreadCount: 0 },
      { name: 'm3', role: 'worker', status: 'waiting', stepCount: 1, unreadCount: 0 },
      { name: 'm4', role: 'worker', status: 'waiting', stepCount: 1, unreadCount: 0 },
      { name: 'm5', role: 'worker', status: 'killed', stepCount: 0, unreadCount: 0 },
    ],
    channels: [{ name: 'roundtable', memberCount: 4, postCount: 7 }],
    posts: [],
    totalPosts: 7,
    roundtable: {
      roundtableId: 'rt-format-1',
      stage: 'cross_exam',
      round: 2,
      cycle: 1,
      roundsPerCycle: 3,
      maxCycles: 3,
      blindOpeningRevealed: true,
    },
    ...overrides,
  }
}

describe('formatSwarmWorkingDetail (P2 #7)', () => {
  it('formats concluded roundtable with 圆桌 prefix and 已结案 status', () => {
    const snap = makeBaseSnapshot({
      phase: 'completed',
      roundtable: {
        ...makeBaseSnapshot().roundtable!,
        stage: 'concluded',
      },
    })
    assert.equal(formatSwarmWorkingDetail(snap), '圆桌「架构评审圆桌」 · 4 成员 · 已结案 · 7 条讨论')
  })

  it('formats error, paused, and active roundtable states distinctly', () => {
    const errSnap = makeBaseSnapshot({ phase: 'error' })
    assert.equal(formatSwarmWorkingDetail(errSnap), '圆桌「架构评审圆桌」 · 4 成员 · 异常结束 · 7 条讨论')

    const pausedSnap = makeBaseSnapshot({
      phase: 'interrupted',
      roundtable: { ...makeBaseSnapshot().roundtable!, stage: 'paused_for_user' },
    })
    assert.equal(formatSwarmWorkingDetail(pausedSnap), '圆桌「架构评审圆桌」 · 4 成员 · 已暂停 · 7 条讨论')

    const runningSnap = makeBaseSnapshot({ phase: 'running' })
    assert.equal(formatSwarmWorkingDetail(runningSnap), '圆桌「架构评审圆桌」 · 1 成员讨论中 · 7 条讨论')
  })

  it('preserves 蜂群 prefix for classic swarm snapshots', () => {
    const classicRunning = makeBaseSnapshot({
      boardMode: undefined,
      roundtable: undefined,
      title: '并行构建',
      phase: 'running',
      totalPosts: 3,
    })
    assert.equal(formatSwarmWorkingDetail(classicRunning), '蜂群「并行构建」 · 1 成员运行中 · 3 条讨论')

    const classicDone = makeBaseSnapshot({
      boardMode: undefined,
      roundtable: undefined,
      title: '并行构建',
      phase: 'completed',
      totalPosts: 3,
    })
    assert.equal(formatSwarmWorkingDetail(classicDone), '蜂群「并行构建」 · 4 成员 · 已完成 · 3 条讨论')
  })
})

describe('buildDurableSwarmBoardInput byte budgets (P0 #1b)', () => {
  it('uses 64KB default budget for roundtable snapshots while keeping 13KB default for classic swarm', () => {
    assert.equal(SWARM_DURABLE_DEFAULT_MAX_BYTES, 13_000)
    assert.equal(ROUNDTABLE_DURABLE_DEFAULT_MAX_BYTES, 64_000)

    const longPosts = Array.from({ length: 7 }, (_, i) => ({
      seq: i + 1,
      agent: `m${(i % 4) + 1}`,
      channel: 'roundtable',
      text: `Post ${i + 1}: ` + '论点内容与细节。'.repeat(160),
      mentions: [],
      round: i < 4 ? 1 : 2,
      cycle: 1,
      tag: 'position' as const,
      blindHidden: false,
    }))

    const rtSnap = makeBaseSnapshot({
      phase: 'completed',
      posts: longPosts,
      totalPosts: 7,
      lastPostSeq: 7,
      roundtable: {
        ...makeBaseSnapshot().roundtable!,
        stage: 'concluded',
        transcriptPath: 'roundtable/transcript-rt-format-1.md',
        resolutionPath: 'roundtable/resolution-rt-format-1.md',
      },
    })
    const rtDurable = buildDurableSwarmBoardInput(rtSnap)
    const rtBytes = Buffer.byteLength(JSON.stringify(rtDurable), 'utf8')
    assert.ok(rtBytes > 13_000 && rtBytes <= 64_000, `expected 13KB < ${rtBytes}B <= 64KB`)
    assert.equal(rtDurable.snapshot.posts.length, 7)
    assert.equal(rtDurable.snapshot.truncatedPosts, undefined)
    assert.equal(rtDurable.snapshot.posts[0]!.text, longPosts[0]!.text)

    const classicSnap = makeBaseSnapshot({
      boardMode: undefined,
      roundtable: undefined,
      phase: 'completed',
      posts: longPosts,
      totalPosts: 7,
      lastPostSeq: 7,
    })
    const classicDurable = buildDurableSwarmBoardInput(classicSnap)
    const classicBytes = Buffer.byteLength(JSON.stringify(classicDurable), 'utf8')
    assert.ok(classicBytes <= 13_000, `expected classic swarm <= 13KB, got ${classicBytes}B`)
  })
})
