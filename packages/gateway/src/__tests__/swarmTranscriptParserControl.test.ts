import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  compactSwarmSnapshotToByteBudget,
  mergeSwarmSnapshotsStrict,
  type SwarmSnapshot,
} from '@openclaude/protocol'
import { buildDurableSwarmBoardInput } from '../engine/antigravitySwarmFormat.js'
import { parseBoardPosts } from '../engine/antigravity/swarmTranscriptParser.js'

describe('swarmTranscriptParser control metadata end-to-end preservation (OCV5-945 PR 1)', () => {
  it('preserves kind=control and structured control metadata across JSONL parse, merge, and persistence compaction', () => {
    const jsonl = [
      JSON.stringify({
        seq: 1,
        agent: 'coordinator',
        channel: 'main',
        kind: 'brief',
        text: '@worker-1 please implement slice',
        time: '2026-11-30T10:00:00Z',
      }),
      JSON.stringify({
        seq: 2,
        agent: 'coordinator',
        channel: 'main',
        kind: 'control',
        control: {
          kind: 'terminate',
          state: 'confirmed',
          target: 'worker-1',
          killed: ['worker-1'],
          reason: 'task completed',
        },
        text: '[control:kill:confirmed] worker-1 stopped',
        time: '2026-11-30T10:05:00Z',
      }),
    ].join('\n')

    const parsed = parseBoardPosts(jsonl)
    assert.equal(parsed.posts.length, 2)
    assert.equal(parsed.posts[0]?.kind, 'brief')
    assert.equal(parsed.posts[1]?.kind, 'control')
    assert.deepEqual(parsed.posts[1]?.control, {
      action: 'kill',
      status: 'confirmed',
      target: 'worker-1',
      targets: ['worker-1'],
      killed: ['worker-1'],
      reason: 'task completed',
    })

    const snap: SwarmSnapshot = {
      swarmId: 'swarm-control-e2e',
      title: 'Control Preservation E2E',
      phase: 'completed',
      revision: 1,
      updatedAt: Date.now(),
      totalPosts: parsed.totalPosts,
      members: [],
      channels: [{ name: 'main', postCount: parsed.totalPosts, memberCount: 1 }],
      posts: parsed.posts,
    }
    const merged = mergeSwarmSnapshotsStrict(null, snap)
    assert.equal(merged.ok, true)
    assert.equal(merged.snapshot?.posts[1]?.kind, 'control')
    assert.equal(merged.snapshot?.posts[1]?.control?.action, 'kill')
    assert.equal(merged.snapshot?.posts[1]?.control?.status, 'confirmed')
    assert.equal(merged.snapshot?.posts[1]?.control?.target, 'worker-1')

    const compacted = compactSwarmSnapshotToByteBudget(merged.snapshot!, 13 * 1024)
    const controlPost = compacted.posts.find((p) => p.seq === 2)
    assert.equal(controlPost?.kind, 'control')
    assert.equal(controlPost?.control?.action, 'kill')
    assert.equal(controlPost?.control?.status, 'confirmed')
    assert.equal(controlPost?.control?.target, 'worker-1')
    assert.deepEqual(controlPost?.control?.killed, ['worker-1'])

    const durable = buildDurableSwarmBoardInput(merged.snapshot!, 13_000)
    const durableControl = durable.snapshot.posts.find((p) => p.seq === 2)
    assert.equal(durableControl?.kind, 'control')
    assert.deepEqual(durableControl?.control?.killed, ['worker-1'])
  })

  it('preserves both killed and unconfirmed arrays on partial batch kill across JSONL parse, merge, and compaction', () => {
    const jsonl = JSON.stringify({
      seq: 3,
      agent: 'coordinator',
      channel: 'main',
      kind: 'control',
      control: {
        kind: 'terminate',
        state: 'pending',
        killed: ['worker-1'],
        unconfirmed: ['worker-2'],
        reason: 'partial batch stop',
      },
      text: '[control:kill:pending] waiting on worker-2',
      time: '2026-11-30T10:06:00Z',
    })
    const parsed = parseBoardPosts(jsonl)
    assert.deepEqual(parsed.posts[0]?.control?.killed, ['worker-1'])
    assert.deepEqual(parsed.posts[0]?.control?.unconfirmed, ['worker-2'])
    assert.deepEqual(parsed.posts[0]?.control?.targets, ['worker-1', 'worker-2'])

    const snap: SwarmSnapshot = {
      swarmId: 'swarm-partial-kill',
      title: 'Partial Batch Kill',
      phase: 'running',
      revision: 1,
      updatedAt: Date.now(),
      totalPosts: 1,
      members: [],
      channels: [{ name: 'main', postCount: 1, memberCount: 2 }],
      posts: parsed.posts,
    }
    const merged = mergeSwarmSnapshotsStrict(null, snap)
    assert.equal(merged.ok, true)
    const durable = buildDurableSwarmBoardInput(merged.snapshot!, 13_000)
    assert.deepEqual(durable.snapshot.posts[0]?.control?.killed, ['worker-1'])
    assert.deepEqual(durable.snapshot.posts[0]?.control?.unconfirmed, ['worker-2'])
    assert.deepEqual(durable.snapshot.posts[0]?.control?.targets, ['worker-1', 'worker-2'])
  })

  it('never truncates long shared-prefix member.name or channel.name in minimal fallback via buildDurableSwarmBoardInput', () => {
    const memberNames = Array.from(
      { length: 16 },
      (_, idx) => `worker-project-release-verification-pipeline-${String(idx).padStart(2, '0')}`,
    )
    const channelNames = Array.from(
      { length: 8 },
      (_, idx) => `channel-coordination-room-long-prefix-${String(idx).padStart(2, '0')}`,
    )
    assert.ok(memberNames[0]!.length > 40)
    assert.ok(channelNames[0]!.length > 32)
    const snap: SwarmSnapshot = {
      swarmId: '56565656-5656-4565-8565-565656565656',
      title: 'Long Shared-Prefix Identifier Integrity',
      phase: 'completed',
      revision: 12,
      updatedAt: 1732980000000,
      members: memberNames.map((name, idx) => ({
        name,
        role: 'worker' as const,
        status: 'waiting' as const,
        model: 'claude-sonnet-4-20250514',
        channels: channelNames,
        workspace: 'share',
        stepCount: 5 + idx,
        activity: 'A'.repeat(200),
        lastError: 'E'.repeat(200),
        unreadCount: 0,
      })),
      channels: channelNames.map((name) => ({ name, topic: 'T'.repeat(200), memberCount: 16, postCount: 1 })),
      posts: [{ seq: 1, agent: memberNames[0]!, channel: channelNames[0]!, text: 'done', mentions: [] }],
      totalPosts: 1,
    }
    const durable = buildDurableSwarmBoardInput(snap, 2_400)
    const durableBytes = Buffer.byteLength(JSON.stringify(durable), 'utf8')
    assert.ok(durableBytes <= 2_400, `durable (${durableBytes}B) must fit <= 2400B`)
    assert.ok(durable.snapshot.members.length > 0)
    for (const member of durable.snapshot.members) {
      assert.ok(memberNames.includes(member.name), `member.name (${member.name}) must remain verbatim without ellipsis`)
    }
    for (const channel of durable.snapshot.channels) {
      assert.ok(channelNames.includes(channel.name), `channel.name (${channel.name}) must remain verbatim without ellipsis`)
    }
  })

  it('does not mis-fold unmarked 368-char coordinator @reviewer reply under 13KB while folding explicit kind=brief', () => {
    const suffix = 'artifact: release-result.json'
    const prefix = '@reviewer 验收核对说明：'
    const pad = '已完成各模块回归核查与签名校验，无阻断问题，请重点复核产物清单。'
    const bodyLen = 368 - prefix.length - suffix.length
    const coordReply = `${prefix}${pad.repeat(Math.ceil(bodyLen / pad.length)).slice(0, bodyLen)}${suffix}`
    assert.equal(coordReply.length, 368)
    assert.ok(coordReply.endsWith('release-result.json'))

    const progressPosts = Array.from({ length: 4 }, (_, idx) => ({
      seq: idx + 1,
      agent: `worker-${idx + 1}`,
      channel: 'main',
      text: `progress #${idx + 1}: ${'p'.repeat(3385)}`,
      mentions: [],
    }))
    const baseSnap: SwarmSnapshot = {
      swarmId: '73737373-7373-4737-8737-737373737373',
      title: 'Explicit Brief Only Check',
      phase: 'running',
      revision: 5,
      updatedAt: 1732980000000,
      members: [
        { name: 'coordinator', role: 'coordinator', status: 'waiting', stepCount: 5, unreadCount: 0 },
        { name: 'reviewer', role: 'verifier', status: 'working', stepCount: 4, unreadCount: 0 },
      ],
      channels: [{ name: 'main', memberCount: 2, postCount: 5 }],
      posts: [
        ...progressPosts,
        { seq: 5, agent: 'coordinator', channel: 'main', text: coordReply, mentions: ['reviewer'] },
      ],
      totalPosts: 5,
    }
    const rawBytes = Buffer.byteLength(
      JSON.stringify({ swarmId: baseSnap.swarmId, title: baseSnap.title, phase: baseSnap.phase, snapshot: baseSnap }),
      'utf8',
    )
    assert.ok(rawBytes > 13_000, `expected raw (${rawBytes}B) > 13000B`)

    // Unmarked coordinator reply must NOT be folded to 180 chars — keeps full 368 chars + release-result.json
    const durableNormal = buildDurableSwarmBoardInput(baseSnap, 13_000)
    const keptReply = durableNormal.snapshot.posts.find((p) => p.seq === 5)
    assert.ok(keptReply, 'coordinator reply #5 must be retained')
    assert.equal(keptReply.text, coordReply, 'unmarked 368-char coordinator reply must not be folded to 180 chars')
    assert.ok(keptReply.text.includes('release-result.json'))

    // Same post explicitly marked kind='brief' MUST be folded to <= 180 chars
    const explicitBriefSnap: SwarmSnapshot = {
      ...baseSnap,
      posts: [
        ...progressPosts,
        { seq: 5, agent: 'coordinator', channel: 'main', kind: 'brief', text: coordReply, mentions: ['reviewer'] },
      ],
    }
    const durableBrief = buildDurableSwarmBoardInput(explicitBriefSnap, 13_000)
    const foldedBrief = durableBrief.snapshot.posts.find((p) => p.seq === 5)
    assert.ok(foldedBrief, 'explicit brief #5 must be retained')
    assert.ok(foldedBrief.text.length <= 180, `explicit kind=brief must fold to <=180 chars, got ${foldedBrief.text.length}`)
  })

  it('retains working member and channel alongside max dirty worktree paths and lastPostSeq=7 via buildDurableSwarmBoardInput(13000B)', () => {
    const longDirPrefix = `/var/lib/docker/volumes/oc-v5-data-u3/_data/workspace/${'nested-worktree-segment/'.repeat(17)}`
    const dirtyPaths = Array.from({ length: 32 }, (_, idx) => `${longDirPrefix}wt-${String(idx + 1).padStart(2, '0')}`)
    assert.ok(dirtyPaths[0]!.length > 460)
    const snap: SwarmSnapshot = {
      swarmId: '74747474-7474-4747-8747-747474747474',
      title: 'Dirty Paths With Active Member Retention',
      phase: 'running',
      revision: 7,
      updatedAt: 1732980000000,
      members: [{ name: 'worker-active-1', role: 'worker', status: 'working', stepCount: 7, unreadCount: 0 }],
      channels: [{ name: 'main', memberCount: 1, postCount: 7 }],
      posts: Array.from({ length: 7 }, (_, i) => ({
        seq: i + 1,
        agent: 'worker-active-1',
        channel: 'main',
        text: `step #${i + 1} working`,
        mentions: [],
      })),
      totalPosts: 7,
      preservedDirtyWorktrees: dirtyPaths,
    }
    const durable = buildDurableSwarmBoardInput(snap, 13_000)
    const durableBytes = Buffer.byteLength(JSON.stringify(durable), 'utf8')
    assert.ok(durableBytes <= 13_000, `durable (${durableBytes}B) must fit <= 13000B`)
    assert.equal(durable.snapshot.members.length, 1, 'working member must be retained alongside max dirty paths')
    assert.equal(durable.snapshot.members[0]?.name, 'worker-active-1')
    assert.equal(durable.snapshot.channels.length, 1, 'channel must be retained alongside max dirty paths')
    assert.equal(durable.snapshot.channels[0]?.name, 'main')
    assert.ok((durable.snapshot.preservedDirtyWorktrees?.length ?? 0) >= 25)
    assert.ok((durable.snapshot.preservedDirtyWorktreesOmitted ?? 0) > 0)
    assert.equal(
      (durable.snapshot.preservedDirtyWorktrees?.length ?? 0) + (durable.snapshot.preservedDirtyWorktreesOmitted ?? 0),
      32,
    )
    assert.equal(durable.snapshot.lastPostSeq, 7)
  })

  it('retains working member and main channel when 32x398B dirty paths would otherwise fill 12950B at (0,0) via buildDurableSwarmBoardInput(13000B)', () => {
    const dirPrefix = '/var/lib/docker/volumes/oc-v5-data-u3/_data/workspace/swarm-dirty-paths/'
    const dirtyPaths = Array.from({ length: 32 }, (_, idx) => {
      const tail = `/wt-${String(idx + 1).padStart(2, '0')}`
      return `${dirPrefix}${'x'.repeat(398 - dirPrefix.length - tail.length)}${tail}`
    })
    assert.equal(dirtyPaths[0]!.length, 398)
    // With 31 x (398+3)=12431B + ~515B metadata envelope (startedAt + 80-char title) => ~12946B at (0,0), leaving <60B headroom
    const snap: SwarmSnapshot = {
      swarmId: '75757575-7575-4757-8757-757575757575',
      title: 'Running Swarm With Active Worker And Thirty-Two Long Dirty Worktree Paths 012345',
      phase: 'running',
      revision: 7,
      updatedAt: 1732980000000,
      startedAt: 1732979000000,
      members: [{ name: 'worker-live-01', role: 'worker', status: 'working', stepCount: 7, unreadCount: 0 }],
      channels: [{ name: 'main', memberCount: 1, postCount: 7 }],
      posts: Array.from({ length: 7 }, (_, i) => ({
        seq: i + 1,
        agent: 'worker-live-01',
        channel: 'main',
        text: `progress #${i + 1}`,
        mentions: [],
      })),
      totalPosts: 7,
      preservedDirtyWorktrees: dirtyPaths,
    }
    const durable = buildDurableSwarmBoardInput(snap, 13_000)
    const durableBytes = Buffer.byteLength(JSON.stringify(durable), 'utf8')
    assert.ok(durableBytes <= 13_000, `durable (${durableBytes}B) must fit <= 13000B`)
    assert.equal(durable.snapshot.members.length, 1, 'working member must not be crowded out to 0 by dirty-path binary search')
    assert.equal(durable.snapshot.members[0]?.name, 'worker-live-01')
    assert.equal(durable.snapshot.members[0]?.status, 'working')
    assert.equal(durable.snapshot.channels.length, 1, 'main channel must be retained')
    assert.equal(durable.snapshot.channels[0]?.name, 'main')
    assert.equal(
      (durable.snapshot.preservedDirtyWorktrees?.length ?? 0) + (durable.snapshot.preservedDirtyWorktreesOmitted ?? 0),
      32,
    )
    assert.equal(durable.snapshot.lastPostSeq, 7)
  })

  it('retains working member and main channel when 32x384B dirty paths would fit only at [0,0] via buildDurableSwarmBoardInput(13000B)', () => {
    const dirPrefix = '/var/lib/docker/volumes/oc-v5-data-u3/_data/workspace/dirty-384/'
    const dirtyPaths = Array.from({ length: 32 }, (_, idx) => {
      const tail = `/wt-${String(idx + 1).padStart(2, '0')}`
      return `${dirPrefix}${'a'.repeat(384 - dirPrefix.length - tail.length)}${tail}`
    })
    assert.equal(dirtyPaths[0]!.length, 384)
    // 32 x (384+3)=12384B + ~511B metadata envelope => ~12895B at (0,0) (fits <=13000B), whereas (1,1,32) => ~13030B > 13000B
    const snap: SwarmSnapshot = {
      swarmId: '76767676-7676-4767-8767-767676767676',
      title: 'Running Swarm With Active Worker And Thirty-Two 384B Dirty Worktree Paths 01234',
      phase: 'running',
      revision: 7,
      updatedAt: 1732980000000,
      startedAt: 1732979000000,
      members: [{ name: 'worker-live-384', role: 'worker', status: 'working', stepCount: 7, unreadCount: 0 }],
      channels: [{ name: 'main', memberCount: 1, postCount: 7 }],
      posts: Array.from({ length: 7 }, (_, i) => ({
        seq: i + 1,
        agent: 'worker-live-384',
        channel: 'main',
        text: `progress #${i + 1}`,
        mentions: [],
      })),
      totalPosts: 7,
      preservedDirtyWorktrees: dirtyPaths,
    }
    const durable = buildDurableSwarmBoardInput(snap, 13_000)
    const durableBytes = Buffer.byteLength(JSON.stringify(durable), 'utf8')
    assert.ok(durableBytes <= 13_000, `durable (${durableBytes}B) must fit <= 13000B`)
    assert.equal(durable.snapshot.members.length, 1, 'working member must be retained instead of early-exiting at [0,0]')
    assert.equal(durable.snapshot.members[0]?.name, 'worker-live-384')
    assert.equal(durable.snapshot.channels.length, 1, 'main channel must be retained')
    assert.equal(durable.snapshot.channels[0]?.name, 'main')
    assert.equal(
      (durable.snapshot.preservedDirtyWorktrees?.length ?? 0) + (durable.snapshot.preservedDirtyWorktreesOmitted ?? 0),
      32,
    )
    assert.equal(durable.snapshot.lastPostSeq, 7)
  })
})
